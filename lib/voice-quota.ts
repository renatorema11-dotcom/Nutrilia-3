// Cota de voz da Ali. Somente no servidor. A voz é o maior custo do NutriAli, então cada minuto sai de uma cota:
// a do paciente Premium (só dele) ou a do plano da nutricionista (dela e dos pacientes dela).
// voiceUsage é fechada ao navegador e guarda dois tipos de documento, sem nome nem conteúdo de conversa:
//  - a cota ("premium" ou "nutritionist"), com os segundos usados no mês e as conversas abertas agora;
//  - a conversa aberta ("session"), que diz de quem ela é e some quando a conversa termina.
// O tempo é o do relógio do servidor. Cada conversa segura só um pedaço da cota por vez e renova a cada aviso da tela:
// assim duas pessoas falam ao mesmo tempo e, somadas, nunca passam do que existe.
import { randomBytes } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { localDateKey } from './agenda';
import { loadTier } from './nutritionist-plan';
import { NUTRI_PLANS, PREMIUM_VOICE_MINUTES, type NutriTier } from './plans';
import { isPremiumActive } from './premium';

export const VOICE_COLLECTION = 'voiceUsage';
/** Uma conversa dura no máximo isto (o login de quem fala vale por uma hora). */
const VOICE_MAX_SECONDS = 50 * 60;
/** Saldo menor que isto não dá uma conversa: conta como cota esgotada. */
const VOICE_MIN_SECONDS = 30;
/** Quatro avisos perdidos (a tela avisa a cada 30 segundos): a conversa parou. É também o pedaço que ela segura. */
const VOICE_SILENCE_SECONDS = 120;
/** Conversa que parou de avisar: conta até o último aviso mais isto, com um mínimo. */
const VOICE_SILENCE_EXTRA_SECONDS = 30;
const VOICE_SILENCE_MIN_SECONDS = 60;
/** Até aqui, a conversa que não conectou é devolvida sem contar nada. */
const VOICE_REFUND_SECONDS = 60;

export interface VoiceWho { role: 'patient' | 'nutritionist'; uid: string }
export interface VoiceStatus { limitSeconds: number; usedSeconds: number; remainingSeconds: number; period: 'month' | 'once' }
export type VoiceSource = 'premium' | 'nutritionist' | 'none';
/** O que a tela da Ali mostra antes da conversa. message vem preenchida quando não há voz disponível. */
export interface VoiceSummary { remainingSeconds: number; period: 'month' | 'once'; source: VoiceSource; message: string }

export type VoiceOpening = { ok: true; sessionId: string; maxSeconds: number } | { ok: false; message: string };
export type VoiceNoticeAction = 'ping' | 'end' | 'failed';
export type VoiceNoticeResult = { ok: true; ended: boolean; remainingSeconds: number } | { ok: false };

interface VoicePool { id: string; source: 'premium' | 'nutritionist'; owner: string; period: string; limitSeconds: number; tier: NutriTier | null }
interface OpenVoice { startedAt: number; lastAt: number; heldSeconds: number }

// ───────────── De quem é a cota ─────────────

function planPool(uid: string, tier: NutriTier, month: string): VoicePool {
  // No grátis é uma amostra única, para sempre; nos planos pagos, recomeça a cada mês. Trocar de plano no meio do mês
  // muda só o limite: o que já foi usado no mês continua contando.
  const period = tier === 'free' ? 'once' : month;
  return { id: `nutri-${uid}-${period}`, source: 'nutritionist', owner: uid, period, limitSeconds: NUTRI_PLANS[tier].voiceMinutes * 60, tier };
}

/** Cotas que a pessoa pode usar, na ordem de uso. O mês é o do calendário de Brasília. */
async function voicePools(db: Firestore, who: VoiceWho, now: number): Promise<VoicePool[]> {
  const month = localDateKey(new Date(now), 'America/Sao_Paulo').slice(0, 7);
  if (who.role === 'nutritionist') return [planPool(who.uid, await loadTier(db, who.uid, now), month)];
  const patient = (await db.collection('patients').doc(who.uid).get()).data() || {};
  const pools: VoicePool[] = [];
  if (isPremiumActive(patient.premium, now)) {
    pools.push({ id: `premium-${who.uid}-${month}`, source: 'premium', owner: who.uid, period: month, limitSeconds: PREMIUM_VOICE_MINUTES * 60, tier: null });
  }
  const nutritionistId = typeof patient.nutritionistId === 'string' ? patient.nutritionistId : '';
  if (nutritionistId) pools.push(planPool(nutritionistId, await loadTier(db, nutritionistId, now), month));
  return pools;
}

// ───────────── Contas ─────────────

const elapsedSeconds = (from: number, to: number) => Math.max(0, Math.ceil((to - from) / 1000));

