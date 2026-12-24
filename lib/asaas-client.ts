// Ligação com a API do Asaas, usada pelo Premium e pelos planos (lib/asaas.ts) e pelas consultas pagas (lib/consultation-payments.ts).
// A chave fica só no servidor (ASAAS_API_KEY). Sem ASAAS_ENV=production, tudo roda no ambiente de teste do Asaas.
import { randomBytes } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';

export type AsaasRequest = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;

export class AsaasError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const ASAAS_URLS = { sandbox: 'https://api-sandbox.asaas.com/v3', production: 'https://api.asaas.com/v3' };

export function asaasConfigured(): boolean {
  return !!process.env.ASAAS_API_KEY;
}

/**
 * As assinaturas abrem para todo mundo só com o Asaas de verdade (ASAAS_ENV=production). No ambiente de teste a fatura não
 * vale nada: só assina quem testa, os e-mails de ADMIN_EMAILS e, se houver, de ASAAS_TESTERS (separados por vírgula).
 */
export function subscriptionsOpen(email: string): boolean {
  if (!asaasConfigured()) return false;
  if (process.env.ASAAS_ENV === 'production') return true;
  const testers = `${process.env.ADMIN_EMAILS || ''},${process.env.ASAAS_TESTERS || ''}`.toLowerCase().split(/[,;\s]+/).filter(Boolean);
  return testers.includes(email.trim().toLowerCase());
}

/** Recado enquanto as assinaturas não abrem. */
export const SUBSCRIPTIONS_SOON = 'As assinaturas abrem em breve. Por enquanto, dá para usar o que é grátis.';

