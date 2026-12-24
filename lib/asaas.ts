// Assinaturas no Asaas: NutriAli Premium (paciente) e os planos da nutricionista. Aqui também chegam os avisos de
// pagamento (webhook) do Premium, dos planos e das consultas.
// O Asaas avisa os pagamentos em /api/asaas/webhook, com o token de ASAAS_WEBHOOK_TOKEN no cabeçalho.
// Cada cobrança paga fica anotada (vencimento e situação) e o prazo é sempre refeito a partir das que continuam pagas:
// aviso repetido não soma de novo, estorno tira só o que veio daquela cobrança e contestação ganha devolve o prazo.
import { timingSafeEqual } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { AsaasError, PAID_STATUSES, REVIEW_STATUSES, activeSubscriptions, asaasRequest, createSubscription, endSubscription, ensureCustomer, openCharges, subscriptionCharges, todayInBrasilia, withBillingLock, type AsaasRequest } from './asaas-client';
import { CONSULTATION_REFERENCE, settleConsultationPayment, validCnpj } from './consultation-payments';
import { PLANS_COLLECTION, loadPlanState } from './nutritionist-plan';
import { NUTRI_PLANS, isPaidTier, tierUntil, upgradeCreditDays, type PaidTier, type PlanState } from './plans';
import { PREMIUM_GRACE_DAYS, PREMIUM_PRICE, extendPaidUntil, isPremiumActive, validCpf } from './premium';
import { reportServerError } from './server-alerts';

const PLAN_REFERENCE = 'plano:';
const PREMIUM_REFERENCE = 'premium:';
const BILLING_DAY_MS = 86_400_000;

/** O que se assina: o Premium do paciente ou um dos planos pagos da nutricionista. */
type Kind = PaidTier | 'premium';
interface Held { id: string; kind: Kind }
/** Assinatura como está no Asaas agora. */
interface LiveSubscription extends Held { value?: unknown; nextDueDate?: unknown }
/** Cobrança já contada no prazo: o que ela paga, o vencimento, quando foi paga e se continua paga. */
interface Counted { kind: Kind; due: string; at: string; status: 'paid' | 'reversed' }
type Payments = Record<string, Counted>;

const billingTime = (value: unknown) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0);

/** De quem é uma assinatura ou cobrança, pela referência "premium:<uid>" ou "plano:<plano>:<uid>". */
function referenceOwner(reference: unknown): { kind: Kind; uid: string } | null {
  if (typeof reference !== 'string') return null;
  if (reference.startsWith(PREMIUM_REFERENCE)) {
    const uid = reference.slice(PREMIUM_REFERENCE.length);
    return uid ? { kind: 'premium', uid } : null;
  }
  if (!reference.startsWith(PLAN_REFERENCE)) return null;
  const [tier, uid] = reference.slice(PLAN_REFERENCE.length).split(':');
  return isPaidTier(tier) && uid ? { kind: tier, uid } : null;
}

// ───────────── Cobranças contadas ─────────────

/**
 * Quando a cobrança foi paga: agora ou, se o aviso atrasou, no dia que o Asaas informa (no cartão, o da confirmação).
 * Do dia atrasado não se sabe a hora: vale o fim dele, depois do que o app já contou no mesmo dia (assinou e subiu de plano).
 */
function paidAt(payment: any, now: Date): Date {
  const day = String(payment?.confirmedDate || payment?.clientPaymentDate || payment?.paymentDate || '').slice(0, 10);
  const time = billingTime(`${day}T23:59:00-03:00`);
  return time && day < todayInBrasilia(now) ? new Date(time) : now;
}

/** Anota a cobrança como paga ou devolvida. Devolve null se nada mudou (aviso repetido). */
function noteCharge(payments: Payments, kind: Kind, payment: any, status: Counted['status'], now: Date): Payments | null {
  const known = payments[payment.id];
  if (known?.status === status) return null;
  const due = /^\d{4}-\d{2}-\d{2}/.test(String(payment.dueDate)) ? String(payment.dueDate).slice(0, 10) : todayInBrasilia(now);
  // Contestação ganha: a mesma cobrança volta a valer com o vencimento e a data de antes.
  return { ...payments, [payment.id]: known ? { ...known, status } : { kind, due, at: paidAt(payment, now).toISOString(), status } };
}

/** As cobranças que continuam pagas, na ordem em que foram pagas (o banco não guarda a ordem). */
function paidInOrder(payments: Payments): Counted[] {
  return Object.values(payments).filter((item) => item.status === 'paid')
    .sort((a, b) => a.at.localeCompare(b.at) || a.due.localeCompare(b.due) || b.kind.localeCompare(a.kind));
}