/** O que já foi usado e o que está aberto agora. Conversa que parou de avisar entra na conta e sai das abertas. */
function settleVoice(data: Record<string, any> | undefined, now: number) {
  let used = typeof data?.usedSeconds === 'number' ? data.usedSeconds : 0;
  const open: Record<string, OpenVoice> = {};
  const dropped: string[] = [];
  for (const [id, talk] of Object.entries((data?.open || {}) as Record<string, OpenVoice>)) {
    if (now - talk.lastAt <= VOICE_SILENCE_SECONDS * 1000) {
      open[id] = talk;
      continue;
    }
    const spoken = elapsedSeconds(talk.startedAt, talk.lastAt) + VOICE_SILENCE_EXTRA_SECONDS;
    used += Math.min(talk.heldSeconds, Math.max(VOICE_SILENCE_MIN_SECONDS, spoken));
    dropped.push(id);
  }
  return { used, open, dropped };
}

const heldBy = (open: Record<string, OpenVoice>) => Object.values(open).reduce((sum, talk) => sum + talk.heldSeconds, 0);

async function poolStatus(db: Firestore, pool: VoicePool, now: number): Promise<VoiceStatus> {
  const { used, open } = settleVoice((await db.collection(VOICE_COLLECTION).doc(pool.id).get()).data(), now);
  const talking = Object.values(open).reduce((sum, talk) => sum + Math.min(talk.heldSeconds, elapsedSeconds(talk.startedAt, now)), 0);
  const left = pool.limitSeconds - used - talking;
  return {
    limitSeconds: pool.limitSeconds, usedSeconds: used + talking, remainingSeconds: left >= VOICE_MIN_SECONDS ? left : 0,
    period: pool.period === 'once' ? 'once' : 'month',
  };
}

/** A cota que vale agora: a primeira com saldo; sem nenhuma, a primeira da lista (a da própria pessoa). */
async function currentPool(db: Firestore, who: VoiceWho, now: number) {
  const pools = await voicePools(db, who, now);
  const rows = await Promise.all(pools.map(async (pool) => ({ pool, status: await poolStatus(db, pool, now) })));
  return { pools, row: rows.find(({ status }) => status.remainingSeconds > 0) || rows[0] || null };
}

export async function voiceStatusFor(db: Firestore, who: VoiceWho, now = Date.now()): Promise<VoiceStatus> {
  return (await currentPool(db, who, now)).row?.status || { limitSeconds: 0, usedSeconds: 0, remainingSeconds: 0, period: 'month' };
}

export async function voiceSummaryFor(db: Firestore, who: VoiceWho, now = Date.now()): Promise<VoiceSummary> {
  const { pools, row } = await currentPool(db, who, now);
  const remainingSeconds = row?.status.remainingSeconds || 0;
  return {
    remainingSeconds, period: row?.status.period || 'month', source: row?.pool.source || 'none',
    message: remainingSeconds ? '' : voiceOverMessage(who, pools),
  };
}

// ───────────── Avisos de cota esgotada ─────────────

const byTextNote = (who: VoiceWho) => (who.role === 'nutritionist' ? 'Por escrito, ela continua aqui com você.' : 'Por escrito, a conversa continua no chat.');

function voiceOverMessage(who: VoiceWho, pools: VoicePool[]): string {
  const byText = byTextNote(who);
  if (who.role === 'nutritionist') {
    const { tier, limitSeconds } = pools[0];
    const minutes = limitSeconds / 60;
    if (tier === 'free') return `Os ${minutes} minutos de voz para experimentar a Ali já foram usados. Para falar com ela todo mês, escolha um plano em "Meu plano". ${byText}`;
    const more = tier === 'pro' ? ' Para ter mais agora, mude de plano em "Meu plano".' : '';
    return `Os ${minutes} minutos de voz deste mês já foram usados e voltam no dia 1º.${more} ${byText}`;
  }
  if (!pools.length) return `Para falar com a Ali por voz, escolha a sua nutricionista ou assine o NutriAli Premium. ${byText}`;
  if (pools[0].source === 'premium') return `Os seus ${PREMIUM_VOICE_MINUTES} minutos de voz deste mês já foram usados e voltam no dia 1º. ${byText}`;
  return `Os minutos de voz da Ali já foram usados por enquanto. Com o NutriAli Premium, você tem ${PREMIUM_VOICE_MINUTES} minutos por mês só seus. ${byText}`;
}

// ───────────── Conversa ─────────────

/**
 * Reserva a cota e abre a conversa. maxSeconds é o tempo que ela pode durar; se outra pessoa usar a mesma cota enquanto
 * isso, ele encolhe nos avisos seguintes. Uma conversa sai de uma cota só: quando a do Premium acaba, a próxima
 * conversa usa a da nutricionista.
 */
