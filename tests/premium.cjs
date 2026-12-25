// Testa o NutriAli Premium: regras (lib/premium.ts), assinatura e avisos do Asaas (lib/asaas.ts, lib/asaas-client.ts) e a cortesia e a
// conferência do servidor (lib/premium-access.ts). O Asaas e o banco são simulados: nada externo é chamado.
const assert = require('node:assert/strict');
const { createFirestore, loadLib } = require('./fakes.cjs');
const { createAsaas } = require('./fake-asaas.cjs');

const TOKEN = 'token-do-webhook-de-teste-123';
const context = loadLib(['plans.ts', 'nutritionist-plan.ts', 'premium.ts', 'asaas-client.ts', 'consultation-payments.ts', 'asaas.ts', 'premium-access.ts'], {
  Intl,
  process: { env: { ASAAS_WEBHOOK_TOKEN: TOKEN } },
});
const lib = new Proxy({}, { get: (_, name) => require('node:vm').runInContext(String(name), context) });

/** Asaas simulado que responde só o que o teste mandar, por caminho. Para o fluxo inteiro, veja premiumWorld. */
function fakeAsaas(routes) {
  const calls = [];
  const request = async (path, init = {}) => {
    calls.push({ path, method: init.method || 'GET', body: init.body });
    const handler = routes[`${init.method || 'GET'} ${path}`];
    if (!handler) throw new (lib.AsaasError)(`sem rota ${path}`, 404);
    return typeof handler === 'function' ? handler(init.body) : handler;
  };
  return { calls, request };
}

// Objetos criados dentro do contexto isolado têm outro protótipo: compara pelo conteúdo.
const plain = (value) => JSON.parse(JSON.stringify(value));

const NOW = new Date('2026-10-29T15:00:00.000Z');
const at = (day) => new Date(`${day}T15:00:00.000Z`); // meio-dia em Brasília

/** Paciente p1 e um Asaas com memória. paid: já assinou e pagou a primeira cobrança nesse dia. */
async function premiumWorld(paid) {
  const fake = createFirestore();
  const asaas = createAsaas(lib);
  await fake.db.collection('patients').doc('p1').set({ name: 'Ana Souza', email: 'ana@exemplo.com' });
  const start = (now) => lib.startPremium(fake.db, 'p1', { email: 'ana@exemplo.com', cpf: '52998224725' }, asaas.request, now);
  if (paid) { await start(paid); await asaas.pay(fake.db, 'pay_1', paid, 'PAYMENT_CONFIRMED'); }
  return {
    ...fake, asaas, start,
    cancel: (now) => lib.cancelPremium(fake.db, 'p1', asaas.request, now),
    premium: () => fake.store.get('patients/p1').premium,
    billing: () => fake.store.get('billing/p1'),
    activeAt: (now) => lib.hasPremium(fake.db, 'p1', now.getTime()),
  };
}
let count = 0;
async function check(name, fn) {
  try { await fn(); } catch (error) { console.error(`Falhou: ${name}`); throw error; }
  count++;
}

