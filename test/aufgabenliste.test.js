/**
 * Die Aufgabenliste, die der Agent im lokalen Modus selbst führt (src/aufgabenliste.js, Werkzeug `todo`).
 *
 * Geprüft wird ohne Modell: die reinen Funktionen, dann ein Zug mit Faux-Modell über Runner und Server. Die Liste liegt
 * je Gespräch im Dokument, steht in der Ansicht und unter GET /api/gespraech/<id>/aufgaben, und verschwindet beim Leeren.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { EINTRAEGE_MAX, TEXT_MAX, darstellen, normalisieren, todoWerkzeuge, zaehlen } from '../src/aufgabenliste.js';
import { konfigurationLaden } from '../src/config.js';
import { Hub } from '../src/hub.js';
import { baueRegistry } from '../src/registry.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = mkdtempSync(join(tmpdir(), 'aufgabenliste-'));
const ordner = join(tmp, 'projekt');
after(() => rmSync(tmp, { recursive: true, force: true }));
before(() => mkdirSync(ordner, { recursive: true }));

const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bis(fn, { ms = 20000, was = 'Bedingung' } = {}) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    try {
      const w = await fn();
      if (w) return w;
    } catch {
      /* weiter */
    }
    await warte(100);
  }
  throw new Error(`Zeit abgelaufen: ${was}`);
}
const modelle = (entries) => entries.flatMap((e) => e.model ?? []);

test('normalisieren: Zustände in drei Formen, Text bereinigt, Grenzen und Hinweise', () => {
  const { eintraege, hinweise } = normalisieren([
    { text: '  Plan   lesen\n', zustand: 'fertig' },
    { text: 'Tests schreiben', zustand: 'in_progress' },
    { text: 'Bericht', status: 'pending' },
    'Nur ein Text',
    { text: 'ohne Zustand' },
    { text: '', zustand: 'offen' },
    { text: 'seltsam', zustand: 'vielleicht' },
  ]);
  assert.deepEqual(eintraege, [
    { text: 'Plan lesen', zustand: 'fertig' },
    { text: 'Tests schreiben', zustand: 'laeuft' },
    { text: 'Bericht', zustand: 'offen' },
    { text: 'Nur ein Text', zustand: 'offen' },
    { text: 'ohne Zustand', zustand: 'offen' },
    { text: 'seltsam', zustand: 'offen' },
  ]);
  assert.equal(hinweise.length, 2, hinweise.join(' | '));
  assert.ok(hinweise.some((h) => /ohne Text/.test(h)));
  assert.ok(hinweise.some((h) => /unbekanntem Zustand/.test(h)));

  // Deutsche und englische Schreibweisen desselben Zustands
  for (const z of ['laeuft', 'läuft', 'in_progress', 'doing', 'IN_PROGRESS', ' Laeuft ']) assert.equal(normalisieren([{ text: 'a', zustand: z }]).eintraege[0].zustand, 'laeuft', z);
  for (const z of ['fertig', 'done', 'completed', 'erledigt']) assert.equal(normalisieren([{ text: 'a', zustand: z }]).eintraege[0].zustand, 'fertig', z);

  // Zu viele Einträge, zu langer Text, mehr als einer läuft
  const viele = normalisieren(Array.from({ length: EINTRAEGE_MAX + 5 }, (_, i) => ({ text: `Schritt ${i}`, zustand: 'offen' })));
  assert.equal(viele.eintraege.length, EINTRAEGE_MAX);
  assert.ok(viele.hinweise.some((h) => h.includes(String(EINTRAEGE_MAX))));
  const lang = normalisieren([{ text: 'x'.repeat(TEXT_MAX + 50), zustand: 'offen' }]).eintraege[0].text;
  assert.equal(lang.length, TEXT_MAX);
  assert.ok(lang.endsWith('…'));
  assert.ok(normalisieren([{ text: 'a', zustand: 'laeuft' }, { text: 'b', zustand: 'laeuft' }]).hinweise.some((h) => /Mehr als ein Eintrag/.test(h)));

  // Keine Liste: leer und gemeldet, kein Wurf
  assert.deepEqual(normalisieren(undefined).eintraege, []);
  assert.equal(normalisieren('unsinn').hinweise.length, 1);
  assert.deepEqual(normalisieren([]), { eintraege: [], hinweise: [] });
});

test('zaehlen und darstellen', () => {
  const liste = [
    { text: 'eins', zustand: 'fertig' },
    { text: 'zwei', zustand: 'laeuft' },
    { text: 'drei', zustand: 'offen' },
    { text: 'vier', zustand: 'offen' },
  ];
  assert.deepEqual(zaehlen(liste), { fertig: 1, laeuft: 1, offen: 2 });
  assert.equal(darstellen(liste), '[x] eins\n[>] zwei\n[ ] drei\n[ ] vier');
  assert.equal(darstellen([]), '');
  assert.deepEqual(zaehlen([]), { fertig: 0, laeuft: 0, offen: 0 });
});

