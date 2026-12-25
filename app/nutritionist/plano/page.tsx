'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CreditCard, Loader2, Mic, ShieldCheck, Users } from 'lucide-react';
import { useAuth } from '@/components/auth-provider';
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from '@/components/ui';
import { ApiError, authFetch, postJson } from '@/lib/api-client';
import { NUTRI_PLANS, type NutriTier, type PaidTier } from '@/lib/plans';
import { PREMIUM_GRACE_DAYS } from '@/lib/premium';
import { PRIVACY_CONTACT } from '@/lib/privacy';

interface PlanInfo {
  tier: NutriTier;
  until: string | null;
  subscribedTier: PaidTier | null;
  /** Vencimento da próxima cobrança (AAAA-MM-DD). Não é o prazo: o prazo tem a tolerância e os dias extras. */
  nextCharge: string | null;
  /** Dias que vieram da subida do Profissional e ficam no fim da assinatura. */
  extraDays: number;
  courtesy: boolean;
  patients: number;
  maxPatients: number | null;
  canAdd: boolean;
  voice: { limitSeconds: number; usedSeconds: number; remainingSeconds: number; period: 'month' | 'once' };
  /** Se assinar agora: quando vence a primeira cobrança e quantos dias do Profissional viram crédito. */
  offers: Record<PaidTier, { firstCharge: string; creditDays: number }>;
  needDocument: boolean;
  configured: boolean;
}

const RANK: Record<NutriTier, number> = { free: 0, pro: 1, advanced: 2 };
const TIERS: NutriTier[] = ['free', 'pro', 'advanced'];
const ali = <span translate="no">Ali</span>;
const dateBr = (day: string) => day.slice(0, 10).split('-').reverse().join('/');
const dayInBrasilia = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

/** Barra de uso (os números já estão escritos ao lado). */
function Meter({ used, limit }: { used: number; limit: number }) {
  const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div aria-hidden="true" className="mt-3 h-2 rounded-full bg-slate-200 overflow-hidden">
      <div className={`h-full rounded-full ${percent >= 100 ? 'bg-amber-500' : 'bg-teal-600'}`} style={{ width: `${percent}%` }} />
    </div>
  );
}