/** Vencimento seguinte: o mesmo dia do mês que vem (31/01 vira 28/02), como nas assinaturas do Asaas. */
function monthAfter(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(date, last))).toISOString().slice(0, 10);
}

/** Próxima cobrança depois desta paga. Cobrança de uma assinatura antiga, já trocada, não muda a data. */
function nextChargeAfter(current: unknown, heldId: unknown, payment: any, payments: Payments): string | null {
  const known = typeof current === 'string' ? current : null;
  if (payments[payment.id].status !== 'paid' || !heldId || (payment.subscription && payment.subscription !== heldId)) return known;
  const next = monthAfter(payments[payment.id].due);
  return known && known > next ? known : next;
}

/** Venceu há mais que a tolerância? Pagar essa cobrança agora faria a do mês seguinte vencer antes da hora. */
const tooLate = (dueDate: unknown, now: Date) => typeof dueDate === 'string' && dueDate !== '' && dueDate.slice(0, 10) < todayInBrasilia(now, -PREMIUM_GRACE_DAYS);

/** Só cobra quando acabar o que já vale: o mês pago, sem os dias de tolerância, ou a cortesia. */
function firstChargeDay(paidUntils: unknown[], courtesyUntils: unknown[], now: Date): string {
  const ends = [...paidUntils.map((until) => billingTime(until) - PREMIUM_GRACE_DAYS * BILLING_DAY_MS), ...courtesyUntils.map(billingTime)];
  return todayInBrasilia(new Date(Math.max(now.getTime(), ...ends)));
}

// ───────────── O que é igual no Premium e nos planos ─────────────

/** Onde ficam a assinatura e as cobranças de uma pessoa. Assinar, cancelar e receber avisos usam os mesmos passos. */
interface BillingBook {
  kinds: Kind[];
  load: () => Promise<{
    held: Held | null; payments: Payments; nextCharge: string | null; firstCharge: (kind: Kind) => string; active: (kind: Kind) => boolean;
    /** Fim do que já foi pago deste tipo, em milissegundos, com a tolerância; extraDays são os dias da subida, que não adiam a cobrança. */
    paidUntil: (kind: Kind) => number; extraDays: number;
  }>;
  /** Guarda (ou tira) a assinatura. Com onlyIf, só mexe se a guardada for aquela: aviso de uma já trocada não apaga a nova. */
  hold: (held: Held | null, nextCharge: string | null, onlyIf?: string) => Promise<boolean>;
  /** Anota a cobrança e refaz o prazo. */
  record: (kind: Kind, payment: any, status: Counted['status']) => Promise<string>;
}

/** Assinaturas deste tipo e desta pessoa que estão ativas no Asaas, inclusive alguma que o app não chegou a guardar. */
async function liveSubscriptions(db: Firestore, uid: string, book: BillingBook, request: AsaasRequest): Promise<LiveSubscription[]> {
  const customer = (await db.collection('billing').doc(uid).get()).data()?.asaasCustomerId;
  if (typeof customer !== 'string' || !customer) return [];
  return (await activeSubscriptions(request, customer)).flatMap((item) => {
    const owner = referenceOwner(item.externalReference);
    return owner?.uid === uid && book.kinds.includes(owner.kind) ? [{ id: item.id, kind: owner.kind, value: item.value, nextDueDate: item.nextDueDate }] : [];
  });
}

/**
 * Encerra as assinaturas que sobraram, menos a que continua. Se o Asaas falhar, o próximo pedido ou o próximo pagamento
 * acha a sobra de novo e tenta outra vez: ninguém fica com duas cobranças.
 */
async function endOthers(request: AsaasRequest, items: Held[], keepId: string | undefined): Promise<void> {
  for (const item of items) {
    if (item.id === keepId) continue;
    try {
      await endSubscription(request, item.id);
    } catch (error) {
      reportServerError('Assinaturas: uma assinatura antiga ainda não foi encerrada no Asaas.', error);
    }
  }
}

/** O que vai para o Asaas em cada tipo de assinatura, no preço de hoje. */
interface Wanted { kind: Kind; value: number; name: string; label: string; reference: string }
function wantedFor(kind: Kind, uid: string): Wanted {
  if (kind === 'premium') return { kind, value: PREMIUM_PRICE, name: 'NutriAli Premium', label: 'Premium', reference: PREMIUM_REFERENCE + uid };
  const plan = NUTRI_PLANS[kind];
  return { kind, value: plan.price, name: `NutriAli ${plan.name}`, label: `plano ${plan.name}`, reference: `${PLAN_REFERENCE}${kind}:${uid}` };
}

