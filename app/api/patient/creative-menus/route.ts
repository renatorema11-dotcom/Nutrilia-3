import { getAdminDb, json, verifyCaller } from '@/lib/firebase-admin';
import { patientMenusInfo } from '@/lib/creative-menus';
import { reportServerError } from '@/lib/server-alerts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Os cardápios criativos do paciente logado. O texto só vem nos que a nutricionista aprovou. */
export async function GET(req: Request) {
  const caller = await verifyCaller(req);
  if (!caller || caller.role !== 'patient') return json({ error: 'Entre com a sua conta de paciente.' }, 403);
  try {
    return json(await patientMenusInfo(getAdminDb(), caller.uid));
  } catch (error) {
    reportServerError('Cardápio criativo: falha ao listar para o paciente.', error);
    return json({ error: 'Não foi possível carregar os seus cardápios agora. Tente de novo em instantes.' }, 503);
  }
}