/** "Meu plano" da nutricionista: plano atual, pacientes e voz usados, assinar, trocar e cancelar. O pagamento é no Asaas. */
export default function MyPlanPage() {
  const { user } = useAuth();
  const [info, setInfo] = useState<PlanInfo | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  /** O que está esperando a confirmação dela, no próprio cartão: assinar um plano ou cancelar. */
  const [confirming, setConfirming] = useState<PaidTier | 'cancelar' | null>(null);
  const [payerDocument, setPayerDocument] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/nutritionist/plan', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) { setError(typeof data?.error === 'string' ? data.error : 'Não foi possível carregar o seu plano agora.'); return; }
      setInfo(data);
    } catch {
      setError('Não foi possível carregar o seu plano agora.');
    }
  }, []);

  useEffect(() => { if (user) load(); }, [user, load]);

  // Voltou do Asaas pelo botão do navegador: a página reaparece como estava, então confere de novo.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setBusy(false);
      setConfirming(null);
      load();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [load]);

  if (!info) {
    return (
      <div className="p-8 text-center text-slate-500">
        {error ? (
          <div className="space-y-3">
            <p role="alert" className="text-red-700">{error}</p>
            <Button variant="outline" onClick={() => { setError(''); load(); }}>Tentar de novo</Button>
          </div>
        ) : <Loader2 className="w-6 h-6 animate-spin mx-auto text-teal-600" />}
      </div>
    );
  }

  const { tier, subscribedTier, voice, offers } = info;
  const plan = NUTRI_PLANS[tier];
  const until = info.until ? dateBr(dayInBrasilia(new Date(info.until))) : '';
  const waitingPayment = subscribedTier !== null && RANK[subscribedTier] > RANK[tier];
  const scheduled = subscribedTier !== null && RANK[subscribedTier] < RANK[tier];
  const today = dayInBrasilia(new Date());
  const chargePassed = info.nextCharge !== null && info.nextCharge < today;
  /** O mês pago ainda não acabou, sem contar a tolerância e os dias extras: nada a pagar agora. */
  const monthPaid = !!info.until && !info.courtesy && dayInBrasilia(new Date(Date.parse(info.until) - (PREMIUM_GRACE_DAYS + info.extraDays) * 86_400_000)) > today;
  /** Venceu e ainda não foi paga: o plano segue só pelos dias de tolerância. */
  const overdue = subscribedTier !== null && !waitingPayment && chargePassed && !monthPaid;

  const open = (target: PaidTier | 'cancelar') => { setError(''); setNotice(''); setConfirming(target); };

  const subscribe = async (target: PaidTier) => {
    if (busy) return;
    const digits = payerDocument.replace(/\D/g, '');
    if (info.needDocument && digits.length !== 11 && digits.length !== 14) {
      setError('Confira o CPF ou o CNPJ: o Asaas pede o documento de quem paga.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await postJson('/api/nutritionist/plan', { action: 'assinar', tier: target, ...(info.needDocument ? { document: payerDocument } : {}) });
      if (data.invoiceUrl && !(data.firstCharge > today)) {
        // O pagamento abre no site do Asaas; quando ele confirmar, o plano muda sozinho nesta conta.
        window.location.href = data.invoiceUrl;
        return;
      }
      setConfirming(null);
      setNotice(data.active
        ? `O seu pagamento foi confirmado: o ${NUTRI_PLANS[target].name} já está valendo.`
        : `Pronto. A primeira cobrança do ${NUTRI_PLANS[target].name} vence em ${dateBr(data.firstCharge)} e chega por e-mail. Até lá, nada muda.`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível abrir o pagamento agora. Tente de novo em instantes.');
      await load();
    }
    setBusy(false);
  };

  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await postJson('/api/nutritionist/plan', { action: 'cancelar' });
      setConfirming(null);
      setNotice(`Assinatura cancelada. Nada mais será cobrado.${tier === 'free' ? '' : ` O ${plan.name} vale até ${until}.`}`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível cancelar agora. Tente de novo em instantes.');
    }
    setBusy(false);
  };

  const situation = () => {
    if (tier === 'free') return 'Sem cobrança e sem prazo.';
    if (info.courtesy) return `Cortesia do NutriAli até ${until}.`;
    if (scheduled) return `Vale até ${until}. Depois entra o ${NUTRI_PLANS[subscribedTier].name}, que você já assinou.`;
    if (subscribedTier) return `Vale até ${until} e renova a cada mês pago.`;
    return `Vale até ${until}. Sem assinatura ativa: nada mais será cobrado e, no fim do que já está pago, entra o Grátis.`;
  };

  /** A próxima cobrança vem separada do prazo, porque as datas não são iguais. */
  const chargeNote = () => {
    if (!subscribedTier || waitingPayment) return '';
    const { priceLabel } = NUTRI_PLANS[subscribedTier];
    if (!info.nextCharge || (chargePassed && !overdue)) return 'A cobrança chega por e-mail perto do vencimento.';
    if (overdue) return `A cobrança de ${priceLabel} que venceu em ${dateBr(info.nextCharge)} ainda não foi paga.`;
    return `Próxima cobrança: ${priceLabel} em ${dateBr(info.nextCharge)}. Ela chega por e-mail.`;
  };

  /** Por que o prazo passa da próxima cobrança. */
  const deadlineNote = () => {
    if (tier === 'free' || info.courtesy) return '';
    const grace = `O prazo inclui ${PREMIUM_GRACE_DAYS} dias de tolerância depois do vencimento, para o pagamento compensar.`;
    if (!info.extraDays || subscribedTier !== tier) return grace;
    return `${grace} ${info.extraDays === 1 ? 'O dia extra da troca de plano fica' : `Os ${info.extraDays} dias extras da troca de plano ficam`} no fim da assinatura e não adia${info.extraDays === 1 ? '' : 'm'} a cobrança.`;
  };

  const alert = error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>;

  /** Confirmação de assinar ou trocar, dentro do cartão do plano: o que será cobrado, quando, e o que muda. */
  const confirmPlan = (target: PaidTier) => {
    const wanted = NUTRI_PLANS[target];
    const { firstCharge, creditDays } = offers[target];
    const later = firstCharge > today;
    return (
      <form onSubmit={(event) => { event.preventDefault(); subscribe(target); }} className="space-y-3 border-t border-slate-200 pt-4 text-sm text-slate-700">
        {later ? (
          <p>Hoje você não paga nada. A primeira cobrança, de {wanted.priceLabel}, vence em <strong>{dateBr(firstCharge)}</strong>, quando acabar o que já vale na sua conta{info.courtesy ? '' : `, sem contar os ${PREMIUM_GRACE_DAYS} dias de tolerância`}. Até lá, nada muda.</p>
        ) : (
          <p>Você paga <strong>{wanted.priceLabel} hoje</strong> e depois todo mês. O {wanted.name} começa quando o pagamento é confirmado (no Pix, na hora).</p>
        )}
        {!later && creditDays > 0 && (
          <p>O que falta do Profissional não se perde: vira {creditDays === 1 ? '1 dia a mais' : `${creditDays} dias a mais`} no Avançado. Esse tempo fica no fim da assinatura: não adia a próxima cobrança, que vence daqui a um mês.</p>
        )}
        {subscribedTier && subscribedTier !== target && <p>A assinatura do {NUTRI_PLANS[subscribedTier].name} é encerrada: você não paga as duas.</p>}
        {wanted.maxPatients !== null && info.patients > wanted.maxPatients && (
          <p>Você tem {info.patients} pacientes e o {wanted.name} vale para até {wanted.maxPatients}. Todos continuam na sua lista; só não dá para cadastrar novos.</p>
        )}
        {info.needDocument && (
          <Input id="plano-documento" label="CPF ou CNPJ de quem vai pagar" placeholder="000.000.000-00" maxLength={18} value={payerDocument} onChange={(e) => setPayerDocument(e.target.value)} />
        )}
        {alert}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />} {later ? 'Confirmar' : 'Ir para o pagamento'}
          </Button>
          <Button variant="outline" onClick={() => { setConfirming(null); setError(''); }} disabled={busy} className="border-slate-300">Voltar</Button>
        </div>
      </form>
    );
  };

  const confirmCancel = (
    <div className="space-y-3 text-sm text-slate-700">
      <p>
        Cancelar a assinatura? Nada mais será cobrado.{' '}
        {tier === 'free' ? 'Você continua no Grátis.' : `O ${plan.name} vale até ${until} e, no fim do que já está pago, entra o Grátis.`} Nenhum paciente sai da sua lista.
      </p>
      {alert}
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" onClick={cancel} disabled={busy}>
          {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />} Cancelar a assinatura
        </Button>
        <Button variant="outline" onClick={() => { setConfirming(null); setError(''); }} disabled={busy} className="border-slate-300">Manter a assinatura</Button>
      </div>
    </div>
  );

  /** O que dá para fazer em cada cartão, conforme o plano que vale agora e o que está assinado. */
  const action = (target: NutriTier) => {
    if (target === 'free') {
      return tier !== 'free' && <p className="text-sm text-slate-600">{subscribedTier ? 'Para voltar ao Grátis, cancele a assinatura no fim desta página.' : 'Entra sozinho quando acabar o que já vale na sua conta.'}</p>;
    }
    if (confirming === target) return confirmPlan(target);
    if (subscribedTier === target) {
      if (scheduled) return <p className="text-sm text-slate-600">Já assinado: entra quando o {plan.name} acabar, em {until}.</p>;
      if (!waitingPayment && !overdue) return null;
      return (
        <Button onClick={() => subscribe(target)} disabled={busy || !info.configured} className="w-full">
          {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />} Abrir o pagamento
        </Button>
      );
    }
    const label = target === tier ? `Continuar no ${plan.name}` : tier === 'free' && !subscribedTier ? `Assinar o ${NUTRI_PLANS[target].name}` : `Mudar para o ${NUTRI_PLANS[target].name}`;
    return <Button onClick={() => open(target)} disabled={busy || !info.configured} className="w-full">{label}</Button>;
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2"><CreditCard className="w-6 h-6 text-teal-600" /> Meu plano</h1>
        <p className="text-slate-600 mt-1">Sem comissão e sem fidelidade. O plano acompanha o tamanho da sua carteira de pacientes, e você muda quando quiser.</p>
      </div>

      {!info.configured && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">As assinaturas abrem em breve. Até lá, o seu plano atual continua valendo. Precisa de mais pacientes ou de mais voz antes disso? Escreva para <a href={`mailto:${PRIVACY_CONTACT}`} className="font-semibold underline">{PRIVACY_CONTACT}</a>.</p>
      )}
      {waitingPayment && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          Falta o pagamento do {NUTRI_PLANS[subscribedTier].name}. Ele começa assim que o Asaas confirmar (no Pix, na hora). Se você já pagou, atualize a página em instantes; no cartão, o Asaas às vezes analisa o pagamento antes.
        </p>
      )}
      {notice && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">{notice}</p>}
      {!confirming && alert}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardContent>
            <p className="text-sm font-medium text-slate-500 flex items-center gap-1.5"><CreditCard className="w-4 h-4" /> Plano atual</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{plan.name}</p>
            <p className="text-xs text-slate-500 mt-1">{situation()}</p>
            {chargeNote() && <p className={`text-xs mt-1 font-medium ${overdue ? 'text-amber-700' : 'text-slate-700'}`}>{chargeNote()}</p>}
            {deadlineNote() && <p className="text-xs text-slate-500 mt-1">{deadlineNote()}</p>}
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <p className="text-sm font-medium text-slate-500 flex items-center gap-1.5"><Users className="w-4 h-4" /> Pacientes</p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{info.patients}{info.maxPatients === null ? '' : ` de ${info.maxPatients}`}</p>
            {info.maxPatients !== null && <Meter used={info.patients} limit={info.maxPatients} />}
            <p className="text-xs text-slate-500 mt-1">
              {info.maxPatients === null ? 'Sem limite no seu plano.' : info.canAdd ? 'Ainda cabem pacientes novos.' : 'Para cadastrar mais, mude de plano. Quem já está na lista continua normalmente.'}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <p className="text-sm font-medium text-slate-500 flex items-center gap-1.5"><Mic className="w-4 h-4" /> <span>Voz da {ali}</span></p>
            <p className="mt-1 text-2xl font-bold text-slate-900">{Math.ceil(voice.usedSeconds / 60)} de {Math.round(voice.limitSeconds / 60)} min</p>
            <Meter used={voice.usedSeconds} limit={voice.limitSeconds} />
            <p className="text-xs text-slate-500 mt-1">
              {voice.period === 'once' ? 'Para experimentar, uma vez só.' : 'Usados neste mês; recomeça no dia 1º.'} Conta a sua voz e a dos seus pacientes; quem tem Premium gasta primeiro os minutos dele. Por texto, não gasta minutos.
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {TIERS.map((item) => {
          const option = NUTRI_PLANS[item];
          return (
            <Card key={item} className={item === tier ? 'ring-2 ring-teal-500' : ''}>
              <CardContent className="space-y-4">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-bold text-slate-800">{option.name}</h2>
                    {item === tier && <Badge variant="success">Plano atual</Badge>}
                  </div>
                  <p className="mt-1"><span className="text-3xl font-extrabold text-slate-900">{option.priceLabel}</span>{option.price > 0 && <span className="text-slate-500 font-medium">/mês</span>}</p>
                </div>
                <ul className="space-y-2 text-sm text-slate-700">
                  <li className="flex items-start gap-2"><CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" /> {option.patientsLabel}</li>
                  <li className="flex items-start gap-2">
                    <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" />
                    <span>{option.voiceMinutes} minutos de voz da {ali} {item === 'free' ? 'para experimentar' : 'por mês'}</span>
                  </li>
                  <li className="flex items-start gap-2"><CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" /> <span>{ali} por texto, sem gastar minutos</span></li>
                  <li className="flex items-start gap-2"><CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" /> Consultas pagas pelo app, sem comissão</li>
                </ul>
                {action(item)}
              </CardContent>
            </Card>
          );
        })}
      </div>

      {subscribedTier && (
        <Card>
          <CardContent>
            {confirming === 'cancelar' ? confirmCancel : (
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <p className="text-sm text-slate-700">Você assina o <strong>{NUTRI_PLANS[subscribedTier].name}</strong>, por {NUTRI_PLANS[subscribedTier].priceLabel} ao mês.</p>
                <Button variant="outline" onClick={() => open('cancelar')} disabled={busy} className="border-slate-300 shrink-0">Cancelar a assinatura</Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle>Bom saber</CardTitle></CardHeader>
        <CardContent>
          <ul className="space-y-3 text-sm text-slate-700">
            <li><strong>Sem comissão.</strong> A consulta que o paciente paga pelo app fica toda com você, menos a taxa do pagamento (Pix, boleto ou cartão), que é do Asaas.</li>
            <li><strong>Sem fidelidade.</strong> Cancele quando quiser, aqui mesmo. O plano vale até o fim do mês já pago.</li>
            <li><strong>{PREMIUM_GRACE_DAYS} dias de tolerância.</strong> Se a mensalidade atrasar, o plano ainda vale por {PREMIUM_GRACE_DAYS} dias depois do vencimento, para o Pix ou o boleto compensar.</li>
            <li><strong>Ninguém sai da sua lista.</strong> Passar do limite do plano não corta quem já é seu paciente: só não dá para cadastrar novos.</li>
            <li>
              <strong>Desistiu?</strong> Em até 7 dias da contratação você recebe o dinheiro de volta: cancele a assinatura aqui e escreva para{' '}
              <a href={`mailto:${PRIVACY_CONTACT}?subject=${encodeURIComponent('Desistência do plano do NutriAli')}`} className="font-semibold text-teal-700 underline">{PRIVACY_CONTACT}</a> com o e-mail da sua conta.
            </li>
          </ul>
          <p className="mt-4 text-xs text-slate-500 flex items-start gap-1.5">
            <ShieldCheck className="w-4 h-4 shrink-0" />
            O pagamento é feito no site seguro do Asaas, por Pix, cartão ou boleto. O CPF ou CNPJ vai só para o Asaas, para a cobrança.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