/**
 * Cria a assinatura, guarda e encerra as outras. O pedido fica anotado em billing/{uid}.pending antes de ir para o Asaas:
 * se a resposta se perder, o app procura na hora a que foi criada; se nem isso der, o pagamento dela mostra qual vale.
 */
async function replaceSubscription(
  db: Firestore, uid: string, book: BillingBook, wanted: Wanted, customer: string, firstCharge: string,
  items: Held[], heldId: string | null, request: AsaasRequest,
): Promise<string> {
  const billingRef = db.collection('billing').doc(uid);
  await billingRef.set({ pending: { kind: wanted.kind, previous: heldId } }, { merge: true });
  let id: string;
  try {
    id = await createSubscription(request, { customer, value: wanted.value, nextDueDate: firstCharge, description: wanted.name, externalReference: wanted.reference });
  } catch (error) {
    const live = await liveSubscriptions(db, uid, book, request).catch(() => [] as LiveSubscription[]);
    const created = live.find((item) => item.kind === wanted.kind && !items.some((known) => known.id === item.id));
    if (!created) throw error;
    id = created.id;
  }
  await book.hold({ id, kind: wanted.kind }, firstCharge);
  await billingRef.set({ pending: null }, { merge: true });
  await endOthers(request, items, id);
  return id;
}

type StartResult =
  | { ok: true; invoiceUrl: string | null; firstCharge?: string; active?: true }
  | { ok: false; status: number; error: string; needCpf?: true };

/** Resposta de quem acabou de assinar: o link da primeira cobrança, ou só a data, se ela é para daqui a muito tempo e ainda não saiu. */
function subscribed(open: any, firstCharge: string, today: string): StartResult {
  if (open || firstCharge > today) return { ok: true, invoiceUrl: open?.invoiceUrl ?? null, firstCharge };
  return { ok: false, status: 502, error: 'A assinatura foi criada, mas o link de pagamento ainda não saiu. Tente de novo em instantes.' };
}

/**
 * Assina ou troca e devolve o link da primeira cobrança. Antes de criar, confere no Asaas o que já existe: pagamento
 * que o app ainda não contou, cartão em análise e assinatura que ficou sem guardar (resposta perdida). Na troca, a
 * assinatura nova é criada antes de encerrar a antiga: se o Asaas falhar no meio, a pessoa continua com a que tinha.
 */
async function openSubscription(
  db: Firestore, uid: string, book: BillingBook, wanted: Wanted,
  buyer: { name: string; email: string; cpf: string | null }, request: AsaasRequest, now: Date,
): Promise<StartResult> {
  const before = await book.load();
  const { held, payments } = before;
  const live = await liveSubscriptions(db, uid, book, request);
  const items: LiveSubscription[] = held && !live.some((item) => item.id === held.id) ? [...live, held] : live;
  const charges = new Map<string, any[]>();
  for (const item of items) charges.set(item.id, await subscriptionCharges(request, item.id));
  const chargesOf = (id: string) => charges.get(id) || [];
  const nextDue = (item: LiveSubscription) => String(openCharges(chargesOf(item.id))[0]?.dueDate ?? item.nextDueDate ?? '');

  // Já pagou e o aviso do Asaas ainda não chegou: conta agora, também quando o pagamento é do plano que ela vai trocar.
  for (const item of items) {
    for (const payment of chargesOf(item.id)) {
      if (typeof payment?.id !== 'string' || !PAID_STATUSES.has(payment.status) || payments[payment.id]?.status === 'paid') continue;
      await book.record(item.kind, payment, 'paid');
    }
  }
  const state = await book.load();
  const firstCharge = state.firstCharge(wanted.kind);
  const today = todayInBrasilia(now);
  // Só "acabou de pagar" se o prazo cresceu: um pagamento antigo que faltava anotar não quita a cobrança que está aberta.
  const lastDay = (loaded: typeof state) => todayInBrasilia(new Date(loaded.paidUntil(wanted.kind)));
  const justPaid = lastDay(state) > lastDay(before) && state.active(wanted.kind);
  if (!justPaid && items.some((item) => chargesOf(item.id).some((payment) => REVIEW_STATUSES.has(payment?.status)))) {
    return { ok: false, status: 409, error: 'O seu pagamento está em análise no Asaas. Quando ele for aprovado, a sua conta é liberada sozinha: não precisa pagar de novo.' };
  }

  // A assinatura que continua: a guardada, se ainda está ativa no Asaas, ou uma que ficou sem guardar, no preço de hoje e sem
  // cobrar antes da hora. Com a cobrança vencida há mais que a tolerância, começa outra a partir de hoje e a antiga sai.
  const stale = !!held && !justPaid && tooLate(openCharges(chargesOf(held.id))[0]?.dueDate, now);
  const current = held?.kind === wanted.kind && !stale && live.some((item) => item.id === held.id) ? held : null;
  const keep = current || live.find((item) => item.id !== held?.id && item.kind === wanted.kind && item.value === wanted.value && nextDue(item) >= firstCharge);
  if (keep) {
    const [open] = openCharges(chargesOf(keep.id));
    if (!current) await book.hold({ id: keep.id, kind: keep.kind }, nextDue(keep));
    await endOthers(request, items, keep.id);
    if (justPaid) return { ok: true, invoiceUrl: null, active: true };
    if (!current) return subscribed(open, nextDue(keep), today);
    // Com o mês já pago, o link da cobrança do mês seguinte não sai por aqui: a pessoa pagaria duas vezes sem perceber.
    if (open && (firstCharge === today || open.dueDate <= today)) return { ok: true, invoiceUrl: open.invoiceUrl };
    if (firstCharge > today || state.active(wanted.kind)) {
      return { ok: false, status: 409, error: `Você já assina o ${wanted.label}. A próxima cobrança chega por e-mail perto do vencimento.` };
    }
  }
  if (justPaid) return { ok: true, invoiceUrl: null, active: true };

  const customer = await ensureCustomer(db, uid, buyer, request, now);
  if (!customer.ok) return customer;
  const id = await replaceSubscription(db, uid, book, wanted, customer.customer, firstCharge, items, held?.id ?? null, request);
  return subscribed(openCharges(await subscriptionCharges(request, id))[0], firstCharge, today);
}

