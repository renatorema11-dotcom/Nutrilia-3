// Asaas simulado para os testes do Premium e dos planos: cliente, assinaturas e cobranças ficam na memória. Nada externo é chamado.

/**
 * lib: as funções de lib/ já carregadas (AsaasError e handleAsaasEvent).
 * broken: chamadas que falham, como "DELETE /subscriptions". lost: chamadas feitas de verdade, mas com a resposta perdida.
 * downAfterLost: depois da resposta perdida, o Asaas também não responde às consultas.
 */
function createAsaas(lib) {
  const asaas = { calls: [], subscriptions: new Map(), payments: new Map(), broken: new Set(), lost: new Set(), delay: null, noReference: false, events: 0, charges: 0 };

  /** Nova cobrança de uma assinatura. */
  asaas.charge = (subscription, dueDate) => {
    const id = `pay_${++asaas.charges}`;
    const { externalReference, value } = asaas.subscriptions.get(subscription);
    asaas.payments.set(id, {
      id, subscription, value, dueDate, status: 'PENDING', invoiceUrl: `https://asaas.test/i/${id}`,
      ...(asaas.noReference ? {} : { externalReference }),
    });
    return id;
  };

  const answer = (method, url, body) => {
    const [, resource, id, sub] = url.split('?')[0].split('/');
    const missing = () => { throw new (lib.AsaasError)('não encontrado', 404); };
    if (method === 'POST' && resource === 'customers') return { id: 'cus_1' };
    if (method === 'POST' && resource === 'subscriptions') {
      const created = `sub_${asaas.subscriptions.size + 1}`;
      asaas.subscriptions.set(created, { ...body, id: created, active: true });
      asaas.charge(created, body.nextDueDate);
      return { id: created };
    }
    if (method === 'DELETE' && resource === 'subscriptions') {
      if (!asaas.subscriptions.get(id)?.active) missing();
      asaas.subscriptions.get(id).active = false;
      // Como no Asaas: as cobranças em aberto da assinatura somem com ela.
      for (const [key, payment] of asaas.payments) if (payment.subscription === id && ['PENDING', 'OVERDUE'].includes(payment.status)) asaas.payments.delete(key);
      return { deleted: true };
    }
    if (resource === 'subscriptions' && sub === 'payments') return { data: [...asaas.payments.values()].filter((payment) => payment.subscription === id).reverse() };
    if (resource === 'subscriptions' && !id) {
      const customer = new URLSearchParams(url.split('?')[1]).get('customer');
      return { data: [...asaas.subscriptions.values()].filter((item) => item.active && item.customer === customer).map((item) => ({ ...item, status: 'ACTIVE' })) };
    }
    if (resource === 'payments') return asaas.payments.get(id) || missing();
    return missing();
  };

  asaas.request = async (url, init = {}) => {
    const method = init.method || 'GET';
    const call = `${method} /${url.split('?')[0].split('/')[1]}`;
    asaas.calls.push({ path: url, method, body: init.body });
    if (asaas.delay) await asaas.delay();
    if (asaas.broken.has(call)) throw new (lib.AsaasError)('Asaas fora do ar', 500);
    const result = structuredClone(answer(method, url, init.body));
    if (asaas.lost.delete(call)) {
      if (asaas.downAfterLost) asaas.broken.add('GET /subscriptions');
      throw new Error('TimeoutError');
    }
    return result;
  };

  /** Aviso do Asaas sobre uma cobrança ou assinatura. */
  asaas.notify = (db, event, data, now) => lib.handleAsaasEvent(db, { id: `evt_${++asaas.events}`, event, ...data }, asaas.request, now);
  asaas.pay = (db, id, now, event = 'PAYMENT_RECEIVED') => {
    asaas.payments.get(id).status = event === 'PAYMENT_CONFIRMED' ? 'CONFIRMED' : 'RECEIVED';
    return asaas.notify(db, event, { payment: { id } }, now);
  };
  /** Estorno; com PAYMENT_CHARGEBACK_REQUESTED, contestação do cartão. */
  asaas.refund = (db, id, now, event = 'PAYMENT_REFUNDED') => {
    asaas.payments.get(id).status = event === 'PAYMENT_REFUNDED' ? 'REFUNDED' : 'CHARGEBACK_REQUESTED';
    return asaas.notify(db, event, { payment: asaas.payments.get(id) }, now);
  };
  asaas.active = () => [...asaas.subscriptions.values()].filter((item) => item.active).map((item) => item.id);
  asaas.openOf = (subscription) => [...asaas.payments.values()].find((payment) => payment.subscription === subscription && payment.status === 'PENDING')?.id;
  return asaas;
}

module.exports = { createAsaas };
