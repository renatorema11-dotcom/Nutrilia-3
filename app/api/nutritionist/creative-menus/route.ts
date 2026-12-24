import { getAdminDb, json, verifyCaller } from '@/lib/firebase-admin';
import { allowRequest } from '@/lib/ai-guard';
import { MENU_LIMITS, decideCreativeMenu, menusToReview } from '@/lib/creative-menus';
import { reportServerError } from '@/lib/server-alerts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Cardápios criativos que os pacientes pediram à IA e que só chegam até eles depois da aprovação da nutricionista. */
async function nutritionist(req: Request) {
  const caller = await verifyCaller(req);
  return caller && caller.role === 'nutritionist' ? caller : null;
}

/** Os que esperam decisão; com ?patientId=, só os desse paciente. */
export async function GET(req: Request) {
  const caller = await nutritionist(req);
  if (!caller) return json({ error: 'Acesso permitido só para nutricionistas.' }, 403);
  try {
    const menus = await menusToReview(getAdminDb(), caller.uid, new URL(req.url).searchParams.get('patientId'));
    return menus ? json({ menus }) : json({ error: 'Paciente não encontrado na sua lista.' }, 404);
  } catch (error) {
    reportServerError('Cardápio criativo: falha ao listar para a nutricionista.', error);
    return json({ error: 'Não foi possível carregar os cardápios agora. Tente de novo em instantes.' }, 503);
  }
}

/** { id, action: 'aprovar', text? } ou { id, action: 'recusar', note? }. Já decidido: 409. */
export async function POST(req: Request) {
  const caller = await nutritionist(req);
  if (!caller) return json({ error: 'Acesso permitido só para nutricionistas.' }, 403);
  if (!allowRequest(`creative-menus:${caller.uid}`, 60)) return json({ error: 'Muitas decisões em pouco tempo. Aguarde um pouco e tente de novo.' }, 429);
  let body: unknown;
  try {
    const text = await req.text();
    if (text.length > MENU_LIMITS.text * 2) return json({ error: 'O cardápio ficou longo demais. Encurte um pouco e tente de novo.' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: 'Dados inválidos.' }, 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Dados inválidos.' }, 400);
  try {
    const result = await decideCreativeMenu(getAdminDb(), caller.uid, body);
    return result.ok ? json({ status: result.status }) : json({ error: result.error }, result.status);
  } catch (error) {
    reportServerError('Cardápio criativo: falha ao gravar a decisão.', error);
    return json({ error: 'Não foi possível gravar a decisão agora. Tente de novo em instantes.' }, 503);
  }
}
