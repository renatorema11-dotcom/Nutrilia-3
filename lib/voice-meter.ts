// Relógio da conversa por voz na tela: avisa o servidor a cada 30 segundos que a conversa continua, mostra quanto falta
// e encerra quando o tempo acaba. Quem conta o que foi usado é o servidor (lib/voice-quota.ts). Sem importações.

const VOICE_PING_MS = 30_000;
/** Não conectou neste tempo: desiste, ainda dentro do prazo em que o servidor devolve a reserva. */
const VOICE_CONNECT_MS = 45_000;
/** Faltando isto, a tela avisa que a conversa vai acabar. */
export const VOICE_WARN_SECONDS = 60;

export type VoiceAction = 'ping' | 'end' | 'failed';
/** Resposta do servidor a um aviso; null quando o aviso não chegou (sem internet, por exemplo). */
export type VoiceReply = { ended: boolean; remainingSeconds: number } | null;
/** 'time': o tempo acabou ou o servidor encerrou. 'connection': a conversa não chegou a abrir. */
export type VoiceStop = 'time' | 'connection';

export interface VoiceMeterOptions {
  maxSeconds: number;
  send: (action: VoiceAction) => Promise<VoiceReply>;
  /** Segundos que faltam, a cada segundo. */
  onTick: (secondsLeft: number) => void;
  /** O relógio parou por conta própria: a tela precisa encerrar a conversa. sent termina quando o servidor foi avisado. */
  onStop: (reason: VoiceStop, sent: Promise<unknown>) => void;
}

export interface VoiceMeter {
  connected: () => void;
  isConnected: () => boolean;
  /** Para de contar e avisa o servidor: terminou, ou não conectou. Só vale uma vez. */
  finish: () => Promise<unknown>;
}

export function startVoiceMeter({ maxSeconds, send, onTick, onStop }: VoiceMeterOptions): VoiceMeter {
  const openedAt = Date.now();
  let endsAt = openedAt + maxSeconds * 1000;
  let lastPing = openedAt;
  let connected = false;
  let done = false;

  const finish = (): Promise<unknown> => {
    if (done) return Promise.resolve();
    done = true;
    clearInterval(timer);
    return send(connected ? 'end' : 'failed');
  };
  const stop = (reason: VoiceStop) => onStop(reason, finish());
  const ping = async () => {
    const reply = await send('ping');
    if (done || !reply) return;
    if (reply.ended) stop('time');
    else endsAt = Date.now() + reply.remainingSeconds * 1000;
  };
  const timer = setInterval(() => {
    const now = Date.now();
    const left = Math.ceil((endsAt - now) / 1000);
    if (!connected && (left <= 0 || now - openedAt >= VOICE_CONNECT_MS)) return stop('connection');
    if (left <= 0) return stop('time');
    onTick(left);
    if (connected && now - lastPing >= VOICE_PING_MS) {
      lastPing = now;
      void ping();
    }
  }, 1000);

  return { connected: () => { connected = true; }, isConnected: () => connected, finish };
}

/** "Restam 12 minutos de voz", "Resta 1 minuto de voz", "Resta menos de 1 minuto de voz". */
export function voiceLeftLabel(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes > 1 ? `Restam ${minutes} minutos de voz` : `Resta ${minutes ? '' : 'menos de '}1 minuto de voz`;
}
