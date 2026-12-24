'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import Link from 'next/link';
import { auth, onAuthStateChanged } from '@/lib/firebase';
import { ApiError, aliSessionAuth, aliVoiceNotice, postJson } from '@/lib/api-client';
import { VOICE_WARN_SECONDS, voiceLeftLabel } from '@/lib/voice-meter';
import { useAliVoice } from '@/hooks/use-ali-voice';
import { photoDataUrl } from '@/lib/photo';
import { MEAL_PHOTO_ASK, MEAL_PHOTO_FAILED_MESSAGE, MEAL_PHOTO_WAIT, type MealPhotoAnalysis } from '@/lib/meal-photo';
import { useConversation, ConversationProvider } from '@elevenlabs/react';
import { Button } from '@/components/ui';
import { PremiumButton, usePremium } from '@/components/premium';
import { Mic, MicOff, Loader2, Bot, Camera, Crown } from 'lucide-react';

type PhotoState =
  | { step: 'idle' }
  | { step: 'analyzing' }
  | { step: 'done'; analysis: MealPhotoAnalysis; delivered: boolean }
  | { step: 'error'; text: string };

// Análise feita com a conversa fechada (ou que caiu enquanto a câmera estava aberta) ainda vale por este tempo.
const PENDING_PHOTO_MS = 10 * 60 * 1000;
// Ao abrir a conversa, espera a Ali cumprimentar antes de entregar a foto que estava aguardando.
const GREETING_PAUSE_MS = 2500;

// Valores usados se a personalização da nutricionista não carregar: a Ali precisa receber todas as variáveis.
const DEFAULT_ALI_CONTEXT: Record<string, string> = {
  patientFirstName: 'tudo bem',
  nutritionistName: 'sua nutricionista',
  attendanceInfo: 'Horários de atendimento não informados.',
  clinicInfo: 'Nenhuma informação do consultório cadastrada.',
  nutritionistGuidelines: 'Nenhuma orientação adicional.',
  agendaStatus: 'nao_conectada',
};

/** Personalização da Ali definida pela nutricionista do paciente (horários, consultório, orientações). */
async function loadAliContext(token: string): Promise<Record<string, string>> {
  try {
    const res = await fetch('/api/ali/context', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!res.ok) return DEFAULT_ALI_CONTEXT;
    const data = await res.json();
    const vars = data?.dynamicVariables;
    if (!vars || typeof vars !== 'object') return DEFAULT_ALI_CONTEXT;
    return Object.fromEntries(Object.keys(DEFAULT_ALI_CONTEXT).map((key) => [
      key, typeof vars[key] === 'string' && vars[key] ? vars[key] : DEFAULT_ALI_CONTEXT[key],
    ]));
  } catch {
    return DEFAULT_ALI_CONTEXT;
  }
}

const VOICE_FAILED = 'Não deu para conectar a voz da Ali. Confira se o microfone está liberado para o NutriAli e tente de novo.';
const VOICE_ENDED = 'A conversa por voz foi encerrada. Se quiser continuar, toque no microfone para começar outra.';

/** Leva para a caixa de mensagem do chat, que fica nesta mesma tela. */
function TextChatLink({ className }: { className: string }) {
  return (
    <Link href="/patient/chat#chat-input" onClick={() => document.getElementById('chat-input')?.focus()} className={className}>
      Continuar por texto
    </Link>
  );
}

