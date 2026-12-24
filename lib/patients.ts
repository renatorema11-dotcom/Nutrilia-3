import { collection, doc, getDocs, getDoc, setDoc, updateDoc, deleteDoc, query, where } from 'firebase/firestore';
import { db, createPatientAuthUser, auth } from './firebase';
import { authFetch } from './api-client';
import { NUTRI_PLANS, patientLimitMessage, type NutriTier } from './plans';

export interface Measurement {
  date: string;
  weight: number;
  bodyFat?: number;
  height?: number;
  /** 'patient' quando o próprio paciente informou o peso (triagem ou configurações). */
  source?: string;
}

export interface Meal {
  time: string;
  name: string;
  items: string[];
  /** Alimento da TACO e peso de cada item, na ordem de items, para as contas da nutricionista (lib/plan-nutrition.ts). */
  foods?: ({ taco: number; grams: number } | null)[];
}

export interface PlanDay {
  name: string;
  meals: Meal[];
}

export interface Plan {
  id: string;
  status: 'draft' | 'approved';
  createdDate: string;
  days?: PlanDay[];
  /** 'ali' quando o rascunho foi montado pela Ali da nutricionista, por voz. */
  source?: string;
  /** Orientações que a nutricionista deu para o rascunho. */
  instructions?: string;
}

/** Andamento do rascunho pedido à Ali (a IA monta em segundo plano). */
export interface PlanDraftJob {
  id: string;
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  reason?: string;
}

export interface Patient {
  id: string;
  /** UID da nutricionista responsável — base do isolamento multi-tenant. */
  nutritionistId: string;
  nutritionistName?: string;
  nutritionistEmail?: string;
  nutritionistCRN?: string;
  nutritionistPhoto?: string;
  nutritionistSpecialty?: string;
  name: string;
  email: string;
  age: number;
  weight: number;
  height: number;
  targetWeight?: number;
  initialWeight?: number;
  bodyFat?: number;
  objective: string;
  createdAt: string;
  nextAppointment?: string;
  measurements: Measurement[];
  currentPlan?: Plan | null;
  /** Rascunho novo feito pela Ali enquanto o plano aprovado continua valendo; vira o plano atual quando aprovado. */
  pendingPlan?: Plan | null;
  planDraftJob?: PlanDraftJob;
  /** Quando a nutricionista aprovou o plano atual; o servidor avisa o paciente por e-mail. */
  planApprovedAt?: string;
  pastPlans?: Plan[];
  /** Senha temporária gerada no cadastro — NÃO é persistida no Firestore. Exibida uma única vez ao nutricionista. */
  tempPassword?: string;
}

export interface RegisteredNutritionist {
  id: string;
  displayName: string;
  email: string;
  crn?: string;
  specialty?: string;
  photoURL?: string;
  phone?: string;
  bio?: string;
  /** false quando a lista de pacientes dela está cheia: paciente novo não entra, quem já é dela continua. */
  acceptingNew?: boolean;
}

/** Aviso para a nutricionista quando não cabe mais paciente no plano dela; vazio se couber ou se não der para consultar. */
export async function patientLimitNotice(): Promise<string> {
  try {
    const res = await authFetch('/api/nutritionist/plan', { cache: 'no-store' });
    if (!res.ok) return '';
    const data = await res.json();
    return data?.canAdd === false && NUTRI_PLANS[data.tier as NutriTier] ? patientLimitMessage(data.tier) : '';
  } catch {
    return '';
  }
}

export async function getRegisteredNutritionists(): Promise<RegisteredNutritionist[]> {
  try {
    // A lista vem do servidor, só com o perfil profissional: o navegador não lê o cadastro de outras pessoas.
    const res = await authFetch('/api/nutritionists', { cache: 'no-store' });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.nutritionists) ? data.nutritionists as RegisteredNutritionist[] : [];
  } catch (err) {
    console.error('Erro ao buscar nutricionistas:', err);
    return [];
  }
}

export async function linkNutritionistToPatient(
  patientUid: string,
  nutritionist: RegisteredNutritionist,
  profile: { name?: string; email?: string } = {},
): Promise<void> {
  const updates = {
    nutritionistId: nutritionist.id,
    nutritionistName: nutritionist.displayName,
    nutritionistEmail: nutritionist.email,
    nutritionistCRN: nutritionist.crn || '',
    nutritionistPhoto: nutritionist.photoURL || '',
    nutritionistSpecialty: nutritionist.specialty || '',
  };
  const patientRef = doc(db, 'patients', patientUid);
  // Quem entrou pelo Google ainda não tem prontuário: ele nasce aqui, já com nome e e-mail,
  // para a nutricionista escolhida enxergar o paciente na lista dela.
  const existing = await getDoc(patientRef);
  const base = existing.exists() ? {} : {
    id: patientUid,
    name: profile.name || 'Paciente',
    email: profile.email || '',
    createdAt: new Date().toISOString(),
    measurements: [],
  };
  await setDoc(patientRef, removeUndefined({ ...base, ...updates }), { merge: true });
  await setDoc(doc(db, 'users', patientUid), removeUndefined({
    nutritionistId: nutritionist.id,
    nutritionistName: nutritionist.displayName,
  }), { merge: true });
}