/** Chamada à API do Asaas. Erro do Asaas vira AsaasError com a descrição que ele devolveu. */
export const asaasRequest: AsaasRequest = async (path, init = {}) => {
  const key = process.env.ASAAS_API_KEY;
  if (!key) throw new AsaasError('O pagamento pelo app ainda está sendo configurado.', 503);
  const base = process.env.ASAAS_ENV === 'production' ? ASAAS_URLS.production : ASAAS_URLS.sandbox;
  const res = await fetch(base + path, {
    method: init.method || 'GET',
    // O Asaas exige User-Agent nas contas criadas a partir de junho de 2024.
    headers: { access_token: key, 'content-type': 'application/json', 'user-agent': 'NutriAli' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const description = data?.errors?.[0]?.description;
    throw new AsaasError(typeof description === 'string' ? description : `O Asaas respondeu ${res.status}.`, res.status);
  }
  return data;
};

/** Data em Brasília, no formato do Asaas (AAAA-MM-DD), hoje ou daqui a alguns dias. */
export function todayInBrasilia(now = new Date(), plusDays = 0): string {
  const date = new Date(now.getTime() + plusDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

type CustomerResult = { ok: true; customer: string } | { ok: false; status: number; error: string; needCpf: true };

/**
 * Cliente do paciente no Asaas: o mesmo para o Premium e para as consultas. Na primeira cobrança precisa do CPF,
 * que vai só para o Asaas; o NutriAli guarda apenas o código do cliente (billing/{uid}).
 */
export async function ensureCustomer(
  db: Firestore, uid: string, buyer: { name: string; email: string; cpf: string | null }, request: AsaasRequest, now: Date,
): Promise<CustomerResult> {
  const billingRef = db.collection('billing').doc(uid);
  const existing = (await billingRef.get()).data()?.asaasCustomerId;
  if (typeof existing === 'string' && existing) return { ok: true, customer: existing };
  if (!buyer.cpf) return { ok: false, status: 422, error: 'Informe um CPF válido: o Asaas pede o CPF de quem paga.', needCpf: true };
  const created = await request('/customers', {
    method: 'POST',
    body: { name: buyer.name.slice(0, 100), email: buyer.email, cpfCnpj: buyer.cpf, externalReference: uid },
  });
  if (typeof created?.id !== 'string') throw new AsaasError('O Asaas não devolveu o cliente.', 502);
  await billingRef.set({ asaasCustomerId: created.id, updatedAt: now.toISOString() }, { merge: true });
  return { ok: true, customer: created.id };
}

// ───────────── Assinaturas e cobranças ─────────────

/** Cobrança paga. No cartão, CONFIRMED vem na hora e RECEIVED cerca de um mês depois: é o mesmo pagamento. */
export const PAID_STATUSES = new Set(['CONFIRMED', 'RECEIVED', 'RECEIVED_IN_CASH']);
/** A pessoa já pagou, mas falta uma resposta: cartão em análise de risco ou só autorizado, ou contestação ganha esperando o repasse. */
export const REVIEW_STATUSES = new Set(['AWAITING_RISK_ANALYSIS', 'AUTHORIZED', 'AWAITING_CHARGEBACK_REVERSAL']);

/** Assinaturas ativas do cliente. A resposta de uma criação pode se perder: quem sabe o que está valendo é o Asaas. */
export async function activeSubscriptions(request: AsaasRequest, customer: string): Promise<any[]> {
  const list = await request(`/subscriptions?customer=${encodeURIComponent(customer)}&limit=100`);
  const items: any[] = Array.isArray(list?.data) ? list.data : [];
  return items.filter((item) => typeof item?.id === 'string' && !item.deleted && (item.status ?? 'ACTIVE') === 'ACTIVE');
}

/** Cobranças de uma assinatura. Assinatura que não existe mais no Asaas não tem cobrança: a pessoa assina de novo. */
export async function subscriptionCharges(request: AsaasRequest, subscriptionId: string): Promise<any[]> {
  try {
    const list = await request(`/subscriptions/${encodeURIComponent(subscriptionId)}/payments`);
    return Array.isArray(list?.data) ? list.data : [];
  } catch (error) {
    if (error instanceof AsaasError && error.status === 404) return [];
    throw error;
  }
}

/**
 * Cobranças em aberto que a pessoa pode pagar (Pix, cartão ou boleto), a que vence primeiro na frente.
 * O Asaas já gera a cobrança do mês seguinte e lista a mais nova primeiro: por isso a ordem.
 */
export function openCharges(charges: any[]): any[] {
  return charges
    .filter((payment) => (payment?.status === 'PENDING' || payment?.status === 'OVERDUE') && typeof payment?.invoiceUrl === 'string')
    .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
}

/** Cria uma assinatura mensal no Asaas e devolve o código dela. A pessoa escolhe Pix, cartão ou boleto ao pagar. */
export async function createSubscription(
  request: AsaasRequest, data: { customer: string; value: number; nextDueDate: string; description: string; externalReference: string },
): Promise<string> {
  const subscription = await request('/subscriptions', { method: 'POST', body: { ...data, billingType: 'UNDEFINED', cycle: 'MONTHLY' } });
  if (typeof subscription?.id !== 'string') throw new AsaasError('O Asaas não devolveu a assinatura.', 502);
  return subscription.id;
}

/** Encerra uma assinatura no Asaas. A que já não existe lá conta como encerrada. */
export async function endSubscription(request: AsaasRequest, id: string): Promise<void> {
  try {
    await request(`/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof AsaasError && error.status === 404)) throw error;
  }
}

/** Prazo da trava: cabe um pedido com o Asaas lento e é curto para um pedido que caiu no meio não prender a pessoa. */
const BILLING_LOCK_MS = 2 * 60_000;

/**
 * Um pedido de assinatura por pessoa de cada vez (duas abas, dois cliques). A trava fica em billing/{uid} e sai no fim;
 * se o servidor cair no meio, ela vence sozinha.
 */
export async function withBillingLock<T>(
  db: Firestore, uid: string, now: Date, work: () => Promise<T>,
): Promise<T | { ok: false; status: number; error: string }> {
  const ref = db.collection('billing').doc(uid);
  const token = randomBytes(12).toString('hex');
  const locked = await db.runTransaction(async (tx) => {
    if (Date.parse(String((await tx.get(ref)).data()?.lock?.until)) > now.getTime()) return false;
    tx.set(ref, { lock: { token, until: new Date(now.getTime() + BILLING_LOCK_MS).toISOString() } }, { merge: true });
    return true;
  });
  if (!locked) return { ok: false, status: 409, error: 'Já existe um pedido seu em andamento. Aguarde alguns segundos e tente de novo.' };
  try {
    return await work();
  } finally {
    // Se não der para soltar agora, a trava vence sozinha: o resultado do pedido não se perde por causa disso.
    await db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).data()?.lock?.token === token) tx.set(ref, { lock: null }, { merge: true });
    }).catch(() => {});
  }
}
