// Testa os planos da nutricionista: limites (lib/plans.ts, lib/nutritionist-plan.ts), assinar, trocar e cancelar, os
// avisos de pagamento do Asaas (lib/asaas.ts), a cortesia (lib/premium-access.ts) e a rota /api/nutritionist/plan.
// O Asaas, o login e o banco são simulados: nada externo é chamado.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const assert = require('node:assert/strict');
const { createFirestore, loadLib } = require('./fakes.cjs');
const { createAsaas } = require('./fake-asaas.cjs');

const files = ['plans.ts', 'nutritionist-plan.ts', 'premium.ts', 'asaas-client.ts', 'consultation-payments.ts', 'asaas.ts', 'premium-access.ts'];
const errors = [];
const context = loadLib(files, { Intl, process: { env: {} }, reportServerError: (label) => errors.push(label) });
const lib = new Proxy({}, { get: (_, name) => vm.runInContext(String(name), context) });
// Objetos criados dentro do contexto isolado têm outro protótipo: compara pelo conteúdo.
const plain = (value) => JSON.parse(JSON.stringify(value));

const CPF = '529.982.247-25';
const CNPJ = '11.222.333/0001-81';
const at = (day) => new Date(`${day}T15:00:00.000Z`); // meio-dia em Brasília
const NOW = at('2026-10-29');
const CARLA = { name: 'Carla Mendes', email: 'carla@exemplo.com', document: CPF };

const fakeAsaas = () => createAsaas(lib);

/** Nutricionista com o plano assinado e a primeira cobrança paga. */
async function subscribed(tier, now = NOW) {
  const fake = createFirestore();
  const asaas = fakeAsaas();
  const start = (wanted, when) => lib.startNutriPlan(fake.db, 'n1', wanted, CARLA, asaas.request, when);
  await start(tier, now);
  await asaas.pay(fake.db, 'pay_1', now);
  return { ...fake, asaas, start, plan: () => fake.store.get('nutritionistPlans/n1'), tierAt: (when) => lib.loadTier(fake.db, 'n1', when.getTime()) };
}

let count = 0;
async function check(name, fn) {
  try { await fn(); } catch (error) { console.error(`Falhou: ${name}`); throw error; }
  count++;
}

