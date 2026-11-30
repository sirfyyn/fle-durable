/**
 * Modellsuche (src/modellquellen.js): welche Modelle gerade erreichbar sind, und dass ein gefundenes Modell je Sitzung wählbar ist
 * und den Zug wirklich bekommt (mit gestelltem Modellserver und gestelltem Strom, ohne Netz nach außen).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createAssistantMessageEventStream, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { Modellquellen, modelleAusAntwort, quellKennung, quellName, quellSchluessel, titelFuer } from '../src/modellquellen.js';
import { Runner } from '../src/runner.js';
import { ModellTor } from '../src/modelltor.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'modellquellen-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Gestellter Strom: hält jede Anfrage fest und antwortet kurz (wie test/prompt-cache.test.js). */
function basis(aufrufe) {
  const bauen = (model, context, options) => {
    const s = createAssistantMessageEventStream();
    aufrufe.push({ model, context, options });
    queueMicrotask(() => {
      const m = fauxAssistantMessage('ok');
      s.push({ type: 'done', reason: 'stop', message: m });
      s.end(m);
    });
    return s;
  };
  return { stream: bauen, streamSimple: bauen };
}
async function bis(fn, ms = 20000) {
  const ende = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > ende) throw new Error(`Zeit abgelaufen: ${fn}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('Antworten von /models: OpenAI, llama.cpp mit Fenster, Ollama; Unsinn fällt weg, doppelte nur einmal', () => {
  assert.deepEqual(modelleAusAntwort({ data: [{ id: 'a' }, { id: 'b', meta: { n_ctx: 16384 } }, { id: 'a' }, { id: '' }, null] }), [
    { modelId: 'a', contextWindow: null },
    { modelId: 'b', contextWindow: 16384 },
  ]);
  assert.deepEqual(modelleAusAntwort({ models: [{ name: 'qwen3:4b', context_length: 40960 }] }), [{ modelId: 'qwen3:4b', contextWindow: 40960 }]);
  assert.deepEqual(modelleAusAntwort({ data: [{ id: 'x', meta: { n_ctx: 12 } }] }), [{ modelId: 'x', contextWindow: null }], 'ein Fenster unter 1024 zählt nicht');
  assert.deepEqual(modelleAusAntwort('kaputt'), []);
});

test('Namen und Kennungen: Provider q-<host>-<port>, Kennung <modelId>@<provider>, gleiche Adressen erkennen sich', () => {
  assert.equal(quellName('http://127.0.0.1:18491/v1'), 'q-127-0-0-1-18491');
  assert.equal(quellName('http://localhost:8080/v1'), 'q-127-0-0-1-8080');
  assert.equal(quellSchluessel('http://localhost:8080/v1/'), quellSchluessel('http://127.0.0.1:8080/v1'));
  assert.deepEqual(quellKennung('org/modell:q4@q-127-0-0-1-8080'), { modelId: 'org/modell:q4', provider: 'q-127-0-0-1-8080' });
  assert.equal(quellKennung('fest-a'), null);
  assert.equal(quellKennung('a@hausmodell'), null, 'nur Provider der Suche');
  assert.equal(titelFuer('http://127.0.0.1:8080/v1'), 'dieser Rechner :8080');
  assert.equal(titelFuer('http://192.0.2.10:18421/v1'), '192.0.2.10:18421');
});

/** Ein gestellter Modellserver: nennt Modelle unter /v1/models. */
async function modellServer(modelle, { status = 200 } = {}) {
  const s = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: modelle }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return { port: s.address().port, zu: () => new Promise((ok) => s.close(ok)) };
}

const lokaleKonfig = (name, modellUrl) =>
  durableKonfiguration({ FYOS_RUNNER_PROAKTIV: '0' }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, model: { baseUrl: modellUrl } } });

test('Quellen: das eingetragene Modell, genannte Adressen und laufende Server dieses Rechners; stumme fallen weg', async () => {
  const gestartet = await modellServer([{ id: 'bolt', meta: { n_ctx: 16384 } }]);
  const stumm = await modellServer([], { status: 500 });
  try {
    const cfg = lokaleKonfig('quellen', 'http://127.0.0.1:9/v1');
    cfg.pi_durable.modellquellen = [{ baseUrl: `http://127.0.0.1:${stumm.port}/v1`, titel: 'stumm' }];
    const q = new Modellquellen({ cfg, lauscher: async () => [gestartet.port], fristMs: 800 });
    const quellen = await q.quellen();
    // gefunden: zuerst FLE Link (Studio :8642), dann 8080, 11434, 1234 und der Port des llama-server
    assert.deepEqual(quellen.map((x) => x.art), ['eingetragen', 'genannt', 'gefunden', 'gefunden', 'gefunden', 'gefunden', 'gefunden']);
    assert.deepEqual([quellen[2].baseUrl, quellen[2].titel], ['http://127.0.0.1:8642/v1', 'FLE Link']);
    assert.ok(quellen.some((x) => x.baseUrl === `http://127.0.0.1:${gestartet.port}/v1`), 'der Port des llama-server ist dabei');
    const liste = await q.liste();
    assert.deepEqual(liste.map((m) => [m.modelId, m.provider, m.contextWindow, m.art]), [['bolt', quellName(`http://127.0.0.1:${gestartet.port}/v1`), 16384, 'gefunden']]);
    // zwischengespeichert: ein zweiter Aufruf fragt nicht neu
    await gestartet.zu();
    assert.equal((await q.liste()).length, 1);
    assert.equal((await q.liste({ frisch: true })).length, 0, 'frisch gefragt ist der beendete Server weg');
  } finally {
    await stumm.zu();
  }
});

