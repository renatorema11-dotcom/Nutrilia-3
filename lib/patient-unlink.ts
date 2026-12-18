// A nutricionista tira um paciente da lista dela. Somente no servidor.
// O paciente não é apagado: a conta, o login e o prontuário continuam dele, e ele pode escolher outra nutricionista
// em "Meu Nutricionista". Só o vínculo acaba: a partir daí ela deixa de ver o prontuário e o chat (as regras do banco
// conferem o nutritionistId). A ficha clínica e as anotações das consultas ficam com ela (prazo de guarda do
// prontuário), mas o app só as mostra para paciente que está na lista dela. Apagar os dados de vez é o pedido de
// exclusão da LGPD, que o responsável pelo NutriAli decide em /admin/exclusoes.
import type { Firestore } from 'firebase-admin/firestore';

export type UnlinkResult = { ok: true; name: string } | { ok: false; status: number; error: string };

const UNLINK_FIELDS = { nutritionistId: null, nutritionistName: '', nutritionistEmail: '', nutritionistCRN: '', nutritionistPhoto: '', nutritionistSpecialty: '' };

export async function unlinkPatient(db: Firestore, nutritionistId: string, patientUid: unknown, now = new Date()): Promise<UnlinkResult> {
  if (typeof patientUid !== 'string' || !patientUid || patientUid.length > 128 || patientUid.includes('/')) {
    return { ok: false, status: 400, error: 'Paciente inválido.' };
  }
  const ref = db.collection('patients').doc(patientUid);
  const snap = await ref.get();
  const data = snap.exists ? snap.data() || {} : null;
  if (!data || data.nutritionistId !== nutritionistId) return { ok: false, status: 404, error: 'Paciente não encontrado na sua lista.' };

  // Rascunho de plano que ainda não foi aprovado é trabalho dela: não fica no prontuário do paciente.
  const draft = data.currentPlan && typeof data.currentPlan === 'object' && data.currentPlan.status !== 'approved';
  await ref.set({
    ...UNLINK_FIELDS, pendingPlan: null, planDraftJob: null, ...(draft ? { currentPlan: null } : {}),
    unlinkedAt: now.toISOString(),
  }, { merge: true });

  const userRef = db.collection('users').doc(patientUid);
  if ((await userRef.get()).exists) await userRef.set({ nutritionistId: null, nutritionistName: '' }, { merge: true });

  // Pedidos de consulta ainda abertos com ela não fazem mais sentido.
  const open = await db.collection('appointmentRequests').where('nutritionistId', '==', nutritionistId).where('patientUid', '==', patientUid).get();
  for (const doc of open.docs) {
    if ((doc.data() || {}).status === 'pending') await doc.ref.set({ status: 'cancelled', answeredAt: now.toISOString() }, { merge: true });
  }
  return { ok: true, name: typeof data.name === 'string' ? data.name : '' };
}