(async () => {
  await check('planos: preços, limites e o plano que vale (o maior no prazo; sem nenhum, o grátis)', async () => {
    const plans = plain(lib.NUTRI_PLANS);
    assert.deepEqual([plans.free.price, plans.pro.price, plans.advanced.price], [0, 49.9, 89.9]);
    assert.deepEqual([plans.free.maxPatients, plans.pro.maxPatients, plans.advanced.maxPatients], [5, 40, null]);
    assert.deepEqual([lib.canAddPatient('free', 4), lib.canAddPatient('free', 5), lib.canAddPatient('pro', 39), lib.canAddPatient('pro', 40), lib.canAddPatient('advanced', 5000)], [true, false, true, false, true]);
    assert.match(lib.patientLimitMessage('free'), /até 5 pacientes.*continua normalmente/);

    const now = NOW.getTime();
    const future = '2026-11-20T00:00:00.000Z';
    const past = '2026-10-01T00:00:00.000Z';
    assert.equal(lib.activeTier(undefined, now), 'free');
    assert.equal(lib.activeTier({ subscription: { id: 'sub_1', tier: 'pro' } }, now), 'free', 'assinar sem pagar não libera');
    assert.equal(lib.activeTier({ paid: { pro: future, advanced: past } }, now), 'pro');
    assert.equal(lib.activeTier({ paid: { pro: future, advanced: future } }, now), 'advanced');
    assert.equal(lib.activeTier({ paid: { pro: future }, courtesy: { tier: 'advanced', until: future } }, now), 'advanced');
    // 19 dias de Profissional valem 10 dias inteiros de Avançado, na proporção do preço.
    assert.equal(lib.upgradeCreditDays('2026-12-02T15:00:00.000Z', at('2026-11-13').getTime()), 10);
    assert.equal(lib.upgradeCreditDays(past, now), 0);

    const { db } = createFirestore();
    for (let i = 1; i <= 5; i++) await db.collection('patients').doc(`p${i}`).set({ name: `Paciente ${i}`, nutritionistId: 'n1' });
    await db.collection('patients').doc('outra').set({ name: 'De outra', nutritionistId: 'n2' });
    assert.deepEqual(plain(await lib.planCapacity(db, 'n1', now)), { tier: 'free', patients: 5, canAdd: false });
    await db.collection('nutritionistPlans').doc('n1').set({ paid: { pro: future } });
    assert.deepEqual(plain(await lib.planCapacity(db, 'n1', now)), { tier: 'pro', patients: 5, canAdd: true });
  });

  await check('assinaturas abertas: todo mundo só com o Asaas de verdade; no ambiente de teste, só quem testa', () => {
    const open = (env, email) => { context.process.env = env; try { return lib.subscriptionsOpen(email); } finally { context.process.env = {}; } };
    const sandbox = { ASAAS_API_KEY: 'x', ADMIN_EMAILS: 'dono@exemplo.com', ASAAS_TESTERS: 'teste@exemplo.com' };
    assert.deepEqual(['carla@exemplo.com', '', 'DONO@exemplo.com', 'teste@exemplo.com'].map((email) => open(sandbox, email)), [false, false, true, true]);
    assert.equal(open({ ...sandbox, ASAAS_ENV: 'production' }, 'carla@exemplo.com'), true);
    assert.equal(open({ ASAAS_ENV: 'production', ADMIN_EMAILS: 'dono@exemplo.com' }, 'dono@exemplo.com'), false, 'sem a chave, ninguém');
  });

  await check('Premium do paciente: R$ 29,90, e os minutos de voz do texto são os da cota', () => {
    const voice = lib.PREMIUM_FEATURES.find((feature) => feature.id === 'voice');
    assert.match(voice.text, new RegExp(`\\b${lib.PREMIUM_VOICE_MINUTES} minutos por mês`));
    assert.deepEqual([lib.PREMIUM_PRICE, lib.PREMIUM_PRICE_LABEL], [29.9, 'R$ 29,90']);
  });

  await check('assinar: pede CPF ou CNPJ só na primeira vez, cobra hoje, devolve o link e só libera depois do pagamento', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    for (const document of [undefined, '', '123', '529.982.247-24', '11.222.333/0001-82']) {
      const refused = await lib.startNutriPlan(db, 'n1', 'pro', { ...CARLA, document }, asaas.request, NOW);
      assert.deepEqual([refused.ok, refused.status, refused.needCpf], [false, 422, true]);
      assert.match(refused.error, /CPF ou CNPJ/);
    }
    assert.equal(asaas.calls.length, 0);

    const first = await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW);
    assert.deepEqual(plain(first), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_1', firstCharge: '2026-10-29' });
    assert.deepEqual(plain(asaas.calls[0]), { path: '/customers', method: 'POST', body: { name: 'Carla Mendes', email: 'carla@exemplo.com', cpfCnpj: '52998224725', externalReference: 'n1' } });
    assert.deepEqual(plain(asaas.calls[1].body), { customer: 'cus_1', billingType: 'UNDEFINED', value: 49.9, nextDueDate: '2026-10-29', cycle: 'MONTHLY', description: 'NutriAli Profissional', externalReference: 'plano:pro:n1' });
    assert.deepEqual(store.get('nutritionistPlans/n1').subscription, { id: 'sub_1', tier: 'pro' });
    assert.equal(store.get('nutritionistPlans/n1').nextCharge, '2026-10-29');
    assert.equal(store.get('billing/n1').asaasCustomerId, 'cus_1');
    assert.equal(store.get('billing/n1').lock, null, 'a trava sai no fim do pedido');
    assert.equal(JSON.stringify([...store.values()]).includes('52998224725'), false, 'o CPF não fica guardado');
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'free');

    // Voltou sem pagar: o mesmo link, sem outra assinatura e sem pedir o documento de novo.
    const again = await lib.startNutriPlan(db, 'n1', 'pro', { ...CARLA, document: undefined }, asaas.request, NOW);
    assert.equal(again.invoiceUrl, 'https://asaas.test/i/pay_1');
    assert.equal(asaas.subscriptions.size, 1);
  });

  await check('CNPJ também serve, e o Avançado vai com o preço e o nome dele', async () => {
    const asaas = fakeAsaas();
    await lib.startNutriPlan(createFirestore().db, 'n2', 'advanced', { ...CARLA, document: CNPJ }, asaas.request, NOW);
    assert.equal(asaas.calls[0].body.cpfCnpj, '11222333000181');
    const { value, description, externalReference } = asaas.calls[1].body;
    assert.deepEqual([value, description, externalReference], [89.9, 'NutriAli Avançado', 'plano:advanced:n2']);
  });

  await check('pagamento: conferido no Asaas, soma um mês e a tolerância, e a mesma cobrança conta uma vez só', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW);
    // O corpo do aviso diz "pago", mas quem decide é a consulta ao Asaas.
    assert.equal(await asaas.notify(db, 'PAYMENT_RECEIVED', { payment: { id: 'pay_1', status: 'RECEIVED', externalReference: 'plano:pro:n1' } }, NOW), 'ignorado');
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'free');

    assert.equal(await asaas.pay(db, 'pay_1', NOW, 'PAYMENT_CONFIRMED'), 'plano liberado');
    const plan = () => store.get('nutritionistPlans/n1');
    assert.deepEqual(plan().paid, { pro: '2026-12-02T15:00:00.000Z', advanced: null });
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'pro');
    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_2', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_1' } }, asaas.request, NOW), 'repetido');
    // No cartão, o Asaas avisa "confirmado" na hora e "recebido" um mês depois: é o mesmo pagamento.
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-11-30')), 'repetido');
    assert.equal(plan().paid.pro, '2026-12-02T15:00:00.000Z');

    // Mensalidade seguinte: mais um mês a partir do vencimento.
    assert.equal(await asaas.pay(db, asaas.charge('sub_1', '2026-11-29'), at('2026-11-28')), 'plano liberado');
    assert.equal(plan().paid.pro, '2027-01-01T15:00:00.000Z');
    assert.equal(plan().nextCharge, '2026-12-29', 'a próxima cobrança vence antes do fim do prazo');
    assert.equal(await lib.loadTier(db, 'n1', at('2027-01-02').getTime()), 'free', 'sem pagar, volta para o grátis');
    // A mensalidade do plano não aparece no Financeiro como recebimento.
    assert.deepEqual(plain((await lib.nutritionistFinance(db, 'n1', NOW)).payments), []);
  });

  await check('plano ativo e nada em aberto: recusa; já pagou e o aviso não chegou: libera sem mandar pagar o mês seguinte', async () => {
    const { asaas, start } = await subscribed('pro');
    const repeated = await start('pro', NOW);
    assert.deepEqual([repeated.ok, repeated.status], [false, 409]);
    assert.equal(asaas.subscriptions.size, 1);

    const { db } = createFirestore();
    const other = fakeAsaas();
    await lib.startNutriPlan(db, 'n1', 'pro', CARLA, other.request, NOW);
    other.payments.get('pay_1').status = 'RECEIVED';
    other.charge('sub_1', '2026-11-29');
    assert.deepEqual(plain(await lib.startNutriPlan(db, 'n1', 'pro', CARLA, other.request, NOW)), { ok: true, invoiceUrl: null, active: true });
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'pro');
    // O aviso atrasado não soma outro mês.
    assert.equal(await other.pay(db, 'pay_1', NOW), 'repetido');
  });

  await check('subir para o Avançado: cobra hoje, cria a nova antes de encerrar a antiga e os dias que faltavam viram crédito', async () => {
    const { db, asaas, start, plan, tierAt } = await subscribed('pro');
    const day = at('2026-11-13');
    assert.deepEqual(plain(lib.planOffer(plan(), 'advanced', day)), { firstCharge: '2026-11-13', creditDays: 10 });
    const up = await start('advanced', day);
    assert.deepEqual(plain(up), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_2', firstCharge: '2026-11-13' });
    const order = asaas.calls.map((call) => `${call.method} ${call.path}`);
    assert.ok(order.lastIndexOf('POST /subscriptions') < order.indexOf('DELETE /subscriptions/sub_1'), 'a nova vem antes');
    assert.deepEqual(asaas.active(), ['sub_2']);
    assert.deepEqual(plan().subscription, { id: 'sub_2', tier: 'advanced' });
    assert.equal(await tierAt(day), 'pro', 'até pagar, continua no Profissional');

    assert.equal(await asaas.pay(db, 'pay_2', day, 'PAYMENT_CONFIRMED'), 'plano liberado');
    assert.deepEqual(plan().paid, { pro: day.toISOString(), advanced: '2026-12-26T15:00:00.000Z' }); // 16/12 e mais 10 dias
    // Os dias extras não adiam a cobrança: ela continua um mês depois da primeira do Avançado.
    assert.deepEqual([plan().nextCharge, plan().creditDays], ['2026-12-13', 10]);
    assert.equal(await tierAt(day), 'advanced');
    // Avisos repetidos, do Avançado ou do Profissional antigo, não somam de novo nem trazem o Profissional de volta.
    assert.equal(await asaas.pay(db, 'pay_2', at('2026-12-14')), 'repetido');
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-11-30')), 'repetido');
    assert.deepEqual(plan().paid, { pro: day.toISOString(), advanced: '2026-12-26T15:00:00.000Z' });

    // O crédito não some nem dobra na mensalidade seguinte, paga em dia ou com atraso.
    await asaas.pay(db, asaas.charge('sub_2', '2026-12-13'), at('2026-12-13'));
    assert.equal(plan().paid.advanced, '2027-01-26T15:00:00.000Z');
    await asaas.pay(db, asaas.charge('sub_2', '2027-01-13'), at('2027-01-20'));
    assert.equal(plan().paid.advanced, '2027-02-26T15:00:00.000Z');
    // Depois de vencer tudo, o crédito já foi usado.
    await asaas.pay(db, asaas.charge('sub_2', '2027-02-13'), at('2027-03-10'));
    assert.equal(plan().paid.advanced, '2027-04-13T15:00:00.000Z');
  });

  await check('descer para o Profissional: nada hoje, a primeira cobrança vence no fim do Avançado pago e ele continua até lá', async () => {
    const { db, asaas, start, plan, tierAt } = await subscribed('advanced');
    assert.equal(plan().paid.advanced, '2026-12-02T15:00:00.000Z');
    const day = at('2026-11-10');
    const down = await start('pro', day);
    assert.deepEqual(plain(down), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_2', firstCharge: '2026-11-29' }); // sem os 3 dias de tolerância
    assert.equal(asaas.subscriptions.get('sub_2').nextDueDate, '2026-11-29');
    assert.deepEqual(asaas.active(), ['sub_2']);
    assert.equal(await tierAt(day), 'advanced');

    // Pagou adiantado: o Avançado vale até o fim e o Profissional entra depois, com o mês inteiro.
    await asaas.pay(db, 'pay_2', at('2026-11-20'));
    assert.deepEqual(plan().paid, { pro: '2027-01-01T15:00:00.000Z', advanced: '2026-12-02T15:00:00.000Z' });
    assert.deepEqual([await tierAt(at('2026-12-01')), await tierAt(at('2026-12-03')), await tierAt(at('2027-01-02'))], ['advanced', 'pro', 'free']);
    assert.equal((await start('pro', at('2026-11-21'))).status, 409);
  });

  await check('desceu e se arrependeu: volta para o Avançado sem pagar o mesmo período duas vezes nem dobrar o crédito', async () => {
    const { db, asaas, start, plan } = await subscribed('pro');
    await start('advanced', at('2026-11-13'));
    await asaas.pay(db, 'pay_2', at('2026-11-13')); // Avançado até 26/12, com 10 dias de crédito
    await start('pro', at('2026-11-20'));
    const back = await start('advanced', at('2026-11-21'));
    assert.equal(back.firstCharge, '2026-12-23');
    assert.deepEqual(asaas.active(), ['sub_4']);
    await asaas.pay(db, asaas.openOf('sub_4'), at('2026-12-23'));
    assert.equal(plan().paid.advanced, '2027-01-26T15:00:00.000Z');
  });

  await check('assinatura encerrada no Asaas: sai do plano sem mexer no prazo; aviso de plano antigo não apaga a nova', async () => {
    const { db, asaas, start, plan, tierAt } = await subscribed('pro');
    await start('advanced', at('2026-11-13'));
    assert.equal(await asaas.notify(db, 'SUBSCRIPTION_DELETED', { subscription: asaas.subscriptions.get('sub_1') }, at('2026-11-13')), 'ignorado');
    assert.deepEqual(plan().subscription, { id: 'sub_2', tier: 'advanced' });
    assert.equal(await asaas.notify(db, 'SUBSCRIPTION_INACTIVATED', { subscription: asaas.subscriptions.get('sub_2') }, at('2026-11-14')), 'assinatura encerrada');
    assert.equal(plan().subscription, null);
    assert.equal(plan().paid.pro, '2026-12-02T15:00:00.000Z');
    assert.equal(await tierAt(at('2026-11-14')), 'pro');
  });

  await check('estorno: o prazo daquela cobrança sai, uma vez só, e o aviso atrasado de "recebido" não traz de volta', async () => {
    const { db, asaas, plan, tierAt } = await subscribed('pro');
    const day = at('2026-11-02');
    assert.equal(await asaas.refund(db, 'pay_1', day), 'plano retirado');
    assert.equal(plan().paid.pro, null);
    assert.equal(await tierAt(day), 'free');
    // Pagou de novo; outro aviso da cobrança antiga, que chega depois, não derruba o mês novo.
    await asaas.pay(db, asaas.charge('sub_1', '2026-11-03'), at('2026-11-03'));
    assert.equal(await asaas.refund(db, 'pay_1', at('2026-11-05')), 'repetido');
    assert.equal(await tierAt(at('2026-11-05')), 'pro');
    // "Recebido" atrasado: no Asaas a cobrança continua estornada, e é ele quem decide.
    assert.equal(await asaas.notify(db, 'PAYMENT_RECEIVED', { payment: { id: 'pay_1', status: 'RECEIVED' } }, at('2026-11-06')), 'ignorado');
    assert.equal(plan().payments.pay_1.status, 'reversed');
  });

  await check('estorno de uma de duas cobranças: o prazo é refeito pela que continua paga', async () => {
    const twice = async () => {
      const world = await subscribed('pro', at('2026-11-01'));
      // Pagou também, por engano, a cobrança de dezembro que o Asaas já tinha gerado.
      const second = world.asaas.charge('sub_1', '2026-12-01');
      await world.asaas.pay(world.db, second, at('2026-11-01'));
      assert.equal(world.plan().paid.pro, '2027-01-04T15:00:00.000Z');
      return { ...world, second };
    };
    // Pede de volta só a segunda: novembro continua valendo, e nada de cobrar novembro outra vez.
    const kept = await twice();
    await kept.asaas.refund(kept.db, kept.second, at('2026-11-03'));
    assert.equal(kept.plan().paid.pro, '2026-12-04T15:00:00.000Z');
    assert.equal(await kept.tierAt(at('2026-11-04')), 'pro');
    assert.equal((await kept.start('pro', at('2026-11-04'))).status, 409);
    assert.equal(kept.asaas.subscriptions.size, 1);
    // O contrário: estornar novembro em dezembro não derruba dezembro, que está pago.
    const other = await twice();
    await other.asaas.refund(other.db, 'pay_1', at('2026-12-02'));
    assert.equal(other.plan().paid.pro, '2027-01-04T15:00:00.000Z');
    assert.equal(await other.tierAt(at('2026-12-03')), 'pro');
  });

  await check('estorno do Profissional depois da subida: o crédito que veio dele sai do Avançado', async () => {
    const { db, asaas, start, plan } = await subscribed('pro', at('2026-11-01'));
    await start('advanced', at('2026-11-02'));
    await asaas.pay(db, 'pay_2', at('2026-11-02'));
    assert.deepEqual([plan().paid.advanced, plan().creditDays], ['2026-12-22T15:00:00.000Z', 17]);
    await asaas.refund(db, 'pay_1', at('2026-11-05'));
    assert.deepEqual([plan().paid.advanced, plan().paid.pro, plan().creditDays], ['2026-12-05T15:00:00.000Z', null, 0]);
  });

  await check('contestação: suspende o prazo; ganha (a mesma cobrança volta a constar como paga), devolve o que valia', async () => {
    const { db, asaas, start, plan, tierAt } = await subscribed('pro', at('2026-11-01'));
    await start('advanced', at('2026-11-02'));
    await asaas.pay(db, 'pay_2', at('2026-11-02'), 'PAYMENT_CONFIRMED');
    const before = plan();
    assert.equal(await asaas.refund(db, 'pay_2', at('2026-11-05'), 'PAYMENT_CHARGEBACK_REQUESTED'), 'plano retirado');
    assert.equal(await asaas.refund(db, 'pay_2', at('2026-11-06'), 'PAYMENT_CHARGEBACK_DISPUTE'), 'repetido');
    assert.equal(await tierAt(at('2026-11-06')), 'pro');
    assert.equal(await asaas.pay(db, 'pay_2', at('2026-11-20')), 'plano liberado');
    assert.deepEqual([plan().paid, plan().creditDays], [before.paid, before.creditDays]);
    assert.equal(await tierAt(at('2026-11-21')), 'advanced');
  });

  await check('desistiu da subida: o Avançado acaba e o Profissional já pago volta; se devolver os dois, não volta', async () => {
    const run = async (refunds) => {
      const world = await subscribed('pro');
      await world.start('advanced', at('2026-11-01'));
      await world.asaas.pay(world.db, 'pay_2', at('2026-11-01'));
      for (const id of refunds) await world.asaas.refund(world.db, id, at('2026-11-03'));
      return world;
    };
    const one = await run(['pay_2']);
    assert.deepEqual(one.plan().paid, { pro: '2026-12-02T15:00:00.000Z', advanced: null });
    assert.equal(await one.tierAt(at('2026-11-04')), 'pro');
    for (const order of [['pay_1', 'pay_2'], ['pay_2', 'pay_1']]) assert.equal(await (await run(order)).tierAt(at('2026-11-04')), 'free');
  });

  await check('cancelar: encerra no Asaas e mantém o mês pago; assinar de novo só cobra quando o mês pago acabar', async () => {
    const { db, asaas, start, plan, tierAt } = await subscribed('pro');
    const day = at('2026-11-05');
    assert.deepEqual(plain(await lib.cancelNutriPlan(db, 'n1', asaas.request, day)), { ok: true });
    assert.deepEqual(asaas.active(), []);
    assert.deepEqual([plan().subscription, plan().nextCharge], [null, null]);
    assert.equal(await tierAt(day), 'pro');
    assert.equal((await lib.cancelNutriPlan(db, 'n1', asaas.request, day)).status, 404);
    assert.equal((await start('pro', day)).firstCharge, '2026-11-29');

    // Asaas fora do ar: continua assinada, para poder cancelar de novo.
    asaas.broken.add('DELETE /subscriptions');
    await assert.rejects(lib.cancelNutriPlan(db, 'n1', asaas.request, day), /fora do ar/);
    assert.equal(plan().subscription.id, 'sub_2');
  });

  await check('falha do Asaas ao criar a nova: nada muda, a antiga continua e dá para tentar de novo', async () => {
    const { asaas, start, plan, tierAt } = await subscribed('pro');
    const day = at('2026-11-13');
    const before = plan();
    asaas.broken.add('POST /subscriptions');
    await assert.rejects(start('advanced', day), /fora do ar/);
    assert.deepEqual(plan(), before);
    assert.deepEqual(asaas.active(), ['sub_1']);
    assert.equal(await tierAt(day), 'pro');
    asaas.broken.clear();
    assert.equal((await start('advanced', day)).ok, true);
    assert.deepEqual(asaas.active(), ['sub_2']);
  });

  await check('falha do Asaas ao encerrar a antiga: a troca vale, o responsável é avisado e a antiga cai no próximo aviso ou no cancelamento', async () => {
    const { db, asaas, start, plan } = await subscribed('pro');
    const day = at('2026-11-13');
    errors.length = 0;
    asaas.broken.add('DELETE /subscriptions');
    assert.equal((await start('advanced', day)).invoiceUrl, 'https://asaas.test/i/pay_2');
    assert.deepEqual([plan().subscription.id, asaas.active(), errors.length], ['sub_2', ['sub_1', 'sub_2'], 1]);
    // Paga com o Asaas ainda instável: o plano libera do mesmo jeito.
    assert.equal(await asaas.pay(db, 'pay_2', day, 'PAYMENT_CONFIRMED'), 'plano liberado');
    asaas.broken.clear();
    assert.equal(await asaas.pay(db, 'pay_2', at('2026-12-14')), 'repetido');
    assert.deepEqual([plan().subscription.id, asaas.active()], ['sub_2', ['sub_2']]);

    // Cancelar também leva junto a que ficou para trás.
    asaas.broken.add('DELETE /subscriptions');
    await start('pro', at('2026-12-15'));
    asaas.broken.clear();
    assert.equal(asaas.active().length, 2);
    await lib.cancelNutriPlan(db, 'n1', asaas.request, at('2026-12-15'));
    assert.deepEqual([asaas.active(), plan().subscription], [[], null]);
  });

  await check('resposta perdida ao criar: o app acha a assinatura na hora e segue como se nada fosse', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    asaas.lost.add('POST /subscriptions');
    const first = await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW);
    assert.deepEqual(plain(first), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_1', firstCharge: '2026-10-29' });
    assert.deepEqual([asaas.active(), store.get('nutritionistPlans/n1').subscription, store.get('billing/n1').pending], [['sub_1'], { id: 'sub_1', tier: 'pro' }, null]);
  });

  await check('troca com a resposta perdida e o plano novo pago pelo e-mail: fica a assinatura paga, e a antiga é encerrada', async () => {
    for (const [from, to] of [['pro', 'advanced'], ['advanced', 'pro']]) {
      const { db, asaas, start, plan } = await subscribed(from, at('2026-11-01'));
      asaas.charge('sub_1', '2026-12-01');
      asaas.lost.add('POST /subscriptions');
      asaas.downAfterLost = true;
      await assert.rejects(start(to, at('2026-11-10')), /Timeout/);
      asaas.broken.clear();
      assert.deepEqual([asaas.active(), plan().subscription.id], [['sub_1', 'sub_2'], 'sub_1']);
      await asaas.pay(db, asaas.openOf('sub_2'), to === 'pro' ? at('2026-12-01') : at('2026-11-10'));
      assert.deepEqual([asaas.active(), plan().subscription], [['sub_2'], { id: 'sub_2', tier: to }]);
      assert.equal(asaas.openOf('sub_1'), undefined, 'a cobrança do plano antigo sai');
    }
  });

  await check('cobrança muito atrasada: pelo app começa outra hoje; paga pelo e-mail, a próxima passa para o fim do mês pago', async () => {
    const late = async () => {
      const world = await subscribed('pro', at('2026-11-01'));
      for (const day of ['2026-12-01', '2027-01-01']) world.asaas.payments.get(world.asaas.charge('sub_1', day)).status = 'OVERDUE';
      return world;
    };
    const app = await late();
    const back = await app.start('pro', at('2027-01-10'));
    assert.deepEqual([back.firstCharge, app.asaas.active()], ['2027-01-10', ['sub_2']]);
    assert.equal([...app.asaas.payments.values()].filter((payment) => ['PENDING', 'OVERDUE'].includes(payment.status)).length, 1, 'uma cobrança só em aberto');
    const mail = await late();
    await mail.asaas.pay(mail.db, 'pay_2', at('2027-01-10'));
    assert.deepEqual([mail.plan().paid.pro, mail.plan().nextCharge, mail.asaas.active()], ['2027-02-13T15:00:00.000Z', '2027-02-10', ['sub_2']]);
    // Os dias extras da subida não contam como atraso: a cobrança segue um mês depois da primeira do Avançado.
    const up = await subscribed('pro');
    await up.start('advanced', at('2026-11-13'));
    await up.asaas.pay(up.db, 'pay_2', at('2026-11-13'));
    assert.deepEqual([up.plan().nextCharge, up.asaas.active()], ['2026-12-13', ['sub_2']]);
  });

  await check('assinou e subiu no mesmo dia, e o aviso do Avançado chegou no dia seguinte: o crédito prometido continua', async () => {
    const { db, asaas, start, plan } = await subscribed('pro', at('2026-11-01'));
    const evening = new Date('2026-11-01T22:00:00.000Z');
    assert.equal(lib.planOffer(plan(), 'advanced', evening).creditDays, 18);
    await start('advanced', evening);
    Object.assign(asaas.payments.get('pay_2'), { paymentDate: '2026-11-01', clientPaymentDate: '2026-11-01' });
    await asaas.pay(db, 'pay_2', at('2026-11-02'));
    assert.equal(plan().creditDays, 18);
    assert.equal(await lib.loadTier(db, 'n1', at('2026-12-21').getTime()), 'advanced');
  });

  await check('resposta perdida e o Asaas fora do ar: tentar de novo reaproveita a que ficou no Asaas, e cancelar encerra tudo', async () => {
    const lost = async () => {
      const { db, store } = createFirestore();
      const asaas = fakeAsaas();
      asaas.lost.add('POST /subscriptions');
      asaas.downAfterLost = true;
      await assert.rejects(lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW), /Timeout/);
      asaas.broken.clear();
      assert.deepEqual([asaas.active(), store.get('nutritionistPlans/n1')], [['sub_1'], undefined]);
      return { db, asaas, plan: () => store.get('nutritionistPlans/n1') };
    };
    const again = await lost();
    const retry = await lib.startNutriPlan(again.db, 'n1', 'pro', CARLA, again.asaas.request, NOW);
    assert.deepEqual(plain(retry), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_1', firstCharge: '2026-10-29' });
    assert.deepEqual([again.asaas.active(), again.plan().subscription], [['sub_1'], { id: 'sub_1', tier: 'pro' }]);
    // Escolheu outro plano na segunda vez: a que sobrou é encerrada, sem ficar com duas.
    const changed = await lost();
    assert.equal((await lib.startNutriPlan(changed.db, 'n1', 'advanced', CARLA, changed.asaas.request, NOW)).ok, true);
    assert.deepEqual([changed.asaas.active(), changed.plan().subscription.id], [['sub_2'], 'sub_2']);
    // Desistiu sem tentar de novo: o app não guardou nada, mas o cancelamento acha a assinatura no Asaas.
    const gaveUp = await lost();
    assert.deepEqual(plain(await lib.cancelNutriPlan(gaveUp.db, 'n1', gaveUp.asaas.request, NOW)), { ok: true });
    assert.deepEqual(gaveUp.asaas.active(), []);
    // Pagou pelo e-mail do Asaas a cobrança que o app não guardou: o plano libera e a assinatura passa a ser a dela.
    const byEmail = await lost();
    assert.equal(await byEmail.asaas.pay(byEmail.db, 'pay_1', NOW), 'plano liberado');
    assert.deepEqual([byEmail.asaas.active(), byEmail.plan().subscription], [['sub_1'], { id: 'sub_1', tier: 'pro' }]);
  });

  await check('assinatura de outra pessoa ou de outro tipo com o mesmo cliente no Asaas não é mexida', async () => {
    const { db, asaas } = await subscribed('pro');
    for (const externalReference of ['premium:n1', 'plano:pro:n2', 'outra coisa', undefined]) {
      await asaas.request('/subscriptions', { method: 'POST', body: { customer: 'cus_1', value: 49.9, nextDueDate: '2026-10-29', externalReference } });
    }
    await lib.cancelNutriPlan(db, 'n1', asaas.request, NOW);
    assert.deepEqual(asaas.active(), ['sub_2', 'sub_3', 'sub_4', 'sub_5']);
  });

  await check('duas janelas ao mesmo tempo: uma assina, a outra espera, e a trava esquecida vence sozinha', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    asaas.delay = () => new Promise((resolve) => setTimeout(resolve, 2));
    const both = await Promise.all(['pro', 'advanced'].map((tier) => lib.startNutriPlan(db, 'n1', tier, CARLA, asaas.request, NOW)));
    assert.deepEqual(both.map((result) => result.status ?? 200).sort(), [200, 409]);
    assert.match(both.find((result) => !result.ok).error, /em andamento/);
    assert.deepEqual([asaas.subscriptions.size, asaas.active()], [1, [store.get('nutritionistPlans/n1').subscription.id]]);
    // Cancelar no meio de uma assinatura também espera.
    const [, cancelled] = await Promise.all([lib.startNutriPlan(db, 'n1', 'advanced', CARLA, asaas.request, NOW), lib.cancelNutriPlan(db, 'n1', asaas.request, NOW)]);
    assert.equal(cancelled.status, 409);
    // O servidor caiu no meio de um pedido: a trava ficou, mas só segura por pouco tempo.
    store.set('billing/n1', { ...store.get('billing/n1'), lock: { token: 'antigo', until: new Date(NOW.getTime() + 60_000).toISOString() } });
    assert.equal((await lib.cancelNutriPlan(db, 'n1', asaas.request, NOW)).status, 409);
    assert.equal((await lib.cancelNutriPlan(db, 'n1', asaas.request, new Date(NOW.getTime() + 61_000))).ok, true);
    assert.deepEqual(asaas.active(), []);
  });

  await check('cartão em análise: avisa, sem devolver a cobrança do mês seguinte nem trocar de plano por cima', async () => {
    const { db } = createFirestore();
    const asaas = fakeAsaas();
    const start = (tier) => lib.startNutriPlan(db, 'n1', tier, CARLA, asaas.request, NOW);
    await start('pro');
    asaas.charge('sub_1', '2026-11-29');
    asaas.payments.get('pay_1').status = 'AWAITING_RISK_ANALYSIS';
    for (const tier of ['pro', 'advanced']) {
      const waiting = await start(tier);
      assert.deepEqual([waiting.ok, waiting.status, waiting.invoiceUrl], [false, 409, undefined]);
      assert.match(waiting.error, /em análise.*não precisa pagar de novo/);
    }
    assert.deepEqual(asaas.active(), ['sub_1']);
    // Aprovado: libera como qualquer pagamento.
    assert.equal(await asaas.pay(db, 'pay_1', NOW, 'PAYMENT_CONFIRMED'), 'plano liberado');
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'pro');
  });

  await check('cobrança sem externalReference: reconhece pela assinatura guardada, no pagamento, no estorno e no encerramento', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    asaas.noReference = true;
    await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW);
    assert.equal(await asaas.pay(db, 'pay_1', NOW), 'plano liberado');
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'pro');
    assert.equal(await asaas.refund(db, 'pay_1', at('2026-10-30')), 'plano retirado');
    assert.equal(await lib.loadTier(db, 'n1', at('2026-10-30').getTime()), 'free');
    assert.equal(await asaas.notify(db, 'SUBSCRIPTION_DELETED', { subscription: { id: 'sub_1' } }, at('2026-10-30')), 'assinatura encerrada');
    assert.equal(store.get('nutritionistPlans/n1').subscription, null);
  });

  await check('pagou o Profissional e subiu antes de o aviso chegar: o mês pago é contado e vira crédito', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    const day = at('2026-11-01');
    const start = (tier) => lib.startNutriPlan(db, 'n1', tier, CARLA, asaas.request, day);
    await start('pro');
    asaas.payments.get('pay_1').status = 'RECEIVED'; // Pix pago, aviso atrasado
    assert.equal((await start('advanced')).invoiceUrl, 'https://asaas.test/i/pay_2');
    assert.equal(await lib.loadTier(db, 'n1', day.getTime()), 'pro');
    await asaas.pay(db, 'pay_2', day);
    assert.equal(await asaas.pay(db, 'pay_1', day), 'repetido');
    const plan = store.get('nutritionistPlans/n1');
    // 33 dias de Profissional (com a tolerância) viram 18 de Avançado, depois do mês dele: 04/12 mais 18.
    assert.deepEqual([plan.creditDays, plan.paid.advanced], [18, '2026-12-22T15:00:00.000Z']);
  });

  await check('aviso que chega dias depois: o mês conta do dia em que ela pagou, não do dia do aviso', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, at('2026-11-01'));
    asaas.payments.get('pay_1').confirmedDate = '2026-11-01';
    await asaas.pay(db, 'pay_1', at('2026-12-03'));
    assert.equal(store.get('nutritionistPlans/n1').paid.pro, '2026-12-05T02:59:00.000Z'); // fim do dia 04/12 em Brasília
  });

  await check('suspensão: encerra a assinatura do plano; se o Asaas falhar, avisa o responsável sem lançar erro', async () => {
    const { db, asaas, plan, tierAt } = await subscribed('advanced');
    errors.length = 0;
    asaas.broken.add('DELETE /subscriptions');
    assert.match(await lib.endPlanOnSuspension(db, 'n1', asaas.request, NOW), /não foi encerrada no Asaas/);
    assert.deepEqual([errors.length, asaas.active()], [1, ['sub_1']]);
    asaas.broken.clear();
    assert.equal(await lib.endPlanOnSuspension(db, 'n1', asaas.request, NOW), null);
    assert.deepEqual([asaas.active(), plan().subscription, await tierAt(NOW)], [[], null, 'advanced']);
    // Sem assinatura, ou sem nunca ter pago nada: não há o que encerrar.
    assert.equal(await lib.endPlanOnSuspension(db, 'n1', asaas.request, NOW), null);
    const calls = asaas.calls.length;
    assert.equal(await lib.endPlanOnSuspension(db, 'n9', asaas.request, NOW), null);
    assert.deepEqual([asaas.calls.length, errors.length], [calls, 1]);
  });

  await check('exclusão da conta: encerra tudo no Asaas e apaga a cobrança; se o Asaas falhar, lança erro e não apaga nada', async () => {
    const { db, store, asaas } = await subscribed('pro');
    // Uma assinatura que ficou sem guardar também tem de cair.
    await asaas.request('/subscriptions', { method: 'POST', body: { customer: 'cus_1', value: 89.9, nextDueDate: '2026-11-29', externalReference: 'plano:advanced:n1' } });
    const saved = () => [store.get('nutritionistPlans/n1')?.paid?.pro, store.get('billing/n1')?.asaasCustomerId];
    for (const call of ['DELETE /subscriptions', 'GET /subscriptions']) {
      asaas.broken.add(call);
      await assert.rejects(lib.endBilling(db, 'n1', asaas.request, NOW), /fora do ar/);
      asaas.broken.clear();
      assert.deepEqual(saved(), ['2026-12-02T15:00:00.000Z', 'cus_1']);
    }
    await lib.endBilling(db, 'n1', asaas.request, NOW);
    assert.deepEqual([asaas.active(), store.has('nutritionistPlans/n1'), store.has('billing/n1')], [[], false, false]);
    // Quem não é cliente no Asaas passa direto, e a cortesia guardada também sai.
    store.set('nutritionistPlans/n2', { courtesy: { tier: 'pro', until: '2027-01-01T00:00:00.000Z' } });
    const calls = asaas.calls.length;
    await lib.endBilling(db, 'n2', asaas.request, NOW);
    assert.deepEqual([asaas.calls.length, store.has('nutritionistPlans/n2'), store.has('billing/n2')], [calls, false, false]);
  });

  await check('cortesia: dá e retira o plano pelo e-mail da nutricionista, sem mexer no que é pago', async () => {
    const { db, store } = createFirestore();
    await db.collection('users').doc('n1').set({ role: 'nutritionist', displayName: 'Carla Mendes', email: 'carla@exemplo.com' });
    await db.collection('users').doc('p1').set({ role: 'patient', displayName: 'Ana', email: 'ana@exemplo.com' });
    await db.collection('nutritionistPlans').doc('n1').set({ paid: { pro: '2026-11-20T00:00:00.000Z' }, subscription: { id: 'sub_1', tier: 'pro' } });
    const given = await lib.grantPlanCourtesy(db, ' CARLA@exemplo.com ', 'advanced', 90, NOW);
    assert.deepEqual(plain(given), { ok: true, name: 'Carla Mendes', until: '2027-01-27T15:00:00.000Z' });
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'advanced');
    assert.deepEqual(store.get('nutritionistPlans/n1').subscription, { id: 'sub_1', tier: 'pro' });
    assert.equal((await lib.grantPlanCourtesy(db, 'carla@exemplo.com', 'advanced', 0, NOW)).until, null);
    assert.equal(store.get('nutritionistPlans/n1').courtesy, null);
    assert.equal(await lib.loadTier(db, 'n1', NOW.getTime()), 'pro');

    const invalid = await lib.grantPlanCourtesy(db, 'nao-e-email', 'pro', 30, NOW);
    assert.deepEqual([invalid.status, invalid.error], [422, 'Informe o e-mail da nutricionista.']);
    assert.equal((await lib.grantPlanCourtesy(db, 'carla@exemplo.com', 'free', 30, NOW)).status, 422);
    assert.equal((await lib.grantPlanCourtesy(db, 'carla@exemplo.com', 'pro', 400, NOW)).status, 422);
    assert.equal((await lib.grantPlanCourtesy(db, 'ana@exemplo.com', 'pro', 30, NOW)).status, 404, 'paciente não recebe plano de nutricionista');
    await db.collection('users').doc('n9').set({ role: 'nutritionist', email: 'carla@exemplo.com' });
    assert.equal((await lib.grantPlanCourtesy(db, 'carla@exemplo.com', 'pro', 30, NOW)).status, 409);
  });

  await check('assinar durante a cortesia: a primeira cobrança vence quando ela acaba, e cortesia não vira crédito', async () => {
    const { db } = createFirestore();
    const asaas = fakeAsaas();
    await db.collection('nutritionistPlans').doc('n1').set({ courtesy: { tier: 'pro', until: '2026-11-20T15:00:00.000Z' } });
    assert.deepEqual(plain(lib.planOffer(await lib.loadPlanState(db, 'n1'), 'advanced', NOW)), { firstCharge: '2026-10-29', creditDays: 0 });
    assert.equal((await lib.startNutriPlan(db, 'n1', 'pro', CARLA, asaas.request, NOW)).firstCharge, '2026-11-20');
    // Cobrança tão distante que o Asaas ainda não gerou: assina sem link, e a cobrança chega por e-mail depois.
    await db.collection('nutritionistPlans').doc('n1').set({ courtesy: { tier: 'advanced', until: '2027-06-20T15:00:00.000Z' } });
    const withoutCharge = async (url, init) => (url.endsWith('/payments') ? { data: [] } : asaas.request(url, init));
    assert.deepEqual(plain(await lib.startNutriPlan(db, 'n1', 'pro', CARLA, withoutCharge, NOW)), { ok: true, invoiceUrl: null, firstCharge: '2027-06-20' });
    assert.equal((await lib.startNutriPlan(db, 'n1', 'pro', CARLA, withoutCharge, NOW)).status, 409, 'não assina duas vezes');

    // Pagou o Profissional e ganhou cortesia do Avançado: a cobrança não é hoje, então não promete crédito que não vai existir.
    const world = await subscribed('pro', at('2026-11-01'));
    world.store.set('nutritionistPlans/n1', { ...world.plan(), courtesy: { tier: 'advanced', until: '2026-12-15T15:00:00.000Z' } });
    assert.deepEqual(plain(lib.planOffer(world.plan(), 'advanced', at('2026-11-02'))), { firstCharge: '2026-12-15', creditDays: 0 });
    await world.start('advanced', at('2026-11-02'));
    await world.asaas.pay(world.db, 'pay_2', at('2026-12-15'));
    assert.deepEqual([world.plan().paid.advanced, world.plan().creditDays], ['2027-01-18T15:00:00.000Z', 0]);
  });

  await check('aviso do Premium continua no paciente; aviso com referência estranha é ignorado', async () => {
    const { db, store } = createFirestore();
    await db.collection('patients').doc('p1').set({ name: 'Ana' });
    const charge = (id, externalReference) => ({ id, status: 'RECEIVED', externalReference, dueDate: '2026-10-29' });
    const routes = { '/payments/a': charge('a', 'premium:p1'), '/payments/b': charge('b', 'plano:ouro:n1') };
    const request = async (url) => routes[url];
    assert.equal(await lib.handleAsaasEvent(db, { id: 'e1', event: 'PAYMENT_RECEIVED', payment: { id: 'a' } }, request, NOW), 'premium liberado');
    assert.equal(await lib.handleAsaasEvent(db, { id: 'e2', event: 'PAYMENT_RECEIVED', payment: { id: 'b' } }, request, NOW), 'ignorado');
    assert.equal([...store.keys()].some((key) => key.startsWith('nutritionistPlans/')), false);
  });

  await check('rota "Meu plano": só nutricionista aprovada; mostra plano, limites e voz; assinar e cancelar passam pelo servidor', async () => {
    const { db, store } = createFirestore();
    const asaas = fakeAsaas();
    const accounts = {
      carla: { uid: 'n1', email: 'carla@exemplo.com', profile: { role: 'nutritionist', displayName: 'Carla Mendes' } },
      nova: { uid: 'n2', email: 'nova@exemplo.com', profile: { role: 'nutritionist', approval: 'pending' } },
      suspensa: { uid: 'n1', email: 'carla@exemplo.com', profile: { role: 'nutritionist', approval: 'rejected' } },
      ana: { uid: 'p1', email: 'ana@exemplo.com', profile: { role: 'patient' } },
    };
    let configured = true;
    let opened = true;
    let voiceOwner = null;
    const route = vm.createContext({
      Date, JSON, reportServerError: () => {}, allowRequest: () => true, getAdminDb: () => db,
      json: (body, status = 200) => ({ status, body: plain(body) }),
      verifyAccount: async (req) => accounts[req.as] || null,
      approvalOf: (profile) => profile.approval || 'approved',
      asaasConfigured: () => configured, subscriptionsOpen: () => configured && opened, SUBSCRIPTIONS_SOON: lib.SUBSCRIPTIONS_SOON, AsaasError: lib.AsaasError,
      startNutriPlan: (base, uid, tier, buyer) => lib.startNutriPlan(base, uid, tier, buyer, asaas.request),
      cancelNutriPlan: (base, uid) => lib.cancelNutriPlan(base, uid, asaas.request),
      voiceStatusFor: async (_, who) => { voiceOwner = plain(who); return { limitSeconds: 300, usedSeconds: 60, remainingSeconds: 240, period: 'once' }; },
      ...Object.fromEntries(['planOffer', 'countPatients', 'loadPlanState', 'NUTRI_PLANS', 'activeTier', 'canAddPatient', 'isPaidTier', 'tierUntil'].map((name) => [name, lib[name]])),
    });
    vm.runInContext(stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, '..', 'app/api/nutritionist/plan/route.ts'), 'utf8'))
      .replace(/^import .*;\r?\n/gm, '').replace(/^export (?=(async )?function|const)/gm, ''), route);
    const get = (as) => route.GET({ as });
    const post = (as, body) => route.POST({ as, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

    assert.deepEqual([(await get()).status, (await get('ana')).status, (await get('nova')).status, (await post('ana', { action: 'assinar', tier: 'pro' })).status], [401, 403, 403, 403]);
    await db.collection('patients').doc('p1').set({ nutritionistId: 'n1' });
    const free = await get('carla');
    assert.equal(free.status, 200);
    assert.deepEqual([free.body.tier, free.body.plan.name, free.body.until, free.body.subscribedTier, free.body.courtesy], ['free', 'Grátis', null, null, false]);
    assert.deepEqual([free.body.patients, free.body.maxPatients, free.body.canAdd, free.body.needDocument, free.body.configured], [1, 5, true, true, true]);
    assert.deepEqual(free.body.voice, { limitSeconds: 300, usedSeconds: 60, remainingSeconds: 240, period: 'once' });
    assert.deepEqual(voiceOwner, { role: 'nutritionist', uid: 'n1' });

    assert.equal((await post('carla', 'isto não é json')).status, 400);
    assert.equal((await post('carla', { action: 'assinar', tier: 'free' })).status, 400);
    const noDocument = await post('carla', { action: 'assinar', tier: 'pro' });
    assert.deepEqual([noDocument.status, noDocument.body.needCpf], [422, true]);
    assert.equal((await post('carla', { action: 'assinar', tier: 'pro', document: CPF })).body.invoiceUrl, 'https://asaas.test/i/pay_1');
    const waiting = (await get('carla')).body;
    assert.deepEqual([waiting.tier, waiting.subscribedTier, waiting.needDocument], ['free', 'pro', false]);
    assert.deepEqual([waiting.nextCharge, waiting.extraDays], [asaas.payments.get('pay_1').dueDate, 0]);
    // Com o acesso suspenso, só dá para cancelar; quem não é nutricionista, nem isso.
    assert.deepEqual([(await post('suspensa', { action: 'assinar', tier: 'pro' })).status, (await get('suspensa')).status, (await post('ana', { action: 'cancelar' })).status], [403, 403, 403]);
    assert.deepEqual(asaas.active(), ['sub_1']);
    assert.equal((await post('suspensa', { action: 'cancelar' })).status, 200);
    assert.deepEqual(asaas.active(), []);
    assert.equal((await get('carla')).body.nextCharge, null);
    assert.equal((await post('carla', { action: 'cancelar' })).status, 404);

    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    store.set('nutritionistPlans/n1', { courtesy: { tier: 'advanced', until }, paid: { pro: until } });
    const courtesy = (await get('carla')).body;
    assert.deepEqual([courtesy.tier, courtesy.until, courtesy.courtesy, courtesy.maxPatients, courtesy.canAdd], ['advanced', until, true, null, true]);

    asaas.broken.add('POST /subscriptions');
    assert.equal((await post('carla', { action: 'assinar', tier: 'pro' })).status, 503);
    asaas.broken.clear();
    // Assinaturas ainda fechadas: não abre fatura de teste para ninguém, mas quem já tem uma consegue cancelar.
    opened = false;
    const before = asaas.calls.length;
    const soon = await post('carla', { action: 'assinar', tier: 'pro' });
    assert.deepEqual([soon.status, asaas.calls.length], [503, before]);
    assert.match(soon.body.error, /abrem em breve/);
    assert.equal((await get('carla')).body.configured, false);
    assert.equal((await post('carla', { action: 'cancelar' })).status, 404);
    configured = false;
    assert.equal((await post('carla', { action: 'assinar', tier: 'pro' })).status, 503);
  });

  await check('suspender o acesso (tela ou link do e-mail): encerra o plano, e a falha do Asaas vai na resposta sem desfazer a decisão', async () => {
    let ending = null;
    const asked = [];
    const load = (file) => {
      const route = vm.createContext({
        JSON, String, URL, reportServerError: () => {}, allowRequest: () => true, getAdminDb: () => 'banco',
        json: (body, status = 200) => ({ status, body: plain(body) }),
        verifyAccount: async () => ({ uid: 'dono', email: 'dono@exemplo.com', emailVerified: true }),
        isAdmin: () => true, adminEmails: () => [], listApprovals: async () => [], approvalByLink: async () => ({ ok: false }),
        readApprovalLink: () => ({ ok: true, uid: 'n1' }),
        decideApproval: async (_db, _admin, _uid, decision) => ({ ok: true, approval: decision === 'approve' ? 'approved' : 'rejected', emailed: true }),
        decideByLink: async (_db, _token, decision) => ({ ok: true, approval: decision === 'approve' ? 'approved' : 'rejected', emailed: true }),
        endPlanOnSuspension: async (_db, uid) => { asked.push(uid); return ending; },
      });
      vm.runInContext(stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'))
        .replace(/^import .*;\r?\n/gm, '').replace(/^export (?=(async )?function|const)/gm, ''), route);
      return (decision) => route.POST({ text: async () => JSON.stringify({ uid: 'n1', token: 'codigo', decision }) });
    };
    for (const file of ['app/api/admin/approvals/route.ts', 'app/api/admin/approval-link/route.ts']) {
      const post = load(file);
      asked.length = 0;
      ending = null;
      assert.deepEqual((await post('approve')).body, { approval: 'approved', emailed: true });
      assert.deepEqual(asked, [], 'aprovar não mexe na assinatura');
      assert.deepEqual((await post('reject')).body, { approval: 'rejected', emailed: true });
      ending = 'A assinatura não foi encerrada.';
      assert.deepEqual(await post('reject'), { status: 200, body: { approval: 'rejected', emailed: true, warning: ending } });
      assert.deepEqual(asked, ['n1', 'n1']);
    }
  });

  console.log(`${count} verificações dos planos da nutricionista passaram. Nada externo foi chamado.`);
})().catch((error) => { console.error(error); process.exit(1); });