/** Encerra no Asaas todas as assinaturas deste tipo, a guardada e as que sobraram. Devolve false se não havia nenhuma. */
async function closeSubscriptions(db: Firestore, uid: string, book: BillingBook, request: AsaasRequest): Promise<boolean> {
  const { held } = await book.load();
  const ids = new Set((await liveSubscriptions(db, uid, book, request)).map((item) => item.id));
  if (held) ids.add(held.id);
  for (const id of ids) await endSubscription(request, id);
  return ids.size > 0;
}

/**
 * Depois de um pagamento: guarda a assinatura paga, se o app não tinha guardado nenhuma ou se é a da troca cuja resposta
 * se perdeu, e encerra as que sobraram. Quem pagou uma cobrança muito atrasada ganhou um mês a partir de hoje: se a
 * próxima vence antes do fim dele, a assinatura recomeça nessa data. Nunca lança erro: o pagamento já foi contado.
 */
async function tidySubscriptions(db: Firestore, uid: string, book: BillingBook, paidSubscription: unknown, request: AsaasRequest, now: Date): Promise<void> {
  try {
    await withBillingLock(db, uid, now, async () => {
      const live = await liveSubscriptions(db, uid, book, request);
      const billing = (await db.collection('billing').doc(uid).get()).data() || {};
      const { held } = await book.load();
      const paid = live.find((item) => item.id === paidSubscription && item.id !== held?.id);
      const lostChange = !!paid && billing.pending?.kind === paid.kind && billing.pending.previous === held?.id;
      const found = paid && (!held || lostChange) ? paid : undefined;
      if (found) {
        await book.hold({ id: found.id, kind: found.kind }, openCharges(await subscriptionCharges(request, found.id))[0]?.dueDate ?? null);
        await db.collection('billing').doc(uid).set({ pending: null }, { merge: true });
      }
      const kept: Held | null = found ?? held;
      await endOthers(request, live, kept?.id);
      if (!kept) return { ok: true as const };

      const state = await book.load();
      const monthEnd = todayInBrasilia(new Date(state.paidUntil(kept.kind)), -PREMIUM_GRACE_DAYS - state.extraDays);
      const next = state.nextCharge ?? monthEnd;
      const nextWithGrace = todayInBrasilia(new Date(`${next}T12:00:00-03:00`), PREMIUM_GRACE_DAYS);
      if (billing.asaasCustomerId && state.active(kept.kind) && nextWithGrace < monthEnd) {
        await replaceSubscription(db, uid, book, wantedFor(kept.kind, uid), billing.asaasCustomerId, monthEnd, [kept], kept.id, request);
      }
      return { ok: true as const };
    });
  } catch (error) {
    reportServerError('Assinaturas: falha ao conferir as assinaturas depois de um pagamento.', error);
  }
}

