import { getAdminDb, json, verifyCaller } from '@/lib/firebase-admin';
import { allowRequest } from '@/lib/ai-guard';
import { openAliSession } from '@/lib/ali-session';
import { reportServerError } from '@/lib/server-alerts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Entrega a credencial de uma conversa com a Ali a quem está logado: paciente fala com a Ali dos pacientes,
 * nutricionista com a Ali dela. Por voz, só depois de reservar a cota: a resposta traz o sessionId, que a tela usa nos
 * avisos de /api/ali/voice, e o tempo máximo da conversa. Cota esgotada responde 402. Por texto não há cota; sem a
 * chave da ElevenLabs no servidor responde 503, e só o texto segue pelo caminho antigo (identificador do agente).
 */
export async function POST(req: Request) {
  const caller = await verifyCaller(req);
  if (!caller) return json({ error: 'Entre novamente no aplicativo.' }, 401);
  if (!allowRequest(`ali-session:${caller.uid}`, 30)) {
    return json({ error: 'Muitas conversas iniciadas em pouco tempo. Aguarde alguns minutos e tente de novo.' }, 429);
  }
  let mode: 'voice' | 'text' = 'voice';
  try {
    const body: unknown = JSON.parse((await req.text()).slice(0, 200) || '{}');
    if (body && typeof body === 'object' && (body as Record<string, unknown>).mode === 'text') mode = 'text';
  } catch {
    return json({ error: 'Dados inválidos.' }, 400);
  }
  try {
    const reply = await openAliSession(getAdminDb(), caller, mode);
    return json(reply.body, reply.status);
  } catch (error) {
    reportServerError('Ali: falha ao abrir a conversa.', error);
    return json({ error: 'A Ali está indisponível no momento.', reason: 'unavailable' }, 503);
  }
}
