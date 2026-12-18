import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged, User, createUserWithEmailAndPassword, signInWithEmailAndPassword, updateProfile, sendPasswordResetEmail } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

// Custom database ID support if configured
export const db = firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

// Gerador de senha temporária segura (sem caracteres ambíguos: 0/O, 1/I/l)
const TEMP_PASSWORD_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

export function generateTempPassword(length = 12): string {
  const random = new Uint32Array(length);
  crypto.getRandomValues(random);
  let pw = '';
  for (let i = 0; i < length; i++) {
    pw += TEMP_PASSWORD_CHARSET[random[i] % TEMP_PASSWORD_CHARSET.length];
  }
  return pw;
}

/** Erro de cadastro do paciente com uma mensagem que a nutricionista entende e pode agir. */
export class PatientAccountError extends Error {}

function patientAccountMessage(code: string): string {
  if (code === 'auth/email-already-in-use') {
    return 'Já existe uma conta no NutriAli com este e-mail. Peça ao paciente para entrar com ela e escolher você em "Meu Nutricionista".';
  }
  if (code === 'auth/invalid-email') return 'Este e-mail não é válido. Confira e tente de novo.';
  if (code === 'auth/network-request-failed') return 'Sem conexão agora. Confira a internet e tente de novo.';
  if (code === 'auth/too-many-requests') return 'Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente de novo.';
  return 'Não foi possível criar o acesso do paciente agora. Tente de novo em instantes.';
}

// Cria o login do paciente num app secundário do Firebase, sem tirar a nutricionista da sessão.
// Devolve { uid, tempPassword } para ela compartilhar a senha uma única vez. Se a conta não puder ser criada
// (e-mail já usado, por exemplo), lança PatientAccountError: o paciente não é cadastrado pela metade.
export async function createPatientAuthUser(email: string, name: string): Promise<{ uid: string; tempPassword: string }> {
  const tempPassword = generateTempPassword();
  const secondaryApp = getApps().find((a) => a.name === 'SecondaryAuthApp') || initializeApp(firebaseConfig, 'SecondaryAuthApp');
  const secondaryAuth = getAuth(secondaryApp);
  let userCredential;
  try {
    userCredential = await createUserWithEmailAndPassword(secondaryAuth, email, tempPassword);
  } catch (error: any) {
    throw new PatientAccountError(patientAccountMessage(typeof error?.code === 'string' ? error.code : ''));
  }
  try {
    await updateProfile(userCredential.user, { displayName: name });
  } catch {
    // O nome no login é só cosmético: o cadastro do paciente já leva o nome.
  }
  await signOut(secondaryAuth).catch(() => {});
  return { uid: userCredential.user.uid, tempPassword };
}

export { signInWithPopup, signOut, onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, updateProfile, sendPasswordResetEmail };
export type { User };
