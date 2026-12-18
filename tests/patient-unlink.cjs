// Testa "Remover da sua lista" no prontuário: só a nutricionista responsável remove, e o paciente não é apagado.
// Login e banco são simulados; nenhum serviço externo é chamado.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const { timingSafeEqual } = require('node:crypto');
const assert = require('node:assert/strict');
const { createFirestore } = require('./fakes.cjs');

const strip = (file) => stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/^export (?=(async )?function|const|let)/gm, '');
const code = ['lib/firebase-admin.ts', 'lib/ai-guard.ts', 'lib/patient-unlink.ts', 'app/api/nutritionist/patients/unlink/route.ts'].map(strip).join('\n')
  + '\nthis.POST = POST;';

const { store, db } = createFirestore();
const tokens = { 'tk-carla': 'nutri-1', 'tk-outra': 'nutri-2', 'tk-paciente': 'p-ana', 'tk-analise': 'nutri-nova' };
const context = vm.createContext({
  Buffer, Request, Response, URL, console: { error: () => {} }, timingSafeEqual,
  process: { env: { FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify({ project_id: 'nutri-test' }) } },
  firebaseConfig: { projectId: 'nutri-test', firestoreDatabaseId: 'named-test-db' },
  getApps: () => [], cert: (a) => a, initializeApp: () => ({ name: 'test' }),
  getAuth: () => ({ verifyIdToken: async (token) => { if (!tokens[token]) throw new Error('token inválido'); return { uid: tokens[token], firebase: { sign_in_provider: 'password' } }; } }),
  getFirestore: () => db,
});
vm.runInContext(code, context);

const call = async (token, body) => {
  const headers = token ? { authorization: `Bearer ${token}`, 'content-type': 'application/json' } : {};
  const res = await context.POST(new Request('https://unit.test/api/nutritionist/patients/unlink', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return { status: res.status, json: await res.json() };
};

let count = 0;
async function check(name, fn) { await fn(); count++; }

(async () => {
  store.set('users/nutri-1', { role: 'nutritionist' });
  store.set('users/nutri-2', { role: 'nutritionist', approval: 'approved' });
  store.set('users/nutri-nova', { role: 'nutritionist', approval: 'pending' });
  store.set('users/p-ana', { role: 'patient', nutritionistId: 'nutri-1', nutritionistName: 'Carla' });
  const approvedPlan = { status: 'approved', days: [{ name: 'Todos os dias', meals: [] }] };
  store.set('patients/p-ana', {
    name: 'Ana Souza', email: 'ana@exemplo.com', nutritionistId: 'nutri-1', nutritionistName: 'Carla', nutritionistCRN: 'CRN-3 12345',
    currentPlan: approvedPlan, pendingPlan: { status: 'draft' }, measurements: [{ date: '2026-12-01', weight: 70 }],
  });
  store.set('patients/p-bia', { name: 'Bia Costa', nutritionistId: 'nutri-1', currentPlan: { status: 'draft', days: [] } });
  store.set('patients/p-joao', { name: 'João Pereira', nutritionistId: 'nutri-2' });
  store.set('appointmentRequests/r1', { nutritionistId: 'nutri-1', patientUid: 'p-ana', status: 'pending' });
  store.set('appointmentRequests/r2', { nutritionistId: 'nutri-1', patientUid: 'p-ana', status: 'accepted' });

  await check('sem login, paciente e nutricionista em análise não removem', async () => {
    for (const token of [null, 'tk-invalido', 'tk-paciente', 'tk-analise']) {
      assert.equal((await call(token, { patientId: 'p-ana' })).status, 403);
    }
    assert.equal(store.get('patients/p-ana').nutritionistId, 'nutri-1');
  });

  await check('pedido inválido e paciente de outra nutricionista são recusados', async () => {
    assert.equal((await call('tk-carla', '{nada')).status, 400);
    assert.equal((await call('tk-carla', { patientId: ['p-ana'] })).status, 400);
    assert.equal((await call('tk-carla', { patientId: 'p-ana/foodLogs' })).status, 400);
    const other = await call('tk-carla', { patientId: 'p-joao' });
    assert.equal(other.status, 404);
    assert.equal(store.get('patients/p-joao').nutritionistId, 'nutri-2');
    assert.equal((await call('tk-carla', { patientId: 'p-sumiu' })).status, 404);
  });

  await check('remove o vínculo, mas a conta, as medidas e o plano aprovado continuam', async () => {
    const res = await call('tk-carla', { patientId: 'p-ana' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, name: 'Ana Souza' });
    const ana = store.get('patients/p-ana');
    assert.ok(ana, 'o prontuário não pode ser apagado');
    assert.equal(ana.nutritionistId, null);
    assert.equal(ana.nutritionistName, '');
    assert.equal(ana.nutritionistCRN, '');
    assert.equal(ana.pendingPlan, null);
    assert.deepEqual(ana.currentPlan, approvedPlan);
    assert.equal(ana.measurements.length, 1);
    assert.equal(ana.email, 'ana@exemplo.com');
    assert.equal(typeof ana.unlinkedAt, 'string');
    assert.equal(store.get('users/p-ana').nutritionistId, null);
    assert.equal(store.get('users/p-ana').role, 'patient');
    assert.equal(store.get('appointmentRequests/r1').status, 'cancelled');
    assert.equal(store.get('appointmentRequests/r2').status, 'accepted');
    // Já fora da lista: remover de novo não acha o paciente.
    assert.equal((await call('tk-carla', { patientId: 'p-ana' })).status, 404);
  });

  await check('rascunho de plano não aprovado sai junto com o vínculo', async () => {
    assert.equal((await call('tk-carla', { patientId: 'p-bia' })).status, 200);
    assert.equal(store.get('patients/p-bia').currentPlan, null);
  });

  console.log(`${count} verificações de remover paciente da lista passaram. Nenhum serviço externo foi chamado.`);
})().catch((error) => { console.error(error); process.exit(1); });
