// Testa a cota de voz da Ali (lib/voice-quota.ts), o relógio da tela (lib/voice-meter.ts), as rotas da conversa por voz
// e o limite de pacientes do plano. Banco, login, relógio e ElevenLabs são simulados: nenhum serviço externo é chamado.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { stripTypeScriptTypes } = require('node:module');
const { timingSafeEqual, randomBytes } = require('node:crypto');
const { createFirestore, loadLib } = require('./fakes.cjs');

const { store, db } = createFirestore();

// Transação como a do Firestore: lê tudo antes de gravar e, se outro pedido mudou o que foi lido, começa de novo.
let retries = 0;
db.runTransaction = async (run) => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const reads = [];
    const writes = [];
    const stored = (id) => JSON.stringify(store.get(`voiceUsage/${id}`) ?? null);
    const defined = (value) => {
      assert.notEqual(value, undefined, 'o Firestore recusa campo undefined');
      if (value && typeof value === 'object') Object.values(value).forEach(defined);
    };
    const tx = {
      get: async (ref) => {
        assert.equal(writes.length, 0, 'transação: leitura depois de gravação');
        reads.push([ref.id, stored(ref.id)]);
        return ref.get();
      },
      set: (ref, data) => { defined(data); writes.push(() => ref.set(data)); },
      delete: (ref) => { writes.push(() => ref.delete()); },
    };
    const result = await run(tx);
    if (reads.every(([id, before]) => stored(id) === before)) {
      for (const write of writes) write();
      return result;
    }
    retries++;
  }
  throw new Error('transação disputada demais');
};

