'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, Crown, Loader2, ShieldCheck, Sparkles } from 'lucide-react';
import { Button, Card, CardContent, Input } from '@/components/ui';
import { usePremium } from '@/components/premium';
import { ApiError, authFetch, postJson } from '@/lib/api-client';
import { FREE_FEATURES, PREMIUM_FEATURES, PREMIUM_GRACE_DAYS, PREMIUM_PRICE_LABEL, premiumUntil, validCpf } from '@/lib/premium';
import { PRIVACY_CONTACT } from '@/lib/privacy';

const dateLabel = (date: Date | null) => (date ? date.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' }) : '');
/** Vencimento como o servidor manda (AAAA-MM-DD), por extenso. */
const dayLabel = (day: string) => dateLabel(new Date(`${day}T12:00:00-03:00`));
const dayInBrasilia = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);

/** Plano Premium do paciente: o que ele libera, quanto custa, assinar e cancelar. O pagamento é feito no Asaas. */
export default function PremiumPage() {
  const { loading, active, premium } = usePremium();
  const [cpf, setCpf] = useState('');
  const [busy, setBusy] = useState<'' | 'assinar' | 'cancelar'>('');
  const [message, setMessage] = useState('');
  const [askCpf, setAskCpf] = useState(false);
  /** null = ainda não sei. Se a consulta falhar, o botão aparece e o servidor decide. */
  const [open, setOpen] = useState<boolean | null>(null);

  useEffect(() => {
    if (loading) return;
    authFetch('/api/premium', { cache: 'no-store' })
      .then(async (res) => setOpen(res.ok ? (await res.json()).open !== false : true))
      .catch(() => setOpen(true));
  }, [loading]);

  const subscribed = premium?.subscriptionActive === true;
  const until = premiumUntil(premium);
  const courtesy = typeof premium?.courtesyUntil === 'string' && Date.parse(premium.courtesyUntil) > Date.now();
  const today = dayInBrasilia(new Date());
  const nextCharge = subscribed && typeof premium?.nextCharge === 'string' ? premium.nextCharge : '';
  // Cancelou e ainda tem mês pago: pode assinar de novo, e a primeira cobrança só vence quando ele acabar (sem a tolerância).
  const paidUntil = typeof premium?.paidUntil === 'string' ? Date.parse(premium.paidUntil) : 0;
  const firstCharge = dayInBrasilia(new Date(Math.max(Date.now(), (paidUntil || 0) - PREMIUM_GRACE_DAYS * 86_400_000)));
  // Venceu e ainda não foi paga: o Premium segue só pelos dias de tolerância.
  const chargePassed = !!nextCharge && nextCharge < today;
  const overdue = active && chargePassed && firstCharge <= today;
  const canSubscribe = !loading && (!active || overdue || (!subscribed && !courtesy));
  // Quem já assinou alguma vez já é cliente no Asaas: não pede o CPF de novo, a não ser que o servidor peça.
  const needCpf = typeof premium?.subscriptionActive !== 'boolean' || askCpf;

  const subscribe = async () => {
    setMessage('');
    if (needCpf && !validCpf(cpf)) {
      setMessage('Confira o CPF: o Asaas pede o CPF de quem paga.');
      return;
    }
    setBusy('assinar');
    try {
      const data = await postJson('/api/premium', { action: 'assinar', ...(needCpf ? { cpf } : {}) });
      if (data.invoiceUrl && !(data.firstCharge > today)) {
        // O pagamento abre no site do Asaas; quando ele confirmar, o Premium liga sozinho nesta conta.
        window.location.href = data.invoiceUrl;
        return;
      }
      setMessage(data.active
        ? 'O seu pagamento foi confirmado: o Premium já está valendo.'
        : `Pronto. A primeira cobrança vence em ${dayLabel(data.firstCharge)} e chega por e-mail. Até lá, nada muda.`);
    } catch (error) {
      if (error instanceof ApiError && error.needCpf) setAskCpf(true);
      setMessage(error instanceof ApiError ? error.message : 'Não foi possível abrir o pagamento agora.');
    }
    setBusy('');
  };

  const cancel = async () => {
    const question = active
      ? `Cancelar a assinatura? O Premium continua até ${dateLabel(until) || 'o fim do mês pago'}.`
      : 'Cancelar a assinatura? Nada mais será cobrado.';
    if (!window.confirm(question)) return;
    setMessage('');
    setBusy('cancelar');
    try {
      await postJson('/api/premium', { action: 'cancelar' });
      setMessage('Assinatura cancelada. Nada mais será cobrado.');
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : 'Não foi possível cancelar agora.');
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-amber-700 flex items-center gap-1.5"><Crown className="w-4 h-4" /> <span translate="no">NutriAli Premium</span></p>
        <h1 className="text-2xl font-bold text-slate-800 mt-1">Mais recursos para o seu acompanhamento</h1>
        <p className="text-slate-600 mt-1">O seu plano, o chat com a nutricionista e a <span translate="no">Ali</span> por texto continuam grátis. O Premium soma as funções abaixo.</p>
      </div>

      {active && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-900">
          <p className="font-semibold flex items-center gap-2"><CheckCircle2 className="w-5 h-5" /> Seu Premium está ativo{until ? ` até ${dateLabel(until)}` : ''}.</p>
          <p className="text-sm mt-1">
            {overdue ? `A cobrança que venceu em ${dayLabel(nextCharge)} ainda não foi paga.`
              : nextCharge && !chargePassed ? `A próxima cobrança vence em ${dayLabel(nextCharge)} e chega por e-mail.`
                : subscribed ? 'A assinatura renova todo mês; a próxima cobrança chega por e-mail perto do vencimento.'
                  : courtesy ? 'É um Premium de cortesia do NutriAli.' : 'A assinatura foi cancelada: o Premium vale até o fim do mês pago.'}
          </p>
          {!courtesy && <p className="text-sm mt-1">O prazo inclui {PREMIUM_GRACE_DAYS} dias de tolerância depois do vencimento, para o pagamento compensar.</p>}
        </div>
      )}

      <Card>
        <CardContent className="space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-slate-700">Plano mensal</p>
              <p><span className="text-4xl font-extrabold text-slate-900">{PREMIUM_PRICE_LABEL}</span><span className="text-slate-500 font-medium">/mês</span></p>
            </div>
            <p className="text-sm text-slate-500">Sem fidelidade. Cancele quando quiser.</p>
          </div>

          <ul className="space-y-3">
            {PREMIUM_FEATURES.map((feature) => (
              <li key={feature.id} className="flex items-start gap-3">
                <Sparkles className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-slate-800">{feature.title}</p>
                  <p className="text-sm text-slate-600">{feature.text}</p>
                </div>
              </li>
            ))}
          </ul>

          {canSubscribe && open === false && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              As assinaturas do <span translate="no">Premium</span> abrem em breve. Até lá, tudo o que é grátis continua funcionando.
            </p>
          )}

          {canSubscribe && open && (
            <div className="space-y-3 border-t border-slate-200 pt-5">
              {!subscribed && firstCharge > today && (
                <p className="text-sm text-slate-700">Assinando de novo, hoje você não paga nada. A primeira cobrança vence em <strong>{dayLabel(firstCharge)}</strong>, quando acabar o mês que você já pagou.</p>
              )}
              {needCpf && (
                <Input id="cpf" label="CPF de quem vai pagar" placeholder="000.000.000-00" maxLength={14} value={cpf} onChange={(e) => setCpf(e.target.value)} />
              )}
              <Button onClick={subscribe} disabled={!!busy} className="w-full bg-amber-600 hover:bg-amber-700 text-white gap-2">
                {busy === 'assinar' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Crown className="w-4 h-4" />}
                {subscribed ? 'Abrir o pagamento em aberto' : `Assinar por ${PREMIUM_PRICE_LABEL}/mês`}
              </Button>
              <p className="text-xs text-slate-500 flex items-start gap-1.5">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                O pagamento é feito no site seguro do Asaas, por Pix, cartão ou boleto. O CPF vai só para o Asaas, para a cobrança. O Premium liga assim que o pagamento é confirmado (no Pix, na hora). Nada é cobrado sem você abrir a fatura e pagar, e a Ali não faz pagamentos.
              </p>
            </div>
          )}

          {subscribed && (
            <Button variant="outline" onClick={cancel} disabled={!!busy} className="w-full sm:w-auto">
              {busy === 'cancelar' && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
              Cancelar a assinatura
            </Button>
          )}

          {message && <p role="status" className="text-sm font-medium text-slate-700">{message}</p>}
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <p className="font-semibold text-slate-800 mb-3">Bom saber</p>
          <ul className="space-y-3 text-sm text-slate-700">
            <li><strong>{PREMIUM_GRACE_DAYS} dias de tolerância.</strong> Se a mensalidade atrasar, o Premium ainda vale por {PREMIUM_GRACE_DAYS} dias depois do vencimento, para o Pix ou o boleto compensar.</li>
            <li>
              <strong>Desistiu?</strong> Em até 7 dias da contratação você recebe o dinheiro de volta: cancele a assinatura aqui e escreva para{' '}
              <a href={`mailto:${PRIVACY_CONTACT}?subject=${encodeURIComponent('Desistência do NutriAli Premium')}`} className="font-semibold text-teal-700 underline">{PRIVACY_CONTACT}</a> com o e-mail da sua conta.
            </li>
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <p className="font-semibold text-slate-800 mb-3">Sempre grátis</p>
          <ul className="grid sm:grid-cols-2 gap-2">
            {FREE_FEATURES.map((item) => (
              <li key={item} className="flex items-start gap-2 text-sm text-slate-700"><CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0 mt-0.5" /> {item}</li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