function AgentInner({ dynamicVariables }: { dynamicVariables?: Record<string, string> }) {
  const { startSession, endSession, status, isSpeaking, sendContextualUpdate, sendUserMessage } = useConversation();

  const [sessionError, setSessionError] = useState('');
  const [starting, setStarting] = useState(false);
  const [photo, setPhoto] = useState<PhotoState>({ step: 'idle' });
  const sessionUid = useRef<string | null>(null);
  const mounted = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);
  // Conversar com a Ali é de todos; mandar a foto do prato para a IA é do Premium.
  const premium = usePremium();
  const pendingPhoto = useRef<{ context: string; at: number } | null>(null);
  const statusRef = useRef(status);

  // O tempo acabou ou a conversa não abriu: desliga e explica. O saldo e o convite para o Premium vêm do servidor.
  const { summary, secondsLeft, talking, open: openVoice, close: closeVoice, reload: reloadVoice } = useAliVoice((reason) => {
    endSession();
    sessionUid.current = null;
    setSessionError(reason === 'connection' ? VOICE_FAILED : VOICE_ENDED);
  });
  const connected = status === 'connected' || talking;
  const outOfVoice = !connected && summary?.remainingSeconds === 0;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    return onAuthStateChanged(auth, current => {
      if (sessionUid.current && current?.uid !== sessionUid.current) {
        endSession();
        closeVoice();
        sessionUid.current = null;
      }
      if (current) {
        void reloadVoice();
      } else {
        pendingPhoto.current = null;
        setPhoto({ step: 'idle' });
      }
    });
  }, [endSession, closeVoice, reloadVoice]);

  // A análise entra na conversa como contexto, e uma fala curta do paciente pede o comentário: a Ali responde na hora.
  // Devolve false se a conversa não estiver aberta (ou tiver acabado de cair).
  const deliverPhoto = useCallback((context: string): boolean => {
    if (statusRef.current !== 'connected') return false;
    try {
      sendContextualUpdate(context);
      sendUserMessage(MEAL_PHOTO_ASK);
      return true;
    } catch {
      return false;
    }
  }, [sendContextualUpdate, sendUserMessage]);

  useEffect(() => {
    statusRef.current = status;
    if (status !== 'connected' || !pendingPhoto.current) return;
    // Foto analisada antes de a conversa abrir: a Ali comenta logo depois de cumprimentar.
    const timer = setTimeout(() => {
      const pending = pendingPhoto.current;
      if (!pending) return;
      if (Date.now() - pending.at > PENDING_PHOTO_MS) pendingPhoto.current = null;
      else if (deliverPhoto(pending.context)) {
        pendingPhoto.current = null;
        setPhoto((current) => (current.step === 'done' ? { ...current, delivered: true } : current));
      }
    }, GREETING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [status, deliverPhoto]);

  const handlePhoto = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Limpa o campo para a mesma foto poder ser escolhida de novo.
    event.target.value = '';
    if (!file) return;
    setPhoto({ step: 'analyzing' });
    pendingPhoto.current = null;
    if (statusRef.current === 'connected') {
      // Só um aviso para a Ali esperar; se a conversa tiver caído, a análise segue do mesmo jeito.
      try { sendContextualUpdate(MEAL_PHOTO_WAIT); } catch { /* conversa fechada */ }
    }
    try {
      const data = await postJson('/api/ali/meal-photo', { image: await photoDataUrl(file) });
      if (typeof data?.message !== 'string' || !data.analysis) throw new ApiError('Não foi possível analisar a foto agora.');
      const delivered = deliverPhoto(data.message);
      // Abrir a câmera pode derrubar a conversa no celular: a análise fica guardada e segue quando ela reabrir.
      if (!delivered) pendingPhoto.current = { context: data.message, at: Date.now() };
      setPhoto({ step: 'done', analysis: data.analysis as MealPhotoAnalysis, delivered });
    } catch (error) {
      setPhoto({ step: 'error', text: error instanceof ApiError ? error.message : 'Não foi possível analisar a foto agora.' });
      // Com a conversa aberta, a Ali também avisa que não conseguiu ver a foto, sem inventar o que tinha no prato.
      deliverPhoto(MEAL_PHOTO_FAILED_MESSAGE);
    }
  };

  const handleToggleSession = async () => {
    if (connected) {
      endSession();
      closeVoice();
      sessionUid.current = null;
    } else {
      setSessionError('');
      setStarting(true);
      try {
        const current = auth.currentUser;
        if (!current || current.isAnonymous) throw new Error('Entre com sua conta de paciente para conversar com a Ali.');
        const token = await current.getIdToken(true);
        if (auth.currentUser?.uid !== current.uid) throw new Error('Sua sessão mudou. Entre novamente.');
        const aliContext = await loadAliContext(token);
        // O servidor reserva a cota de voz e emite a credencial da conversa para quem está logado.
        const sessionAuth = await aliSessionAuth(token, 'voice');
        if (!mounted.current || auth.currentUser?.uid !== current.uid) {
          void aliVoiceNotice(token, 'failed', sessionAuth.sessionId);
          throw new Error('Sessão alterada durante a conexão.');
        }
        sessionUid.current = current.uid;
        // O tempo da conversa (no máximo 50 minutos, menos que a validade do login) é contado a partir daqui.
        startSession({
          conversationToken: sessionAuth.conversationToken,
          dynamicVariables: { ...aliContext, ...dynamicVariables, patientUid: current.uid, secret__patientToken: token },
          ...openVoice(sessionAuth, token),
        });
      } catch (error) {
        sessionUid.current = null;
        if (error instanceof ApiError && error.reason === 'voice_quota') void reloadVoice();
        setSessionError(error instanceof ApiError ? error.message : 'Não foi possível iniciar a Ali. Entre com sua conta de paciente e tente novamente.');
      } finally { setStarting(false); }
    }
  };

  return (
    // No celular fica compacto (texto à esquerda, botão à direita); no computador, em coluna.
    <div className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 p-4 bg-teal-50 rounded-xl border border-teal-100 lg:flex lg:flex-col lg:items-center lg:gap-4">
      <div className="text-left lg:text-center space-y-1 lg:space-y-2">
        <h3 className="font-semibold text-teal-900 flex items-center lg:justify-center gap-2">
          <Bot className="w-5 h-5 text-teal-600" />
          <span translate="no">Ali</span> — Assistente de Voz
        </h3>
        <p className="text-sm text-slate-600">
          Converse com a Ali: registre seu peso, anote refeições e peça consultas. A Ali não faz pagamentos.
        </p>
      </div>

      <div className="relative row-span-2">
        <div className={`absolute inset-0 bg-teal-500 rounded-full blur-xl opacity-20 transition-all duration-500 ${isSpeaking ? 'scale-150 opacity-40' : 'scale-100 opacity-20'}`} />
        <Button
          onClick={handleToggleSession}
          disabled={starting || status === 'connecting' || outOfVoice}
          className={`relative h-16 w-16 rounded-full flex items-center justify-center transition-all ${
            connected
              ? 'bg-red-500 hover:bg-red-600 shadow-red-500/30' 
              : 'bg-teal-600 hover:bg-teal-700 shadow-teal-600/30'
          }`}
        >
          {status === 'connecting' ? (
            <Loader2 className="w-6 h-6 text-white animate-spin" />
          ) : connected ? (
            <MicOff className="w-6 h-6 text-white" />
          ) : (
            <Mic className="w-6 h-6 text-white" />
          )}
        </Button>
      </div>
      
      <div className="justify-self-start text-xs font-medium px-3 py-1 bg-white rounded-full border border-teal-200 text-teal-800">
        Status: {connected ? 'Conectado' : status === 'connecting' ? 'Conectando...' : 'Desconectado'}
      </div>

      {connected && secondsLeft !== null ? (
        secondsLeft <= VOICE_WARN_SECONDS ? (
          <p role="status" className="col-span-2 text-sm font-medium text-amber-800">
            Falta menos de 1 minuto para a conversa por voz acabar. Por escrito, ela continua no chat.
          </p>
        ) : <p className="col-span-2 text-xs text-slate-600">{voiceLeftLabel(secondsLeft)}.</p>
      ) : summary && !outOfVoice ? (
        <p className="col-span-2 text-xs text-slate-600">
          {voiceLeftLabel(summary.remainingSeconds)}{summary.source === 'premium' ? ' do seu Premium neste mês' : ' na cota da sua nutricionista'}.
        </p>
      ) : null}

      {/* A mensagem de voz esgotada já aparece no convite abaixo. */}
      {sessionError && !outOfVoice && <p role="alert" className="col-span-2 text-sm text-red-700">{sessionError}</p>}
      {outOfVoice && (
        <div role="status" className="col-span-2 w-full rounded-lg border border-amber-200 bg-amber-50 p-3 text-left text-sm text-amber-900 space-y-2">
          <p>{summary?.message}</p>
          <div className="flex flex-wrap gap-2">
            {!premium.loading && !premium.active && (
              <Link href="/patient/premium" className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 font-semibold text-white hover:bg-amber-700">
                <Crown className="w-4 h-4" /> Conhecer o Premium
              </Link>
            )}
            {summary?.source === 'none' && (
              <Link href="/patient/nutritionist" className="inline-flex items-center rounded-lg border border-amber-300 bg-white px-3 py-2 font-semibold hover:bg-amber-100">
                Escolher a nutricionista
              </Link>
            )}
            <TextChatLink className="inline-flex items-center rounded-lg border border-amber-300 bg-white px-3 py-2 font-semibold hover:bg-amber-100" />
          </div>
        </div>
      )}
      {connected && (
        <div className="col-span-2 text-xs text-slate-500 animate-pulse">
          {isSpeaking ? 'A Ali está falando...' : 'Ouvindo...'}
        </div>
      )}

      {/* Foto do prato: a IA descreve e estima as calorias; a Ali comenta por voz. */}
      <div className="col-span-2 w-full space-y-2">
        {premium.active ? (
          <>
            <input ref={fileInput} type="file" accept="image/*" className="hidden" onChange={handlePhoto} />
            <Button
              variant="outline"
              onClick={() => fileInput.current?.click()}
              disabled={photo.step === 'analyzing'}
              className="w-full bg-white text-sm gap-2"
            >
              {photo.step === 'analyzing' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Camera className="w-4 h-4 text-teal-700" />}
              {photo.step === 'analyzing' ? 'Analisando a foto...' : 'Enviar foto do prato'}
            </Button>
          </>
        ) : (
          <PremiumButton label="Foto do prato (Premium)" className="w-full h-10 text-sm" />
        )}
        {photo.step === 'error' && <p role="alert" className="text-sm text-red-700">{photo.text}</p>}
        {photo.step === 'done' && (
          <div role="status" className="rounded-lg bg-white border border-teal-100 p-3 text-left text-sm space-y-1">
            {photo.analysis.isFood ? (
              <>
                <p className="font-medium text-slate-800">{photo.analysis.dish}</p>
                {photo.analysis.taco && photo.analysis.taco.counted === photo.analysis.taco.items ? (
                  <p className="text-slate-700">
                    Cerca de {photo.analysis.taco.kcal} kcal
                    <span className="block text-xs text-slate-500">Pela tabela TACO, com as porções estimadas pela foto.</span>
                  </p>
                ) : photo.analysis.kcalMin !== null && photo.analysis.kcalMax !== null ? (
                  <p className="text-slate-700">
                    Cerca de {photo.analysis.kcalMin} a {photo.analysis.kcalMax} kcal
                    <span className="block text-xs text-slate-500">Estimativa pela foto, não é um valor exato.</span>
                  </p>
                ) : (
                  <p className="text-slate-600">Não deu para estimar as calorias por esta foto.</p>
                )}
              </>
            ) : (
              <p className="text-slate-700">A foto não parece mostrar uma refeição.</p>
            )}
            {!photo.delivered && !outOfVoice && <p className="text-xs font-medium text-teal-800">Toque no microfone para a Ali comentar.</p>}
          </div>
        )}
      </div>

      <p className="col-span-2 text-xs text-slate-500 lg:text-center">
        A <span translate="no">Ali</span> é uma inteligência artificial de apoio. Ela não substitui a nutricionista.
      </p>
    </div>
  );
}

export function ElevenLabsAgent({
  agentId,
  dynamicVariables,
}: {
  agentId?: string;
  dynamicVariables?: Record<string, string>;
}) {
  // Se não houver agentId, mostramos um aviso para configuração
  if (!agentId) {
    return (
      <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 text-center space-y-3">
        <Bot className="w-8 h-8 text-slate-400 mx-auto" />
        <h3 className="font-semibold text-slate-700">Agente ElevenLabs não configurado</h3>
        <p className="text-sm text-slate-500">
          Para ativar o assistente de voz, configure a variável <code className="bg-slate-200 px-1 py-0.5 rounded">NEXT_PUBLIC_ELEVENLABS_AGENT_ID</code> no ambiente.
        </p>
      </div>
    );
  }

  return (
    <ConversationProvider>
      <AgentInner dynamicVariables={dynamicVariables} />
    </ConversationProvider>
  );
}