const env = {};
const eleven = { calls: 0, next: null };
const reply = (status, body) => new Response(JSON.stringify(body), { status });
const context = loadLib(['agenda.ts', 'plans.ts', 'premium.ts', 'nutritionist-plan.ts', 'voice-quota.ts', 'ali-session.ts'], {
  AbortSignal, encodeURIComponent, process: { env }, console: { warn: () => {}, error: () => {} },
  fetch: async () => { eleven.calls++; if (eleven.next instanceof Error) throw eleven.next; return eleven.next; },
});
const call = (name) => async (...args) => {
  context.args = args;
  return vm.runInContext(`${name}(...args)`, context);
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const status = async (who, now) => plain(await call('voiceStatusFor')(db, who, now));
const summary = async (who, now) => plain(await call('voiceSummaryFor')(db, who, now));
const open = async (who, now) => plain(await call('openVoiceSession')(db, who, now));
const notice = async (uid, id, action, now) => plain(await call('noticeVoiceSession')(db, uid, id, action, now));
const openAli = async (who, mode, now) => plain(await call('openAliSession')(db, who, mode, now));

const NOW = Date.parse('2026-12-10T15:00:00-03:00');
const SEC = 1000;
const DAY = 86_400_000;
const until = new Date(NOW + 90 * DAY).toISOString();
const carla = { role: 'nutritionist', uid: 'nutri-carla' };
const ana = { role: 'patient', uid: 'p-ana' };
const bia = { role: 'patient', uid: 'p-bia' };
const CARLA_MONTH = 'nutri-nutri-carla-2026-12';

/** Banco limpo: Carla com o plano escolhido, Ana Premium ou não, Bia sem Premium; as duas são pacientes da Carla. */
function reset({ tier = 'free', premium = false } = {}) {
  store.clear();
  if (tier !== 'free') store.set('nutritionistPlans/nutri-carla', { paid: { [tier]: until } });
  store.set('patients/p-ana', { name: 'Ana Souza', nutritionistId: 'nutri-carla', ...(premium ? { premium: { paidUntil: until } } : {}) });
  store.set('patients/p-bia', { name: 'Bia Lima', nutritionistId: 'nutri-carla' });
}
/** Conversa inteira, com um aviso a cada 30 segundos, até o tempo pedido. */
async function talk(who, seconds, now) {
  const opened = await open(who, now);
  assert.equal(opened.ok, true, opened.message);
  for (let t = 30; t < seconds; t += 30) assert.equal((await notice(who.uid, opened.sessionId, 'ping', now + t * SEC)).ended, false, `aos ${t} segundos`);
  assert.deepEqual(await notice(who.uid, opened.sessionId, 'end', now + seconds * SEC), { ok: true, ended: true, remainingSeconds: 0 });
}
/** Deixa a cota do mês da Carla com o saldo pedido, sem precisar conversar horas. */
function leave(limitSeconds, seconds) {
  store.set(`voiceUsage/${CARLA_MONTH}`, { kind: 'nutritionist', owner: 'nutri-carla', period: '2026-12', limitSeconds, usedSeconds: limitSeconds - seconds, open: {} });
}
const voiceDocs = () => [...store.entries()].filter(([key]) => key.startsWith('voiceUsage/'));
const sessions = () => voiceDocs().filter(([, value]) => value.kind === 'session');
const dump = () => JSON.stringify([...store.entries()]);

let count = 0;
async function check(name, fn) {
  try { await fn(); } catch (error) { console.error(`Falhou: ${name}`); throw error; }
  count++;
}

(async () => {
  await check('cada plano tem a sua cota: amostra no grátis, minutos por mês nos pagos', async () => {
    reset();
    assert.deepEqual(await status(carla, NOW), { limitSeconds: 300, usedSeconds: 0, remainingSeconds: 300, period: 'once' });
    reset({ tier: 'pro' });
    assert.deepEqual(await status(carla, NOW), { limitSeconds: 2700, usedSeconds: 0, remainingSeconds: 2700, period: 'month' });
    reset({ tier: 'advanced' });
    assert.deepEqual(await status(carla, NOW), { limitSeconds: 6000, usedSeconds: 0, remainingSeconds: 6000, period: 'month' });
    // A paciente sem Premium vê e usa a mesma cota.
    await talk(bia, 90, NOW);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 90);
    assert.deepEqual(await summary(bia, NOW + DAY), { remainingSeconds: 5910, period: 'month', source: 'nutritionist', message: '' });
  });

  await check('o mês é o de Brasília: vira à meia-noite daqui, e a conversa conta no mês em que começou', async () => {
    reset({ tier: 'pro' });
    const lastNight = Date.parse('2026-12-31T23:50:00-03:00'); // já é janeiro em UTC
    await talk(carla, 20 * 60, lastNight); // termina à 0h10 de 1º de janeiro
    assert.equal(store.get(`voiceUsage/${CARLA_MONTH}`).usedSeconds, 1200);
    assert.equal((await status(carla, Date.parse('2026-12-31T23:59:00-03:00'))).usedSeconds, 1200);
    assert.deepEqual(await status(carla, Date.parse('2027-01-01T00:10:00-03:00')), { limitSeconds: 2700, usedSeconds: 0, remainingSeconds: 2700, period: 'month' });
  });

  await check('grátis: a amostra é única, não volta no mês seguinte e serve para ela e os pacientes', async () => {
    reset();
    await talk(bia, 100, NOW);
    const opened = await open(carla, NOW + DAY);
    assert.equal(opened.maxSeconds, 200);
    for (let t = 30; t < 200; t += 30) await notice(carla.uid, opened.sessionId, 'ping', NOW + DAY + t * SEC);
    assert.deepEqual(await notice(carla.uid, opened.sessionId, 'ping', NOW + DAY + 200 * SEC), { ok: true, ended: true, remainingSeconds: 0 });
    for (const now of [NOW + 2 * DAY, NOW + 40 * DAY, NOW + 400 * DAY]) {
      assert.deepEqual(await status(carla, now), { limitSeconds: 300, usedSeconds: 300, remainingSeconds: 0, period: 'once' });
      const denied = await open(carla, now);
      assert.equal(denied.ok, false);
      assert.match(denied.message, /5 minutos de voz para experimentar.*"Meu plano"/);
      const patient = await open(bia, now);
      assert.equal(patient.ok, false);
      assert.match(patient.message, /Com o NutriAli Premium, você tem 20 minutos/);
      assert.doesNotMatch(patient.message, /plano/i); // o plano da nutricionista não é assunto do paciente
    }
  });

  await check('paciente Premium usa a cota dele e, quando ela acaba, a da nutricionista', async () => {
    reset({ tier: 'pro', premium: true });
    assert.deepEqual(await summary(ana, NOW), { remainingSeconds: 1200, period: 'month', source: 'premium', message: '' });
    await talk(ana, 1190, NOW);
    assert.equal((await status(carla, NOW)).usedSeconds, 0); // nada saiu da nutricionista
    const later = NOW + DAY; // sobraram 10 segundos no Premium: conta como esgotado
    assert.deepEqual(await summary(ana, later), { remainingSeconds: 2700, period: 'month', source: 'nutritionist', message: '' });
    await talk(ana, 60, later);
    assert.equal((await status(carla, later + DAY)).usedSeconds, 60);
    leave(2700, 0);
    const denied = await open(ana, later + DAY);
    assert.equal(denied.ok, false);
    assert.match(denied.message, /Os seus 20 minutos de voz deste mês já foram usados e voltam no dia 1º/);
    assert.equal((await summary(ana, later + DAY)).source, 'premium'); // sem saldo em nenhuma, mostra a dele
    assert.equal((await open(ana, Date.parse('2027-01-01T08:00:00-03:00'))).maxSeconds, 1200); // mês novo, Premium de novo
  });

  await check('Premium sem nutricionista tem a cota dele; sem os dois, não há voz', async () => {
    reset();
    store.set('patients/p-solo', { name: 'Solo', premium: { courtesyUntil: until } });
    assert.equal((await open({ role: 'patient', uid: 'p-solo' }, NOW)).maxSeconds, 1200);
    store.set('patients/p-solo', { name: 'Solo', premium: { paidUntil: new Date(NOW - DAY).toISOString() } });
    for (const uid of ['p-solo', 'p-sem-prontuario']) {
      const who = { role: 'patient', uid };
      assert.deepEqual(await status(who, NOW), { limitSeconds: 0, usedSeconds: 0, remainingSeconds: 0, period: 'month' });
      assert.equal((await summary(who, NOW)).source, 'none');
      assert.match((await open(who, NOW)).message, /escolha a sua nutricionista ou assine o NutriAli Premium/);
    }
  });

  await check('saldo no limite: 30 segundos abrem, 29 não; e nenhuma conversa passa de 50 minutos', async () => {
    reset({ tier: 'pro' });
    leave(2700, 30);
    const opened = await open(carla, NOW);
    assert.equal(opened.maxSeconds, 30);
    // Encerrou um pouco atrasada: conta só o que havia de saldo.
    assert.equal((await notice(carla.uid, opened.sessionId, 'end', NOW + 34 * SEC)).ended, true);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 2700);
    leave(2700, 29);
    assert.equal((await status(carla, NOW)).remainingSeconds, 0);
    assert.match((await open(carla, NOW)).message, /45 minutos de voz deste mês.*mude de plano/);

    reset({ tier: 'advanced' });
    const long = await open(carla, NOW);
    assert.equal(long.maxSeconds, 3000);
    for (let t = 30; t < 3000; t += 30) {
      assert.deepEqual(await notice(carla.uid, long.sessionId, 'ping', NOW + t * SEC), { ok: true, ended: false, remainingSeconds: 3000 - t });
    }
    assert.equal((await notice(carla.uid, long.sessionId, 'ping', NOW + 3000 * SEC)).ended, true);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 3000);
    leave(6000, 0);
    assert.doesNotMatch((await open(carla, NOW)).message, /mude de plano/); // já está no maior plano
  });

  await check('duas conversas ao mesmo tempo: as duas falam e, somadas, não passam do saldo', async () => {
    reset();
    retries = 0;
    const [a, b] = await Promise.all([open(ana, NOW), open(bia, NOW)]);
    assert.ok(retries > 0, 'as duas leram o mesmo saldo e uma precisou refazer a conta');
    assert.ok(a.ok && b.ok);
    const pool = () => store.get('voiceUsage/nutri-nutri-carla-once');
    const held = () => Object.values(pool().open).reduce((sum, item) => sum + item.heldSeconds, pool().usedSeconds);
    const live = new Map([['p-ana', a.sessionId], ['p-bia', b.sessionId]]);
    for (let t = 30; live.size && t < 1000; t += 30) {
      const answers = await Promise.all([...live].map(async ([uid, id]) => [uid, await notice(uid, id, 'ping', NOW + t * SEC)]));
      for (const [uid, answer] of answers) if (answer.ended) live.delete(uid);
      assert.ok(held() <= 300, `aos ${t} segundos: ${held()}`);
    }
    assert.equal(live.size, 0);
    assert.equal(pool().usedSeconds, 300);
    assert.equal(sessions().length, 0);

    // Saldo para uma só: a outra fica sabendo que está em uso, e não que acabou.
    reset({ tier: 'pro' });
    leave(2700, 40);
    const both = await Promise.all([open(ana, NOW), open(bia, NOW)]);
    assert.deepEqual(both.map((item) => item.ok).sort(), [false, true]);
    assert.match(both.find((item) => !item.ok).message, /em uso agora/);
  });

  await check('conversa que parou de avisar: conta até o último aviso mais 30 segundos, no mínimo 60', async () => {
    reset({ tier: 'pro' });
    const opened = await open(ana, NOW);
    await notice(ana.uid, opened.sessionId, 'ping', NOW + 30 * SEC);
    await notice(ana.uid, opened.sessionId, 'ping', NOW + 60 * SEC);
    // Dois minutos sem aviso ainda é tolerado (internet ruim): a conversa segue de onde estava.
    assert.equal((await notice(ana.uid, opened.sessionId, 'ping', NOW + 180 * SEC)).ended, false);
    // Depois disso, a próxima conferência fecha, venha de quem vier.
    assert.equal((await status(carla, NOW + 3600 * SEC)).usedSeconds, 210);
    const next = await open(carla, NOW + 3600 * SEC);
    assert.equal(next.maxSeconds, 2700 - 210);
    assert.equal(store.has(`voiceUsage/${opened.sessionId}`), false);
    assert.deepEqual(await notice(ana.uid, opened.sessionId, 'end', NOW + 3700 * SEC), { ok: false }); // não conta de novo
    // O "terminou" muito atrasado da própria pessoa (computador que dormiu) segue a mesma regra. Sem nenhum aviso: 60.
    assert.equal((await notice(carla.uid, next.sessionId, 'end', NOW + 9000 * SEC)).ended, true);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 210 + 60);
    // Com menos de um minuto de saldo, conta só o saldo.
    leave(2700, 45);
    await open(bia, NOW);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 2700);
  });

  await check('não conectou: devolve tudo se avisar em até 60 segundos; conversa que já avisou conta', async () => {
    reset({ tier: 'pro' });
    const quick = await open(bia, NOW);
    assert.deepEqual(await notice(bia.uid, quick.sessionId, 'failed', NOW + 60 * SEC), { ok: true, ended: true, remainingSeconds: 0 });
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 0);
    assert.equal(sessions().length, 0);
    const late = await open(bia, NOW);
    await notice(bia.uid, late.sessionId, 'failed', NOW + 61 * SEC);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 61);
    const talked = await open(bia, NOW);
    await notice(bia.uid, talked.sessionId, 'ping', NOW + 30 * SEC);
    await notice(bia.uid, talked.sessionId, 'failed', NOW + 50 * SEC);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 111);
  });

  await check('ninguém mexe na conversa de outra pessoa, e terminar duas vezes conta uma', async () => {
    reset({ tier: 'pro' });
    const opened = await open(ana, NOW);
    const before = dump();
    for (const action of ['ping', 'end', 'failed']) {
      // Nem outra paciente, nem a própria nutricionista dona da cota.
      for (const uid of ['p-bia', 'nutri-carla']) assert.deepEqual(await notice(uid, opened.sessionId, action, NOW + 30 * SEC), { ok: false });
    }
    // Identificador inventado, ou o de uma cota no lugar do de uma conversa.
    for (const id of ['0'.repeat(32), CARLA_MONTH, '', '../users/p-ana', null, { a: 1 }]) assert.deepEqual(await notice('p-ana', id, 'end', NOW), { ok: false });
    assert.equal(dump(), before);
    await notice(ana.uid, opened.sessionId, 'end', NOW + 45 * SEC);
    assert.deepEqual(await notice(ana.uid, opened.sessionId, 'end', NOW + 90 * SEC), { ok: false });
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 45);
  });

  await check('troca de plano no meio do mês: muda o limite, e o que já foi usado continua contando', async () => {
    reset({ tier: 'pro' });
    await talk(carla, 40 * 60, NOW);
    const next = NOW + DAY;
    store.set('nutritionistPlans/nutri-carla', { paid: { pro: until, advanced: until } }); // subiu
    assert.deepEqual(await status(carla, next), { limitSeconds: 6000, usedSeconds: 2400, remainingSeconds: 3600, period: 'month' });
    await talk(carla, 20 * 60, next);
    store.set('nutritionistPlans/nutri-carla', { paid: { pro: until } }); // desceu
    assert.deepEqual(await status(carla, next + DAY), { limitSeconds: 2700, usedSeconds: 3600, remainingSeconds: 0, period: 'month' });
    assert.equal((await open(carla, next + DAY)).ok, false);
    store.delete('nutritionistPlans/nutri-carla'); // ficou sem plano: resta a amostra, que ela ainda não tinha usado
    assert.deepEqual(await status(carla, next + DAY), { limitSeconds: 300, usedSeconds: 0, remainingSeconds: 300, period: 'once' });
    await talk(carla, 290, next + DAY);
    store.set('nutritionistPlans/nutri-carla', { courtesy: { tier: 'advanced', until } }); // cortesia
    assert.equal((await status(carla, next + 2 * DAY)).remainingSeconds, 2400);
  });

  await check('ElevenLabs fora do ar, ou sem chave: a reserva volta inteira', async () => {
    reset({ tier: 'pro' });
    env.ELEVENLABS_API_KEY = 'chave-de-teste';
    for (const failure of [reply(401, {}), reply(200, { token: '' }), new Error('fetch failed')]) {
      eleven.next = failure;
      assert.deepEqual(await openAli(bia, 'voice', NOW), { status: 502, body: { error: 'A Ali está indisponível no momento.', reason: 'unavailable' } });
    }
    delete env.ELEVENLABS_API_KEY;
    assert.equal((await openAli(bia, 'voice', NOW)).body.reason, 'not_configured');
    assert.equal(sessions().length, 0);
    assert.equal((await status(carla, NOW)).usedSeconds, 0);
    assert.equal((await status(carla, NOW + DAY)).usedSeconds, 0);
  });

  await check('credencial por voz só com cota: esgotada responde 402 sem chamar a ElevenLabs; por texto não há cota', async () => {
    reset({ tier: 'pro' });
    env.ELEVENLABS_API_KEY = 'chave-de-teste';
    eleven.next = reply(200, { token: 'token-de-conversa' });
    const opened = await openAli(carla, 'voice', NOW);
    assert.equal(opened.status, 200);
    assert.deepEqual(Object.keys(opened.body).sort(), ['conversationToken', 'maxSeconds', 'sessionId']);
    assert.equal(opened.body.maxSeconds, 2700);
    leave(2700, 0);
    eleven.calls = 0;
    const denied = await openAli(carla, 'voice', NOW);
    assert.equal(denied.status, 402);
    assert.equal(denied.body.reason, 'voice_quota');
    assert.equal(eleven.calls, 0);
    const before = dump();
    eleven.next = reply(200, { signed_url: 'wss://api.elevenlabs.io/x' });
    assert.deepEqual(await openAli(carla, 'text', NOW), { status: 200, body: { signedUrl: 'wss://api.elevenlabs.io/x' } });
    assert.equal(dump(), before);
  });

  await check('o que fica guardado: sem nome, e a cota da nutricionista não diz qual paciente falou', async () => {
    reset({ tier: 'pro' });
    const opened = await open(ana, NOW);
    assert.doesNotMatch(JSON.stringify(voiceDocs()), /Ana|Souza/);
    assert.doesNotMatch(JSON.stringify(store.get(`voiceUsage/${CARLA_MONTH}`)), /p-ana/);
    await notice(ana.uid, opened.sessionId, 'end', NOW + 40 * SEC);
    assert.doesNotMatch(JSON.stringify(voiceDocs()), /p-ana/);
  });

  await check('exclusão de conta: apaga a cota e as conversas da pessoa, sem mexer nas dos outros', async () => {
    reset({ tier: 'pro', premium: true });
    await talk(ana, 60, NOW);
    leave(2700, 1000);
    store.set('patients/p-ana', { name: 'Ana Souza', nutritionistId: 'nutri-carla' }); // o Premium acabou
    await open(ana, NOW);
    const other = await open(bia, NOW);
    await call('eraseVoiceUsage')(db, 'p-ana');
    assert.doesNotMatch(JSON.stringify(voiceDocs()), /p-ana/);
    assert.equal((await notice(bia.uid, other.sessionId, 'ping', NOW + 30 * SEC)).ended, false);
    assert.equal(store.get(`voiceUsage/${CARLA_MONTH}`).usedSeconds, 1700);
    await call('eraseVoiceUsage')(db, 'nutri-carla');
    assert.equal(voiceDocs().length, 0);
    assert.deepEqual(await notice(bia.uid, other.sessionId, 'ping', NOW + 60 * SEC), { ok: false });
  });

  // ───────────── Relógio da tela ─────────────
  let clock = 0;
  let timer = null;
  const screenClock = loadLib(['voice-meter.ts'], { setInterval: (fn) => { timer = fn; return 1; }, clearInterval: () => { timer = null; } });
  screenClock.readClock = () => clock;
  vm.runInContext('Date.now = () => readClock()', screenClock);
  const meterOf = (maxSeconds, answer = () => null) => {
    clock = NOW;
    const log = { sent: [], left: [], stops: [] };
    screenClock.options = {
      maxSeconds, send: async (action) => { log.sent.push(action); return answer(action); },
      onTick: (left) => log.left.push(left), onStop: (reason) => log.stops.push(reason),
    };
    return { log, meter: vm.runInContext('startVoiceMeter(options)', screenClock) };
  };
  const run = async (seconds) => {
    for (let i = 0; i < seconds && timer; i++) {
      clock += SEC;
      timer();
      await new Promise((done) => setImmediate(done));
    }
  };

  await check('relógio da tela: avisa a cada 30 segundos, segue o saldo do servidor e encerra no fim do tempo', async () => {
    const shared = meterOf(300, () => ({ ended: false, remainingSeconds: 40 })); // outra pessoa também usa a cota
    shared.meter.connected();
    await run(29);
    assert.deepEqual(shared.log.sent, []);
    await run(3);
    assert.deepEqual(shared.log.sent, ['ping']);
    assert.equal(shared.log.left.at(-1), 38);
    await shared.meter.finish();

    const lost = meterOf(100); // nenhum aviso chega: vale o tempo combinado na abertura
    lost.meter.connected();
    await run(200);
    assert.deepEqual(lost.log.stops, ['time']);
    assert.deepEqual(lost.log.sent, ['ping', 'ping', 'ping', 'end']);
    assert.equal(lost.log.left.at(-1), 1);

    const closed = meterOf(300, (action) => (action === 'ping' ? { ended: true, remainingSeconds: 0 } : null));
    closed.meter.connected();
    await run(40);
    assert.deepEqual(closed.log.stops, ['time']); // o servidor encerrou, a tela também
  });

  await check('relógio da tela: sem conectar avisa a tempo da devolução, e encerrar vale uma vez só', async () => {
    const waiting = meterOf(300);
    await run(100);
    assert.equal(clock - NOW, 45 * SEC);
    assert.deepEqual(waiting.log.stops, ['connection']);
    assert.deepEqual(waiting.log.sent, ['failed']);
    const closed = meterOf(300);
    closed.meter.connected();
    await closed.meter.finish();
    await closed.meter.finish();
    assert.deepEqual(closed.log.sent, ['end']);
    assert.deepEqual(closed.log.stops, []);
    const label = (seconds) => { screenClock.seconds = seconds; return vm.runInContext('voiceLeftLabel(seconds)', screenClock); };
    assert.deepEqual([59, 60, 119, 120, 2700].map(label), ['Resta menos de 1 minuto de voz', 'Resta 1 minuto de voz', 'Resta 1 minuto de voz', 'Restam 2 minutos de voz', 'Restam 45 minutos de voz']);
  });

  // ───────────── Rotas ─────────────
  const strip = (file) => stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'))
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export (?=(async )?function|const|let|class)/gm, '');
  const LIBS = ['firebase-admin', 'ai-guard', 'agenda', 'plans', 'premium', 'nutritionist-plan', 'voice-quota', 'ali-session'].map((name) => `lib/${name}.ts`);
  const route = (file) => {
    const server = vm.createContext({
      Buffer, Request, Response, URL, AbortSignal, encodeURIComponent, timingSafeEqual, randomBytes,
      console: { error: () => {}, warn: () => {} }, reportServerError: () => {},
      process: { env: { FIREBASE_SERVICE_ACCOUNT_KEY: JSON.stringify({ project_id: 'nutri-test' }), ELEVENLABS_API_KEY: 'chave-de-teste' } },
      firebaseConfig: { projectId: 'nutri-test', firestoreDatabaseId: 'named-test-db' },
      getApps: () => [], cert: (a) => a, initializeApp: () => ({ name: 'test' }), getFirestore: () => db,
      getAuth: () => ({ verifyIdToken: async (token) => { if (!store.has(`users/${token}`)) throw new Error('token inválido'); return { uid: token, firebase: { sign_in_provider: 'password' } }; } }),
      approvalOf: (profile) => profile?.approval || 'approved',
      fetch: async () => reply(200, { token: 'token-de-conversa' }),
    });
    vm.runInContext([...LIBS, file].map(strip).join('\n')
      + '\nthis.GET = typeof GET === "undefined" ? null : GET; this.POST = typeof POST === "undefined" ? null : POST;', server);
    return async (method, token, body) => {
      const res = await server[method](new Request('https://unit.test/api', {
        method, headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }));
      return { status: res.status, json: await res.json() };
    };
  };

  await check('rotas: abrir, avisar e consultar pela pessoa logada; cota esgotada é 402 e conversa alheia é 404', async () => {
    reset();
    store.set('users/p-ana', { role: 'patient' });
    store.set('users/p-bia', { role: 'patient' });
    const session = route('app/api/ali/session/route.ts');
    const voice = route('app/api/ali/voice/route.ts');
    assert.equal((await session('POST', null, { mode: 'voice' })).status, 401);
    const opened = await session('POST', 'p-ana', { mode: 'voice' });
    assert.equal(opened.status, 200);
    assert.equal(opened.json.maxSeconds, 300);
    const { sessionId } = opened.json;
    assert.equal((await voice('POST', null, { action: 'ping', sessionId })).status, 401);
    assert.equal((await voice('POST', 'p-bia', { action: 'end', sessionId })).status, 404);
    assert.equal((await voice('POST', 'p-ana', { action: 'apagar', sessionId })).status, 400);
    assert.equal((await voice('POST', 'p-ana', '{')).status, 400);
    const ping = await voice('POST', 'p-ana', { action: 'ping', sessionId });
    assert.equal(ping.status, 200);
    assert.equal(ping.json.ended, false);
    assert.equal((await voice('POST', 'p-ana', { action: 'end', sessionId })).json.ended, true);
    assert.equal((await voice('GET', null)).status, 401);
    assert.deepEqual(Object.keys((await voice('GET', 'p-ana')).json).sort(), ['message', 'period', 'remainingSeconds', 'source']);
    store.set('voiceUsage/nutri-nutri-carla-once', { ...store.get('voiceUsage/nutri-nutri-carla-once'), usedSeconds: 300 });
    const denied = await session('POST', 'p-ana', { mode: 'voice' });
    assert.equal(denied.status, 402);
    assert.equal(denied.json.reason, 'voice_quota');
    assert.equal((await voice('GET', 'p-ana')).json.message, denied.json.error);
  });

  // ───────────── Limite de pacientes ─────────────
  await check('lista de nutricionistas: diz quem aceita paciente novo, sem mostrar plano nem quantidade', async () => {
    reset();
    store.set('users/nutri-carla', { role: 'nutritionist', displayName: 'Carla' });
    store.set('users/nutri-nova', { role: 'nutritionist', displayName: 'Nova', approval: 'pending' });
    store.set('users/p-ana', { role: 'patient' });
    const list = route('app/api/nutritionists/route.ts');
    const only = async () => {
      const { json } = await list('GET', 'p-ana');
      assert.equal(json.nutritionists.length, 1);
      return json.nutritionists[0];
    };
    assert.equal((await only()).acceptingNew, true); // 2 de 5
    for (let i = 3; i <= 5; i++) store.set(`patients/p-${i}`, { nutritionistId: 'nutri-carla' });
    const full = await only();
    assert.equal(full.acceptingNew, false);
    for (const field of ['tier', 'plan', 'patients']) assert.equal(field in full, false);
    store.set('nutritionistPlans/nutri-carla', { paid: { pro: new Date(Date.now() + DAY).toISOString() } });
    assert.equal((await only()).acceptingNew, true); // 5 de 40
  });

  await check('cadastro: avisa quando a lista encheu e, se não der para consultar, deixa cadastrar', async () => {
    let answer;
    const screen = loadLib(['plans.ts', 'patients.ts'], { authFetch: async () => { if (answer instanceof Error) throw answer; return answer; } });
    const limit = () => vm.runInContext('patientLimitNotice()', screen);
    answer = reply(200, { tier: 'free', canAdd: false });
    assert.match(await limit(), /O plano Grátis vale para até 5 pacientes.*Quem já está na sua lista continua normalmente/);
    answer = reply(200, { tier: 'pro', canAdd: true });
    assert.equal(await limit(), '');
    for (const failed of [reply(503, { error: 'x' }), reply(200, { canAdd: false }), reply(200, null), new Error('sem internet')]) {
      answer = failed;
      assert.equal(await limit(), '');
    }
  });

  console.log(`${count} verificações da cota de voz e do limite de pacientes passaram. Nenhum serviço externo foi chamado.`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
