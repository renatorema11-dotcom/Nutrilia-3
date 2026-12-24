// Plano da nutricionista no servidor. nutritionistPlans/{uid} guarda os prazos e a assinatura e fica fechado ao
// navegador (as regras do banco negam tudo o que não está liberado): ninguém muda o próprio plano pela tela.
import type { Firestore } from 'firebase-admin/firestore';
import { activeTier, canAddPatient, type NutriTier, type PlanState } from './plans';

export const PLANS_COLLECTION = 'nutritionistPlans';

export async function loadPlanState(db: Firestore, uid: string): Promise<PlanState> {
  return ((await db.collection(PLANS_COLLECTION).doc(uid).get()).data() || {}) as PlanState;
}

export async function loadTier(db: Firestore, uid: string, now = Date.now()): Promise<NutriTier> {
  return activeTier(await loadPlanState(db, uid), now);
}

export async function countPatients(db: Firestore, uid: string): Promise<number> {
  return (await db.collection('patients').where('nutritionistId', '==', uid).get()).docs.length;
}

/** Plano que vale agora, quantos pacientes ela tem e se cabe mais um. */
export async function planCapacity(db: Firestore, uid: string, now = Date.now()): Promise<{ tier: NutriTier; patients: number; canAdd: boolean }> {
  const [tier, patients] = await Promise.all([loadTier(db, uid, now), countPatients(db, uid)]);
  return { tier, patients, canAdd: canAddPatient(tier, patients) };
}