test('FLE Link zuerst: dasselbe Modell am Port seiner Engine steht nur einmal da, unter FLE Link (L17)', async () => {
  const studio = await modellServer([{ id: 'bolt', meta: { n_ctx: 16384 } }]);
  const engine = await modellServer([{ id: 'bolt', meta: { n_ctx: 16384 } }, { id: 'anderes' }]);
  try {
    const cfg = lokaleKonfig('flelink', 'http://127.0.0.1:9/v1');
    cfg.pi_durable.flelinkStudio = `http://127.0.0.1:${studio.port}/`;
    const q = new Modellquellen({ cfg, lauscher: async () => [engine.port], fristMs: 800 });
    const liste = await q.liste();
    assert.deepEqual(liste.map((m) => [m.modelId, m.titel]), [['bolt', 'FLE Link'], ['anderes', `dieser Rechner :${engine.port}`]]);
  } finally {
    await studio.zu();
    await engine.zu();
  }
});

test('Ohne Modellsuche (voller Runner ohne Schalter) bleibt die Liste die feste; mit dem Schalter kommen gefundene dazu', async () => {
  const s = await modellServer([{ id: 'fest-a' }, { id: 'neu-am-server' }]);
  try {
    const voll = (oberflaeche) =>
      konfigurationLaden({ hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, `voll-${oberflaeche ? 'an' : 'aus'}`, 'fyos.sqlite'), proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false }, model: { baseUrl: `http://127.0.0.1:${s.port}/v1`, default: 'fest-a', max: 'fest-a' }, ...(oberflaeche ? { oberflaeche } : {}) } }, {});
    const hub = { konfiguriert: false };
    const ohne = new Runner(voll());
    assert.equal(ohne.modellquellen, null);
    const fest = await ohne.modelle();
    assert.ok(fest.every((m) => !m.gefunden));
    const mit = new Runner(voll({ modellsuche: true }), { hub, modellquellen: new Modellquellen({ cfg: voll({ modellsuche: true }), lauscher: null, lokalSuchen: false }) });
    const liste = await mit.modelle();
    assert.deepEqual(liste.slice(0, fest.length), fest, 'die feste Liste bleibt vorn und unverändert');
    const dazu = liste.slice(fest.length);
    assert.deepEqual(dazu.map((m) => [m.modelId, m.gefunden]), [['neu-am-server', true]], 'was schon fest steht (fest-a), kommt nicht doppelt');
    assert.match(dazu[0].id, /^neu-am-server@q-127-0-0-1-\d+$/);
  } finally {
    await s.zu();
  }
});

