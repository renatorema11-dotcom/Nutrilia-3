'use client';

import { Card, CardContent, CardHeader, CardTitle, Button } from '@/components/ui';
import { MessageSquare, Sparkles, Loader2, Settings, Activity, CheckCircle2, Clock } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

import { EvolutionChart } from '@/components/evolution-chart';
import { DailyNutritionTip } from '@/components/daily-nutrition-tip';
import { PatientSettings } from '@/components/patient-settings';
import { GuidedTour } from '@/components/guided-tour';
import { AppointmentScheduler } from '@/components/appointment-scheduler';
import { WaterTracker } from '@/components/water-tracker';
import { MoodDiary } from '@/components/mood-diary';
import { WeightProgress } from '@/components/weight-progress';
import { FoodDiary } from '@/components/food-diary';
import { Achievements } from '@/components/achievements';
import { EmailNoticesToggle, NutriMessagesBanner } from '@/components/nutri-notices';
import { PremiumLock, usePremium } from '@/components/premium';
import { useAuth } from '@/components/auth-provider';
import { getUserData } from '@/lib/db';
import { ApiError, postJson } from '@/lib/api-client';
import { formatKgShort } from '@/lib/format';
import { firstName } from '@/lib/names';
import { fetchPatientMenus } from '@/lib/patient-menus';
import type { PatientMenu, PatientMenusInfo } from '@/lib/creative-menus';

const MENU_REQUEST_MAX = 1000;
const MENUS_ON_PANEL = 4;

/** Uma linha por pedido: o que espera, o que já dá para ver em Meu Plano e o recado do que não foi aprovado. */
function MenuRequestRow({ menu }: { menu: PatientMenu }) {
  const at = new Date(menu.decidedAt || menu.createdAt);
  return (
    <li className="rounded-lg border border-white/60 bg-white/60 px-3 py-2 text-sm text-slate-700">
      <div className="flex items-start gap-2">
        {menu.status === 'approved' ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          : menu.status === 'rejected' ? <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
          : <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />}
        <div className="min-w-0 space-y-0.5">
          {menu.status === 'approved' ? (
            <p>A sua nutricionista aprovou. <Link href="/patient/plan" className="font-semibold text-teal-700 underline">Ver em Meu Plano</Link></p>
          ) : menu.status === 'rejected' ? (
            <p>A sua nutricionista preferiu não liberar este cardápio.{menu.note ? <> Recado dela: <span className="whitespace-pre-line">“{menu.note}”</span></> : ' Você pode pedir outro quando quiser.'}</p>
          ) : (
            <p>Enviado para a sua nutricionista. Aparece aqui quando ela aprovar.</p>
          )}
          <p className="break-words text-xs text-slate-500">
            {Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('pt-BR')}{menu.request ? ` · Você pediu: ${menu.request}` : ''}
          </p>
        </div>
      </div>
    </li>
  );
}

