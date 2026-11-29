import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { requireAuth, AuthRequest } from '../middleware/auth';

const router = Router();

// Todas as rotas usam req.userId: cada usuário só lê e grava o próprio progresso.

// Jogos que existem. Para um jogo novo, acrescente aqui: maior nível possível e
// o nível que conta como vitória.
const JOGOS: Record<string, { maxNivel: number; nivelVitoria: number }> = {
  composta: { maxNivel: 11, nivelVitoria: 11 },
};

const SESSAO_ID = /^[A-Za-z0-9-]{8,64}$/;
const RESULTADOS = ['vitoria', 'sem_jogadas', 'abandonada'];
const MAX_INT = 2_000_000_000;
// Folga para relógios de aparelho um pouco errados.
const FOLGA_MS = 5 * 60 * 1000;
const DATA_MINIMA = Date.UTC(2025, 0, 1);
const DIA_MS = 24 * 60 * 60 * 1000;

const configDoJogo = (jogoId: string) =>
  Object.prototype.hasOwnProperty.call(JOGOS, jogoId) ? JOGOS[jogoId] : null;

/** Duas gravações do mesmo usuário ao mesmo tempo podem colidir na chave; a segunda tenta de novo. */
async function comRetentativa<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return fn();
    throw err;
  }
}

const dataValida = (d: Date) =>
  !Number.isNaN(d.getTime()) && d.getTime() >= DATA_MINIMA && d.getTime() <= Date.now() + DIA_MS;

const inteiro = (v: unknown, max = MAX_INT): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null;

const lerNiveis = (texto: string): number[] =>
  texto.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);

const unirNiveis = (a: number[], b: number[]): string =>
  [...new Set([...a, ...b])].sort((x, y) => x - y).join(',');

function formatar(p: {
  recordePontos: number; maiorNivel: number; niveisDescobertos: string;
  partidasJogadas: number; partidasVencidas: number;
}) {
  return {
    recordePontos: p.recordePontos,
    maiorNivel: p.maiorNivel,
    niveisDescobertos: lerNiveis(p.niveisDescobertos),
    partidasJogadas: p.partidasJogadas,
    partidasVencidas: p.partidasVencidas,
  };
}

// GET /api/jogos/:jogoId/progresso — progresso do usuário logado (null se nunca jogou)
router.get('/:jogoId/progresso', requireAuth, async (req: AuthRequest, res: Response) => {
  const { jogoId } = req.params;
  if (!configDoJogo(jogoId)) {
    res.status(404).json({ error: 'Jogo não encontrado' });
    return;
  }
  const p = await prisma.jogoProgresso.findUnique({
    where: { userId_jogoId: { userId: req.userId!, jogoId } },
  });
  res.json(p ? formatar(p) : null);
});

// PUT /api/jogos/:jogoId/progresso — junta o progresso enviado com o salvo.
// Fica sempre com o melhor de cada campo, então pode ser repetido sem risco
// (usado também para importar o progresso de quem jogou como visitante).
router.put('/:jogoId/progresso', requireAuth, async (req: AuthRequest, res: Response) => {
  const { jogoId } = req.params;
  const jogo = configDoJogo(jogoId);
  if (!jogo) {
    res.status(404).json({ error: 'Jogo não encontrado' });
    return;
  }
  const recorde = inteiro(req.body?.recordePontos);
  const maior = inteiro(req.body?.maiorNivel, jogo.maxNivel);
  const niveisBrutos: unknown = req.body?.niveisDescobertos;
  if (
    recorde === null || maior === null ||
    !Array.isArray(niveisBrutos) || niveisBrutos.length > jogo.maxNivel ||
    niveisBrutos.some((n) => inteiro(n, jogo.maxNivel) === null || n === 0)
  ) {
    res.status(400).json({ error: 'Dados inválidos' });
    return;
  }
  const niveis = niveisBrutos as number[];
  const userId = req.userId!;

  try {
    const salvo = await comRetentativa(() => prisma.$transaction(async (tx) => {
      const atual = await tx.jogoProgresso.findUnique({ where: { userId_jogoId: { userId, jogoId } } });
      const dados = {
        recordePontos: Math.max(atual?.recordePontos ?? 0, recorde),
        maiorNivel: Math.max(atual?.maiorNivel ?? 0, maior),
        niveisDescobertos: unirNiveis(lerNiveis(atual?.niveisDescobertos ?? ''), niveis),
      };
      return tx.jogoProgresso.upsert({
        where: { userId_jogoId: { userId, jogoId } },
        create: { userId, jogoId, ...dados },
        update: dados,
      });
    }));
    res.json(formatar(salvo));
  } catch (err) {
    console.error('Erro ao salvar progresso do jogo:', err);
    res.status(500).json({ error: 'Não foi possível salvar o progresso' });
  }
});