(async () => {
  await check('CPF: confere os dígitos, aceita com ou sem pontuação e recusa sequências repetidas', () => {
    assert.equal(lib.validCpf('529.982.247-25'), '52998224725');
    assert.equal(lib.validCpf('52998224725'), '52998224725');
    assert.equal(lib.validCpf('529.982.247-24'), null);
    assert.equal(lib.validCpf('111.111.111-11'), null);
    assert.equal(lib.validCpf('123'), null);
    assert.equal(lib.validCpf(undefined), null);
  });

  await check('prazo: mês pago ou cortesia valem até o fim; o pagamento soma um mês e a tolerância, sem encurtar', () => {
    const now = NOW.getTime();
    assert.equal(lib.isPremiumActive({ paidUntil: '2026-11-01T00:00:00.000Z' }, now), true);
    assert.equal(lib.isPremiumActive({ paidUntil: '2026-10-01T00:00:00.000Z' }, now), false);
    assert.equal(lib.isPremiumActive({ courtesyUntil: '2026-12-01T00:00:00.000Z', paidUntil: null }, now), true);
    assert.equal(lib.isPremiumActive(null, now), false);
    assert.equal(lib.isPremiumActive({ subscriptionActive: true }, now), false);
    assert.equal(lib.premiumUntil({ paidUntil: '2026-11-01T00:00:00.000Z', courtesyUntil: '2026-12-01T00:00:00.000Z' }).toISOString(), '2026-12-01T00:00:00.000Z');
    // Pago hoje: um mês a partir de agora, mais 3 dias.
    assert.equal(lib.extendPaidUntil(undefined, '2026-10-29', NOW), '2026-12-02T15:00:00.000Z');
    // Pago adiantado (vencimento no futuro): conta a partir do vencimento.
    assert.equal(lib.extendPaidUntil(undefined, '2026-11-10', NOW), '2026-12-13T15:00:00.000Z');
    // Aviso repetido ou fora de ordem não encurta um prazo maior.
    assert.equal(lib.extendPaidUntil('2027-01-20T00:00:00.000Z', '2026-10-29', NOW), '2027-01-20T00:00:00.000Z');
  });

  await check('assinar: pede CPF só na primeira vez, cria cliente e assinatura mensal de R$ 29,90 e devolve o link da cobrança', async () => {
    const { db, store, asaas } = await premiumWorld();
    const noCpf = await lib.startPremium(db, 'p1', { email: 'ana@exemplo.com', cpf: null }, asaas.request, NOW);
    assert.deepEqual({ ok: noCpf.ok, status: noCpf.status }, { ok: false, status: 422 });
    assert.equal(asaas.calls.length, 0);

    const first = await lib.startPremium(db, 'p1', { email: 'ana@exemplo.com', cpf: '52998224725' }, asaas.request, NOW);
    assert.deepEqual(plain(first), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_1', firstCharge: '2026-10-29' });
    assert.deepEqual(plain(asaas.calls[0]), { path: '/customers', method: 'POST', body: { name: 'Ana Souza', email: 'ana@exemplo.com', cpfCnpj: '52998224725', externalReference: 'p1' } });
    assert.deepEqual(plain(asaas.calls[1].body), { customer: 'cus_1', billingType: 'UNDEFINED', value: 29.9, nextDueDate: '2026-10-29', cycle: 'MONTHLY', description: 'NutriAli Premium', externalReference: 'premium:p1' });
    assert.equal(store.get('billing/p1').asaasCustomerId, 'cus_1');
    assert.equal(store.get('billing/p1').premiumSubscriptionId, 'sub_1');
    assert.equal('cpf' in store.get('billing/p1') || JSON.stringify(store.get('billing/p1')).includes('52998224725'), false);
    assert.equal(store.get('patients/p1').premium.subscriptionActive, true);
    assert.equal(lib.isPremiumActive(store.get('patients/p1').premium, NOW.getTime()), false, 'só liga depois do pagamento');

    // Voltou sem pagar: recebe o mesmo link, sem outra assinatura.
    const again = await lib.startPremium(db, 'p1', { email: 'ana@exemplo.com', cpf: null }, asaas.request, NOW);
    assert.equal(again.invoiceUrl, 'https://asaas.test/i/pay_1');
    assert.deepEqual(asaas.active(), ['sub_1']);
  });

  await check('pagamento em aberto: abre a cobrança mais antiga, não a do mês seguinte que o Asaas já gerou', async () => {
    const { db } = createFirestore();
    const charge = (id, status, dueDate) => ({ id, status, dueDate, invoiceUrl: `https://asaas.test/i/${id}` });
    const nov = charge('nov', 'PENDING', '2026-11-01');
    const dez = charge('dez', 'PENDING', '2026-12-01');

    // Primeiro clique em assinar: o Asaas já devolve as duas, a mais nova primeiro.
    await db.collection('patients').doc('p2').set({ name: 'Bia' });
    const fresh = fakeAsaas({
      'POST /customers': { id: 'cus_2' },
      'POST /subscriptions': { id: 'sub_2' },
      'GET /subscriptions?customer=cus_2&limit=100': { data: [] },
      'GET /subscriptions/sub_2/payments': { data: [dez, nov] },
    });
    const first = await lib.startPremium(db, 'p2', { email: 'b@b.c', cpf: '52998224725' }, fresh.request, NOW);
    assert.equal(first.invoiceUrl, 'https://asaas.test/i/nov');

    // Voltou depois: vale o mesmo, em qualquer ordem, e a vencida vem antes da que ainda vai vencer.
    await db.collection('patients').doc('p1').set({ name: 'Ana', premium: { subscriptionActive: true } });
    await db.collection('billing').doc('p1').set({ asaasCustomerId: 'cus_1', premiumSubscriptionId: 'sub_1' });
    const LIST = { 'GET /subscriptions?customer=cus_1&limit=100': { data: [{ id: 'sub_1', status: 'ACTIVE', value: 19.9, externalReference: 'premium:p1' }] } };
    const reopen = async (data) => (await lib.startPremium(db, 'p1', { email: 'a@b.c', cpf: null }, fakeAsaas({ ...LIST, 'GET /subscriptions/sub_1/payments': { data } }).request, NOW)).invoiceUrl;
    assert.equal(await reopen([dez, nov]), 'https://asaas.test/i/nov');
    assert.equal(await reopen([nov, dez]), 'https://asaas.test/i/nov');
    assert.equal(await reopen([dez, charge('out', 'OVERDUE', '2026-10-27')]), 'https://asaas.test/i/out');
  });

  await check('assinar de novo com Premium ativo e nada em aberto: recusa; prontuário que não existe: recusa', async () => {
    const { db } = createFirestore();
    await db.collection('patients').doc('p1').set({ name: 'Ana', premium: { paidUntil: '2026-12-01T00:00:00.000Z' } });
    await db.collection('billing').doc('p1').set({ asaasCustomerId: 'cus_1', premiumSubscriptionId: 'sub_1' });
    const asaas = fakeAsaas({
      'GET /subscriptions?customer=cus_1&limit=100': { data: [{ id: 'sub_1', status: 'ACTIVE', externalReference: 'premium:p1' }] },
      'GET /subscriptions/sub_1/payments': { data: [{ status: 'RECEIVED', invoiceUrl: 'x' }] },
    });
    const result = await lib.startPremium(db, 'p1', { email: 'a@b.c', cpf: null }, asaas.request, NOW);
    assert.deepEqual([result.status, result.error], [409, 'Você já assina o Premium. A próxima cobrança chega por e-mail perto do vencimento.']);
    const missing = await lib.startPremium(db, 'ninguem', { email: 'a@b.c', cpf: '52998224725' }, asaas.request, NOW);
    assert.equal(missing.status, 404);
  });

  await check('aviso de pagamento: confere no Asaas, libera o Premium uma vez só e ignora o que não é do Premium', async () => {
    const { db, store } = createFirestore();
    await db.collection('patients').doc('p1').set({ name: 'Ana', premium: { subscriptionActive: true } });
    await db.collection('billing').doc('p1').set({ premiumSubscriptionId: 'sub_1' });
    const asaas = fakeAsaas({
      'GET /payments/pay_1': { id: 'pay_1', status: 'RECEIVED', subscription: 'sub_1', dueDate: '2026-10-29' },
      'GET /payments/pay_2': { id: 'pay_2', status: 'PENDING', subscription: 'sub_1', dueDate: '2026-10-29' },
      'GET /payments/pay_3': { id: 'pay_3', status: 'CONFIRMED', externalReference: 'consulta:abc', dueDate: '2026-10-29' },
    });
    // O corpo do aviso diz "pago", mas quem decide é a consulta ao Asaas.
    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_0', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_2', status: 'RECEIVED' } }, asaas.request, NOW), 'ignorado');
    assert.equal(lib.isPremiumActive(store.get('patients/p1').premium, NOW.getTime()), false);

    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } }, asaas.request, NOW), 'premium liberado');
    assert.equal(store.get('patients/p1').premium.paidUntil, '2026-12-02T15:00:00.000Z');
    assert.equal(lib.isPremiumActive(store.get('patients/p1').premium, NOW.getTime()), true);
    assert.equal(await lib.hasPremium(db, 'p1', NOW.getTime()), true);

    const calls = asaas.calls.length;
    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1' } }, asaas.request, NOW), 'repetido');
    assert.equal(asaas.calls.length, calls);

    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_2', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_3' } }, asaas.request, NOW), 'ignorado');
    assert.equal(await lib.handleAsaasEvent(db, { id: 'evt_3', event: 'PAYMENT_CREATED', payment: { id: 'pay_1' } }, asaas.request, NOW), 'ignorado');
    assert.equal(await lib.handleAsaasEvent(db, { event: 'PAYMENT_RECEIVED' }, asaas.request, NOW), 'ignorado');
  });

  await check('aviso pela referência premium:<uid>, estorno retira o Premium e assinatura encerrada é marcada', async () => {
    const { db, store } = createFirestore();
    await db.collection('patients').doc('p2').set({ name: 'Bia', premium: { subscriptionActive: true } });
    await db.collection('billing').doc('p2').set({ premiumSubscriptionId: 'sub_9' });
    const asaas = fakeAsaas({ 'GET /payments/pay_9': { id: 'pay_9', status: 'CONFIRMED', externalReference: 'premium:p2', dueDate: '2026-10-29' } });
    assert.equal(await lib.handleAsaasEvent(db, { id: 'e1', event: 'PAYMENT_CONFIRMED', payment: { id: 'pay_9' } }, asaas.request, NOW), 'premium liberado');
    assert.equal(lib.isPremiumActive(store.get('patients/p2').premium, NOW.getTime()), true);

    const later = new Date(NOW.getTime() + 60_000);
    assert.equal(await lib.handleAsaasEvent(db, { id: 'e2', event: 'PAYMENT_REFUNDED', payment: { id: 'pay_9', subscription: 'sub_9' } }, asaas.request, later), 'premium retirado');
    assert.equal(lib.isPremiumActive(store.get('patients/p2').premium, later.getTime() + 1), false);

    assert.equal(await lib.handleAsaasEvent(db, { id: 'e3', event: 'SUBSCRIPTION_DELETED', subscription: { id: 'sub_9' } }, asaas.request, later), 'assinatura encerrada');
    assert.equal(store.get('patients/p2').premium.subscriptionActive, false);
    assert.equal(store.get('billing/p2').premiumSubscriptionId, null);
    // Cobrança futura apagada ao cancelar não mexe no mês pago.
    assert.equal(await lib.handleAsaasEvent(db, { id: 'e4', event: 'PAYMENT_DELETED', payment: { id: 'pay_10', subscription: 'sub_9' } }, asaas.request, later), 'ignorado');
  });

  await check('cancelar: apaga a assinatura no Asaas e mantém o mês já pago; sem assinatura, avisa', async () => {
    const { db, store } = createFirestore();
    await db.collection('patients').doc('p1').set({ name: 'Ana', premium: { subscriptionActive: true, paidUntil: '2026-12-02T15:00:00.000Z' } });
    await db.collection('billing').doc('p1').set({ asaasCustomerId: 'cus_1', premiumSubscriptionId: 'sub_1' });
    const asaas = fakeAsaas({ 'GET /subscriptions?customer=cus_1&limit=100': { data: [] }, 'DELETE /subscriptions/sub_1': { deleted: true } });
    assert.deepEqual(plain(await lib.cancelPremium(db, 'p1', asaas.request, NOW)), { ok: true });
    assert.equal(store.get('billing/p1').premiumSubscriptionId, null);
    assert.equal(store.get('patients/p1').premium.subscriptionActive, false);
    assert.equal(lib.isPremiumActive(store.get('patients/p1').premium, NOW.getTime()), true);
    const again = await lib.cancelPremium(db, 'p1', asaas.request, NOW);
    assert.equal(again.status, 404);
  });

  await check('voltou depois de mais de um mês sem pagar: começa hoje, com uma cobrança só, sem pagar as que venceram', async () => {
    const { asaas, start, db, premium } = await premiumWorld();
    await start(at('2026-11-01'));
    asaas.payments.get('pay_1').status = 'OVERDUE';
    asaas.payments.get(asaas.charge('sub_1', '2026-12-01')).status = 'OVERDUE';
    const back = await start(at('2026-12-05'));
    assert.deepEqual([back.invoiceUrl, back.firstCharge], ['https://asaas.test/i/pay_3', '2026-12-05']);
    assert.deepEqual([asaas.active(), asaas.payments.size], [['sub_2'], 1], 'as vencidas somem com a assinatura antiga');
    await asaas.pay(db, 'pay_3', at('2026-12-05'));
    assert.deepEqual([premium().paidUntil, premium().nextCharge], ['2027-01-08T15:00:00.000Z', '2027-01-05']);
  });

  await check('pagou pelo e-mail uma cobrança muito atrasada: a próxima passa para o fim do mês pago', async () => {
    const { asaas, start, db, premium, billing } = await premiumWorld();
    await start(at('2026-11-01'));
    asaas.payments.get('pay_1').status = 'OVERDUE';
    asaas.payments.get(asaas.charge('sub_1', '2026-12-01')).status = 'OVERDUE';
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-12-05')), 'premium liberado');
    assert.deepEqual([premium().paidUntil, premium().nextCharge], ['2027-01-08T15:00:00.000Z', '2027-01-05']);
    assert.deepEqual([asaas.active(), billing().premiumSubscriptionId, billing().pending], [['sub_2'], 'sub_2', null]);
    assert.deepEqual([asaas.subscriptions.get('sub_2').nextDueDate, asaas.subscriptions.get('sub_2').value], ['2027-01-05', 29.9]);
    // Dentro da tolerância, nada muda de lugar.
    const near = await premiumWorld();
    await near.start(at('2026-11-01'));
    await near.asaas.pay(near.db, 'pay_1', at('2026-11-04'));
    assert.deepEqual([near.premium().nextCharge, near.asaas.active()], ['2026-12-01', ['sub_1']]);
  });

  await check('pagamento antigo que faltava anotar não vira "pagamento confirmado": o link da cobrança aberta continua saindo', async () => {
    const { asaas, start, db, premium } = await premiumWorld();
    await start(at('2026-11-01'));
    Object.assign(asaas.payments.get('pay_1'), { status: 'RECEIVED', paymentDate: '2026-11-01' }); // este aviso se perdeu
    await asaas.pay(db, asaas.charge('sub_1', '2026-12-01'), at('2026-12-01'));
    const open = asaas.charge('sub_1', '2027-01-01');
    asaas.payments.get(open).status = 'OVERDUE';
    const result = await start(at('2027-01-02'));
    assert.deepEqual([result.invoiceUrl, result.active], [`https://asaas.test/i/${open}`, undefined]);
    assert.equal(premium().paidUntil, '2027-01-04T15:00:00.000Z');
  });

  await check('assinatura que já não existe no Asaas não prende: assina de novo e só paga no fim do mês pago', async () => {
    const { asaas, start } = await premiumWorld(at('2026-11-01'));
    asaas.subscriptions.get('sub_1').active = false; // encerrada pelo painel, sem aviso
    const again = await start(at('2026-11-10'));
    assert.deepEqual([again.ok, again.firstCharge, asaas.active()], [true, '2026-12-01', ['sub_2']]);
  });

  await check('cartão: "confirmado" na hora e "recebido" um mês depois são o mesmo pagamento e contam um mês só', async () => {
    const { db, asaas, cancel, premium, activeAt } = await premiumWorld(at('2026-11-01'));
    assert.deepEqual([premium().paidUntil, premium().nextCharge], ['2026-12-04T15:00:00.000Z', '2026-12-01']);
    assert.equal((await cancel(at('2026-11-02'))).ok, true);
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-12-03')), 'repetido');
    assert.deepEqual([premium().paidUntil, premium().nextCharge], ['2026-12-04T15:00:00.000Z', null]);
    assert.equal(await activeAt(at('2026-12-05')), false);
  });

  await check('já pagou e o aviso não chegou: libera na hora, sem mandar pagar o mês seguinte', async () => {
    const { db, asaas, start, premium } = await premiumWorld();
    await start(NOW);
    asaas.charge('sub_1', '2026-11-29');
    asaas.payments.get('pay_1').status = 'RECEIVED';
    assert.deepEqual(plain(await start(NOW)), { ok: true, invoiceUrl: null, active: true });
    assert.equal(premium().paidUntil, '2026-12-02T15:00:00.000Z');
    assert.equal(await asaas.pay(db, 'pay_1', NOW), 'repetido');
    // Clicou outra vez: o mês está pago, então também não sai o link do mês seguinte.
    assert.equal((await start(NOW)).status, 409);
  });

  await check('cartão em análise: avisa e não devolve a cobrança do mês seguinte', async () => {
    const { db, asaas, start, activeAt } = await premiumWorld();
    await start(NOW);
    asaas.charge('sub_1', '2026-11-29');
    asaas.payments.get('pay_1').status = 'AWAITING_RISK_ANALYSIS';
    const waiting = await start(NOW);
    assert.deepEqual([waiting.status, waiting.invoiceUrl], [409, undefined]);
    assert.match(waiting.error, /em análise/);
    assert.equal(await asaas.pay(db, 'pay_1', NOW, 'PAYMENT_CONFIRMED'), 'premium liberado');
    assert.equal(await activeAt(NOW), true);
  });

  await check('cancelou e assinou de novo com mês pago (ou cortesia): só cobra quando ele acabar', async () => {
    const { db, asaas, start, cancel, premium } = await premiumWorld(at('2026-11-01'));
    await cancel(at('2026-11-02'));
    const again = await start(at('2026-11-05'));
    assert.deepEqual(plain(again), { ok: true, invoiceUrl: 'https://asaas.test/i/pay_2', firstCharge: '2026-12-01' });
    assert.deepEqual([premium().paidUntil, premium().nextCharge, premium().subscriptionActive], ['2026-12-04T15:00:00.000Z', '2026-12-01', true]);
    await asaas.pay(db, 'pay_2', at('2026-12-01'));
    assert.equal(premium().paidUntil, '2027-01-04T15:00:00.000Z', 'dois meses pagos, dois meses inteiros');

    const gift = await premiumWorld();
    await lib.grantCourtesy(gift.db, 'ana@exemplo.com', 30, NOW);
    assert.equal((await gift.start(NOW)).firstCharge, '2026-11-28');
  });

  await check('estorno de uma de duas cobranças tira só o mês dela; contestação ganha devolve o prazo', async () => {
    const { db, asaas, premium, activeAt } = await premiumWorld(at('2026-11-01'));
    const second = asaas.charge('sub_1', '2026-12-01');
    await asaas.pay(db, second, at('2026-11-01'));
    assert.equal(premium().paidUntil, '2027-01-04T15:00:00.000Z');
    assert.equal(await asaas.refund(db, second, at('2026-11-03')), 'premium retirado');
    assert.equal(premium().paidUntil, '2026-12-04T15:00:00.000Z');
    assert.equal(await asaas.refund(db, 'pay_1', at('2026-11-05'), 'PAYMENT_CHARGEBACK_REQUESTED'), 'premium retirado');
    assert.deepEqual([premium().paidUntil, await activeAt(at('2026-11-05'))], [null, false]);
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-11-20')), 'premium liberado');
    assert.equal(premium().paidUntil, '2026-12-04T15:00:00.000Z');
  });

  await check('quem já pagava antes de o app anotar as cobranças não perde o prazo nem ganha um mês a mais', async () => {
    const old = async () => {
      const world = await premiumWorld(at('2026-11-01'));
      const { premiumPayments, premiumBase, ...billing } = world.billing();
      world.store.set('billing/p1', billing);
      return world;
    };
    const { db, asaas, premium, billing } = await old();
    // "Recebido" da cobrança antiga, contada quando foi confirmada: conta do dia em que ela foi paga.
    asaas.payments.get('pay_1').confirmedDate = '2026-11-01';
    assert.equal(await asaas.pay(db, 'pay_1', at('2026-12-02')), 'premium liberado');
    assert.equal(premium().paidUntil, '2026-12-05T02:59:00.000Z'); // o mesmo dia 04/12, até o fim dele em Brasília
    await asaas.pay(db, asaas.charge('sub_1', '2026-12-01'), at('2026-12-03'));
    assert.equal(premium().paidUntil, '2027-01-06T15:00:00.000Z');
    assert.equal(billing().premiumBase, '2026-12-04T15:00:00.000Z');
    // Estorno de uma cobrança daquele tempo: como antes, o prazo de então acaba.
    const refunded = await old();
    assert.equal(await refunded.asaas.refund(refunded.db, 'pay_1', at('2026-11-03')), 'premium retirado');
    assert.equal(refunded.premium().paidUntil, null);
  });

  await check('assinatura que o app não guardou (resposta perdida): reaproveita, e cancelar encerra as duas', async () => {
    const { db, asaas, start, cancel, billing, premium } = await premiumWorld();
    asaas.lost.add('POST /subscriptions');
    asaas.downAfterLost = true;
    await assert.rejects(start(NOW), /Timeout/);
    asaas.broken.clear();
    assert.equal(billing().premiumSubscriptionId, undefined);
    assert.equal((await start(NOW)).invoiceUrl, 'https://asaas.test/i/pay_1');
    assert.deepEqual([asaas.active(), billing().premiumSubscriptionId, premium().subscriptionActive], [['sub_1'], 'sub_1', true]);
    // Sobra de antes desta correção, com o preço antigo.
    await asaas.request('/subscriptions', { method: 'POST', body: { customer: 'cus_1', value: 19.9, nextDueDate: '2026-10-20', externalReference: 'premium:p1' } });
    assert.equal(asaas.active().length, 2);
    assert.equal((await cancel(NOW)).ok, true);
    assert.deepEqual([asaas.active(), billing().premiumSubscriptionId], [[], null]);
    // Só com a sobra no preço antigo: assina de novo pelo preço de hoje e encerra a sobra.
    await asaas.request('/subscriptions', { method: 'POST', body: { customer: 'cus_1', value: 19.9, nextDueDate: '2026-10-29', externalReference: 'premium:p1' } });
    await start(NOW);
    assert.deepEqual(asaas.active(), ['sub_4']);
    assert.equal(asaas.subscriptions.get('sub_4').value, 29.9);
    // O pagamento também limpa o que sobrar.
    await asaas.request('/subscriptions', { method: 'POST', body: { customer: 'cus_1', value: 29.9, nextDueDate: '2026-10-29', externalReference: 'premium:p1' } });
    await asaas.pay(db, asaas.openOf('sub_4'), NOW);
    assert.deepEqual([asaas.active(), billing().premiumSubscriptionId], [['sub_4'], 'sub_4']);
  });

  await check('dois cliques ao mesmo tempo: uma assinatura só', async () => {
    const { asaas, start } = await premiumWorld();
    asaas.delay = () => new Promise((resolve) => setTimeout(resolve, 2));
    const both = await Promise.all([start(NOW), start(NOW)]);
    assert.deepEqual(both.map((result) => result.status ?? 200).sort(), [200, 409]);
    assert.deepEqual(asaas.active(), ['sub_1']);
  });

  await check('exclusão da conta: encerra o Premium no Asaas e apaga billing; se o Asaas falhar, não apaga nada', async () => {
    const { db, store, asaas, premium } = await premiumWorld(NOW);
    asaas.broken.add('DELETE /subscriptions');
    await assert.rejects(lib.endBilling(db, 'p1', asaas.request, NOW), /fora do ar/);
    assert.deepEqual([store.get('billing/p1').premiumSubscriptionId, store.get('billing/p1').lock, premium().subscriptionActive], ['sub_1', null, true]);
    asaas.broken.clear();
    await lib.endBilling(db, 'p1', asaas.request, NOW);
    assert.deepEqual([asaas.active(), store.has('billing/p1'), premium().subscriptionActive], [[], false, false]);
    // Aviso que chega depois de o prontuário ser apagado não recria a cobrança.
    store.delete('patients/p1');
    asaas.charge('sub_1', '2026-11-29');
    assert.equal(await asaas.pay(db, 'pay_2', NOW), 'ignorado');
    assert.equal(store.has('billing/p1'), false);
    // Quem nunca pagou nada passa direto, sem chamar o Asaas.
    const calls = asaas.calls.length;
    await lib.endBilling(db, 'p9', asaas.request, NOW);
    assert.deepEqual([asaas.calls.length, store.has('billing/p9')], [calls, false]);
  });

  await check('webhook: só com o token combinado, comparado sem atalhos', () => {
    assert.equal(lib.webhookAuthorized(TOKEN), true);
    assert.equal(lib.webhookAuthorized('token-errado'), false);
    assert.equal(lib.webhookAuthorized(null), false);
    assert.equal(lib.webhookAuthorized(TOKEN, ''), false);
    assert.equal(lib.webhookAuthorized('curto', 'curto'), false);
  });

  await check('cortesia: pelo e-mail (também em maiúsculas), libera e retira; e-mail inválido, inexistente ou repetido é recusado', async () => {
    const { db, store } = createFirestore();
    await db.collection('patients').doc('p1').set({ name: 'Ana Souza', email: 'ana@exemplo.com' });
    const given = await lib.grantCourtesy(db, '  ANA@exemplo.com ', 30, NOW);
    assert.equal(given.ok, true);
    assert.equal(given.until, '2026-11-28T15:00:00.000Z');
    assert.equal(await lib.hasPremium(db, 'p1', NOW.getTime()), true);
    const removed = await lib.grantCourtesy(db, 'ana@exemplo.com', 0, NOW);
    assert.equal(removed.until, null);
    assert.equal(store.get('patients/p1').premium.courtesyUntil, null);
    assert.equal(await lib.hasPremium(db, 'p1', NOW.getTime()), false);
    const invalid = await lib.grantCourtesy(db, 'nao-e-email', 10, NOW);
    assert.deepEqual([invalid.status, invalid.error], [422, 'Informe o e-mail do paciente.']);
    assert.equal((await lib.grantCourtesy(db, 'ana@exemplo.com', 400, NOW)).status, 422);
    assert.equal((await lib.grantCourtesy(db, 'outra@exemplo.com', 10, NOW)).status, 404);
    await db.collection('patients').doc('p9').set({ name: 'Cópia', email: 'ana@exemplo.com' });
    assert.equal((await lib.grantCourtesy(db, 'ana@exemplo.com', 10, NOW)).status, 409);
    assert.equal(await lib.hasPremium(db, 'ninguem', NOW.getTime()), false);
  });

  console.log(`${count} verificações do Premium e do Asaas passaram. Nada externo foi chamado.`);
})().catch((error) => { console.error(error); process.exit(1); });
