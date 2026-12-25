'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Crown, Loader2, ShieldCheck } from 'lucide-react';
import { useAuth } from '@/components/auth-provider';
import { ApiError, postJson } from '@/lib/api-client';
import { NUTRI_PLANS, type PaidTier } from '@/lib/plans';
import { Card, CardContent, Button, Input } from '@/components/ui';

type Target = 'patient' | 'nutritionist';

/** Tela do responsável pelo NutriAli: cortesia de Premium (paciente) ou de plano pago (nutricionista): piloto, testes, parcerias. */
export default function CourtesyPage() {
  const { user, role, ready } = useAuth();
  const [target, setTarget] = useState<Target>('patient');
  const [tier, setTier] = useState<PaidTier>('pro');
  const [email, setEmail] = useState('');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const choose = (value: Target) => { setTarget(value); setNotice(''); setError(''); };

  const save = async (value: number) => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const data = await postJson('/api/admin/premium', { email, days: value, ...(target === 'nutritionist' ? { target, tier } : {}) });
      setNotice(data.until
        ? `${data.name} tem ${target === 'nutritionist' ? `o plano ${NUTRI_PLANS[tier].name}` : 'Premium'} de cortesia até ${new Date(data.until).toLocaleDateString('pt-BR')}.`
        : `A cortesia de ${data.name} foi retirada.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não foi possível salvar agora.');
    } finally {
      setBusy(false);
    }
  };

  if (!ready) {
    return <div className="min-h-screen flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-teal-600" /></div>;
  }

  const tab = (value: Target, label: string) => (
    <button type="button" onClick={() => choose(value)} disabled={busy} aria-pressed={target === value}
      className={`flex-1 rounded-md py-1.5 ${target === value ? 'bg-white shadow-sm text-teal-700' : 'text-slate-600'}`}>{label}</button>
  );

  return (
    <div className="min-h-screen px-4 py-8">
      <div className="mx-auto w-full max-w-xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-teal-700 font-semibold text-xs uppercase tracking-wider mb-1">
              <ShieldCheck className="w-4 h-4" /> Responsável pelo NutriAli
            </div>
            <h1 className="text-2xl font-bold text-slate-800">Cortesia</h1>
            <p className="text-sm text-slate-600">Libera sem cobrança, por alguns dias, o Premium de um paciente ou o plano de uma nutricionista.</p>
          </div>
          <Link href={role ? `/${role}` : '/login'} className="inline-flex items-center gap-1.5 text-sm font-medium text-teal-700 hover:text-teal-800">
            <ArrowLeft className="w-4 h-4" />
            {role ? 'Voltar ao painel' : 'Entrar'}
          </Link>
        </div>

        {!user ? (
          <p className="text-sm text-slate-600">Entre com a sua conta para continuar.</p>
        ) : (
          <Card className="bg-white">
            <CardContent className="p-5 space-y-4">
              <div className="flex bg-slate-100 p-1 rounded-lg text-sm font-medium">
                {tab('patient', 'Paciente')}
                {tab('nutritionist', 'Nutricionista')}
              </div>
              <Input id="premium-email" label={target === 'patient' ? 'E-mail do paciente' : 'E-mail da nutricionista'} type="email"
                placeholder={target === 'patient' ? 'paciente@exemplo.com' : 'nutricionista@exemplo.com'} value={email} onChange={(e) => setEmail(e.target.value)} />
              {target === 'nutritionist' && (
                <div className="space-y-1">
                  <label htmlFor="cortesia-plano" className="block text-sm font-medium text-slate-700">Plano</label>
                  <select id="cortesia-plano" value={tier} onChange={(e) => setTier(e.target.value as PaidTier)}
                    className="w-full rounded-lg bg-white border border-slate-300 px-3 py-2 text-slate-900 h-[42px]">
                    {(['pro', 'advanced'] as const).map((value) => <option key={value} value={value}>{NUTRI_PLANS[value].name} ({NUTRI_PLANS[value].patientsLabel.toLowerCase()})</option>)}
                  </select>
                </div>
              )}
              <Input id="premium-days" label="Por quantos dias" type="number" min={1} max={366} value={days} onChange={(e) => setDays(e.target.value)} />
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => save(Number(days))} disabled={busy || !email || !(Number(days) >= 1)} className="gap-1.5 bg-amber-600 hover:bg-amber-700 text-white">
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Crown className="w-4 h-4" />}
                  Dar cortesia
                </Button>
                <Button variant="outline" onClick={() => save(0)} disabled={busy || !email} className="border-slate-300">
                  Retirar cortesia
                </Button>
              </div>
              {notice && <p role="status" className="text-sm font-medium text-emerald-700">{notice}</p>}
              {error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}
              <p className="text-xs text-slate-500">
                {target === 'patient'
                  ? 'A cortesia não mexe na assinatura paga: se o paciente também pagar, vale o prazo mais longo.'
                  : 'A cortesia não mexe na assinatura paga. Uma cortesia nova troca a anterior. Se ela assinar durante a cortesia, a primeira cobrança vence quando a cortesia acabar.'}
              </p>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