// ───────────── Premium do paciente ─────────────
// billing/{uid} guarda o cliente do Asaas, a assinatura e as cobranças contadas; o que as telas leem fica em patients/{uid}.premium.

function premiumBook(db: Firestore, uid: string, now: Date): BillingBook {
  const billingRef = db.collection('billing').doc(uid);
  const patientRef = db.collection('patients').doc(uid);
  const updatedAt = now.toISOString();
  return {
    kinds: ['premium'],
    load: async () => {
      const billing = (await billingRef.get()).data();
      const premium = (await patientRef.get()).data()?.premium;
      const id = billing?.premiumSubscriptionId;
      return {
        held: typeof id === 'string' && id ? { id, kind: 'premium' } : null,
        payments: billing?.premiumPayments || {},
        nextCharge: premium?.nextCharge ?? null,
        paidUntil: () => billingTime(premium?.paidUntil),
        extraDays: 0,
        firstCharge: () => firstChargeDay([premium?.paidUntil], [premium?.courtesyUntil], now),
        active: () => isPremiumActive(premium, now.getTime()),
      };
    },
    hold: (held, nextCharge, onlyIf) => db.runTransaction(async (tx) => {
      const billing = await tx.get(billingRef);
      const patient = await tx.get(patientRef);
      if (onlyIf && billing.data()?.premiumSubscriptionId !== onlyIf) return false;
      tx.set(billingRef, { premiumSubscriptionId: held?.id ?? null, updatedAt }, { merge: true });
      if (patient.exists) tx.update(patientRef, { 'premium.subscriptionActive': !!held, 'premium.nextCharge': nextCharge, 'premium.updatedAt': updatedAt });
      return true;
    }),
    record: (kind, payment, status) => db.runTransaction(async (tx) => {
      const billing = (await tx.get(billingRef)).data() || {};
      const patient = await tx.get(patientRef);
      if (!patient.exists) return 'ignorado';
      const premium = patient.data()?.premium || {};
      const payments = noteCharge(billing.premiumPayments || {}, kind, payment, status, now);
      if (!payments) return 'repetido';
      // Prazo pago antes de o app anotar cada cobrança: continua valendo, a não ser que uma daquelas cobranças seja devolvida.
      const before: string | null = (billing.premiumPayments ? billing.premiumBase : premium.paidUntil) ?? null;
      const premiumBase = status === 'reversed' && !billing.premiumPayments?.[payment.id] ? null : before;
      const paidUntil = paidInOrder(payments).reduce<string | null>((until, { due, at }) => extendPaidUntil(until, due, new Date(at)), premiumBase);
      tx.set(billingRef, { premiumPayments: payments, premiumBase, updatedAt }, { merge: true });
      tx.update(patientRef, {
        'premium.paidUntil': paidUntil, 'premium.updatedAt': updatedAt,
        'premium.nextCharge': nextChargeAfter(premium.nextCharge, billing.premiumSubscriptionId, payment, payments),
      });
      return status === 'paid' ? 'premium liberado' : 'premium retirado';
    }),
  };
}

/**
 * Assinatura do Premium: cria o cliente no Asaas (com o CPF, que não fica guardado no NutriAli) e a assinatura mensal, e
 * devolve o link da primeira cobrança. Quem já tem cobrança em aberto recebe esse link; quem ainda tem mês pago só paga
 * no fim dele. O Premium só liga quando o Asaas confirma o pagamento.
 */
export async function startPremium(
  db: Firestore, uid: string, buyer: { email: string; cpf: string | null }, request: AsaasRequest = asaasRequest, now = new Date(),
): Promise<StartResult> {
  const patient = await db.collection('patients').doc(uid).get();
  if (!patient.exists) return { ok: false, status: 404, error: 'Conclua o seu cadastro antes de assinar o Premium.' };
  const name = String(patient.data()?.name || '').trim() || buyer.email;
  return withBillingLock(db, uid, now, () => openSubscription(db, uid, premiumBook(db, uid, now), wantedFor('premium', uid), { ...buyer, name }, request, now));
}

/** Cancela a assinatura no Asaas (e alguma que tenha sobrado). O Premium continua até o fim do mês já pago. */
export async function cancelPremium(db: Firestore, uid: string, request: AsaasRequest = asaasRequest, now = new Date()) {
  const book = premiumBook(db, uid, now);
  return withBillingLock(db, uid, now, async () => {
    if (!(await closeSubscriptions(db, uid, book, request))) return { ok: false as const, status: 404, error: 'Você não tem assinatura do Premium para cancelar.' };
    await book.hold(null, null);
    return { ok: true as const };
  });
}