test('Ein gefundenes Modell ist je Sitzung wählbar, bekommt den Zug, und nach einem Neustart meldet es sich wieder an', async () => {
  const s = await modellServer([{ id: 'bolt', meta: { n_ctx: 16384 } }]);
  try {
    mkdirSync(join(tmp, 'wahl'), { recursive: true });
    const cfg = lokaleKonfig('wahl', 'http://127.0.0.1:9/v1');
    const lauscher = async () => [s.port];
    const quelle = quellName(`http://127.0.0.1:${s.port}/v1`);
    const aufrufe = [];
    const r1 = new Runner(cfg, { basis: basis(aufrufe), modellquellen: new Modellquellen({ cfg, lauscher, lokalSuchen: true }) });
    await r1.start();
    const g = await r1.neuesGespraech({ titel: 'wahl' });
    const bolt = (await r1.modelle()).find((m) => m.gefunden && m.modelId === 'bolt');
    assert.ok(bolt, 'das gestartete Modell steht in der Liste');
    assert.equal(bolt.contextWindow, 16384);
    const geaendert = await r1.aendereGespraech(g.id, { modell: bolt.id });
    assert.deepEqual([geaendert.agent.model.provider, geaendert.agent.model.modelId], [quelle, 'bolt']);
    assert.equal(await r1.kontextFenster(g.id), 16384, 'das Fenster kommt aus der Quelle');
    await assert.rejects(r1.aendereGespraech(g.id, { modell: 'gibtsnicht@q-127-0-0-1-1' }), (f) => f.status === 400);
    await r1.sende(g.id, 'Hallo');
    await bis(() => aufrufe.length >= 1);
    assert.deepEqual([aufrufe[0].model.provider, aufrufe[0].model.id, aufrufe[0].model.baseUrl], [quelle, 'bolt', `http://127.0.0.1:${s.port}/v1`]);
    await r1.close();
    // Neustart: die Wahl steht im Gespräch, die Quelle ist noch nicht angemeldet; vor dem Zug meldet der Runner sie wieder an
    const r2 = new Runner(cfg, { basis: basis(aufrufe), modellquellen: new Modellquellen({ cfg, lauscher, lokalSuchen: true }) });
    await r2.start();
    assert.equal(r2.models.getProvider(quelle), undefined);
    await r2.sende(g.id, 'Noch einmal');
    await bis(() => aufrufe.length >= 2);
    assert.equal(aufrufe[1].model.provider, quelle);
    // zurück auf den Standard: die Quelle ist vergessen
    const zurueck = await r2.aendereGespraech(g.id, { modell: null });
    assert.equal(zurueck.agent.model.provider, cfg.pi_durable.model.provider);
    await r2.close();
  } finally {
    await s.zu();
  }
});

test('Nachricht an eine Sitzung mit gefundenem Modell geht durch, auch wenn das eingetragene Modell nicht antwortet (503 vorher)', async () => {
  const s = await modellServer([{ id: 'bolt', meta: { n_ctx: 16384 } }]);
  mkdirSync(join(tmp, 'tor'), { recursive: true });
  const cfg = lokaleKonfig('tor', 'http://127.0.0.1:9/v1');
  const aufrufe = [];
  const runner = new Runner(cfg, { basis: basis(aufrufe), modellquellen: new Modellquellen({ cfg, lauscher: async () => [s.port], lokalSuchen: true }) });
  await runner.start();
  // das Tor des eingetragenen Modells (Port 9 antwortet nie)
  const ingress = { modellTor: new ModellTor({ baseUrl: 'http://127.0.0.1:9/v1', timeoutMs: 300 }), haelt: false, konfiguriert: false, quellenNamen: [] };
  const server = erstelleServer({ runner, cfg, ingress });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basisUrl = `http://127.0.0.1:${server.address().port}`;
  const post = (pfad, body, methode = 'POST') => fetch(basisUrl + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const g = await runner.neuesGespraech({ titel: 'tor' });
    assert.equal((await post(`/api/gespraech/${g.id}/nachricht`, { text: 'Hallo' })).status, 503, 'mit dem eingetragenen Modell: abgewiesen');
    const bolt = (await runner.modelle()).find((m) => m.gefunden && m.modelId === 'bolt');
    assert.equal((await post(`/api/gespraech/${g.id}`, { modell: bolt.id }, 'PATCH')).status, 200);
    const r = await post(`/api/gespraech/${g.id}/nachricht`, { text: 'Hallo' });
    assert.equal(r.status, 200, 'mit dem gefundenen Modell: angenommen');
    await bis(() => aufrufe.length >= 1);
    assert.equal(aufrufe[0].model.id, 'bolt');
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
    await runner.close();
    await s.zu();
  }
});