test('Das Werkzeug heißt todo, lässt sich wiederholen und steht nur im lokalen Modus in der Liste', () => {
  const [todo] = todoWerkzeuge();
  assert.equal(todo.name, 'todo');
  const lokal = konfigurationLaden(
    { arbeitsbereiche: { standard: { pfad: ordner, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'liste-lokal.sqlite'), security: { token: TOKEN } } },
    { FYOS_RUNNER_LOKAL: '1', FYOS_RUNNER_ORDNER_ERLAUBT: ordner },
  );
  assert.ok(baueRegistry(lokal, { hub: new Hub({ url: lokal.hub }) }).extension.tools.some((t) => t.name === 'todo'));
  const voll = konfigurationLaden(
    {
      hub: 'http://hub.test',
      arbeitsbereiche: { standard: { pfad: ordner, titel: 'Test' } },
      pi_durable: { storage: join(tmp, 'liste-voll.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } },
    },
    {},
  );
  assert.ok(!baueRegistry(voll, { hub: new Hub({ url: voll.hub }) }).extension.tools.some((t) => t.name === 'todo'), 'der volle Runner bleibt unverändert');
});

test('Ein Zug mit todo: Liste je Gespräch, in der Ansicht und unter /aufgaben; Leeren räumt sie ab', async () => {
  const cfg = konfigurationLaden(
    { arbeitsbereiche: { standard: { pfad: ordner, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'zug.sqlite'), security: { token: TOKEN } } },
    { FYOS_RUNNER_LOKAL: '1', FYOS_RUNNER_ORDNER_ERLAUBT: ordner },
  );
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: 'hausmodell' }, { id: 'hausmodell-max' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const erste = [
    { text: 'Plan lesen', zustand: 'laeuft' },
    { text: 'Tests schreiben', zustand: 'offen' },
    { text: 'Bericht', zustand: 'offen' },
  ];
  const zweite = [
    { text: 'Plan lesen', zustand: 'fertig' },
    { text: 'Tests schreiben', zustand: 'in_progress' },
    { text: 'Bericht', zustand: 'pending' },
  ];
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('todo', { eintraege: erste })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('todo', { eintraege: zweite })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Fertig mit der Liste.'),
  ]);
  const runner = new Runner(cfg, { models });
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (methode, pfad) => {
    const r = await fetch(basis + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}` } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    const a = await runner.neuesGespraech({ titel: 'mit Liste', ordner });
    const b = await runner.neuesGespraech({ titel: 'ohne Liste', ordner });

    // Vor dem ersten Aufruf: leer, kein Fehler
    assert.deepEqual(await runner.aufgaben(a.id), { eintraege: [], geaendert: null, fertig: 0, laeuft: 0, offen: 0 });

    await runner.sende(a.id, 'Arbeite die drei Schritte ab.');
    await bis(async () => modelle((await runner.ansicht(a.id, { voll: true })).entries).some((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('Fertig mit der Liste.')), { was: 'Antwort' });

    // 1) das Dokument trägt den letzten Stand, in der gespeicherten Form
    const liste = await runner.aufgaben(a.id);
    assert.deepEqual(liste.eintraege, [
      { text: 'Plan lesen', zustand: 'fertig' },
      { text: 'Tests schreiben', zustand: 'laeuft' },
      { text: 'Bericht', zustand: 'offen' },
    ]);
    assert.deepEqual([liste.fertig, liste.laeuft, liste.offen], [1, 1, 1]);
    assert.equal(typeof liste.geaendert, 'number');

    // 2) Ansicht und eigene Route liefern dasselbe
    const sicht = await runner.ansicht(a.id, { voll: true });
    assert.deepEqual(sicht.aufgaben, liste);
    const route = await rufe('GET', `/api/gespraech/${a.id}/aufgaben`);
    assert.equal(route.status, 200);
    assert.deepEqual(route.json, { ok: true, ...liste });
    assert.deepEqual((await rufe('GET', `/api/gespraech/${a.id}/ansicht`)).json.aufgaben, liste);

    // 3) das Modell sah nach jedem Aufruf den Stand als Text, die Oberfläche bekommt ihn als details
    const ergebnisse = modelle(sicht.entries).filter((m) => m.role === 'toolResult');
    assert.equal(ergebnisse.length, 2);
    const text0 = ergebnisse[0].content.map((c) => c.text ?? '').join('');
    assert.ok(text0.includes('Aufgabenliste: 3 Einträge (0 fertig, 1 läuft, 2 offen).'), text0);
    assert.ok(text0.includes('[>] Plan lesen') && text0.includes('[ ] Bericht'), text0);
    const text1 = ergebnisse[1].content.map((c) => c.text ?? '').join('');
    assert.ok(text1.includes('[x] Plan lesen') && text1.includes('[>] Tests schreiben'), text1);
    assert.deepEqual(ergebnisse[1].details?.eintraege, liste.eintraege);
    assert.ok(!ergebnisse.some((m) => m.isError));

    // 4) je Gespräch: das zweite hat keine Liste; ein unbekanntes Gespräch ist 404
    assert.deepEqual((await runner.aufgaben(b.id)).eintraege, []);
    assert.deepEqual((await rufe('GET', `/api/gespraech/${b.id}/aufgaben`)).json.eintraege, []);
    assert.equal((await rufe('GET', '/api/gespraech/999999/aufgaben')).status, 404);

    // 5) Leeren des Gesprächs räumt die Liste ab (das Modell sieht sie danach auch nicht mehr)
    await runner.leeren(a.id);
    const danach = await runner.aufgaben(a.id);
    assert.deepEqual(danach.eintraege, []);
    assert.deepEqual([danach.fertig, danach.laeuft, danach.offen], [0, 0, 0]);
  } finally {
    await new Promise((ok) => server.close(ok));
    await runner.close().catch(() => {});
  }
});