// ───────────── Planos da nutricionista ─────────────
// nutritionistPlans/{uid} guarda o prazo de cada plano, a assinatura e as cobranças contadas. O cliente no Asaas é o de billing/{uid}.

/** O que fica em nutritionistPlans/{uid} além do PlanState. */
export interface StoredPlan extends PlanState {
  payments?: Payments;
  /** Dias extras da subida do Profissional para o Avançado: ficam no fim da assinatura e não adiam a cobrança. */
  creditDays?: number;
  /** Vencimento da próxima cobrança (AAAA-MM-DD), que não é o fim do prazo. */
  nextCharge?: string | null;
}

/**
 * Se ela assinar este plano agora: quando vence a primeira cobrança e quantos dias do Profissional viram crédito.
 * Só cobra quando acabar o que já vale neste plano ou em um maior (o mês pago, sem a tolerância, ou a cortesia).
 * Do Profissional para o Avançado, a cobrança é hoje. Quando não é hoje, não promete crédito: até lá o Profissional corre.
 */
export function planOffer(state: PlanState, tier: PaidTier, now = new Date()): { firstCharge: string; creditDays: number } {
  const covering: PaidTier[] = tier === 'pro' ? ['pro', 'advanced'] : ['advanced'];
  const courtesy = state.courtesy && covering.includes(state.courtesy.tier) ? state.courtesy.until : null;
  const firstCharge = firstChargeDay(covering.map((item) => state.paid?.[item]), [courtesy], now);
  const credit = tier === 'advanced' && firstCharge === todayInBrasilia(now);
  return { firstCharge, creditDays: credit ? upgradeCreditDays(state.paid?.pro, now.getTime()) : 0 };
}

/**
 * Prazo de cada plano, refeito a partir das cobranças que continuam pagas. Cada uma vale um mês naquele plano. Quem subiu
 * do Profissional ganha os dias que faltavam dele, convertidos em dias do Avançado; eles ficam no fim do prazo e
 * continuam lá nas mensalidades seguintes.
 */
function planFromPayments(payments: Payments): { paid: Record<PaidTier, string | null>; creditDays: number } {
  const paid: Record<PaidTier, string | null> = { pro: null, advanced: null };
  let creditDays = 0;
  for (const { kind, due, at } of paidInOrder(payments)) {
    const when = new Date(at);
    if (kind !== 'advanced') {
      paid.pro = extendPaidUntil(paid.pro, due, when);
      continue;
    }
    // Crédito de uma subida anterior que ainda sobra depois deste vencimento: continua no fim do prazo.
    const spare = billingTime(paid.advanced) > when.getTime()
      ? Math.floor((billingTime(paid.advanced) - billingTime(`${due}T12:00:00-03:00`)) / BILLING_DAY_MS) - PREMIUM_GRACE_DAYS : 0;
    const kept = Math.max(0, Math.min(spare, creditDays));
    const added = upgradeCreditDays(paid.pro, when.getTime());
    creditDays = kept + added;
    // O crédito guardado soma a partir do vencimento (pagar atrasado não o dá duas vezes); o novo, a partir do pagamento.
    paid.advanced = new Date(Math.max(
      billingTime(extendPaidUntil(paid.advanced, due, when)),
      billingTime(extendPaidUntil(null, due, new Date(0))) + creditDays * BILLING_DAY_MS,
      billingTime(extendPaidUntil(null, due, when)) + added * BILLING_DAY_MS,
    )).toISOString();
    // O Profissional virou crédito: acaba aqui.
    if (billingTime(paid.pro) > when.getTime()) paid.pro = at;
  }
  return { paid, creditDays };
}

