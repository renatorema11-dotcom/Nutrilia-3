import { getAdminDb, json, verifyAccount, type Account } from '@/lib/firebase-admin';
import { allowRequest } from '@/lib/ai-guard';
import { cancelNutriPlan, planOffer, startNutriPlan, type StoredPlan } from '@/lib/asaas';
import { AsaasError, SUBSCRIPTIONS_SOON, asaasConfigured, subscriptionsOpen } from '@/lib/asaas-client';
import { approvalOf } from '@/lib/nutritionist-approval';
import { countPatients, loadPlanState } from '@/lib/nutritionist-plan';
import { NUTRI_PLANS, activeTier, canAddPatient, isPaidTier, tierUntil } from '@/lib/plans';
import { reportServerError } from '@/lib/server-alerts';
import { voiceStatusFor } from '@/lib/voice-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Só nutricionista com cadastro aprovado. Devolve a recusa, ou null. */
function refuse(account: Account | null): Response | null {
  if (!account) return json({ error: 'Entre novamente no aplicativo.' }, 401);
  if (account.profile?.role !== 'nutritionist' || approvalOf(account.profile) !== 'approved') {
    return json({ error: 'Esta área é das nutricionistas com cadastro aprovado.' }, 403);
  }
  return null;
}

/**
 * "Meu plano": o plano que vale agora, o prazo, os pacientes e a voz usados. offers diz, para cada plano pago, quando
 * venceria a primeira cobrança e quantos dias viram crédito; needDocument, se falta o CPF ou CNPJ de quem paga.
 * nextCharge é o vencimento da próxima cobrança (não é o prazo) e extraDays, os dias da subida que ficam no fim da assinatura.
 */
export async function GET(req: Request) {
  const account = await verifyAccount(req);
  const refused = refuse(account);
  if (refused || !account) return refused as Response;
  try {
    const db = getAdminDb();
    const now = new Date();
    const [state, patients, voice, billing] = await Promise.all([
      loadPlanState(db, account.uid) as Promise<StoredPlan>,
      countPatients(db, account.uid),
      voiceStatusFor(db, { role: 'nutritionist', uid: account.uid }, now.getTime()),
      db.collection('billing').doc(account.uid).get(),
    ]);
    const tier = activeTier(state, now.getTime());
    const until = tier === 'free' ? 0 : tierUntil(state, tier);
    return json({
      tier,
      plan: NUTRI_PLANS[tier],
      until: until ? new Date(until).toISOString() : null,
      subscribedTier: state.subscription?.tier ?? null,
      nextCharge: (state.subscription && state.nextCharge) || null,
      extraDays: tier === 'advanced' ? state.creditDays ?? 0 : 0,
      // O prazo que vale é o da cortesia (e não o de um mês pago)?
      courtesy: !!until && state.courtesy?.tier === tier && Date.parse(state.courtesy.until) === until,
      patients,
      maxPatients: NUTRI_PLANS[tier].maxPatients,
      canAdd: canAddPatient(tier, patients),
      voice,
      offers: { pro: planOffer(state, 'pro', now), advanced: planOffer(state, 'advanced', now) },
      needDocument: !billing.data()?.asaasCustomerId,
      configured: subscriptionsOpen(account.email),
    });
  } catch (error) {
    reportServerError('Planos: falha ao carregar o plano da nutricionista.', error);
    return json({ error: 'Não foi possível carregar o seu plano agora. Tente de novo em instantes.' }, 503);
  }
}

/**
 * { action: 'assinar', tier, document? } assina ou troca de plano e devolve o link da cobrança. Sem o CPF ou CNPJ na
 * primeira vez, responde needCpf; se ela já tinha pago, active. { action: 'cancelar' } encerra a assinatura, também com
 * o acesso suspenso ou o cadastro recusado: ninguém fica preso a uma cobrança.
 */
export async function POST(req: Request) {
  const account = await verifyAccount(req);
  const refused = refuse(account);
  if (!account || (refused && account.profile?.role !== 'nutritionist')) return refused as Response;
  if (!allowRequest(`plan:${account.uid}`, 10)) return json({ error: 'Muitos pedidos em pouco tempo. Aguarde alguns minutos e tente de novo.' }, 429);
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse((await req.text()).slice(0, 2000));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json({ error: 'Dados inválidos.' }, 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'Dados inválidos.' }, 400);
  }
  if (refused && body.action !== 'cancelar') return refused;
  if (!asaasConfigured()) return json({ error: 'O pagamento pelo app ainda está sendo configurado. Tente de novo mais tarde.' }, 503);

  try {
    const db = getAdminDb();
    if (body.action === 'cancelar') {
      const result = await cancelNutriPlan(db, account.uid);
      return result.ok ? json({ ok: true }) : json({ error: result.error }, result.status);
    }
    if (body.action !== 'assinar' || !isPaidTier(body.tier)) return json({ error: 'Dados inválidos.' }, 400);
    if (!subscriptionsOpen(account.email)) return json({ error: SUBSCRIPTIONS_SOON }, 503);
    const name = String(account.profile?.displayName || account.profile?.name || '').trim();
    const result = await startNutriPlan(db, account.uid, body.tier, { name, email: account.email, document: body.document });
    if (result.ok) return json({ invoiceUrl: result.invoiceUrl, firstCharge: result.firstCharge, active: result.active });
    return json({ error: result.error, ...(result.needCpf ? { needCpf: true } : {}) }, result.status);
  } catch (error) {
    // Recusa do Asaas por causa dos dados (ex.: CPF que ele não aceita) volta para a pessoa corrigir.
    if (error instanceof AsaasError && error.status === 400) return json({ error: error.message }, 422);
    reportServerError('Planos: falha ao falar com o Asaas.', error);
    return json({ error: 'Não foi possível falar com o Asaas agora. Tente de novo em instantes.' }, 503);
  }
}
