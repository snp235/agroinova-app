import { Router, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth, AuthRequest } from '../middleware/auth';

const router = Router();

// Configuração de níveis (espelhando o frontend)
const levels = [
  { level: 1, name: 'Semente', minXp: 0, maxXp: 100 },
  { level: 2, name: 'Broto', minXp: 100, maxXp: 250 },
  { level: 3, name: 'Muda', minXp: 250, maxXp: 450 },
  { level: 4, name: 'Planta', minXp: 450, maxXp: 700 },
  { level: 5, name: 'Flor', minXp: 700, maxXp: 1000 },
  { level: 6, name: 'Fruto', minXp: 1000, maxXp: 1400 },
  { level: 7, name: 'Árvore', minXp: 1400, maxXp: 99999 },
];

function calculateLevel(xp: number, coletas: number) {
  const byXp = [...levels].reverse().find(l => xp >= l.minXp) || levels[0];
  const byColetas = coletas >= 50 ? levels[6] : coletas >= 30 ? levels[5] : coletas >= 15 ? levels[4] : byXp;
  const current = byColetas.level >= byXp.level ? byColetas : byXp;
  const next = levels.find(l => l.level === current.level + 1);
  const progress = next ? Math.round(((xp - current.minXp) / (next.minXp - current.minXp)) * 100) : 100;
  return { ...current, progress: Math.min(progress, 100), nextLevelXp: next?.minXp };
}

// Catálogo de medalhas: mesmos ids e regras do frontend (src/lib/gamificationHelpers.ts).
// O estado é recalculado a partir dos dados a cada consulta.
interface DadosMedalhas {
  coletas: number;
  streak: number;
  foodIndex: number | null;
  temSerVivo: boolean;
  temImpacto: boolean;
  especies: number;
  identificadas: number;
  maxDiasNoMes: number;
  eventos: number;
  mutiroes: number;
  eventosAbertos: number;
  pioneiro: boolean;
}

const MEDALS: { id: string; condition: (d: DadosMedalhas) => boolean }[] = [
  { id: 'm1', condition: d => d.coletas >= 1 },
  { id: 'm2', condition: d => d.coletas >= 10 },
  { id: 'm3', condition: d => d.coletas >= 20 },
  { id: 'm4', condition: d => d.coletas >= 50 },
  { id: 'm5', condition: d => d.coletas >= 100 },
  { id: 'm6', condition: d => d.temSerVivo && d.temImpacto },
  { id: 'm7', condition: d => d.especies >= 5 },
  // m8 (planta, inseto e fungo): a plataforma ainda não registra o reino do ser vivo.
  { id: 'm8', condition: () => false },
  { id: 'm9', condition: d => d.especies >= 15 },
  { id: 'm10', condition: d => d.streak >= 3 },
  { id: 'm11', condition: d => d.streak >= 7 },
  { id: 'm12', condition: d => d.maxDiasNoMes >= 20 },
  { id: 'm13', condition: d => d.eventos >= 1 },
  { id: 'm14', condition: d => d.mutiroes >= 3 },
  { id: 'm15', condition: d => d.eventosAbertos >= 5 },
  { id: 'm16', condition: d => d.identificadas >= 1 },
  { id: 'm17', condition: d => d.identificadas >= 10 },
  { id: 'm18', condition: d => d.foodIndex !== null },
  { id: 'm19', condition: d => d.pioneiro },
];

async function dadosMedalhas(user: { id: string; coletas: number; streak: number; foodIndex: number | null }): Promise<DadosMedalhas> {
  const [coletas, posts, interesses, primeiros] = await Promise.all([
    prisma.post.findMany({
      where: { authorId: user.id, type: 'coleta', status: 'ativo' },
      select: { category: true, sciVerified: true, sciScientificName: true },
    }),
    prisma.post.findMany({ where: { authorId: user.id, status: 'ativo' }, select: { createdAt: true } }),
    prisma.eventInterest.findMany({ where: { userId: user.id }, select: { event: { select: { type: true, category: true } } } }),
    prisma.user.findMany({ orderBy: { createdAt: 'asc' }, take: 10, select: { id: true } }),
  ]);

  const verificadas = coletas.filter(c => c.sciVerified);
  const especies = new Set(verificadas.map(c => c.sciScientificName?.trim().toLowerCase()).filter(Boolean));

  const diasPorMes = new Map<string, Set<string>>();
  for (const p of posts) {
    const dia = p.createdAt.toISOString().slice(0, 10);
    const mes = dia.slice(0, 7);
    if (!diasPorMes.has(mes)) diasPorMes.set(mes, new Set());
    diasPorMes.get(mes)!.add(dia);
  }

  return {
    coletas: user.coletas,
    streak: user.streak,
    foodIndex: user.foodIndex,
    temSerVivo: coletas.some(c => c.category === 'ser-vivo'),
    temImpacto: coletas.some(c => c.category === 'impacto-ambiental'),
    especies: especies.size,
    identificadas: verificadas.length,
    maxDiasNoMes: Math.max(0, ...[...diasPorMes.values()].map(d => d.size)),
    eventos: interesses.length,
    mutiroes: interesses.filter(i => i.event.category === 'mutirao').length,
    eventosAbertos: interesses.filter(i => i.event.type === 'aberto').length,
    pioneiro: primeiros.some(u => u.id === user.id),
  };
}