// POST /api/jogos/:jogoId/sessoes — registra uma partida encerrada.
// O id vem do aparelho: reenviar a mesma partida não a conta duas vezes.
router.post('/:jogoId/sessoes', requireAuth, async (req: AuthRequest, res: Response) => {
  const { jogoId } = req.params;
  const jogo = configDoJogo(jogoId);
  if (!jogo) {
    res.status(404).json({ error: 'Jogo não encontrado' });
    return;
  }
  const b = req.body ?? {};
  const pontos = inteiro(b.pontos);
  const maiorNivel = inteiro(b.maiorNivel, jogo.maxNivel);
  const jogadas = inteiro(b.jogadas);
  const duracaoSegundos = inteiro(b.duracaoSegundos);
  const iniciadaEm = new Date(b.iniciadaEm);
  const encerradaEm = new Date(b.encerradaEm);
  if (
    typeof b.id !== 'string' || !SESSAO_ID.test(b.id) ||
    pontos === null || maiorNivel === null || jogadas === null || duracaoSegundos === null ||
    !RESULTADOS.includes(b.resultado) ||
    !dataValida(iniciadaEm) || !dataValida(encerradaEm) ||
    // A partida precisa fazer sentido: termina depois de começar, não dura mais
    // do que o tempo entre começo e fim, e só é vitória quem chegou ao nível final.
    encerradaEm.getTime() < iniciadaEm.getTime() - FOLGA_MS ||
    duracaoSegundos * 1000 > encerradaEm.getTime() - iniciadaEm.getTime() + FOLGA_MS ||
    (b.resultado === 'vitoria' && maiorNivel < jogo.nivelVitoria)
  ) {
    res.status(400).json({ error: 'Dados inválidos' });
    return;
  }
  const userId = req.userId!;
  const id: string = b.id;

  try {
    const progresso = await comRetentativa(() => prisma.$transaction(async (tx) => {
      const existente = await tx.jogoSessao.findUnique({ where: { id } });
      if (existente) {
        if (existente.userId !== userId) return null;
        return tx.jogoProgresso.findUnique({ where: { userId_jogoId: { userId, jogoId } } });
      }
      await tx.jogoSessao.create({
        data: {
          id, userId, jogoId, pontos, maiorNivel, jogadas, duracaoSegundos,
          resultado: b.resultado, iniciadaEm, encerradaEm,
        },
      });
      const atual = await tx.jogoProgresso.findUnique({ where: { userId_jogoId: { userId, jogoId } } });
      const venceu = b.resultado === 'vitoria' ? 1 : 0;
      const dados = {
        recordePontos: Math.max(atual?.recordePontos ?? 0, pontos),
        maiorNivel: Math.max(atual?.maiorNivel ?? 0, maiorNivel),
        partidasJogadas: (atual?.partidasJogadas ?? 0) + 1,
        partidasVencidas: (atual?.partidasVencidas ?? 0) + venceu,
      };
      return tx.jogoProgresso.upsert({
        where: { userId_jogoId: { userId, jogoId } },
        create: { userId, jogoId, ...dados },
        update: dados,
      });
    }));
    if (!progresso) {
      res.status(409).json({ error: 'Partida já registrada' });
      return;
    }
    res.status(201).json(formatar(progresso));
  } catch (err) {
    console.error('Erro ao registrar partida do jogo:', err);
    res.status(500).json({ error: 'Não foi possível registrar a partida' });
  }
});

export default router;
