import { getAdminDb, json, verifyCaller } from '@/lib/firebase-admin';
import { allowRequest } from '@/lib/ai-guard';
import { reportServerError } from '@/lib/server-alerts';
import { noticeVoiceSession, voiceSummaryFor } from '@/lib/voice-quota';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Quanto resta de voz para quem está logado, para a tela mostrar antes da conversa. */
export async function GET(req: Request) {
  const caller = await verifyCaller(req);
  if (!caller) return json({ error: 'Entre novamente no aplicativo.' }, 401);
  try {
    return json(await voiceSummaryFor(getAdminDb(), caller));
  } catch (error) {
    reportServerError('Ali: falha ao consultar a cota de voz.', error);
    return json({ error: 'Não foi possível consultar o tempo de voz agora.' }, 503);
  }
}

/**
 * Avisos da conversa por voz: { action: 'ping' | 'end' | 'failed', sessionId }. O tempo é contado pelo relógio do
 * servidor. Conversa que não existe, já terminou ou é de outra pessoa responde 404, e a tela encerra.
 */
export async function POST(req: Request) {
  const caller = await verifyCaller(req);
  if (!caller) return json({ error: 'Entre novamente no aplicativo.' }, 401);
  if (!allowRequest(`ali-voice:${caller.uid}`, 120)) return json({ error: 'Muitos pedidos em pouco tempo. Aguarde alguns minutos.' }, 429);
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse((await req.text()).slice(0, 200));
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: 'Dados inválidos.' }, 400);
  }
  const { action, sessionId } = body;
  if (action !== 'ping' && action !== 'end' && action !== 'failed') return json({ error: 'Dados inválidos.' }, 400);
  try {
    const result = await noticeVoiceSession(getAdminDb(), caller.uid, sessionId, action);
    if (!result.ok) return json({ error: 'Esta conversa já foi encerrada.' }, 404);
    return json({ ended: result.ended, remainingSeconds: result.remainingSeconds });
  } catch (error) {
    reportServerError('Ali: falha ao registrar o tempo de voz.', error);
    return json({ error: 'Não foi possível registrar o aviso agora.' }, 503);
  }
}
