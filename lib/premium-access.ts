// Premium no servidor: as rotas pagas conferem o banco (a tela travada sozinha não basta), e o responsável
// pelo NutriAli pode dar cortesia: Premium para um paciente ou um plano pago para uma nutricionista (piloto,
// contas de demonstração, testes, parcerias).
import type { Firestore } from 'firebase-admin/firestore';
import { PLANS_COLLECTION } from './nutritionist-plan';
import { isPaidTier } from './plans';
import { isPremiumActive } from './premium';

/** O paciente tem Premium valendo agora? Em caso de dúvida (prontuário que não existe), não. */
export async function hasPremium(db: Firestore, uid: string, now = Date.now()): Promise<boolean> {
  const snap = await db.collection('patients').doc(uid).get();
  return snap.exists && isPremiumActive(snap.data()?.premium, now);
}

const MAX_COURTESY_DAYS = 366;

/** Confere o e-mail e os dias digitados e devolve até quando a cortesia vale (null = sem cortesia). */
function parseCourtesy(emailValue: unknown, daysValue: unknown, whose: string, now: Date) {
  const typed = typeof emailValue === 'string' ? emailValue.trim() : '';
  const days = typeof daysValue === 'number' ? Math.floor(daysValue) : NaN;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) return { ok: false as const, status: 422, error: `Informe o e-mail ${whose}.` };
  if (!Number.isFinite(days) || days < 0 || days > MAX_COURTESY_DAYS) return { ok: false as const, status: 422, error: `Escolha de 0 a ${MAX_COURTESY_DAYS} dias.` };
  return { ok: true as const, typed, until: days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null };
}

/** O banco guarda o e-mail como foi digitado no cadastro: procura assim e, se não achar, em minúsculas. */
async function findByEmail(db: Firestore, collection: string, typed: string) {
  const { docs } = await db.collection(collection).where('email', '==', typed).get();
  return docs.length || typed === typed.toLowerCase() ? docs : (await db.collection(collection).where('email', '==', typed.toLowerCase()).get()).docs;
}

/** Cortesia de Premium por alguns dias para o paciente deste e-mail. Zero dias tira a cortesia. */
export async function grantCourtesy(db: Firestore, emailValue: unknown, daysValue: unknown, now = new Date()) {
  const input = parseCourtesy(emailValue, daysValue, 'do paciente', now);
  if (!input.ok) return input;
  const { typed, until } = input;
  const docs = await findByEmail(db, 'patients', typed);
  if (!docs.length) return { ok: false as const, status: 404, error: 'Nenhum paciente com este e-mail.' };
  if (docs.length > 1) return { ok: false as const, status: 409, error: 'Há mais de um prontuário com este e-mail. Resolva antes de dar a cortesia.' };
  await docs[0].ref.update({ 'premium.courtesyUntil': until, 'premium.updatedAt': now.toISOString() });
  return { ok: true as const, name: String(docs[0].data()?.name || typed), until };
}

/** Cortesia do plano Profissional ou Avançado para a nutricionista deste e-mail. Zero dias tira a cortesia. */
export async function grantPlanCourtesy(db: Firestore, emailValue: unknown, tier: unknown, daysValue: unknown, now = new Date()) {
  const input = parseCourtesy(emailValue, daysValue, 'da nutricionista', now);
  if (!input.ok) return input;
  const { typed, until } = input;
  if (!isPaidTier(tier)) return { ok: false as const, status: 422, error: 'Escolha o plano Profissional ou o Avançado.' };
  const docs = (await findByEmail(db, 'users', typed)).filter((doc) => doc.data()?.role === 'nutritionist');
  if (!docs.length) return { ok: false as const, status: 404, error: 'Nenhuma nutricionista com este e-mail.' };
  if (docs.length > 1) return { ok: false as const, status: 409, error: 'Há mais de uma conta de nutricionista com este e-mail. Resolva antes de dar a cortesia.' };
  await db.collection(PLANS_COLLECTION).doc(docs[0].id).set({ courtesy: until ? { tier, until } : null, updatedAt: now.toISOString() }, { merge: true });
  return { ok: true as const, name: String(docs[0].data()?.displayName || typed), until };
}
