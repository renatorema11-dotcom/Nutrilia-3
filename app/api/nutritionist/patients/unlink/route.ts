import { getAdminDb, json, verifyCaller } from '@/lib/firebase-admin';
import { allowRequest } from '@/lib/ai-guard';
import { unlinkPatient } from '@/lib/patient-unlink';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * "Remover da minha lista" no prontuário. O servidor confere que o paciente é dela e só desfaz o vínculo:
 * a conta e o histórico do paciente continuam, e ele pode escolher outra nutricionista.
 */
export async function POST(req: Request) {
  const caller = await verifyCaller(req);
  if (!caller || caller.role !== 'nutritionist') return json({ error: 'Acesso permitido só para nutricionistas.' }, 403);
  if (!allowRequest(`unlink:${caller.uid}`, 10)) return json({ error: 'Muitas remoções em pouco tempo. Aguarde um pouco e tente de novo.' }, 429);
  let body: { patientId?: unknown };
  try {
    const text = await req.text();
    if (text.length > 1000) return json({ error: 'Pedido inválido.' }, 400);
    body = JSON.parse(text) || {};
  } catch {
    return json({ error: 'Pedido inválido.' }, 400);
  }
  try {
    const result = await unlinkPatient(getAdminDb(), caller.uid, body.patientId);
    if (!result.ok) return json({ error: result.error }, result.status);
    return json({ ok: true, name: result.name });
  } catch {
    return json({ error: 'Não foi possível remover o paciente agora. Tente de novo em instantes.' }, 503);
  }
}