function planBook(db: Firestore, uid: string, now: Date): BillingBook {
  const ref = db.collection(PLANS_COLLECTION).doc(uid);
  const updatedAt = now.toISOString();
  return {
    kinds: ['pro', 'advanced'],
    load: async () => {
      const state: StoredPlan = await loadPlanState(db, uid);
      return {
        held: state.subscription?.id ? { id: state.subscription.id, kind: state.subscription.tier } : null,
        payments: state.payments || {},
        nextCharge: state.nextCharge ?? null,
        paidUntil: (kind) => billingTime(state.paid?.[kind as PaidTier]),
        extraDays: state.subscription?.tier === 'advanced' ? state.creditDays ?? 0 : 0,
        firstCharge: (kind) => planOffer(state, kind as PaidTier, now).firstCharge,
        active: (kind) => tierUntil(state, kind as PaidTier) > now.getTime(),
      };
    },
    hold: (held, nextCharge, onlyIf) => db.runTransaction(async (tx) => {
      const state = (await tx.get(ref)).data() as StoredPlan | undefined;
      if (onlyIf && state?.subscription?.id !== onlyIf) return false;
      tx.set(ref, { subscription: held ? { id: held.id, tier: held.kind } : null, nextCharge, updatedAt }, { merge: true });
      return true;
    }),
    record: (kind, payment, status) => db.runTransaction(async (tx) => {
      const state = ((await tx.get(ref)).data() || {}) as StoredPlan;
      const payments = noteCharge(state.payments || {}, kind, payment, status, now);
      if (!payments) return 'repetido';
      const nextCharge = nextChargeAfter(state.nextCharge, state.subscription?.id, payment, payments);
      tx.set(ref, { ...planFromPayments(payments), payments, nextCharge, updatedAt }, { merge: true });
      return status === 'paid' ? 'plano liberado' : 'plano retirado';
    }),
  };
}

/**
 * Assina ou troca o plano da nutricionista e devolve o link da primeira cobrança. O plano só muda quando o Asaas confirma
 * o pagamento. invoiceUrl volta null quando a cobrança é para daqui a muito tempo (ainda sem link) ou quando ela já pagou (active).
 */
export async function startNutriPlan(
  db: Firestore, uid: string, tier: PaidTier, buyer: { name: string; email: string; document?: unknown },
  request: AsaasRequest = asaasRequest, now = new Date(),
): Promise<StartResult> {
  const payer = { name: buyer.name || buyer.email, email: buyer.email, cpf: validCpf(buyer.document) || validCnpj(buyer.document) };
  const result: StartResult = await withBillingLock(db, uid, now, () => openSubscription(db, uid, planBook(db, uid, now), wantedFor(tier, uid), payer, request, now));
  return !result.ok && result.needCpf ? { ...result, error: 'Informe um CPF ou CNPJ válido: o Asaas pede o documento de quem paga.' } : result;
}

/** Cancela a assinatura do plano no Asaas (e alguma que tenha sobrado). O plano vale até o fim do prazo pago. */
export async function cancelNutriPlan(db: Firestore, uid: string, request: AsaasRequest = asaasRequest, now = new Date()) {
  const book = planBook(db, uid, now);
  return withBillingLock(db, uid, now, async () => {
    if (!(await closeSubscriptions(db, uid, book, request))) return { ok: false as const, status: 404, error: 'Você não tem assinatura de plano para cancelar.' };
    await book.hold(null, null);
    return { ok: true as const };
  });
}

/**
 * Acesso da nutricionista suspenso: encerra a assinatura do plano, para ela não pagar pelo que não pode usar. A suspensão
 * já valeu e não depende do Asaas: se ele falhar, avisa por reportServerError e devolve o recado para a tela do responsável.
 */
export async function endPlanOnSuspension(db: Firestore, uid: string, request: AsaasRequest = asaasRequest, now = new Date()): Promise<string | null> {
  try {
    // Sem cliente no Asaas, nunca houve assinatura.
    if (!(await db.collection('billing').doc(uid).get()).data()?.asaasCustomerId) return null;
    const result = await cancelNutriPlan(db, uid, request, now);
    if (result.ok || result.status === 404) return null;
    throw new AsaasError(result.error, result.status);
  } catch (error) {
    reportServerError('Suspensão: a assinatura do plano da nutricionista não foi encerrada no Asaas.', error);
    return 'A assinatura do plano dela não foi encerrada no Asaas e continua gerando cobrança. Encerre no painel do Asaas.';
  }
}

// ───────────── Exclusão da conta ─────────────

/**
 * Exclusão da conta: encerra no Asaas todas as assinaturas do NutriAli desta pessoa (Premium e plano) e apaga
 * billing/{uid} e nutritionistPlans/{uid}. Se o Asaas falhar, lança erro sem apagar nada: sem login, ela não teria
 * como cancelar depois. Quem não é cliente no Asaas passa direto, sem nenhuma chamada a ele.
 */
export async function endBilling(db: Firestore, uid: string, request: AsaasRequest = asaasRequest, now = new Date()): Promise<void> {
  const premium = premiumBook(db, uid, now);
  const result = await withBillingLock(db, uid, now, async () => {
    await closeSubscriptions(db, uid, premium, request);
    await closeSubscriptions(db, uid, planBook(db, uid, now), request);
    await premium.hold(null, null);
    await db.collection(PLANS_COLLECTION).doc(uid).delete();
    await db.collection('billing').doc(uid).delete();
    return { ok: true as const };
  });
  if (!result.ok) throw new AsaasError(result.error, result.status);
}