/**
 * Limpa o cache legado de pacientes que era gravado no localStorage.
 * Dados de saúde não devem ficar persistidos no navegador — esta função
 * remove resíduos antigos das máquinas dos nutricionistas.
 */
const LEGACY_LOCAL_STORAGE_KEY = 'nutri_real_patients';
let legacyCachePurged = false;

function purgeLegacyLocalCache(): void {
  if (legacyCachePurged || typeof window === 'undefined') return;
  legacyCachePurged = true;
  try {
    localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY);
  } catch {
    // ignora — modo privado/navegador sem storage
  }
}

export async function getPatients(): Promise<Patient[]> {
  purgeLegacyLocalCache();

  // Multi-tenant: só os pacientes desta nutricionista. As regras do Firestore
  // também exigem esse filtro na query (resource.data.nutritionistId).
  const currentUid = auth.currentUser?.uid;
  if (!currentUid) return [];

  const q = query(collection(db, 'patients'), where('nutritionistId', '==', currentUid));
  const querySnapshot = await getDocs(q);
  const patients: Patient[] = [];
  querySnapshot.forEach((docSnap) => {
    patients.push({ id: docSnap.id, ...docSnap.data() } as Patient);
  });
  return patients;
}

export async function getPatientById(id: string): Promise<Patient | null> {
  purgeLegacyLocalCache();

  const docRef = doc(db, 'patients', id);
  const docSnap = await getDoc(docRef);
  if (docSnap.exists()) {
    return { id: docSnap.id, ...docSnap.data() } as Patient;
  }
  return null;
}

function removeUndefined<T>(obj: T): T {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(removeUndefined) as unknown as T;
  }
  const cleaned: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = removeUndefined(value);
    }
  }
  return cleaned as T;
}

export async function createPatient(data: {
  name: string;
  email: string;
  age: number;
  weight: number;
  height: number;
  targetWeight?: number;
  bodyFat?: number;
  objective: string;
}): Promise<Patient> {
  let newId = 'pat_' + Date.now();
  const now = new Date().toISOString();
  let tempPassword: string | undefined;

  if (data.email) {
    const { uid, tempPassword: generatedPassword } = await createPatientAuthUser(data.email, data.name);
    if (uid) {
      newId = uid;
      tempPassword = generatedPassword;
    }
  }

  const initialMeasurement: Measurement = {
    date: now.split('T')[0],
    weight: Number(data.weight),
    height: Number(data.height),
    bodyFat: data.bodyFat ? Number(data.bodyFat) : undefined,
  };

  const newPatient: Patient = {
    id: newId,
    nutritionistId: auth.currentUser?.uid || '',
    name: data.name,
    email: data.email,
    age: Number(data.age),
    weight: Number(data.weight),
    height: Number(data.height),
    targetWeight: data.targetWeight ? Number(data.targetWeight) : undefined,
    initialWeight: Number(data.weight),
    bodyFat: data.bodyFat ? Number(data.bodyFat) : undefined,
    objective: data.objective || 'Saúde Geral',
    createdAt: now,
    measurements: [initialMeasurement],
    currentPlan: null,
    pastPlans: [],
  };

  const sanitizedPatient = removeUndefined(newPatient);
  await setDoc(doc(db, 'patients', newId), sanitizedPatient);

  if (data.email) {
    await setDoc(doc(db, 'users', newId), removeUndefined({
      id: newId,
      email: data.email,
      displayName: data.name,
      role: 'patient',
      createdAt: now,
      mustChangePassword: true,
      patientData: sanitizedPatient
    }), { merge: true });
  }

  return { ...newPatient, tempPassword };
}

export async function updatePatient(id: string, updates: Partial<Patient>): Promise<void> {
  const sanitizedUpdates = removeUndefined(updates);
  await updateDoc(doc(db, 'patients', id), sanitizedUpdates);
}

export async function deletePatient(id: string): Promise<void> {
  await deleteDoc(doc(db, 'patients', id));
}
