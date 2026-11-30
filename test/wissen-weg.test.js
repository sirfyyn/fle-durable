/**
 * Tafel „Wissen“ (src/wissen-weg.js): Suche und Lesen über den Hub, Gedächtnis nur auf Wunsch, Fehler, die Wege über HTTP.
 * Ohne Netz: der Hub ist ein gestelltes Objekt.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';
import { trefferSicht, wissenLesen, wissenSuchen } from '../src/wissen-weg.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'wissen-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const SUCHE = {
  satz: '2 Treffer',
  treffer: [
    { nr: 1, titel: 'Messlatte', quelle: 'dokumente/datei', reife: 'feldnotiz', stand: '2026-11-12', kennung: 'docs/current/X.md#lauf', auszug: 'Am Abend …', geheim: 'x' },
    { titel: '', kennung: 'ablage:claude/a' },
  ],
};

function hubGestellt({ antworten = {}, wurf = null } = {}) {
  const z = { aufrufe: [] };
  return {
    z,
    hub: {
      konfiguriert: true,
      aufrufen: async (tool, args, opt) => {
        z.aufrufe.push([tool, args]);
        z.ansichten = [...(z.ansichten ?? []), opt?.ansicht];
        if (wurf) throw wurf;
        return antworten[tool] ?? { ok: false, fehler: 'unbekannt' };
      },
    },
  };
}

test('trefferSicht: nur bekannte Felder, Adresse aus der Kennung, leerer Titel bekommt einen', () => {
  const s = trefferSicht(SUCHE);
  assert.deepEqual(Object.keys(s.treffer[0]), ['titel', 'quelle', 'adresse', 'reife', 'stand', 'auszug']);
  assert.equal(s.treffer[0].adresse, 'docs/current/X.md#lauf');
  assert.equal(s.treffer[1].titel, 'ohne Titel');
  assert.deepEqual(trefferSicht(null), { treffer: [], satz: '' });
  // Platzhalter einer gekürzten Liste (ohne Titel und Kennung) ist kein Treffer (27.11.2026: leere Karte „ohne Titel“)
  assert.equal(trefferSicht({ treffer: [...SUCHE.treffer, { mehr: 2 }, null] }).treffer.length, 2);
});

test('Suchen und Lesen fragen den Hub in der vollen Ansicht (die kurze kürzt Listen auf 8)', async () => {
  const { hub, z } = hubGestellt({ antworten: { 'wissen.suchen': { ok: true, result: SUCHE }, 'wissen.lesen': { ok: true, result: { text: 'x' } } } });
  await wissenSuchen(hub, { q: 'Messlatte' });
  await wissenLesen(hub, 'INS-2026-08-12-x');
  assert.deepEqual(z.ansichten, ['voll', 'voll']);
});

test('Suchen: Grenzen, Gedächtnis nur auf Wunsch; ohne Hub 503, ohne Wörter 400, Fehler des Hubs 502', async () => {
  const { hub, z } = hubGestellt({ antworten: { 'wissen.suchen': { ok: true, result: SUCHE } } });
  const r = await wissenSuchen(hub, { q: '  Messlatte ', limit: 99 });
  assert.equal(r.treffer.length, 2);
  assert.deepEqual(z.aufrufe[0], ['wissen.suchen', { q: 'Messlatte', limit: 20 }]);
  await wissenSuchen(hub, { q: 'x', gedaechtnis: true });
  assert.ok(z.aufrufe[1][1].gruppen.includes('gedaechtnis'));
  await assert.rejects(wissenSuchen({ konfiguriert: false }, { q: 'x' }), (f) => f.status === 503);
  await assert.rejects(wissenSuchen(hub, { q: '   ' }), (f) => f.status === 400);
  await assert.rejects(wissenSuchen(hubGestellt().hub, { q: 'x' }), (f) => f.status === 502 && /unbekannt/.test(f.message));
});

test('Lesen: Adresse geprüft, Text begrenzt, nicht auflösbar wird gemeldet', async () => {
  const { hub } = hubGestellt({ antworten: { 'wissen.lesen': { ok: true, result: { adresse: 'a#b', titel: 'T', art: 'abschnitt', reife: 'kanon', text: 'x'.repeat(30000), aufloesbar: false } } } });
  const e = await wissenLesen(hub, 'a#b');
  assert.deepEqual([e.titel, e.art, e.reife, e.aufloesbar, e.text.length], ['T', 'abschnitt', 'kanon', false, 20000]);
  await assert.rejects(wissenLesen(hub, ''), (f) => f.status === 400);
  await assert.rejects(wissenLesen(hub, 'a\nb'), (f) => f.status === 400);
});

async function serverMit(cfg, hub) {
  const runner = new Runner(cfg, { hub });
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

test('HTTP: der lokale Runner sucht und liest, der volle ohne Schalter kennt die Wege nicht', async () => {
  mkdirSync(join(tmp, 'lokal'), { recursive: true });
  const lokal = durableKonfiguration({ FYOS_RUNNER_PROAKTIV: '0', FYOS_RUNNER_ORDNER_ERLAUBT: tmp }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'lokal', 'f.sqlite'), security: { token: TOKEN } } });
  const { hub } = hubGestellt({ antworten: { 'wissen.suchen': { ok: true, result: SUCHE }, 'wissen.lesen': { ok: true, result: { titel: 'T', text: 'Inhalt' } } } });
  hub.gesundheit = async () => ({ ok: true });
  const a = await serverMit(lokal, hub);
  try {
    const s = await a.rufe('/api/wissen?q=Messlatte&limit=3');
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.equal(s.json.treffer[0].titel, 'Messlatte');
    const l = await a.rufe(`/api/wissen/lesen?adresse=${encodeURIComponent('docs/current/X.md#lauf')}`);
    assert.equal(l.status, 200);
    assert.equal(l.json.text, 'Inhalt');
    assert.equal((await a.rufe('/api/wissen?q=')).status, 400);
  } finally {
    await a.schliessen();
  }

  mkdirSync(join(tmp, 'voll'), { recursive: true });
  const voll = konfigurationLaden({ hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'voll', 'f.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } }, { FYOS_RUNNER_ORDNER_ERLAUBT: tmp });
  const b = await serverMit(voll, { konfiguriert: false });
  try {
    assert.equal((await b.rufe('/api/wissen?q=x')).status, 404);
  } finally {
    await b.schliessen();
  }
});
