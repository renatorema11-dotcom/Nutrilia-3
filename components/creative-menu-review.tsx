'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import Markdown from 'react-markdown';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Loader2, Pencil, Sparkles } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, Button } from '@/components/ui';
import { authFetch } from '@/lib/api-client';
import type { MenuToReview } from '@/lib/creative-menus';

// Os mesmos limites de lib/creative-menus.ts (o servidor confere de novo).
const TEXT_MAX = 8000;
const NOTE_MAX = 500;

type Decision = { id: string; action: 'aprovar'; text?: string } | { id: string; action: 'recusar'; note?: string };

/**
 * Cardápios que os pacientes pediram à IA e que esperam a nutricionista. Nada chega ao paciente sem a aprovação dela.
 * Sem pedidos esperando, não ocupa espaço na tela. Com patientId, mostra só os desse paciente (no prontuário).
 */
export function CreativeMenuReview({ patientId }: { patientId?: string }) {
  const [menus, setMenus] = useState<MenuToReview[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await authFetch(`/api/nutritionist/creative-menus${patientId ? `?patientId=${encodeURIComponent(patientId)}` : ''}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(data?.menus)) throw new Error('falha');
      setMenus(data.menus);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [patientId]);

  useEffect(() => { load(); }, [load]);

  /** Devolve a mensagem de erro para o cartão do cardápio mostrar, ou '' quando deu certo. */
  const decide = async (menu: MenuToReview, decision: Decision): Promise<string> => {
    setMessage('');
    const res = await authFetch('/api/nutritionist/creative-menus', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(decision),
    }).catch(() => null);
    const data = res ? await res.json().catch(() => null) : null;
    const error = typeof data?.error === 'string' ? data.error : 'Não foi possível gravar a decisão agora. Tente de novo em instantes.';
    if (res && (res.status === 404 || res.status === 409)) {
      // Decidido em outra aba, ou o paciente trocou de nutricionista: a lista volta como está agora.
      setMessage(error);
      await load();
      return '';
    }
    if (!res || !res.ok) return error;
    setMenus((list) => list.filter((item) => item.id !== menu.id));
    setMessage(decision.action === 'aprovar'
      ? `Cardápio aprovado. ${menu.patientName} já pode ver em "Meu Plano".`
      : `Cardápio recusado. ${menu.patientName} não vê o texto${decision.note ? ', só o seu recado' : ''}.`);
    return '';
  };

  if (!menus.length && !message && !loadError) return null;

  return (
    <Card>
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center text-slate-800">
          <Sparkles className="w-5 h-5 mr-2 text-teal-600" />
          Cardápios para você conferir{menus.length ? ` (${menus.length})` : ''}
        </CardTitle>
        <p className="mt-1 text-xs text-slate-500">
          {patientId ? 'Este paciente pediu' : 'Seus pacientes pediram'} uma sugestão à inteligência artificial. Ela é só um apoio: confira, ajuste se precisar e aprove. Sem a sua aprovação, o cardápio não aparece para o paciente.
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {message && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{message}</p>}
        {loadError && (
          <div className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm text-red-700">Não foi possível carregar os cardápios que esperam a sua conferência.</p>
            <Button variant="outline" onClick={load} className="h-8 px-3 text-xs">Tentar de novo</Button>
          </div>
        )}
        {menus.map((menu) => <MenuItem key={menu.id} menu={menu} showPatient={!patientId} onDecide={(decision) => decide(menu, decision)} />)}
      </CardContent>
    </Card>
  );
}

function MenuItem({ menu, showPatient, onDecide }: { menu: MenuToReview; showPatient: boolean; onDecide: (decision: Decision) => Promise<string> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(menu.text);
  const [editing, setEditing] = useState(false);
  const [refusing, setRefusing] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const send = async (decision: Decision) => {
    if (busy) return;
    setBusy(true);
    setError('');
    const problem = await onDecide(decision);
    setError(problem);
    setBusy(false);
  };

  // O texto só vai junto quando ela mexeu nele; senão vale o que está guardado.
  const approve = () => send({ id: menu.id, action: 'aprovar', ...(text !== menu.text ? { text } : {}) });
  const refuse = () => send({ id: menu.id, action: 'recusar', ...(note.trim() ? { note } : {}) });

  return (
    <article className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          {showPatient && (
            <Link href={`/nutritionist/patients/${menu.patientId}`} className="font-semibold text-slate-900 hover:text-emerald-700 hover:underline">{menu.patientName}</Link>
          )}
          <p className="text-xs text-slate-500">Pedido em {new Date(menu.createdAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</p>
        </div>
        <Button variant="outline" onClick={() => setOpen(!open)} className="h-8 px-3 text-xs border-slate-200">
          {open ? <><ChevronUp className="mr-1 h-4 w-4" /> Fechar</> : <><ChevronDown className="mr-1 h-4 w-4" /> Conferir o cardápio</>}
        </Button>
      </div>

      <p className="whitespace-pre-line break-words text-sm text-slate-700">
        {menu.request ? <><span className="font-medium">O que pediu:</span> {menu.request}</> : 'Não deixou observações no pedido.'}
      </p>

      {menu.alerts.length ? (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <ul className="space-y-0.5" aria-label="Alertas da ficha clínica">{menu.alerts.map((alert) => <li key={alert}>{alert}</li>)}</ul>
        </div>
      ) : !menu.notes && (
        <p className="text-xs text-slate-500">A ficha clínica não tem alergias, intolerâncias, restrições, condições nem medicamentos anotados. Se houver algum, anote na ficha e confira o cardápio antes de aprovar.</p>
      )}

      {menu.notes && (
        <p className="whitespace-pre-line break-words rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span className="font-medium">Observações da ficha (a IA não leu):</span> {menu.notes}
        </p>
      )}

      {menu.flags.length > 0 && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">O cardápio cita itens que estão na ficha:</p>
            <ul className="space-y-0.5">{menu.flags.map((flag) => <li key={flag}>{flag}</li>)}</ul>
          </div>
        </div>
      )}

      {open && (
        <div className="space-y-3 border-t border-slate-100 pt-3">
          {editing ? (
            <div className="space-y-1">
              <label htmlFor={`menu-text-${menu.id}`} className="text-xs font-medium text-slate-600">Texto do cardápio</label>
              <textarea id={`menu-text-${menu.id}`} value={text} maxLength={TEXT_MAX} rows={14} disabled={busy} onChange={(e) => setText(e.target.value)}
                className="w-full rounded-lg border border-slate-200 p-3 text-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-100" />
              <p className="text-xs text-slate-500">Comece cada refeição com ## e o horário entre parênteses, como em &quot;## Almoço (12:30)&quot;, e use um hífen por alimento. Assim o paciente consegue marcar cada refeição.</p>
            </div>
          ) : (
            <div className="markdown-body space-y-3 rounded-lg border border-slate-100 bg-slate-50/70 p-4 text-sm text-slate-700"><Markdown>{text}</Markdown></div>
          )}

          {refusing ? (
            <div className="space-y-2">
              <label htmlFor={`menu-note-${menu.id}`} className="text-xs font-medium text-slate-600">Recado para o paciente (opcional)</label>
              <textarea id={`menu-note-${menu.id}`} value={note} maxLength={NOTE_MAX} rows={2} disabled={busy} onChange={(e) => setNote(e.target.value)}
                placeholder="Ex.: prefiro conversar com você na consulta antes de mudar o cardápio."
                className="w-full rounded-lg border border-slate-200 p-2 text-sm focus:border-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-100" />
              <div className="flex flex-wrap gap-2">
                <Button variant="danger" onClick={refuse} disabled={busy} className="h-9 px-3 text-sm">
                  {busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Confirmar a recusa
                </Button>
                <Button variant="outline" onClick={() => setRefusing(false)} disabled={busy} className="h-9 px-3 text-sm border-slate-200">Voltar</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button onClick={approve} disabled={busy || !text.trim()} className="h-9 px-3 text-sm bg-emerald-600 hover:bg-emerald-700">
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <CheckCircle2 className="mr-1 h-4 w-4" />} Aprovar
              </Button>
              <Button variant="outline" onClick={() => setEditing(!editing)} disabled={busy} className="h-9 px-3 text-sm border-slate-200">
                <Pencil className="mr-1 h-4 w-4" /> {editing ? 'Ver como fica' : 'Editar o texto'}
              </Button>
              <Button variant="outline" onClick={() => setRefusing(true)} disabled={busy} className="h-9 px-3 text-sm border-slate-200 text-red-600 hover:text-red-700">Recusar</Button>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        </div>
      )}
    </article>
  );
}
