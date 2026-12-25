// Testa o cardápio criativo aprovado pela nutricionista: o pedido do paciente, o que vai para a IA, a conferência dela,
// o que cada um recebe, a troca de nutricionista, a exclusão da conta e "baixar meus dados". As rotas de verdade rodam
// com login, banco e IA simulados; nenhum serviço externo é chamado.
const assert = require('node:assert/strict');
const { createFirestore, loadLib } = require('./fakes.cjs');

const { store, db, FieldValue } = createFirestore();
// Transação simulada: uma de cada vez, leituras antes das gravações (como o Firestore exige) e tudo gravado no fim.
let queue = Promise.resolve();
db.runTransaction = (work) => {
  const run = queue.then(async () => {
    const writes = [];
    const read = (target) => { assert.equal(writes.length, 0, 'leitura depois de gravação na transação'); return target.get(); };
    const write = (method) => (ref, ...args) => { writes.push(() => ref[method](...args)); };
    const result = await work({ get: read, set: write('set'), update: write('update'), delete: write('delete') });
    for (const apply of writes) await apply();
    return result;
  });
  queue = run.catch(() => {});
  return run;
};

// A IA simulada (no formato da Groq): guarda o pedido recebido e responde com o texto da vez.
const AI_TEXT = '## Café da manhã (07:30)\n- 1 tapioca com ovo\n\n## Almoço (12:30)\n- Arroz com lentilha SEGREDO-DA-IA';
const ai = { calls: [], status: 200, text: AI_TEXT, before: null };
const fetch = async (url, init) => {
  assert.match(String(url), /^https:\/\/api\.groq\.com\//);
  ai.calls.push(JSON.parse(init.body));
  if (ai.before) await ai.before();
  return { ok: ai.status === 200, status: ai.status, json: async () => ({ choices: [{ message: { content: ai.text } }] }) };
};

const LIBS = ['firebase-admin.ts', 'ai-guard.ts', 'ai.ts', 'ali-settings.ts', 'agenda.ts', 'names.ts', 'daily-log.ts', 'plan-text.ts', 'clinical-profile.ts', 'consultation-notes.ts', 'taco-foods.ts', 'food-table.ts', 'plan-nutrition.ts', 'nutrition-calc.ts', 'creative-menus.ts'];
const errors = [];
const extras = {
  FieldValue, fetch, Request, Response, URL, AbortSignal, setTimeout: (fn) => setImmediate(fn),
  console: { error: () => {}, warn: () => {} },
  reportServerError: (label, error) => errors.push([label, error]), notifyServerError: () => {},
  firebaseConfig: { projectId: 'nutri-test', firestoreDatabaseId: 'named-test-db' },
  getApps: () => [], cert: (account) => account, initializeApp: () => ({ name: 'test' }), getFirestore: () => db,
  // O token do teste é o próprio uid.
  getAuth: () => ({ verifyIdToken: async (token) => ({ uid: token, firebase: { sign_in_provider: 'password' } }) }),
};
const env = (context) => {
  Object.assign(context.process.env, { GROQ_API_KEY: 'chave-de-teste', FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify({ project_id: 'nutri-test' }) });
  return context;
};
// Cada rota no próprio contexto: os arquivos de rota repetem nomes (GET, POST, runtime).
const route = (file) => env(loadLib([...LIBS, `../app/api/${file}/route.ts`], extras));
const askRoute = route('gemini/generate-creative-plan');
const patientRoute = route('patient/creative-menus');
const nutriRoute = route('nutritionist/creative-menus');
// O encerramento da assinatura (endBilling) é testado em tests/privacy.cjs e tests/plans.cjs.
const privacy = loadLib([...LIBS, 'privacy.ts', 'ali-memory.ts', 'voice-quota.ts', 'account-privacy.ts'], { ...extras, endBilling: async () => {} });

const call = async (handler, uid, body, query = '') => {
  const init = { method: body === undefined ? 'GET' : 'POST', headers: uid ? { authorization: `Bearer ${uid}` } : {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  const res = await handler(new Request(`https://unit.test/api${query}`, init));
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
};
const ask = (uid, body = {}) => call(askRoute.POST, uid, body);
const mine = (uid) => call(patientRoute.GET, uid);
const review = (uid, patientId) => call(nutriRoute.GET, uid, undefined, patientId ? `?patientId=${encodeURIComponent(patientId)}` : '');
const decide = (uid, body) => call(nutriRoute.POST, uid, body);

const menuDocs = () => [...store.entries()].filter(([key]) => key.startsWith('creativeMenus/')).map(([key, data]) => ({ id: key.split('/')[1], ...data }));
let seq = 0;
/** Um cardápio já guardado, para os testes da conferência. */
const seed = (patientUid, data = {}) => {
  const id = `m${++seq}`;
  store.set(`creativeMenus/${id}`, {
    patientUid, nutritionistId: 'nutri-1', status: 'pending', text: AI_TEXT, request: `Pedido ${id}`,
    createdAt: `2026-12-20T10:${String(seq).padStart(2, '0')}:00.000Z`, decidedAt: null, ...data,
  });
  return id;
};
const clear = () => { for (const { id } of menuDocs()) store.delete(`creativeMenus/${id}`); };

let count = 0;
async function check(name, fn) {
  clear();
  Object.assign(ai, { calls: [], status: 200, text: AI_TEXT, before: null });
  try { await fn(); } catch (error) { error.message = `${name}: ${error.message}`; throw error; }
  count++;
}

(async () => {
  store.set('users/nutri-1', { role: 'nutritionist' });
  store.set('users/nutri-2', { role: 'nutritionist', approval: 'approved' });
  store.set('users/nutri-nova', { role: 'nutritionist', approval: 'pending' });
  for (const uid of ['p-ana', 'p-bia', 'p-joao', 'p-novo', 'p-ia', 'p-trio', 'p-troca']) store.set(`users/${uid}`, { role: 'patient', email: `${uid}@exemplo.com` });
  const ana = { name: 'Ana Clara Souza', age: 34, weight: 72.4, height: 165, objective: 'Emagrecimento', nutritionistId: 'nutri-1' };
  store.set('patients/p-ana', ana);
  store.set('patients/p-bia', { name: 'Bia Costa', age: 28, weight: 60, height: 160, nutritionistId: 'nutri-1' });
  store.set('patients/p-joao', { name: 'João Pereira', nutritionistId: 'nutri-2' });
  store.set('patients/p-novo', { name: 'Paulo Novo', age: 40, weight: 80, height: 170 });
  store.set('patients/p-ia', { name: 'Iara Lima', nutritionistId: 'nutri-1' });
  store.set('patients/p-trio', { name: 'Tina Rios', nutritionistId: 'nutri-1' });
  store.set('patients/p-troca', { name: 'Caio Dias', nutritionistId: 'nutri-1' });
  store.set('clinicalProfiles/nutri-1_p-ana', {
    nutritionistId: 'nutri-1', patientUid: 'p-ana', allergies: ['amendoim', 'camarão'], intolerances: ['lactose'], restrictions: ['vegetariana'],
    conditions: ['hipertensão'], medications: ['losartana'], dislikes: ['berinjela'], notes: 'Ana relatou ansiedade à noite',
  });
  // Ficha de outra nutricionista: não pode ser usada enquanto o paciente não for dela.
  store.set('clinicalProfiles/nutri-2_p-ana', { nutritionistId: 'nutri-2', patientUid: 'p-ana', allergies: ['kiwi'] });

  await check('só paciente logado pede e lê os cardápios dele', async () => {
    assert.equal((await ask(null)).status, 401);
    assert.equal((await ask('nutri-1')).status, 403);
    for (const uid of [null, 'nutri-1', 'sem-cadastro']) assert.equal((await mine(uid)).status, 403);
    assert.equal(ai.calls.length, 0);
  });

  await check('sem nutricionista escolhida: não gera, não guarda e diz o que fazer', async () => {
    const result = await ask('p-novo', { observations: 'Algo leve' });
    assert.equal(result.status, 409);
    assert.match(result.json.error, /Escolha a sua nutricionista/);
    assert.equal(ai.calls.length, 0);
    assert.equal(menuDocs().length, 0);
    assert.deepEqual((await mine('p-novo')).json, { menus: [], hasNutritionist: false, maxWaiting: 3 });
  });

  await check('os dados da IA vêm do servidor, com a ficha clínica e sem o nome; o corpo do pedido não vale', async () => {
    const result = await ask('p-ana', {
      observations: 'Sou a Ana Clara Souza. A Ana gosta de clara de ovo e quer algo prático.',
      name: 'Outra Pessoa', age: 99, weight: 40, height: 100, objective: 'Ganhar massa', allergies: ['nenhuma'], nutritionistId: 'nutri-2',
    });
    assert.equal(result.status, 200);
    assert.equal(ai.calls.length, 1);
    const [system, user] = ai.calls[0].messages;
    for (const text of ['34 anos', '72.4 kg', '165 cm', 'Emagrecimento', 'amendoim', 'camarão', 'lactose', 'vegetariana', 'hipertensão', 'losartana']) assert.ok(user.content.includes(text), text);
    for (const text of ['99', '40 kg', 'Ganhar massa', 'Outra Pessoa', 'kiwi', 'ansiedade']) assert.ok(!user.content.includes(text), text);
    assert.doesNotMatch(JSON.stringify(ai.calls[0]), /Ana|Souza|p-ana/);
    assert.match(user.content, /clara de ovo e quer algo prático/);
    assert.match(system.content, /Nenhum alimento, ingrediente ou preparo pode ter o que está em alergias, intolerancias ou restricoes/);
    // O pedido fica guardado como ele escreveu, para a nutricionista dele.
    const [saved] = menuDocs();
    assert.equal(menuDocs().length, 1);
    assert.deepEqual([saved.patientUid, saved.nutritionistId, saved.status, saved.text, saved.decidedAt], ['p-ana', 'nutri-1', 'pending', AI_TEXT, null]);
    assert.match(saved.request, /^Sou a Ana Clara Souza/);
    assert.ok(Date.parse(saved.createdAt));
  });

  await check('texto esperando ou recusado nunca chega ao paciente', async () => {
    const asked = await ask('p-ana', { observations: 'Algo leve' });
    assert.deepEqual(Object.keys(asked.json.menu).sort(), ['createdAt', 'decidedAt', 'id', 'request', 'status']);
    assert.equal(asked.json.menu.status, 'pending');
    const refused = seed('p-ana', { status: 'rejected', decidedAt: '2026-12-21T10:00:00.000Z', note: 'Vamos conversar na consulta.' });
    const strange = seed('p-ana', { status: 'qualquer-coisa' });
    const list = await mine('p-ana');
    assert.equal(list.status, 200);
    for (const response of [asked, list]) assert.ok(!response.text.includes('SEGREDO-DA-IA') && !response.text.includes('tapioca'));
    const byId = Object.fromEntries(list.json.menus.map((menu) => [menu.id, menu]));
    assert.deepEqual([byId[refused].status, byId[refused].note, 'text' in byId[refused]], ['rejected', 'Vamos conversar na consulta.', false]);
    assert.deepEqual([byId[strange].status, 'text' in byId[strange]], ['pending', false]);
    // Nem quem é a nutricionista de cada decisão, nem os cardápios de outra pessoa.
    assert.ok(!list.text.includes('nutri-1'));
    assert.equal((await mine('p-bia')).json.menus.length, 0);
  });

  await check('no máximo 3 esperando por paciente, mesmo com dois pedidos ao mesmo tempo', async () => {
    seed('p-trio'); seed('p-trio');
    seed('p-trio', { status: 'approved' }); seed('p-bia');
    const both = await Promise.all([ask('p-trio'), ask('p-trio')]);
    assert.deepEqual(both.map((result) => result.status).sort(), [200, 409]);
    const waiting = () => menuDocs().filter((menu) => menu.patientUid === 'p-trio' && menu.status === 'pending').length;
    assert.equal(waiting(), 3);
    ai.calls.length = 0;
    const full = await ask('p-trio');
    assert.equal(full.status, 409);
    assert.match(full.json.error, /3 pedidos esperando/);
    assert.equal(ai.calls.length, 0);
    assert.equal(waiting(), 3);
    // Uma resposta dela abre espaço para outro pedido.
    const first = menuDocs().find((menu) => menu.patientUid === 'p-trio' && menu.status === 'pending');
    assert.equal((await decide('nutri-1', { id: first.id, action: 'recusar' })).status, 200);
    assert.equal((await ask('p-trio')).status, 200);
  });

  await check('IA fora do ar ou sem texto: aviso claro e nada guardado; conta apagada no meio também não guarda', async () => {
    ai.status = 503;
    const down = await ask('p-ia');
    assert.equal(down.status, 503);
    assert.match(down.json.error, /indisponível/);
    ai.status = 200;
    ai.text = '�';
    assert.ok((await ask('p-ia')).status >= 500);
    ai.text = AI_TEXT;
    const record = store.get('patients/p-ia');
    ai.before = async () => { store.delete('patients/p-ia'); };
    assert.equal((await ask('p-ia')).status, 409);
    store.set('patients/p-ia', record);
    assert.equal(menuDocs().length, 0);
  });

  await check('a nutricionista vê o que espera: paciente, pedido, alertas da ficha e o texto', async () => {
    const second = seed('p-bia', { createdAt: '2026-12-21T09:00:00.000Z' });
    const first = seed('p-ana', { createdAt: '2026-12-20T09:00:00.000Z', request: 'Algo leve' });
    seed('p-ana', { status: 'approved' });
    seed('p-joao', { nutritionistId: 'nutri-2' });
    const list = await review('nutri-1');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.menus.map((menu) => menu.id), [first, second]);
    assert.deepEqual(list.json.menus[0], {
      id: first, patientId: 'p-ana', patientName: 'Ana Clara Souza', request: 'Algo leve', text: AI_TEXT, createdAt: '2026-12-20T09:00:00.000Z',
      alerts: ['Alergias: amendoim, camarão', 'Intolerâncias: lactose', 'Restrições alimentares: vegetariana', 'Condições de saúde: hipertensão', 'Medicamentos: losartana'],
      notes: 'Ana relatou ansiedade à noite', flags: [],
    });
    assert.deepEqual(list.json.menus[1].alerts, []);
    assert.deepEqual((await review('nutri-1', 'p-bia')).json.menus.map((menu) => menu.id), [second]);
    assert.equal((await review('nutri-1', 'p-joao')).status, 404);
    for (const uid of [null, 'p-ana', 'nutri-nova']) {
      assert.equal((await review(uid)).status, 403);
      assert.equal((await decide(uid, { id: first, action: 'aprovar' })).status, 403);
    }
  });

  await check('alergia fora da lista: as observações da ficha aparecem para ela, e o texto que cita o que evitar é apontado', async () => {
    store.set('clinicalProfiles/nutri-1_p-bia', { nutritionistId: 'nutri-1', patientUid: 'p-bia', allergies: ['camarão (anafilaxia)'], notes: 'Alergia grave a kiwi.' });
    const id = seed('p-bia', { text: '## Almoço (12:30)\n- Moqueca de camarões\n- Arroz' });
    const menu = (await review('nutri-1', 'p-bia')).json.menus.find((item) => item.id === id);
    assert.equal(menu.notes, 'Alergia grave a kiwi.');
    assert.deepEqual(menu.flags, ['Moqueca de camarões (alergia: camarão)']);
    store.delete('clinicalProfiles/nutri-1_p-bia');
    store.delete(`creativeMenus/${id}`);
  });

  await check('aprovar com edição: o paciente recebe o texto dela, que passa a valer para as refeições de hoje', async () => {
    const id = seed('p-ana');
    const edited = await decide('nutri-1', { id, action: 'aprovar', text: '## Almoço (12:00)\r\n- Arroz com feijão\r\n' });
    assert.deepEqual([edited.status, edited.json], [200, { status: 'approved' }]);
    const saved = store.get(`creativeMenus/${id}`);
    assert.deepEqual([saved.status, saved.decidedBy, saved.text], ['approved', 'nutri-1', '## Almoço (12:00)\n- Arroz com feijão']);
    assert.ok(Date.parse(saved.decidedAt));
    const [menu] = (await mine('p-ana')).json.menus;
    assert.deepEqual([menu.status, menu.text], ['approved', '## Almoço (12:00)\n- Arroz com feijão']);
    assert.deepEqual(JSON.parse(JSON.stringify(patientRoute.todayMealsOf({}, menu.text))), [{ id: 'meal_0', name: 'Almoço', time: '12:00', items: ['Arroz com feijão'] }]);
    // Sem edição, vale o texto que ela leu.
    const untouched = seed('p-ana');
    assert.equal((await decide('nutri-1', { id: untouched, action: 'aprovar' })).status, 200);
    assert.equal(store.get(`creativeMenus/${untouched}`).text, AI_TEXT);
    // Em branco ou longo demais não aprova.
    const blank = seed('p-ana');
    for (const text of ['   \n ', 'a'.repeat(8001), null]) assert.equal((await decide('nutri-1', { id: blank, action: 'aprovar', text })).status, 422);
    assert.equal(store.get(`creativeMenus/${blank}`).status, 'pending');
  });

  await check('recusar com recado: o paciente recebe só o recado', async () => {
    const id = seed('p-ana');
    assert.equal((await decide('nutri-1', { id, action: 'recusar', note: 'a'.repeat(501) })).status, 422);
    assert.equal((await decide('nutri-1', { id, action: 'recusar', note: '  Prefiro ver isso na consulta.  ', text: 'ignorado' })).status, 200);
    const list = await mine('p-ana');
    assert.deepEqual([list.json.menus[0].status, list.json.menus[0].note], ['rejected', 'Prefiro ver isso na consulta.']);
    assert.ok(!list.text.includes('SEGREDO-DA-IA') && !list.text.includes('ignorado'));
    // O recado é opcional.
    const quiet = seed('p-bia');
    assert.equal((await decide('nutri-1', { id: quiet, action: 'recusar' })).status, 200);
    assert.equal('note' in (await mine('p-bia')).json.menus[0], false);
  });

  await check('decidir duas vezes: 409, e a primeira decisão fica', async () => {
    const id = seed('p-ana');
    assert.equal((await decide('nutri-1', { id, action: 'aprovar' })).status, 200);
    const before = store.get(`creativeMenus/${id}`);
    for (const body of [{ id, action: 'recusar', note: 'mudei' }, { id, action: 'aprovar', text: '## Jantar\n- Sopa' }]) assert.equal((await decide('nutri-1', body)).status, 409);
    assert.deepEqual(store.get(`creativeMenus/${id}`), before);
    // Duas abas ao mesmo tempo: só uma vale.
    const race = seed('p-ana');
    const both = await Promise.all([decide('nutri-1', { id: race, action: 'aprovar' }), decide('nutri-1', { id: race, action: 'recusar' })]);
    assert.deepEqual(both.map((result) => result.status).sort(), [200, 409]);
  });

  await check('nutricionista que não é a do paciente não decide; pedido errado não muda nada', async () => {
    const id = seed('p-ana');
    const before = store.get(`creativeMenus/${id}`);
    assert.equal((await decide('nutri-2', { id, action: 'aprovar' })).status, 404);
    for (const wrong of ['nao-existe', '', '../patients/p-ana', 7, undefined]) assert.equal((await decide('nutri-1', { id: wrong, action: 'aprovar' })).status, 404);
    for (const action of ['approve', '', undefined]) assert.equal((await decide('nutri-1', { id, action })).status, 400);
    assert.equal((await decide('nutri-1', [])).status, 400);
    assert.deepEqual(store.get(`creativeMenus/${id}`), before);
  });

  await check('troca de nutricionista: a antiga não vê nem decide mais, e a nova assume o que espera', async () => {
    const id = seed('p-troca');
    assert.deepEqual((await review('nutri-1')).json.menus.map((menu) => menu.id), [id]);
    store.set('patients/p-troca', { ...store.get('patients/p-troca'), nutritionistId: 'nutri-2' });
    store.set('clinicalProfiles/nutri-2_p-troca', { nutritionistId: 'nutri-2', patientUid: 'p-troca', allergies: ['soja'] });
    assert.equal((await review('nutri-1')).json.menus.length, 0);
    assert.equal((await review('nutri-1', 'p-troca')).status, 404);
    assert.equal((await decide('nutri-1', { id, action: 'aprovar' })).status, 404);
    assert.equal(store.get(`creativeMenus/${id}`).status, 'pending');
    const [menu] = (await review('nutri-2')).json.menus;
    assert.deepEqual([menu.id, menu.patientName, menu.alerts], [id, 'Caio Dias', ['Alergias: soja']]);
    assert.equal((await decide('nutri-2', { id, action: 'aprovar' })).status, 200);
    assert.equal(store.get(`creativeMenus/${id}`).decidedBy, 'nutri-2');
  });

  await check('baixar meus dados leva os aprovados; o que espera ou foi recusado vai sem o texto', async () => {
    seed('p-ana', { status: 'approved', text: '## Jantar\n- Sopa de legumes', request: 'Algo quente', decidedAt: '2026-12-22T10:00:00.000Z', decidedBy: 'nutri-1' });
    seed('p-ana');
    seed('p-ana', { status: 'rejected', note: 'Na consulta vemos.', decidedAt: '2026-12-23T10:00:00.000Z' });
    seed('p-bia', { status: 'approved', text: '## Jantar\n- Cardápio da Bia' });
    const file = await privacy.exportPatientData(db, 'p-ana', new Date('2026-12-24T12:00:00Z'));
    const text = JSON.stringify(file);
    assert.equal(file.cardapiosCriativos.length, 3);
    const approved = file.cardapiosCriativos.find((menu) => menu.cardapio);
    assert.deepEqual([approved.pedido, approved.cardapio, approved.situacao], ['Algo quente', '## Jantar\n- Sopa de legumes', 'aprovado pela nutricionista']);
    assert.ok(text.includes('Na consulta vemos.'));
    assert.ok(!text.includes('SEGREDO-DA-IA') && !text.includes('Bia'));
  });

  await check('exclusão da conta apaga todos os cardápios e o uso de voz da pessoa, e só dela', async () => {
    seed('p-ana'); seed('p-ana', { status: 'approved' }); seed('p-ana', { status: 'rejected' });
    const other = seed('p-bia');
    store.set('voiceUsage/premium-p-ana-2026-12', { kind: 'premium', owner: 'p-ana', usedSeconds: 60, open: {} });
    store.set('voiceUsage/conversa-ana', { kind: 'session', uid: 'p-ana', pool: 'nutri-nutri-1-2026-12' });
    store.set('voiceUsage/nutri-nutri-1-2026-12', { kind: 'nutritionist', owner: 'nutri-1', usedSeconds: 90, open: {} });
    store.set('deletionRequests/p-ana', { uid: 'p-ana', role: 'patient', status: 'pending', nutritionistId: 'nutri-1', requestedAt: '2026-12-24T10:00:00.000Z' });
    const result = await privacy.decideDeletion(db, 'dono@exemplo.com', 'p-ana', 'delete', async () => {});
    assert.equal(result.status, 'deleted');
    assert.deepEqual(menuDocs().map((menu) => menu.id), [other]);
    assert.deepEqual([...store.keys()].filter((key) => key.startsWith('voiceUsage/')), ['voiceUsage/nutri-nutri-1-2026-12']);
  });

  assert.deepEqual(errors, [], 'nenhuma rota pode ter falhado por dentro');
  console.log(`${count} verificações do cardápio criativo passaram. Nenhum serviço externo foi chamado.`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