// GET /api/gamification/me
router.get('/me', requireAuth, async (req: AuthRequest, res: Response) => {
  const user = await prisma.user.findUnique({
    where: { id: req.userId },
    include: {
      medals: true,
      leafHistory: { orderBy: { createdAt: 'desc' }, take: 20 },
    },
  });

  if (!user) { res.status(404).json({ error: 'Usuário não encontrado' }); return; }

  const level = calculateLevel(user.xp, user.coletas);

  // Recalcula as medalhas e sincroniza os registros (o painel admin conta UserMedal).
  // Registros que não batem com o catálogo atual (ids antigos com outro significado) são removidos.
  const dados = await dadosMedalhas(user);
  const conquistadas = MEDALS.filter(m => m.condition(dados)).map(m => m.id);
  const newMedals = conquistadas.filter(id => !user.medals.some(um => um.medalId === id));
  if (newMedals.length) {
    await prisma.userMedal.createMany({ data: newMedals.map(medalId => ({ userId: user.id, medalId })) }).catch(() => {});
  }
  await prisma.userMedal.deleteMany({ where: { userId: user.id, medalId: { notIn: conquistadas } } });

  const registros = await prisma.userMedal.findMany({ where: { userId: user.id } });
  const medals = MEDALS.map(m => {
    const registro = registros.find(um => um.medalId === m.id);
    return { id: m.id, unlocked: !!registro, unlockedAt: registro?.unlockedAt };
  });

  // Missões dinâmicas baseadas no progresso do usuário
  const missions = [
    { id: 'ms1', title: 'Registre 3 seres vivos esta semana', reward: 30, current: Math.min(user.coletas % 3, 3), target: 3, completed: user.coletas % 3 === 0 && user.coletas > 0 },
    { id: 'ms2', title: 'Participe de um evento', reward: 30, current: 1, target: 1, completed: user.xp >= 8 },
    { id: 'ms3', title: 'Faça 2 coletas em dias diferentes', reward: 25, current: Math.min(user.coletas, 2), target: 2, completed: user.coletas >= 2 },
    { id: 'ms4', title: 'Responda o formulário alimentar', reward: 25, current: 0, target: 1, completed: false },
  ];

  const leafHistory = user.leafHistory.map(l => ({
    id: l.id,
    action: l.action,
    detail: l.detail,
    amount: l.amount,
    timeAgo: getTimeAgo(l.createdAt),
  }));

  res.json({ xp: user.xp, coletas: user.coletas, streak: user.streak, level, medals, missions, leafHistory, newMedals });
});

// GET /api/gamification/ranking
router.get('/ranking', async (_req: AuthRequest, res: Response) => {
  const users = await prisma.user.findMany({
    where: { status: 'ativo' },
    select: { id: true, name: true, school: true, xp: true, coletas: true, streak: true },
    orderBy: { xp: 'desc' },
    take: 20,
  });

  const ranking = users.map(u => ({
    ...u,
    level: calculateLevel(u.xp, u.coletas),
  }));

  res.json(ranking);
});

// GET /api/gamification/food-answers
router.get('/food-answers', requireAuth, async (req: AuthRequest, res: Response) => {
  const [answers, user] = await Promise.all([
    prisma.foodAnswer.findMany({
      where: { userId: req.userId },
      orderBy: { createdAt: 'desc' },
      distinct: ['questionId'],
    }),
    prisma.user.findUnique({ where: { id: req.userId }, select: { foodIndex: true } }),
  ]);

  res.json({
    answers: answers.map(a => ({ questionId: a.questionId, answer: a.answer })),
    foodIndex: user?.foodIndex ?? null,
  });
});

// POST /api/gamification/food-answers
router.post('/food-answers', requireAuth, async (req: AuthRequest, res: Response) => {
  const { answers } = req.body; // [{ questionId: 1, answer: 3 }, ...]

  if (!Array.isArray(answers) || answers.length === 0) {
    res.status(400).json({ error: 'answers deve ser um array' });
    return;
  }

  await prisma.foodAnswer.createMany({
    data: answers.map((a: { questionId: number; answer: number }) => ({
      userId: req.userId!,
      questionId: a.questionId,
      answer: a.answer,
    })),
  });

  // Calcular índice alimentar (média ponderada das respostas, máx 4 por questão → escala 0-100)
  const totalScore = answers.reduce((acc: number, a: any) => acc + a.answer, 0);
  const maxScore = answers.length * 4;
  const foodIndex = Math.round((totalScore / maxScore) * 100);

  await prisma.user.update({ where: { id: req.userId }, data: { foodIndex, xp: { increment: 25 } } });
  await prisma.leafEntry.create({ data: { userId: req.userId!, action: 'Formulário alimentar', detail: 'Papo de Comer Bem', amount: 25 } });

  res.json({ foodIndex, xpEarned: 25 });
});

function getTimeAgo(date: Date | string): string {
  const diff = (Date.now() - new Date(date).getTime()) / 1000;
  if (diff < 3600) return `há ${Math.floor(diff / 60)}min`;
  if (diff < 86400) return `há ${Math.floor(diff / 3600)}h`;
  const days = Math.floor(diff / 86400);
  return days === 1 ? 'há 1 dia' : `há ${days} dias`;
}

export default router;
