// Cardápios criativos na tela do paciente. Vêm do servidor, já sem o texto do que a nutricionista não aprovou.
import { authFetch } from './api-client';
import type { PatientMenusInfo } from './creative-menus';
import { todayMealsOf, type PlanMeal } from './plan-text';

export async function fetchPatientMenus(): Promise<PatientMenusInfo> {
  const res = await authFetch('/api/patient/creative-menus', { cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(data?.menus)) throw new Error('Cardápios: o servidor não respondeu.');
  return data;
}

/** As refeições de hoje: as do plano da nutricionista; sem plano, as do último cardápio criativo que ela aprovou. */
export async function loadTodayMeals(data: Parameters<typeof todayMealsOf>[0]): Promise<PlanMeal[]> {
  if (Array.isArray(data?.currentPlan?.days) && data.currentPlan.days.length) return todayMealsOf(data);
  try {
    const { menus } = await fetchPatientMenus();
    return todayMealsOf(data, menus.find((menu) => menu.status === 'approved')?.text);
  } catch (error) {
    console.error(error);
    return [];
  }
}
