/**
 * Tafel „Betrieb“ (src/betrieb.js): Sicht auf `cluster.knoten`, Halten für 15 s, ohne Hub und mit Fehlern des Hubs.
 * Ohne Netz: der Hub ist ein gestelltes Objekt.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Betriebslage, knotenSicht } from '../src/betrieb.js';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'betrieb-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const KNOTEN = {
  satz: '2 Knoten, alle bereit',
  ts: '2026-11-13T07:08:08Z',
  knoten: [
    {
      name: 'hauptserver', bereit: true, abgesperrt: false, probleme: [], aufgaben: ['gpu-pool', 'sandbox'], geheim: 'x',
      kapazitaet: { ram_gib: 120.9 },
      auslastung: { cpu_prozent: 3.9, ram_gib: 11.7, gpus: [{ nr: '0', modell: 'RTX', auslastung_prozent: 96, vram_mib: 28021, vram_frei_mib: 4196, temperatur_c: 69 }] },
    },
    { name: 'pi4', bereit: false, probleme: ['DiskPressure'], auslastung: {} },
  ],
};

test('knotenSicht: nur bekannte Felder, VRAM gesamt aus belegt und frei, Unsinn wird leer', () => {
  const s = knotenSicht(KNOTEN);
  assert.equal(s.satz, '2 Knoten, alle bereit');
  assert.equal(s.knoten.length, 2);
  const t = s.knoten[0];
  assert.deepEqual(Object.keys(t), ['name', 'bereit', 'abgesperrt', 'probleme', 'aufgaben', 'cpuProzent', 'ramGib', 'ramGesamtGib', 'gpus']);
  assert.deepEqual(t.gpus[0], { nr: '0', modell: 'RTX', auslastungProzent: 96, vramMib: 28021, vramGesamtMib: 32217, temperaturC: 69 });
  assert.deepEqual([s.knoten[1].bereit, s.knoten[1].probleme, s.knoten[1].cpuProzent, s.knoten[1].gpus], [false, 1, null, []]);
  assert.deepEqual(knotenSicht(null), { satz: '', knoten: [], stand: null });
});

function hubGestellt({ gesund = true, antwort = { ok: true, result: KNOTEN } } = {}) {
  const z = { aufrufe: 0 };
  return {
    z,
    hub: {
      konfiguriert: true,
      gesundheit: async () => (gesund ? { ok: true, daten: {} } : { ok: false, fehler: 'Hub nicht erreichbar' }),
      aufrufen: async (tool, args, o) => {
        z.aufrufe++;
        assert.equal(tool, 'cluster.knoten');
        assert.equal(o.ansicht, 'voll');
        if (antwort instanceof Error) throw antwort;
        return antwort;
      },
    },
  };
}

test('Lage: Modell, Hub, Cluster; zweiter Blick innerhalb der Frist fragt den Hub nicht', async () => {
  let uhr = 1000;
  const { hub, z } = hubGestellt();
  const lage = new Betriebslage({ hub, modell: () => ({ name: 'katy', antwortet: true }), jetzt: () => uhr });
  const a = await lage.lage();
  assert.deepEqual(a.modell, { name: 'katy', antwortet: true });
  assert.deepEqual(a.hub, { konfiguriert: true, erreichbar: true });
  assert.equal(a.cluster.knoten[0].name, 'hauptserver');
  uhr += 10_000;
  await lage.lage();
  assert.equal(z.aufrufe, 1);
  uhr += 6_000;
  await lage.lage();
  assert.equal(z.aufrufe, 2);
});

test('Lage: gleichzeitige Blicke teilen sich eine Abfrage', async () => {
  const { hub, z } = hubGestellt();
  const lage = new Betriebslage({ hub, modell: () => ({}) });
  await Promise.all([lage.lage(), lage.lage(), lage.lage()]);
  assert.equal(z.aufrufe, 1);
});

test('Lage ohne Hub, mit unerreichbarem Hub und mit Fehler von cluster.knoten', async () => {
  const ohne = await new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({ name: 'm', antwortet: 'ja' }) }).lage();
  assert.deepEqual([ohne.modell.antwortet, ohne.hub, ohne.cluster], [null, { konfiguriert: false, erreichbar: null }, null]);

  const weg = await new Betriebslage({ hub: hubGestellt({ gesund: false }).hub, modell: () => ({}) }).lage();
  assert.deepEqual([weg.hub.erreichbar, weg.hub.fehler, weg.cluster], [false, 'Hub nicht erreichbar', null]);

  const rot = await new Betriebslage({ hub: hubGestellt({ antwort: { ok: false, fehler: 'Kein Recht' } }).hub, modell: () => ({}) }).lage();
  assert.deepEqual(rot.cluster, { fehler: 'Kein Recht' });

  const wurf = await new Betriebslage({ hub: hubGestellt({ antwort: new Error('Hub-Zeitüberschreitung') }).hub, modell: () => ({}) }).lage();
  assert.deepEqual(wurf.cluster, { fehler: 'Hub-Zeitüberschreitung' });
});

async function serverMit(cfg, runnerOpts) {
  const runner = new Runner(cfg, runnerOpts);
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (pfad) => {
    const r = await fetch(basis + pfad, { headers: { Authorization: `Bearer ${TOKEN}` } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { rufe, schliessen: async () => { await new Promise((ok) => server.close(ok)); await runner.close(); } };
}

test('HTTP: der lokale Runner antwortet auf /api/betrieb, der volle ohne Schalter nicht', async () => {
  mkdirSync(join(tmp, 'lokal'), { recursive: true });
  const lokal = durableKonfiguration({ FYOS_RUNNER_PROAKTIV: '0', FYOS_RUNNER_ORDNER_ERLAUBT: tmp }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'lokal', 'f.sqlite'), security: { token: TOKEN } } });
  const a = await serverMit(lokal, { hub: hubGestellt().hub });
  try {
    const r = await a.rufe('/api/betrieb');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.hub.erreichbar, true);
    assert.equal(r.json.cluster.knoten[0].name, 'hauptserver');
    assert.ok('name' in r.json.modell && 'antwortet' in r.json.modell);
  } finally {
    await a.schliessen();
  }

  mkdirSync(join(tmp, 'voll'), { recursive: true });
  const voll = konfigurationLaden({ hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'voll', 'f.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } }, { FYOS_RUNNER_ORDNER_ERLAUBT: tmp });
  const b = await serverMit(voll, { hub: { konfiguriert: false } });
  try {
    assert.equal((await b.rufe('/api/betrieb')).status, 404);
  } finally {
    await b.schliessen();
  }
});

// FLE Link (Studio-API): Antwortformen wie in crates/flelink-api/src/engine.rs `status` und live.rs `snapshot`
const ENGINE = { state: 'ready', model: { name: 'Bolt-E4B', path: '/x.gguf' }, n_ctx: 16384, slots: 1, geheim: 'x' };
const LIVE = {
  history: [
    { t: 1, decode: 10 },
    { t: 2, state: 'ready', busy: true, deferred: 2, decode: 41.5, prefill: 512.3, accept: 0.71, slots: 1, slots_busy: 1, ram_used: 6 * 1024 ** 3, ram_total: 8 * 1024 ** 3,
      gpus: [{ index: 0, name: 'GPU', utilization: 55, memory_used: 4 * 1024 ** 3, memory_total: 16 * 1024 ** 3, temperature_c: 60, power_w: 90 }] },
  ],
  last_response: { predicted_per_second: 30, prompt_per_second: 300 },
};

test('flelinkSicht: letzte Probe, Zeiten der letzten Antwort als Ersatz, GPU-Speicher in MiB', async () => {
  const { flelinkSicht } = await import('../src/betrieb.js');
  const s = flelinkSicht(ENGINE, LIVE);
  assert.deepEqual([s.zustand, s.modell, s.kontext, s.tokS, s.prefillTokS, s.annahme, s.beschaeftigt, s.wartend, s.slots, s.slotsBelegt, s.ausLetzterAntwort], ['ready', 'Bolt-E4B', 16384, 41.5, 512.3, 0.71, true, 2, 1, 1, false]);
  assert.deepEqual(s.gpus[0], { nr: '0', modell: 'GPU', auslastungProzent: 55, vramMib: 4096, vramGesamtMib: 16384, temperaturC: 60 });
  const ohneProbe = flelinkSicht(ENGINE, { history: [], last_response: { predicted_per_second: 30, prompt_per_second: 300 } });
  assert.deepEqual([ohneProbe.tokS, ohneProbe.prefillTokS, ohneProbe.ausLetzterAntwort, ohneProbe.slots], [30, 300, true, 1]);
  assert.equal(flelinkSicht(null, null).modell, null);
});

function holenGestellt(antworten, z = { pfade: [] }) {
  return async (url) => {
    z.pfade.push(url);
    const pfad = new URL(url).pathname;
    if (!(pfad in antworten)) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => antworten[pfad] };
  };
}

test('Lage mit FLE Link: Modell und Tempo, dieser Rechner aus FLE Link; ohne FLE Link aus dem System', async () => {
  const z = { pfade: [] };
  const mit = new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({}), flelink: 'http://127.0.0.1:8642/', holen: holenGestellt({ '/api/engine': ENGINE, '/api/live': LIVE }, z), system: { totalmem: () => 8 * 1024 ** 3, freemem: () => 1024 ** 3 }, jetzt: () => 1_800_000_000_000 });
  const a = await mit.lage();
  assert.equal(a.flelink.erreichbar, true);
  assert.equal(a.flelink.tokS, 41.5);
  assert.deepEqual([a.rechner.quelle, a.rechner.ramGib, a.rechner.ramGesamtGib, a.rechner.gpus.length], ['flelink', 6, 8, 1]);
  assert.ok(z.pfade.includes('http://127.0.0.1:8642/api/live?since=1799999970'), z.pfade.join(' '));

  const ohne = new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({}), flelink: 'http://127.0.0.1:8642', holen: holenGestellt({}), system: { totalmem: () => 8 * 1024 ** 3, freemem: () => 2 * 1024 ** 3 } });
  const b = await ohne.lage();
  assert.deepEqual(b.flelink, { erreichbar: false });
  assert.deepEqual(b.rechner, { quelle: 'system', ramGib: 6, ramGesamtGib: 8, gpus: [] });

  const garNicht = await new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({}) }).lage();
  assert.deepEqual([garNicht.flelink, garNicht.rechner], [null, null]);
});

test('FLE Link wird 3 s gehalten, der Hub 15 s', async () => {
  let uhr = 1_800_000_000_000;
  const z = { pfade: [] };
  const { hub, z: hz } = hubGestellt();
  const lage = new Betriebslage({ hub, modell: () => ({}), flelink: 'http://127.0.0.1:8642', holen: holenGestellt({ '/api/engine': ENGINE, '/api/live': LIVE }, z), jetzt: () => uhr });
  await lage.lage();
  uhr += 4_000;
  await lage.lage();
  assert.equal(z.pfade.filter((p) => p.endsWith('/api/engine')).length, 2);
  assert.equal(hz.aufrufe, 1);
});

test('vm_stat: verfügbar sind freie, inaktive, spekulative und löschbare Seiten; Unsinn ist null', async () => {
  const { vmStatVerfuegbar } = await import('../src/betrieb.js');
  const aus = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               10000.\nPages active:                            200000.\nPages inactive:                           50000.\nPages speculative:                         2000.\nPages purgeable:                           1000.\n';
  assert.equal(vmStatVerfuegbar(aus), (10000 + 50000 + 2000 + 1000) * 16384);
  assert.equal(vmStatVerfuegbar('kaputt'), null);
});

test('Ohne frische Probe: dieser Rechner aus /api/system von FLE Link, Apple-GPU ohne eigenen VRAM fällt weg; ohne FLE Link vm_stat vor freemem', async () => {
  const SYSTEM = { memory: { total: 8 * 1024 ** 3, available: 2 * 1024 ** 3 }, gpus: [{ vendor: 'apple', index: 0, name: 'Apple M2 GPU', unified: true, memory_total: 8 * 1024 ** 3 }, { index: 1, name: 'Karte', memory_total: 16 * 1024 ** 3 }] };
  const mit = new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({}), flelink: 'http://127.0.0.1:8642', holen: holenGestellt({ '/api/engine': { state: 'stopped', model: { name: null } }, '/api/live': { history: [] }, '/api/system': SYSTEM }) });
  const a = await mit.lage();
  assert.deepEqual([a.flelink.zustand, a.flelink.modell], ['stopped', null]);
  assert.deepEqual([a.rechner.quelle, a.rechner.ramGib, a.rechner.ramGesamtGib], ['flelink', 6, 8]);
  assert.deepEqual(a.rechner.gpus.map((g) => [g.nr, g.modell, g.vramGesamtMib]), [['1', 'Karte', 16384]]);

  const ohne = new Betriebslage({ hub: { konfiguriert: false }, modell: () => ({}), system: { totalmem: () => 8 * 1024 ** 3, freemem: () => 0.1 * 1024 ** 3, verfuegbar: async () => 3 * 1024 ** 3 } });
  assert.deepEqual((await ohne.lage()).rechner, { quelle: 'system', ramGib: 5, ramGesamtGib: 8, gpus: [] });
});
