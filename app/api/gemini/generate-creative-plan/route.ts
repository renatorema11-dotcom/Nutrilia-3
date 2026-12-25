import { aiErrorResponse } from '@/lib/ai';
import { guardAi } from '@/lib/ai-guard';
import { requestCreativeMenu } from '@/lib/creative-menus';
import { getAdminDb, json } from '@/lib/firebase-admin';

export const runtime = 'nodejs';

/**
 * O paciente pede um cardápio criativo: { observations }. O servidor monta os dados da IA com o prontuário e guarda a
 * sugestão para a nutricionista conferir. A resposta diz só que o pedido foi enviado, nunca o texto.
 * O endereço da rota mantém o nome antigo; a IA que responde é a configurada em lib/ai.ts.
 */
export async function POST(req: Request) {
  // Só o paciente logado pede, com limite de pedidos e de tamanho.
  const guard = await guardAi(req, { roles: ['patient'], scope: 'creative-plan', limit: 10, maxChars: 8_000 });
  if (!guard.ok) return guard.response;
  try {
    const result = await requestCreativeMenu(getAdminDb(), guard.caller.uid, guard.body.observations);
    return result.ok ? json({ menu: result.menu }) : json({ error: result.error }, result.status);
  } catch (error) {
    return aiErrorResponse(error, 'cardápio criativo');
  }
}