export async function openVoiceSession(db: Firestore, who: VoiceWho, now = Date.now()): Promise<VoiceOpening> {
  const pools = await voicePools(db, who, now);
  let busy = false;
  for (const pool of pools) {
    const ref = db.collection(VOICE_COLLECTION).doc(pool.id);
    const opened = await db.runTransaction(async (tx) => {
      const { used, open, dropped } = settleVoice((await tx.get(ref)).data(), now);
      const balance = pool.limitSeconds - used;
      const free = balance - heldBy(open);
      if (free < VOICE_MIN_SECONDS) return { ok: false as const, busy: balance >= VOICE_MIN_SECONDS };
      const sessionId = randomBytes(16).toString('hex');
      open[sessionId] = { startedAt: now, lastAt: now, heldSeconds: Math.min(VOICE_SILENCE_SECONDS, free) };
      tx.set(ref, {
        kind: pool.source, owner: pool.owner, period: pool.period, limitSeconds: pool.limitSeconds,
        usedSeconds: used, open, updatedAt: new Date(now).toISOString(),
      });
      tx.set(db.collection(VOICE_COLLECTION).doc(sessionId), { kind: 'session', uid: who.uid, pool: pool.id, startedAt: new Date(now).toISOString() });
      for (const id of dropped) tx.delete(db.collection(VOICE_COLLECTION).doc(id));
      return { ok: true as const, sessionId, maxSeconds: Math.min(VOICE_MAX_SECONDS, free) };
    });
    if (opened.ok) return opened;
    busy ||= opened.busy;
  }
  // Ainda há saldo, mas está todo preso em conversas abertas neste momento: dizer que acabou seria falso.
  if (busy) return { ok: false, message: `A voz da Ali está em uso agora. Tente de novo em alguns minutos. ${byTextNote(who)}` };
  return { ok: false, message: voiceOverMessage(who, pools) };
}

/**
 * Aviso da tela: 'ping' (continua), 'end' (terminou) ou 'failed' (não conectou). Só vale para a conversa da própria
 * pessoa; de outra pessoa, ou que já terminou, responde ok: false e nada muda.
 */
export async function noticeVoiceSession(db: Firestore, uid: string, sessionId: unknown, action: VoiceNoticeAction, now = Date.now()): Promise<VoiceNoticeResult> {
  if (typeof sessionId !== 'string' || !/^[0-9a-f]{32}$/.test(sessionId)) return { ok: false };
  const sessionRef = db.collection(VOICE_COLLECTION).doc(sessionId);
  return db.runTransaction(async (tx) => {
    const session = (await tx.get(sessionRef)).data();
    if (session?.kind !== 'session' || session.uid !== uid) return { ok: false as const };
    const ref = db.collection(VOICE_COLLECTION).doc(session.pool);
    const pool = (await tx.get(ref)).data();
    const { used, open, dropped } = settleVoice(pool, now);
    const talk = open[sessionId];
    let usedSeconds = used;
    let remainingSeconds = 0;
    if (talk) {
      const spoken = elapsedSeconds(talk.startedAt, now);
      const allowed = Math.min(VOICE_MAX_SECONDS, (pool?.limitSeconds || 0) - used - heldBy(open) + talk.heldSeconds);
      if (action === 'ping' && spoken < allowed) {
        remainingSeconds = allowed - spoken;
        open[sessionId] = { ...talk, lastAt: now, heldSeconds: Math.min(spoken + VOICE_SILENCE_SECONDS, allowed) };
      } else {
        // Só devolve a conversa que nunca avisou que estava aberta: depois do primeiro aviso, ela conectou.
        const refund = action === 'failed' && talk.lastAt === talk.startedAt && spoken <= VOICE_REFUND_SECONDS;
        if (!refund) usedSeconds += Math.min(spoken, talk.heldSeconds);
        delete open[sessionId];
      }
    }
    const ended = !remainingSeconds;
    if (pool) tx.set(ref, { ...pool, usedSeconds, open, updatedAt: new Date(now).toISOString() });
    if (ended) tx.delete(sessionRef);
    for (const id of dropped) if (id !== sessionId) tx.delete(db.collection(VOICE_COLLECTION).doc(id));
    return { ok: true as const, ended, remainingSeconds };
  });
}

/**
 * Exclusão de conta: apaga a cota da pessoa (paciente Premium ou nutricionista) e as conversas abertas ligadas a ela.
 * Na cota da nutricionista ficam só os segundos somados, sem nada que aponte para o paciente.
 */
export async function eraseVoiceUsage(db: Firestore, uid: string): Promise<void> {
  const usage = db.collection(VOICE_COLLECTION);
  for (const doc of (await usage.where('uid', '==', uid).get()).docs) await doc.ref.delete();
  for (const doc of (await usage.where('owner', '==', uid).get()).docs) {
    for (const sessionId of Object.keys(doc.data()?.open || {})) await usage.doc(sessionId).delete();
    await doc.ref.delete();
  }
}
