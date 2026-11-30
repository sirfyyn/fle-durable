/**
 * Tafel „Konnektoren“ (src/konnektoren.js): Konten über den Hub (ohne Tokens, nur https-Wege), Prüfung, Fähigkeiten des Runners,
 * die Wege über HTTP. Ohne Netz: der Hub ist ein gestelltes Objekt.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { FAEHIGKEITEN, faehigkeiten, konnektorenLage, kontenSicht, kontoPruefen } from '../src/konnektoren.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'konnektoren-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const UEBERSICHT = {
  satz: '2 von 3 Konten verbunden',
  verwalten: 'https://beispiel.invalid/admin/verbindungen',
  konten: [
    { id: 'github', name: 'GitHub', art: 'Anmeldung', verbunden: true, konto: 'nutzer', rechte: ['repo', 'read:user'], pruefbar: false, verbinden: 'https://beispiel.invalid/github', token: 'geheim' },
    { id: 'google', name: 'Google', art: 'Anmeldung', verbunden: true, konto: 'a@b.invalid', rechte: ['Kalender lesen'], pruefbar: true, verbinden: 'javascript:alert(1)' },
    { id: 'hetzner', name: 'Hetzner Cloud', art: 'Formular', verbunden: false, rechte: [] },
    { name: 'ohne id' },
  ],
};

function hubGestellt(antworten = {}) {
  const z = { aufrufe: [] };
  return {
    z,
    hub: {
      konfiguriert: true,
      gesundheit: async () => ({ ok: true }),
      aufrufen: async (tool, args, o) => {
        z.aufrufe.push([tool, args, o?.ansicht]);
        const a = antworten[tool];
        if (a instanceof Error) throw a;
        return a ?? { ok: false, fehler: 'unbekannt' };
      },
    },
  };
}

test('kontenSicht: nur bekannte Felder, kein Token, nur https-Wege, ohne id fällt weg', () => {
  const s = kontenSicht(UEBERSICHT);
  assert.equal(s.konten.length, 3);
  assert.deepEqual(Object.keys(s.konten[0]), ['id', 'name', 'art', 'verbunden', 'konto', 'rechte', 'pruefbar', 'verbinden']);
  assert.equal(JSON.stringify(s).includes('geheim'), false);
  assert.equal(s.konten[1].verbinden, '', 'kein javascript:-Weg');
  assert.deepEqual([s.konten[2].verbunden, s.konten[2].konto], [false, '']);
  assert.equal(s.verwalten, 'https://beispiel.invalid/admin/verbindungen');
});

test('Fähigkeiten: jede bekannte Schalterstelle, lokal alle an, voll ohne Schalter alle aus, mit Schalter an', () => {
  const lokal = { pi_durable: { lokal: true } };
  assert.equal(faehigkeiten(lokal).length, FAEHIGKEITEN.length);
  assert.ok(faehigkeiten(lokal).every((f) => f.an));
  assert.ok(faehigkeiten({ pi_durable: {} }).every((f) => !f.an));
  const voll = faehigkeiten({ pi_durable: { oberflaeche: { dateien: true } } });
  assert.deepEqual(voll.filter((f) => f.an).map((f) => f.name), ['dateien']);
});

test('Lage: Konten in voller Ansicht; ohne Hub ein Satz; Fehler des Hubs als fehler', async () => {
  const { hub, z } = hubGestellt({ 'konten.uebersicht': { ok: true, result: UEBERSICHT } });
  const l = await konnektorenLage(hub, { pi_durable: { lokal: true } });
  assert.equal(l.konten.length, 3);
  assert.deepEqual(z.aufrufe[0], ['konten.uebersicht', {}, 'voll']);
  assert.equal(l.hub.konfiguriert, true);
  const ohne = await konnektorenLage({ konfiguriert: false }, { pi_durable: { lokal: true } });
  assert.deepEqual([ohne.konten, ohne.satz, ohne.faehigkeiten.length], [[], 'Ohne Hub keine Konten.', FAEHIGKEITEN.length]);
  const rot = await konnektorenLage(hubGestellt().hub, {});
  assert.equal(rot.fehler, 'unbekannt');
  const wurf = await konnektorenLage(hubGestellt({ 'konten.uebersicht': new Error('Hub-Zeitüberschreitung') }).hub, {});
  assert.equal(wurf.fehler, 'Hub-Zeitüberschreitung');
});

test('Prüfen: trägt, trägt nicht, keine Prüfung vorhanden; Anbieter geprüft, ohne Hub 503', async () => {
  const p = (result) => kontoPruefen(hubGestellt({ 'konten.pruefen': { ok: true, result } }).hub, 'google');
  assert.deepEqual(await p({ anbieter: 'google', geprueft: true, traegt: true, konto: 'a@b.invalid' }), { anbieter: 'google', geprueft: true, traegt: true, konto: 'a@b.invalid', satz: 'Die Verbindung trägt.' });
  assert.equal((await p({ geprueft: true, traegt: false })).satz, 'Die Verbindung trägt nicht.');
  assert.deepEqual(await p({ geprueft: false, hinweis: 'Für dieses Konto gibt es noch keine Prüfung.' }), { anbieter: 'google', geprueft: false, traegt: null, konto: '', satz: 'Für dieses Konto gibt es noch keine Prüfung.' });
  await assert.rejects(kontoPruefen(hubGestellt().hub, 'Böse;rm'), (f) => f.status === 400);
  await assert.rejects(kontoPruefen({ konfiguriert: false }, 'google'), (f) => f.status === 503);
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

test('HTTP: der lokale Runner zeigt Konten und Fähigkeiten und prüft; der volle ohne Schalter kennt die Wege nicht', async () => {
  mkdirSync(join(tmp, 'lokal'), { recursive: true });
  const lokal = durableKonfiguration({ FYOS_RUNNER_PROAKTIV: '0', FYOS_RUNNER_ORDNER_ERLAUBT: tmp }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'lokal', 'f.sqlite'), security: { token: TOKEN } } });
  const { hub } = hubGestellt({ 'konten.uebersicht': { ok: true, result: UEBERSICHT }, 'konten.pruefen': { ok: true, result: { geprueft: true, traegt: true, konto: 'x' } } });
  const a = await serverMit(lokal, hub);
  try {
    const l = await a.rufe('/api/konnektoren');
    assert.equal(l.status, 200, JSON.stringify(l.json));
    assert.equal(l.json.konten[0].name, 'GitHub');
    assert.ok(l.json.faehigkeiten.find((f) => f.name === 'konnektoren').an);
    const p = await a.rufe('/api/konnektoren/pruefen?anbieter=google');
    assert.deepEqual([p.status, p.json.traegt], [200, true]);
    assert.equal((await a.rufe('/api/konnektoren/pruefen?anbieter=')).status, 400);
  } finally {
    await a.schliessen();
  }

  mkdirSync(join(tmp, 'voll'), { recursive: true });
  const voll = konfigurationLaden({ hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'voll', 'f.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } }, { FYOS_RUNNER_ORDNER_ERLAUBT: tmp });
  const b = await serverMit(voll, { konfiguriert: false });
  try {
    assert.equal((await b.rufe('/api/konnektoren')).status, 404);
  } finally {
    await b.schliessen();
  }
});