/** Cardápio criativo: a IA sugere, a nutricionista confere, e só o que ela aprova chega ao paciente. */
function CreativeMenuCard({ objective }: { objective: string }) {
  const [info, setInfo] = useState<PatientMenusInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [observations, setObservations] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => fetchPatientMenus()
    .then((data) => { setInfo(data); setLoadError(false); })
    .catch((err) => { console.error(err); setLoadError(true); }), []);

  useEffect(() => { load(); }, [load]);

  const send = async () => {
    if (isSending) return;
    setIsSending(true);
    setError('');
    try {
      // Só a observação: idade, peso, objetivo e alergias o servidor busca no prontuário.
      const { menu } = await postJson('/api/gemini/generate-creative-plan', { observations });
      setInfo((current) => (current && menu ? { ...current, menus: [menu, ...current.menus] } : current));
      setObservations('');
    } catch (err) {
      console.error(err);
      setError(err instanceof ApiError ? err.message : 'Não foi possível enviar o pedido agora. Tente de novo em instantes.');
    } finally {
      setIsSending(false);
    }
  };

  const waiting = info ? info.menus.filter((menu) => menu.status === 'pending') : [];
  // Os que esperam vêm primeiro; depois, as respostas mais recentes.
  const shown = info ? [...waiting, ...info.menus.filter((menu) => menu.status !== 'pending')].slice(0, MENUS_ON_PANEL) : [];

  return (
    <Card className="tour-plan-generator h-full flex flex-col gap-4">
      <CardHeader className="pb-0">
        <CardTitle className="flex items-center text-teal-800">
          <Sparkles className="w-5 h-5 mr-2 text-teal-600" />
          Cardápio criativo com IA
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-slate-600 text-sm">
          Que tal fugir da rotina? Peça uma ideia de cardápio de um dia para o seu objetivo de <strong>{objective}</strong>. A inteligência artificial sugere e a sua nutricionista confere antes de chegar até você.
        </p>

        {loadError ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm font-medium text-red-700">Não foi possível carregar os seus cardápios agora.</p>
            <Button variant="outline" onClick={load} className="text-sm">Tentar de novo</Button>
          </div>
        ) : !info ? (
          <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="w-4 h-4 animate-spin" /> Carregando...</p>
        ) : !info.hasNutritionist ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-3 text-sm text-amber-900 space-y-2">
            <p>Para pedir um cardápio, escolha primeiro a sua nutricionista: é ela quem confere a sugestão.</p>
            <Link href="/patient/nutritionist"><Button className="text-sm">Escolher a minha nutricionista</Button></Link>
          </div>
        ) : waiting.length >= info.maxWaiting ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            Você já tem {info.maxWaiting} pedidos esperando a sua nutricionista. Assim que ela responder um deles, dá para pedir outro.
          </p>
        ) : (
          <div className="space-y-4">
            <div>
              <label htmlFor="observations" className="block text-sm font-medium text-slate-700 mb-1">
                O que você gostaria? (opcional)
              </label>
              <textarea
                id="observations"
                value={observations}
                maxLength={MENU_REQUEST_MAX}
                disabled={isSending}
                onChange={(e) => setObservations(e.target.value)}
                placeholder="Ex: Não gosto de peixe, quero algo prático para levar pro trabalho..."
                className="w-full rounded-lg bg-white/80 border border-white/50 px-3 py-2 text-slate-900 placeholder-slate-400 focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20 shadow-sm transition-shadow min-h-[80px]"
              />
            </div>
            <Button onClick={send} disabled={isSending} className="flex items-center gap-2 w-full sm:w-auto">
              {isSending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              {isSending ? 'Preparando o seu pedido...' : 'Pedir cardápio'}
            </Button>
          </div>
        )}
        {error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}

        <div aria-live="polite">
          {shown.length > 0 && <ul className="space-y-2">{shown.map((menu) => <MenuRequestRow key={menu.id} menu={menu} />)}</ul>}
        </div>
      </CardContent>
    </Card>
  );
}

