// Planos da nutricionista. O NutriAli ganha com assinatura: sem comissão sobre a consulta. Quem está começando usa
// grátis com até 5 pacientes, e o plano acompanha o tamanho da carteira. A voz da Ali é o maior custo, por isso cada
// plano tem uma cota de minutos; por texto não há cota. O plano do paciente é o Premium (lib/premium.ts).
// Sem importações: as telas e o servidor usam as mesmas regras.

export type PaidTier = 'pro' | 'advanced';
export type NutriTier = 'free' | PaidTier;

export interface NutriPlan {
  tier: NutriTier;
  name: string;
  /** Mensalidade em reais (0 no grátis). */
  price: number;
  priceLabel: string;
  /** Quantos pacientes cabem no plano; null = sem limite. */
  maxPatients: number | null;
  patientsLabel: string;
  /** Minutos de voz da Ali: por mês nos planos pagos; no grátis, uma amostra única. */
  voiceMinutes: number;
  voiceLabel: string;
}

export const NUTRI_PLANS: Record<NutriTier, NutriPlan> = {
  free: {
    tier: 'free', name: 'Grátis', price: 0, priceLabel: 'R$ 0', maxPatients: 5, patientsLabel: 'Até 5 pacientes',
    voiceMinutes: 5, voiceLabel: '5 minutos de voz da Ali para experimentar',
  },
  pro: {
    tier: 'pro', name: 'Profissional', price: 49.9, priceLabel: 'R$ 49,90', maxPatients: 40, patientsLabel: 'Até 40 pacientes',
    voiceMinutes: 45, voiceLabel: '45 minutos de voz da Ali por mês',
  },
  advanced: {
    tier: 'advanced', name: 'Avançado', price: 89.9, priceLabel: 'R$ 89,90', maxPatients: null, patientsLabel: 'Pacientes sem limite',
    voiceMinutes: 100, voiceLabel: '100 minutos de voz da Ali por mês',
  },
};

/** Minutos de voz por mês do paciente Premium, só dele. Sem Premium, a voz sai da cota da nutricionista. */
export const PREMIUM_VOICE_MINUTES = 20;

/** O que o servidor guarda em nutritionistPlans/{uid}. O prazo é por plano: na troca, o mês já pago não se perde. */
export interface PlanState {
  paid?: Partial<Record<PaidTier, string | null>>;
  courtesy?: { tier: PaidTier; until: string } | null;
  subscription?: { id: string; tier: PaidTier } | null;
}

const PAID_TIERS: PaidTier[] = ['advanced', 'pro'];

export function isPaidTier(value: unknown): value is PaidTier {
  return value === 'pro' || value === 'advanced';
}

/** Até quando este plano vale (o mais longo entre o mês pago e a cortesia), em milissegundos, ou 0. */
export function tierUntil(state: unknown, tier: PaidTier): number {
  if (!state || typeof state !== 'object') return 0;
  const { paid, courtesy } = state as PlanState;
  const time = (value: unknown) => {
    const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return Math.max(time(paid?.[tier]), courtesy?.tier === tier ? time(courtesy.until) : 0);
}

/** Plano que vale agora: o maior que estiver no prazo; sem nenhum, o grátis. */
export function activeTier(state: unknown, now = Date.now()): NutriTier {
  return PAID_TIERS.find((tier) => tierUntil(state, tier) > now) || 'free';
}

/** Cabe mais um paciente? Passar do limite nunca corta quem já está na lista: só não entra paciente novo. */
export function canAddPatient(tier: NutriTier, patients: number): boolean {
  const { maxPatients } = NUTRI_PLANS[tier];
  return maxPatients === null || patients < maxPatients;
}

/** Aviso para a nutricionista quando a carteira enche. */
export function patientLimitMessage(tier: NutriTier): string {
  const plan = NUTRI_PLANS[tier];
  return `O plano ${plan.name} vale para até ${plan.maxPatients} pacientes. Para cadastrar mais, mude de plano em "Meu plano". Quem já está na sua lista continua normalmente.`;
}

/**
 * Subiu do Profissional para o Avançado no meio do mês: os dias já pagos viram dias do plano novo, na proporção do preço.
 * Devolve quantos dias inteiros somar.
 */
export function upgradeCreditDays(proUntil: unknown, now = Date.now()): number {
  const until = typeof proUntil === 'string' ? Date.parse(proUntil) : NaN;
  if (!Number.isFinite(until) || until <= now) return 0;
  return Math.floor(((until - now) / 86_400_000) * (NUTRI_PLANS.pro.price / NUTRI_PLANS.advanced.price));
}
