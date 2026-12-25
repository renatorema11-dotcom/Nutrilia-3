'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Button, Input } from '@/components/ui';
import { X, UserPlus, Users, Loader2, Copy, Check } from 'lucide-react';
import { createPatient, patientLimitNotice, Patient } from '@/lib/patients';

interface AddPatientModalProps {
  isOpen: boolean;
  onClose: () => void;
  onPatientAdded: (patient: Patient) => void;
}

export function AddPatientModal({ isOpen, onClose, onPatientAdded }: AddPatientModalProps) {
  const [loading, setLoading] = useState(false);
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    age: '',
    weight: '',
    height: '',
    targetWeight: '',
    bodyFat: '',
    objective: 'Emagrecimento'
  });
  const [error, setError] = useState('');
  const [createdPassword, setCreatedPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Aviso de que o plano da nutricionista não tem mais vaga; o que ela já digitou continua guardado.
  const [limitNotice, setLimitNotice] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    let current = true;
    void patientLimitNotice().then((notice) => { if (current) setLimitNotice(notice); });
    return () => { current = false; };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleClose = () => {
    setCreatedPassword(null);
    setCopied(false);
    setError('');
    onClose();
  };

  const handleCopy = async () => {
    if (!createdPassword) return;
    try {
      await navigator.clipboard.writeText(createdPassword);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // fallback: seleção manual
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!formData.name.trim()) {
      setError('Por favor, informe o nome do paciente.');
      return;
    }
    if (!formData.email.trim()) {
      setError('Por favor, informe o e-mail.');
      return;
    }
    if (!formData.age || Number(formData.age) <= 0) {
      setError('Por favor, informe uma idade válida.');
      return;
    }
    if (!formData.weight || Number(formData.weight) <= 0) {
      setError('Por favor, informe o peso atual em kg.');
      return;
    }
    if (!formData.height || Number(formData.height) <= 0) {
      setError('Por favor, informe a altura em cm.');
      return;
    }

    setLoading(true);
    try {
      // Confere de novo na hora de cadastrar: ela pode ter cadastrado outra pessoa com esta janela aberta.
      const notice = await patientLimitNotice();
      setLimitNotice(notice);
      if (notice) {
        // Com a senha do último cadastro ainda na tela, o aviso entra no formulário para não escondê-la.
        setError(notice);
        return;
      }
      const newPatient = await createPatient({
        name: formData.name.trim(),
        email: formData.email.trim(),
        age: Number(formData.age),
        weight: Number(formData.weight),
        height: Number(formData.height),
        targetWeight: formData.targetWeight ? Number(formData.targetWeight) : undefined,
        bodyFat: formData.bodyFat ? Number(formData.bodyFat) : undefined,
        objective: formData.objective
      });

      onPatientAdded(newPatient);
      setFormData({
        name: '',
        email: '',
        age: '',
        weight: '',
        height: '',
        targetWeight: '',
        bodyFat: '',
        objective: 'Emagrecimento'
      });
      if (newPatient.tempPassword) {
        setCreatedPassword(newPatient.tempPassword);
      } else {
        onClose();
      }
    } catch (err: any) {
      console.error('Erro ao adicionar paciente:', err);
      setError('Ocorreu um erro ao cadastrar o paciente. Tente novamente.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-sm animate-in fade-in duration-200">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden border border-slate-100 flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center text-emerald-700">
              <UserPlus className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900">Novo Paciente</h2>
              <p className="text-xs text-slate-500">Cadastre um paciente real no seu consultório</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="p-2 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors"
            type="button"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* A senha recém-criada tem prioridade: ela só aparece uma vez. */}
        {limitNotice && !createdPassword ? (
          <div className="p-6 space-y-5">
            <div role="alert" className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900">
              <Users className="w-5 h-5 mt-0.5 shrink-0" />
              <p className="text-sm">{limitNotice}</p>
            </div>
            <div className="flex items-center justify-end gap-3">
              <Button type="button" variant="outline" onClick={handleClose}>Fechar</Button>
              <Link href="/nutritionist/plano" onClick={handleClose}
                className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-4 py-2 font-medium text-white hover:bg-emerald-700">
                Ver os planos
              </Link>
            </div>
          </div>
        ) : (
        /* Body */
        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto flex-1">
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg">
              {error}
            </div>
          )}

          {createdPassword && (
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-lg space-y-2">
              <p className="text-sm font-semibold text-emerald-800">Paciente cadastrado com sucesso!</p>
              <p className="text-xs text-emerald-700">
                Senha temporária (copie agora — ela não será mostrada de novo):
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 px-3 py-2 bg-white border border-emerald-200 rounded font-mono text-sm tracking-wide text-emerald-900 select-all">
                  {createdPassword}
                </code>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="p-2 rounded-lg bg-emerald-100 text-emerald-700 hover:bg-emerald-200 transition-colors"
                  aria-label="Copiar senha"
                >
                  {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[10px] text-emerald-600">
                No primeiro login, o paciente será obrigado a criar a própria senha.
              </p>
            </div>
          )}

          <div className="space-y-1">
            <label className="text-xs font-semibold text-slate-700">Nome Completo *</label>
            <Input
              placeholder="Ex: Maria Rodrigues"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">E-mail *</label>
              <Input
                type="email"
                placeholder="paciente@exemplo.com"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                required
              />
              <p className="text-[10px] text-slate-500 mt-0.5">
                Será criada uma conta com uma <strong className="text-emerald-700">senha temporária única</strong>. O paciente deverá trocá-la no primeiro acesso.
              </p>
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">Idade (anos) *</label>
              <Input
                type="number"
                placeholder="Ex: 30"
                min="1"
                max="120"
                value={formData.age}
                onChange={(e) => setFormData({ ...formData, age: e.target.value })}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">Peso Atual (kg) *</label>
              <Input
                type="number"
                step="0.1"
                placeholder="Ex: 72.5"
                value={formData.weight}
                onChange={(e) => setFormData({ ...formData, weight: e.target.value })}
                required
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">Altura (cm) *</label>
              <Input
                type="number"
                placeholder="Ex: 168"
                value={formData.height}
                onChange={(e) => setFormData({ ...formData, height: e.target.value })}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">Meta de Peso (kg)</label>
              <Input
                type="number"
                step="0.1"
                placeholder="Ex: 65.0 (Opcional)"
                value={formData.targetWeight}
                onChange={(e) => setFormData({ ...formData, targetWeight: e.target.value })}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-700">% Gordura Inicial</label>
              <Input
                type="number"
                step="0.1"
                placeholder="Ex: 22.0 (Opcional)"
                value={formData.bodyFat}
                onChange={(e) => setFormData({ ...formData, bodyFat: e.target.value })}
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-semibold text-slate-700">Objetivo Principal *</label>
            <select
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              value={formData.objective}
              onChange={(e) => setFormData({ ...formData, objective: e.target.value })}
            >
              <option value="Emagrecimento">Emagrecimento</option>
              <option value="Ganho de Massa Muscular">Ganho de Massa Muscular</option>
              <option value="Reeducação Alimentar">Reeducação Alimentar</option>
              <option value="Performance Esportiva">Performance Esportiva</option>
              <option value="Saúde e Bem Estar">Saúde e Bem Estar</option>
            </select>
          </div>

          {/* Footer */}
          <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-3">
            <Button type="button" variant="outline" onClick={handleClose} disabled={loading}>
              Cancelar
            </Button>
            <Button type="submit" disabled={loading} className="bg-emerald-600 hover:bg-emerald-700 text-white min-w-[120px]">
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Salvando...
                </>
              ) : (
                'Cadastrar Paciente'
              )}
            </Button>
          </div>
        </form>
        )}
      </div>
    </div>
  );
}