export default function PatientDashboard() {
  const [patientData, setPatientData] = useState<any>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'settings'>('overview');
  const router = useRouter();
  const { user } = useAuth();
  const premium = usePremium();

  useEffect(() => {
        async function loadData() {
      // Enquanto a sessão não chega, o painel fica em branco: nada de paciente de exemplo no lugar.
      if (!user) return;
      const data = await getUserData(user.uid);
            const patient = data?.patientData;
      if (patient?.age && patient?.weight && patient?.height) {
        setPatientData({ ...patient, name: patient.name || user.displayName || 'Paciente', objective: patient.objective || 'Saúde e Bem-estar' });
      } else {
        // Sem idade, peso e altura no prontuário, o painel não inventa valores: a pessoa conclui a triagem.
        router.replace('/onboarding');
      }
    }
    loadData();
  }, [user, router]);

  if (!patientData) return null;

  const renderOverview = () => (
    <>
      {/* Top Row: Key Metrics & Quick Actions */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6 mb-6">
        <div className="xl:col-span-1 h-full">
          <WeightProgress
            initialWeight={patientData.initialWeight || patientData.weight}
            currentWeight={patientData.weight}
            targetWeight={patientData.targetWeight}
          />
        </div>
        <div className="h-full">
          <DailyNutritionTip objective={patientData.objective} />
        </div>
        <div className="md:col-span-2 xl:col-span-1 h-full">
          <Card className="tour-chat h-full">
            <CardContent className="pt-6 h-full flex flex-col justify-center">
              <div className="flex flex-col items-center text-center space-y-4">
                <div className="w-12 h-12 bg-purple-100 rounded-full flex items-center justify-center shadow-sm">
                  <MessageSquare className="w-6 h-6 text-purple-600" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-800">Dúvidas?</h3>
                  <p className="text-sm text-slate-600 mt-1">Converse com nosso assistente sobre seu progresso.</p>
                </div>
                <Link href="/patient/chat" className="w-full">
                  <Button variant="outline" className="w-full bg-white/40">Abrir Chat</Button>
                </Link>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Second Row: AI Generator and Appointments */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch mb-6">
        <div className="lg:col-span-2 h-full">
          <CreativeMenuCard objective={patientData.objective} />
        </div>

        <div className="lg:col-span-1 h-full">
          <AppointmentScheduler currentPatientName={patientData.name} />
        </div>
      </div>
      
      <div className="flex flex-col gap-6 mt-6">
          {/* Gráficos e conquistas são do Premium; enquanto o Premium carrega, nada aparece no lugar. */}
          {premium.active ? (
            <>
              <div className="w-full">
                <Achievements />
              </div>

              <div className="tour-evolution w-full">
                <EvolutionChart />
              </div>
            </>
          ) : !premium.loading && (
            <div className="tour-evolution w-full">
              <PremiumLock feature="charts" />
            </div>
          )}


          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
            <div className="lg:col-span-2 h-full">
              <FoodDiary />
            </div>
            <div className="lg:col-span-1 flex flex-col gap-6">
              <div className="flex-1">
                <WaterTracker />
              </div>
              <div className="flex-1">
                <MoodDiary />
              </div>
            </div>
          </div>
        </div>
    </>
  );

  return (
    <div className="space-y-6">
      <GuidedTour />
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-bold text-slate-800">Olá, {firstName(patientData.name)}</h1>
          <p className="text-slate-600">Bem-vindo(a) de volta ao seu painel.</p>
          
          <div className="flex flex-wrap gap-2 sm:gap-4 mt-2">
            <span className="text-xs font-semibold bg-white/40 border border-white/50 text-slate-700 px-3 py-1 rounded-full shadow-sm">Objetivo: {patientData.objective}</span>
            <span className="text-xs font-semibold bg-white/40 border border-white/50 text-slate-700 px-3 py-1 rounded-full shadow-sm">Peso: {formatKgShort(patientData.weight)} kg</span>
          </div>
        </div>

        <div className="flex bg-white/50 p-1 rounded-lg border border-white/60 w-full md:w-auto self-start">
          <button
            onClick={() => setActiveTab('overview')}
            className={`flex-1 md:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${activeTab === 'overview' ? 'bg-white shadow-sm text-teal-700' : 'text-slate-600 hover:text-slate-900'}`}
          >
            <Activity className="w-4 h-4" />
            Visão Geral
          </button>
          <button
            onClick={() => setActiveTab('settings')}
            className={`flex-1 md:flex-none flex items-center justify-center gap-2 px-4 py-2 rounded-md text-sm font-medium transition-colors ${activeTab === 'settings' ? 'bg-white shadow-sm text-teal-700' : 'text-slate-600 hover:text-slate-900'}`}
          >
            <Settings className="w-4 h-4" />
            Configurações
          </button>
        </div>
      </div>

      {activeTab === 'overview' ? (
        <>
          <NutriMessagesBanner />
          {renderOverview()}
        </>
      ) : (
        <div className="pt-2 space-y-6">
          <PatientSettings 
            patientData={patientData} 
            onSave={(newData) => {
              setPatientData(newData);
              // Dispara um evento para o gráfico de evolução atualizar, ou apenas force um refresh do componente
              window.dispatchEvent(new Event('storage'));
            }} 
          />
          <EmailNoticesToggle />
        </div>
      )}
    </div>
  );
}