// ───────────── Avisos do Asaas (webhook) ─────────────

/** O webhook só é aceito com o token combinado no painel do Asaas (cabeçalho asaas-access-token). */
export function webhookAuthorized(provided: string | null, expected = process.env.ASAAS_WEBHOOK_TOKEN): boolean {
  if (!expected || expected.length < 16 || !provided || provided.length > 4096) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** De quem é a cobrança ou a assinatura: pela referência ou, se o Asaas não a mandar, pela assinatura guardada. */
async function billingOwner(db: Firestore, reference: unknown, subscriptionId: unknown): Promise<{ kind: Kind; uid: string } | null> {
  const owner = referenceOwner(reference);
  if (owner) return owner;
  if (typeof subscriptionId !== 'string' || !subscriptionId) return null;
  const [plan] = (await db.collection(PLANS_COLLECTION).where('subscription.id', '==', subscriptionId).get()).docs;
  if (plan) return { kind: plan.data().subscription.tier, uid: plan.id };
  const [billing] = (await db.collection('billing').where('premiumSubscriptionId', '==', subscriptionId).get()).docs;
  return billing ? { kind: 'premium', uid: billing.id } : null;
}

/** Código da consulta paga ("consulta:<código>"), ou ''. */
function consultationId(payment: any): string {
  const reference = typeof payment?.externalReference === 'string' ? payment.externalReference : '';
  return reference.startsWith(CONSULTATION_REFERENCE) ? reference.slice(CONSULTATION_REFERENCE.length) : '';
}

// Cobrança apagada (PAYMENT_DELETED) não entra: ao cancelar, o Asaas apaga as cobranças futuras, e o mês já pago continua valendo.
const REVERSED = new Set(['PAYMENT_REFUNDED', 'PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE']);

/**
 * Trata um aviso do Asaas. Cada aviso é tratado uma vez só (o Asaas pode repetir). O pagamento é conferido de
 * novo na API do Asaas antes de liberar o Premium ou o plano e dar a consulta como paga: o corpo do aviso sozinho não basta.
 */
export async function handleAsaasEvent(db: Firestore, event: any, request: AsaasRequest = asaasRequest, now = new Date()): Promise<string> {
  const id = typeof event?.id === 'string' ? event.id.slice(0, 200) : '';
  const type = typeof event?.event === 'string' ? event.event : '';
  if (!id || !type) return 'ignorado';
  const marker = db.collection('asaasEvents').doc(id.replace(/\//g, '_'));
  if ((await marker.get()).exists) return 'repetido';
  const bookOf = (owner: { kind: Kind; uid: string }) => (owner.kind === 'premium' ? premiumBook(db, owner.uid, now) : planBook(db, owner.uid, now));

  let result = 'ignorado';
  const paymentId = typeof event.payment?.id === 'string' ? event.payment.id : '';
  const paid = type === 'PAYMENT_CONFIRMED' || type === 'PAYMENT_RECEIVED';
  if ((paid || REVERSED.has(type)) && paymentId) {
    const payment = paid ? await request(`/payments/${encodeURIComponent(paymentId)}`) : event.payment;
    // O aviso diz que foi paga, mas o Asaas não confirma (já estornada, por exemplo): nada muda.
    const valid = !paid || PAID_STATUSES.has(payment?.status);
    const consultation = valid ? consultationId(payment) : '';
    const owner = valid && !consultation ? await billingOwner(db, payment.externalReference, payment.subscription) : null;
    if (consultation) {
      if (await settleConsultationPayment(db, consultation, payment, paid ? 'paid' : 'refunded', now)) result = paid ? 'consulta paga' : 'consulta estornada';
    } else if (owner) {
      const book = bookOf(owner);
      result = await book.record(owner.kind, { ...payment, id: paymentId }, paid ? 'paid' : 'reversed');
      if (paid && result !== 'ignorado') await tidySubscriptions(db, owner.uid, book, payment.subscription, request, now);
    }
  } else if (type === 'SUBSCRIPTION_DELETED' || type === 'SUBSCRIPTION_INACTIVATED') {
    // Assinatura encerrada no Asaas: sai da conta, sem mexer no prazo pago.
    const subscriptionId = String(event.subscription?.id || '');
    const owner = subscriptionId ? await billingOwner(db, event.subscription.externalReference, subscriptionId) : null;
    if (owner && await bookOf(owner).hold(null, null, subscriptionId)) result = 'assinatura encerrada';
  }
  await marker.set({ event: type, result, at: now.toISOString() });
  return result;
}
