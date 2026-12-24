// Chamadas do navegador às rotas do próprio app que exigem login: levam o ID token do Firebase no cabeçalho.
import { auth } from './firebase';
import type { VoiceAction, VoiceReply } from './voice-meter';
import type { VoiceSummary } from './voice-quota';

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const user = auth.currentUser;
  if (user) headers.set('authorization', `Bearer ${await user.getIdToken()}`);
  return fetch(input, { ...init, headers });
}

/** Erro com mensagem pronta para mostrar na tela (vinda do servidor, em português). needCpf: o Asaas pede o CPF de quem paga. */
export class ApiError extends Error {
  needCpf = false;
  /** Motivo técnico, quando a tela precisa decidir algo por ele (ex.: 'voice_quota', cota de voz esgotada). */
  reason = '';
}

/** POST com JSON e login. Devolve a resposta lida ou lança ApiError com a mensagem do servidor. */
export async function postJson(url: string, body: unknown): Promise<any> {
  const res = await authFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new ApiError(typeof data?.error === 'string' ? data.error : 'Não foi possível concluir o pedido agora.');
    error.needCpf = data?.needCpf === true;
    if (typeof data?.reason === 'string') error.reason = data.reason;
    throw error;
  }
  return data;
}

/** Conversa por voz já com a cota reservada: sessionId vai nos avisos, maxSeconds é quanto ela pode durar. */
export interface AliVoiceAuth { conversationToken: string; sessionId: string; maxSeconds: number }
export interface AliTextAuth { signedUrl: string }

/**
 * Pede ao servidor a credencial da conversa com a Ali (voz ou texto), usando o login de quem vai conversar.
 * Por texto, devolve null quando o servidor não conseguiu a credencial: aí a conexão usa só o identificador do agente,
 * o que funciona enquanto o agente não exigir autenticação.
 * Por voz não existe esse segundo caminho, porque ele abriria uma conversa fora da cota: sem credencial e sem sessão
 * contada, lança ApiError com a mensagem para a tela (reason 'voice_quota' quando a cota acabou).
 */
export async function aliSessionAuth(idToken: string, mode: 'voice'): Promise<AliVoiceAuth>;
export async function aliSessionAuth(idToken: string, mode: 'text'): Promise<AliTextAuth | null>;
export async function aliSessionAuth(idToken: string, mode: 'voice' | 'text'): Promise<AliVoiceAuth | AliTextAuth | null> {
  let status = 0;
  let data: any = null;
  try {
    const res = await fetch('/api/ali/session', {
      method: 'POST',
      headers: { authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    status = res.status;
    data = await res.json().catch(() => null);
  } catch {
    // sem resposta do servidor: tratado abaixo como credencial indisponível
  }
  const text = (value: unknown) => (status === 200 && typeof value === 'string' ? value : '');
  if (mode === 'text') return text(data?.signedUrl) ? { signedUrl: data.signedUrl } : null;
  if (text(data?.conversationToken) && text(data?.sessionId) && data.maxSeconds > 0) {
    return { conversationToken: data.conversationToken, sessionId: data.sessionId, maxSeconds: data.maxSeconds };
  }
  // As recusas de cota (402) e de muitos pedidos (429) já vêm explicadas pelo servidor; o resto vira uma frase só.
  const explained = (status === 402 || status === 429) && typeof data?.error === 'string';
  const error = new ApiError(explained ? data.error : 'A voz da Ali está indisponível no momento. Tente de novo em instantes ou continue por escrito.');
  error.reason = typeof data?.reason === 'string' ? data.reason : 'unavailable';
  throw error;
}

/**
 * Avisa o servidor sobre a conversa por voz: 'ping' (continua), 'end' (terminou) ou 'failed' (não conectou).
 * Nunca lança erro; devolve null se o aviso não chegou. keepalive deixa o aviso sair mesmo com a página fechando.
 */
export async function aliVoiceNotice(idToken: string, action: VoiceAction, sessionId: string): Promise<VoiceReply> {
  try {
    const res = await fetch('/api/ali/voice', {
      method: 'POST',
      keepalive: true,
      headers: { authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, sessionId }),
    });
    // 404: o servidor já encerrou esta conversa.
    if (res.status === 404) return { ended: true, remainingSeconds: 0 };
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.remainingSeconds === 'number' ? { ended: data.ended === true, remainingSeconds: data.remainingSeconds } : null;
  } catch {
    return null;
  }
}

/** Quanto resta de voz da Ali para quem está logado, ou null se não deu para consultar. */
export async function loadVoiceSummary(): Promise<VoiceSummary | null> {
  try {
    const res = await authFetch('/api/ali/voice', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data?.remainingSeconds === 'number' ? data as VoiceSummary : null;
  } catch {
    return null;
  }
}
