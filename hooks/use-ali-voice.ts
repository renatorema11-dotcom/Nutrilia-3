import { useCallback, useEffect, useRef, useState } from 'react';
import { aliVoiceNotice, loadVoiceSummary, type AliVoiceAuth } from '@/lib/api-client';
import { startVoiceMeter, type VoiceMeter, type VoiceStop } from '@/lib/voice-meter';
import type { VoiceSummary } from '@/lib/voice-quota';

/**
 * Tempo de voz nas duas telas da Ali: quanto resta, a contagem durante a conversa e os avisos ao servidor.
 * onStop é chamado quando o relógio encerra sozinho; a tela desliga a conversa e mostra a mensagem.
 */
export function useAliVoice(onStop: (reason: VoiceStop) => void) {
  /** Saldo fora da conversa; null enquanto não carregou (ou se não deu para consultar). */
  const [summary, setSummary] = useState<VoiceSummary | null>(null);
  /** Segundos que faltam na conversa aberta, ou null sem conversa por voz. */
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [talking, setTalking] = useState(false);
  const current = useRef<VoiceMeter | null>(null);
  const onStopRef = useRef(onStop);

  useEffect(() => { onStopRef.current = onStop; }, [onStop]);

  const reload = useCallback(async () => {
    const next = await loadVoiceSummary();
    if (next) setSummary(next);
  }, []);

  // Aviso atrasado de uma conversa anterior não mexe na contagem da conversa de agora.
  const settle = useCallback((meter: VoiceMeter, sent: Promise<unknown>) => {
    if (current.current !== meter) return;
    current.current = null;
    setSecondsLeft(null);
    setTalking(false);
    void sent.then(reload);
  }, [reload]);

  /** Começa a contar. Devolve os avisos desta conversa, para passar ao startSession. */
  const open = useCallback((auth: AliVoiceAuth, idToken: string) => {
    void current.current?.finish();
    const stop = (reason: VoiceStop, sent: Promise<unknown>) => {
      settle(meter, sent);
      onStopRef.current(reason);
    };
    const meter = startVoiceMeter({
      maxSeconds: auth.maxSeconds,
      send: (action) => aliVoiceNotice(idToken, action, auth.sessionId),
      onTick: setSecondsLeft,
      onStop: stop,
    });
    current.current = meter;
    setSecondsLeft(auth.maxSeconds);
    return {
      onConnect: () => {
        meter.connected();
        setTalking(true);
      },
      onDisconnect: () => settle(meter, meter.finish()),
      // Erro no meio da conversa não a derruba (se derrubar, vem o onDisconnect); antes de conectar, ela não abriu.
      onError: () => { if (current.current === meter && !meter.isConnected()) stop('connection', meter.finish()); },
    };
  }, [settle]);

  /** A tela encerrou a conversa. */
  const close = useCallback(() => {
    if (current.current) settle(current.current, current.current.finish());
  }, [settle]);

  useEffect(() => {
    // Fechou a página ou saiu da tela: o último aviso sai agora, e o tempo para de contar.
    const leave = () => {
      if (!current.current) return;
      void current.current.finish();
      current.current = null;
      onStopRef.current('time');
    };
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);

  return { summary, secondsLeft, talking, open, close, reload };
}
