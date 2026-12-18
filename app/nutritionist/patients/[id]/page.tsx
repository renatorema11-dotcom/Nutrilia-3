'use client';

import { useState, useEffect } from 'react';
import { Card, CardContent, CardHeader, CardTitle, Badge, Button, Input } from '@/components/ui';
import { ArrowLeft, Clock, Wand2, CheckCircle2, Plus, Loader2, Trash2, MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { getPatientById, updatePatient, Patient, Plan } from '@/lib/patients';
import { ApiError, postJson } from '@/lib/api-client';
import { AliFoodLogs } from '@/components/ali-food-logs';
import { ConsultationNotes } from '@/components/consultation-notes';
import { ClinicalProfile } from '@/components/clinical-profile';
import { PlanDayTotals, PlanMealTotals } from '@/components/plan-nutrition';
import { ExcelDownloadButton } from '@/components/excel-download';
import { formatDayKey, formatKgShort, localDayKey } from '@/lib/format';

export default function PatientProfile() {
  const routeParams = useParams();
  const router = useRouter();
  const patientId = (routeParams?.id as string) || '';

  const [patient, setPatient] = useState<Patient | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [draftPlan, setDraftPlan] = useState<any>(null);

  // New Measurement state
  const [showAddMeasure, setShowAddMeasure] = useState(false);
  const [newWeight, setNewWeight] = useState('');
  const [newFat, setNewFat] = useState('');
  // Aviso e erro na própria tela, no lugar da janelinha do navegador.
  const [notice, setNotice] = useState('');
  const [planError, setPlanError] = useState('');
  // Com plano aprovado, gerar outro não tira o atual do paciente: o novo fica ao lado até ser aprovado.
  const [replacing, setReplacing] = useState(false);

  useEffect(() => {
    if (!patientId) {
      setLoading(false);
      return;
    }
    async function load() {
      setLoading(true);
      try {
        const data = await getPatientById(patientId);
        if (data) {
          setPatient(data);
          if (data.currentPlan?.status === 'draft') {
            setDraftPlan(data.currentPlan);
          }
        }
      } catch (e) {
        console.error('Erro ao carregar prontuário:', e);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [patientId]);

  if (loading) {
    return (
      <div className="p-12 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
        <Loader2 className="w-8 h-8 animate-spin text-emerald-600" />
        <p>Carregando prontuário do paciente...</p>
      </div>
    );
  }

  if (!patient) {
    return (
      <div className="space-y-4">
        <Link href="/nutritionist/patients" className="inline-flex items-center text-sm font-medium text-emerald-600 hover:text-emerald-700">
          <ArrowLeft className="h-4 w-4 mr-1" />
          Voltar para Pacientes
        </Link>
        <div className="p-8 bg-white rounded-xl shadow-sm border border-slate-100 text-center">
          <p className="text-gray-600 font-medium">Paciente não encontrado.</p>
        </div>
      </div>
    );
  }

  const handleGeneratePlan = async () => {
    setGenerating(true);
    setPlanError('');
    setNotice('');
    try {
      const lastMeasure = patient.measurements?.[patient.measurements.length - 1] || {
        weight: patient.weight,
        height: patient.height
      };

      const json = await postJson('/api/gemini/generate-plan', {
        // O servidor junta a ficha clínica e as preferências da nutricionista (sem o nome do paciente).
        patientId: patient.id,
        // O nome do paciente não vai para a IA: ela não precisa dele para montar o rascunho.
        patientContext: JSON.stringify({
          idade: patient.age,
          objetivo: patient.objective,
          pesoAtual: lastMeasure.weight,
          altura: lastMeasure.height || patient.height,
        }),
        instructions
      });
      if (json.data) {
        const generatedDraft: Plan = {
          id: 'plan_' + Date.now(),
          status: 'draft',
          createdDate: localDayKey(),
          days: json.data.days
        };
        if (patient.currentPlan?.status === 'approved') {
          await updatePatient(patient.id, { pendingPlan: generatedDraft });
          setPatient({ ...patient, pendingPlan: generatedDraft });
          setReplacing(false);
        } else {
          setDraftPlan(generatedDraft);
          await updatePatient(patient.id, { currentPlan: generatedDraft });
          setPatient({ ...patient, currentPlan: generatedDraft });
        }
      } else {
        setPlanError('Não foi possível gerar o plano. Tente novamente.');
      }
    } catch (e) {
      console.error(e);
      setPlanError(e instanceof ApiError ? e.message : 'Não foi possível gerar o plano. Tente novamente.');
    } finally {
      setGenerating(false);
    }
  };

  const handleApprovePlan = async () => {
    if (!draftPlan) return;
    const approvedPlan: Plan = {
      ...draftPlan,
      status: 'approved'
    };
    // A hora da aprovação dispara o aviso por e-mail ao paciente (plano novo no app).
    await updatePatient(patient.id, { currentPlan: approvedPlan, planApprovedAt: new Date().toISOString() });
    setPatient({ ...patient, currentPlan: approvedPlan });
    setDraftPlan(null);
    setNotice('Plano aprovado e liberado para o paciente.');
  };

  const handleDiscardPlan = async () => {
    if (!window.confirm('Descartar este rascunho?')) return;
    await updatePatient(patient.id, { currentPlan: null });
    setPatient({ ...patient, currentPlan: null });
    setDraftPlan(null);
  };

  const handleAddMeasurement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWeight || Number(newWeight) <= 0) return;

    const today = localDayKey();
    const newM = {
      date: today,
      weight: Number(newWeight),
      bodyFat: newFat ? Number(newFat) : undefined,
      height: patient.height
    };

    const updatedMeasurements = [...(patient.measurements || []), newM];
    await updatePatient(patient.id, {
      measurements: updatedMeasurements,
      weight: Number(newWeight)
    });

    setPatient({
      ...patient,
      weight: Number(newWeight),
      measurements: updatedMeasurements
    });

    setNewWeight('');
    setNewFat('');
    setShowAddMeasure(false);
  };

  // Rascunho novo feito pela Ali ao lado de um plano aprovado: aprovar troca o plano do paciente; o anterior vai para o histórico.
  const handleApprovePending = async () => {
    if (!patient.pendingPlan) return;
    const approved: Plan = { ...patient.pendingPlan, status: 'approved' };
    const pastPlans = patient.currentPlan ? [...(patient.pastPlans || []), patient.currentPlan] : (patient.pastPlans || []);
    await updatePatient(patient.id, { currentPlan: approved, pendingPlan: null, pastPlans, planApprovedAt: new Date().toISOString() });
    setPatient({ ...patient, currentPlan: approved, pendingPlan: null, pastPlans });
    setNotice('Plano novo aprovado. Ele substituiu o anterior para o paciente.');
  };

  const handleDiscardPending = async () => {
    await updatePatient(patient.id, { pendingPlan: null });
    setPatient({ ...patient, pendingPlan: null });
  };

  // Tira o paciente da lista dela. A conta e o histórico do paciente não são apagados.
  const handleDeletePatient = async () => {
    const ok = window.confirm(`Remover ${patient.name} da sua lista?\n\nA conta e o histórico do paciente continuam com ele, e ele poderá escolher outra nutricionista. Você deixa de ver o prontuário e o chat.`);
    if (!ok) return;
    try {
      await postJson('/api/nutritionist/patients/unlink', { patientId: patient.id });
      router.push('/nutritionist/patients');
    } catch (err) {
      window.alert(err instanceof ApiError ? err.message : 'Não foi possível remover o paciente agora. Tente de novo em instantes.');
    }
  };

  const planStatus = patient.currentPlan?.status || (draftPlan ? 'draft' : 'none');
  const currentPlan = patient.currentPlan || draftPlan;

  // Planilhas do Excel (evolução do peso e plano alimentar), montadas aqui mesmo no navegador.
  const sheetDay = async () => {
    const specs = await import('@/lib/sheet-specs');
    return { specs, today: specs.sheetDateKey(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo') };
  };
  const buildWeightSheet = async () => {
    const { specs, today } = await sheetDay();
    return specs.weightSheet(patient.name, specs.weightEntriesOf(patient as unknown as Record<string, unknown>), patient.targetWeight ?? null, today);
  };
  const buildPlanSheet = (plan: Plan | null | undefined, draft: boolean) => async () => {
    const { specs, today } = await sheetDay();
    return specs.planSheet(patient.name, specs.sheetPlanDaysOf(plan), draft, today);
  };
  // Rascunho pedido à Ali: ela monta em segundo plano (cerca de um minuto); a página avisa enquanto isso.
  const job = patient.planDraftJob;
  const jobAge = job ? Date.now() - Date.parse(job.startedAt) : Infinity;
  const jobRunning = job?.status === 'running' && jobAge < 3 * 60_000;
  const jobFailed = !!job && (job.status === 'failed' || (job.status === 'running' && !jobRunning)) && jobAge < 86_400_000 && !patient.pendingPlan && planStatus !== 'draft';

  return (
    <div className="space-y-6">
      <div>
        <Link href="/nutritionist/patients" className="inline-flex items-center text-sm font-medium text-emerald-600 hover:text-emerald-700 mb-4">
          <ArrowLeft className="h-4 w-4 mr-1" />
          Voltar para Pacientes
        </Link>
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">{patient.name}</h1>
            <p className="text-gray-600">
              {[patient.email, patient.age ? `${patient.age} anos` : 'triagem pendente', patient.objective ? `Objetivo: ${patient.objective}` : ''].filter(Boolean).join(' • ')}
            </p>
          </div>
          <div className="flex items-center gap-3">
            {planStatus === 'approved' && <Badge variant="success">Plano Ativo</Badge>}
            {planStatus === 'draft' && <Badge variant="warning">Rascunho Pendente</Badge>}
            {planStatus === 'none' && <Badge variant="default">Sem Plano</Badge>}
            <Link href={`/nutritionist/chat?patientId=${patient.id}`}>
              <Button variant="outline" className="text-xs h-8 px-3 border-teal-200 text-teal-700 hover:bg-teal-50 flex items-center gap-1.5 font-semibold">
                <MessageSquare className="w-3.5 h-3.5 text-teal-600" />
                Chat
              </Button>
            </Link>
            <button
              onClick={handleDeletePatient}
              className="p-2 text-red-500 hover:bg-red-50 rounded-lg text-xs flex items-center gap-1 border border-red-200 transition-colors"
              title="Remover da sua lista"
              aria-label="Remover da sua lista"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      <AliFoodLogs patientUid={patient.id} />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-1 space-y-6">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
              <CardTitle>Histórico de Medidas</CardTitle>
              <div className="flex items-center gap-2">
                {patient.measurements && patient.measurements.length > 0 && (
                  <ExcelDownloadButton build={buildWeightSheet} label="Excel" className="text-xs h-8 px-2" />
                )}
                <Button
                  variant="outline"
                  onClick={() => setShowAddMeasure(!showAddMeasure)}
                  className="text-xs h-8 px-2 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                >
                  <Plus className="w-3.5 h-3.5 mr-1" />
                  Nova Medida
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {showAddMeasure && (
                <form onSubmit={handleAddMeasurement} className="mb-4 p-3 bg-emerald-50/60 rounded-lg border border-emerald-100 space-y-3">
                  <p className="text-xs font-semibold text-emerald-900">Registrar nova pesagem</p>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-slate-600">Peso (kg)</label>
                      <Input
                        type="number"
                        step="0.1"
                        placeholder="Ex: 71,2"
                        value={newWeight}
                        onChange={(e) => setNewWeight(e.target.value)}
                        required
                        className="h-8 text-xs"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-600">% Gordura</label>
                      <Input
                        type="number"
                        step="0.1"
                        placeholder="Ex: 19,5"
                        value={newFat}
                        onChange={(e) => setNewFat(e.target.value)}
                        className="h-8 text-xs"
                      />
                    </div>
                  </div>
                  <div className="flex gap-2 justify-end">
                    <Button type="button" variant="ghost" onClick={() => setShowAddMeasure(false)} className="h-7 text-xs px-2">
                      Cancelar
                    </Button>
                    <Button type="submit" className="bg-emerald-600 text-white h-7 text-xs px-3">
                      Salvar
                    </Button>
                  </div>
                </form>
              )}

              {patient.measurements && patient.measurements.length > 0 ? (
                <div className="space-y-3 divide-y divide-slate-100">
                  {[...patient.measurements].reverse().map((m, idx) => (
                    <div key={idx} className="pt-2 first:pt-0 flex justify-between text-sm">
                      <div>
                        <p className="font-semibold text-slate-800">{formatKgShort(m.weight)} kg</p>
                        <p className="text-xs text-slate-400">{formatDayKey(m.date)}{m.source === 'patient' ? ' • informado pelo paciente' : ''}</p>
                      </div>
                      <div className="text-right">
                        {m.bodyFat && <p className="text-xs text-slate-600">{formatKgShort(m.bodyFat)}% gordura</p>}
                        {m.height && <p className="text-xs text-slate-400">{m.height} cm</p>}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-gray-500 text-sm">Nenhuma medida cadastrada.</p>
              )}
            </CardContent>
          </Card>
          <ClinicalProfile patientId={patient.id} />
          <ConsultationNotes patientId={patient.id} />
        </div>

        <div className="lg:col-span-2 space-y-6">
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle>Plano Alimentar</CardTitle>
              {currentPlan?.days?.length ? (
                <ExcelDownloadButton build={buildPlanSheet(currentPlan, currentPlan.status !== 'approved')} className="text-xs h-8 px-2" />
              ) : null}
            </CardHeader>
            <CardContent>
              {notice && (
                <div role="status" className="mb-4 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
                  <CheckCircle2 className="h-4 w-4 shrink-0" /> {notice}
                </div>
              )}
              {jobRunning && (
                <div className="mb-4 flex items-center gap-2 rounded-lg border border-teal-100 bg-teal-50 p-3 text-sm text-teal-800">
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                  A Ali está montando um rascunho de plano. Recarregue a página em um minuto.
                </div>
              )}
              {jobFailed && (
                <div role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                  A Ali não conseguiu montar o último rascunho pedido{job?.reason ? `: ${job.reason}` : '.'} Peça de novo para a Ali ou gere o rascunho aqui.
                </div>
              )}
              {patient.pendingPlan && (
                <div className="mb-6 space-y-4 rounded-lg border border-amber-200 bg-amber-50/60 p-4">
                  <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                    <div>
                      <h4 className="font-medium text-amber-900">{patient.pendingPlan.source === 'ali' ? 'Novo rascunho montado pela Ali' : 'Novo rascunho do plano'}</h4>
                      <p className="text-sm text-amber-700">
                        O plano atual continua valendo para o paciente até você aprovar este.
                        {patient.pendingPlan.instructions ? ` Orientações: ${patient.pendingPlan.instructions}` : ''}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                      <ExcelDownloadButton build={buildPlanSheet(patient.pendingPlan, true)} label="Rascunho em Excel" className="text-xs h-9 px-3 bg-white" />
                      <Button onClick={handleApprovePending} className="bg-amber-600 hover:bg-amber-700 text-white border-0 flex-shrink-0">
                        <CheckCircle2 className="w-4 h-4 mr-2" />
                        Aprovar e substituir
                      </Button>
                    </div>
                  </div>
                  {patient.pendingPlan.days?.map((day, idx) => (
                    <div key={idx} className="space-y-3">
                      <h4 className="font-bold text-slate-800 border-b border-amber-200 pb-2">{day.name}</h4>
                      <PlanDayTotals day={day} />
                      {day.meals?.map((meal, mIdx) => (
                        <div key={mIdx} className="bg-white p-3 rounded-lg flex gap-4 items-start border border-amber-100">
                          <div className="bg-white px-2 py-1 rounded shadow-sm text-xs font-bold text-slate-700 flex items-center shrink-0 border border-slate-200">
                            <Clock className="h-3.5 w-3.5 mr-1 text-amber-600" /> {meal.time}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-sm text-slate-900">{meal.name}</p>
                            <p className="text-sm text-slate-600 mt-1">{Array.isArray(meal.items) ? meal.items.join(', ') : meal.items}</p>
                            <PlanMealTotals meal={meal} />
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                  <Button variant="outline" className="w-full text-red-600 hover:text-red-700 hover:bg-red-50" onClick={handleDiscardPending}>
                    Descartar rascunho novo
                  </Button>
                </div>
              )}
              {(planStatus === 'none' || replacing) && (
                <div className="mb-6 bg-emerald-50 rounded-lg p-6 border border-emerald-100 space-y-4">
                  <h3 className="font-medium text-emerald-900 flex items-center">
                    <Wand2 className="h-5 w-5 mr-2 text-emerald-600" />
                    Gerar Plano Personalizado com IA
                  </h3>
                  <p className="text-sm text-emerald-700">
                    A Inteligência Artificial criará um plano alimentar sob medida para o objetivo de <strong>{patient.objective || 'saúde e bem-estar'}</strong>.
                    {replacing && ' O plano atual continua valendo para o paciente até você aprovar o novo.'}
                  </p>
                  <Input
                    id="inst"
                    placeholder="Instruções adicionais (ex: Sem pimentão, dieta rica em fibras, intolerante a lactose...)"
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                  />
                  <Button onClick={handleGeneratePlan} disabled={generating} className="w-full bg-emerald-600 hover:bg-emerald-700 text-white">
                    {generating ? (
                      <>
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        Elaborando rascunho com a IA...
                      </>
                    ) : (
                      'Gerar Rascunho com IA'
                    )}
                  </Button>
                  {planError && <p role="alert" className="text-sm font-medium text-red-700">{planError}</p>}
                </div>
              )}

              {planStatus === 'approved' && currentPlan && (
                <div className="space-y-6">
                  {currentPlan.days?.map((day: any, idx: number) => (
                    <div key={idx} className="space-y-4">
                      <h4 className="font-bold text-slate-800 border-b pb-2">{day.name}</h4>
                      <PlanDayTotals day={day} />
                      {day.meals?.map((meal: any, mIdx: number) => (
                        <div key={mIdx} className="bg-slate-50 p-3 rounded-lg flex gap-4 items-start border border-slate-100">
                          <div className="bg-white px-2 py-1 rounded shadow-sm text-xs font-bold text-slate-700 flex items-center shrink-0 border border-slate-200">
                            <Clock className="h-3.5 w-3.5 mr-1 text-emerald-600" /> {meal.time}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-sm text-slate-900">{meal.name}</p>
                            <p className="text-sm text-slate-600 mt-1">{Array.isArray(meal.items) ? meal.items.join(', ') : meal.items}</p>
                            <PlanMealTotals meal={meal} />
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                  {!patient.pendingPlan && (
                    <Button variant="outline" className="w-full mt-4 text-slate-700" onClick={() => { setReplacing(!replacing); setPlanError(''); }}>
                      {replacing ? 'Manter o plano atual' : 'Gerar um novo plano'}
                    </Button>
                  )}
                </div>
              )}

              {planStatus === 'draft' && draftPlan && (
                <div className="space-y-6">
                  <div className="bg-amber-50 border border-amber-200 p-4 rounded-lg flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                    <div>
                      <h4 className="font-medium text-amber-900">{draftPlan.source === 'ali' ? 'Rascunho do plano montado pela Ali' : 'Rascunho do Plano Gerado'}</h4>
                      <p className="text-sm text-amber-700">
                        Apenas o nutricionista vê este rascunho. Clique em aprovar para disponibilizar ao paciente.
                        {draftPlan.instructions ? ` Orientações: ${draftPlan.instructions}` : ''}
                      </p>
                    </div>
                    <Button onClick={handleApprovePlan} className="bg-amber-600 hover:bg-amber-700 text-white border-0 flex-shrink-0">
                      <CheckCircle2 className="w-4 h-4 mr-2" />
                      Aprovar e Liberar
                    </Button>
                  </div>

                  {draftPlan.days?.map((day: any, idx: number) => (
                    <div key={idx} className="space-y-4">
                      <h4 className="font-bold text-slate-800 border-b pb-2">{day.name}</h4>
                      <PlanDayTotals day={day} />
                      {day.meals?.map((meal: any, mIdx: number) => (
                        <div key={mIdx} className="bg-slate-50 p-3 rounded-lg flex gap-4 items-start border border-slate-100">
                          <div className="bg-white px-2 py-1 rounded shadow-sm text-xs font-bold text-slate-700 flex items-center shrink-0 border border-slate-200">
                            <Clock className="h-3.5 w-3.5 mr-1 text-amber-600" /> {meal.time}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold text-sm text-slate-900">{meal.name}</p>
                            <p className="text-sm text-slate-600 mt-1">{Array.isArray(meal.items) ? meal.items.join(', ') : meal.items}</p>
                            <PlanMealTotals meal={meal} />
                          </div>
                        </div>
                      ))}
                    </div>
                  ))}
                  <Button variant="outline" className="w-full text-red-600 hover:text-red-700 hover:bg-red-50" onClick={handleDiscardPlan}>
                    Descartar Rascunho
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
