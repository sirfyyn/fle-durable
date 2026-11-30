// Prüft persona/erinnern.js (Nr. 1294): Verdichtungen und Vorgänge werden Episoden (nie Fakten, also nie Zugkopf), der Vorgangs-Stand
// sammelt über mehrere Durchgänge, und der Verdichtungs-Haken gibt die Zusammenfassung ans Gedächtnis, ohne an ihm zu hängen.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Gedaechtnis } from '../src/persona/gedaechtnis.js';
import { ABSCHNITT_MAX, VorgangsErinnerung, abschnitte, tagUndZeit, verdichtungMerken, vorgaengeEinarbeiten, vorgangsText } from '../src/persona/erinnern.js';
import { kurzverdichtungHaken } from '../src/kurzverdichtung.js';

const T = Date.parse('2026-11-26T19:05:00.000Z'); // 20:05 in Berlin

function gedaechtnis() {
  const ordner = mkdtempSync(join(tmpdir(), 'erinnern-'));
  return new Gedaechtnis({ cfg: { agent: 'persona', pi_durable: { gedaechtnis: { an: true, ordner } } }, env: {}, index: null, jetzt: () => T, log: () => {} });
}
const episoden = (g, tag) => (existsSync(join(g.ordner, 'episoden', tag)) ? readdirSync(join(g.ordner, 'episoden', tag)).sort() : []);
const lies = (g, tag, name) => JSON.parse(readFileSync(join(g.ordner, 'episoden', tag, name), 'utf8'));

test('tagUndZeit rechnet in Berlin', () => {
  assert.deepEqual(tagUndZeit(T), { tag: '2026-11-26', zeit: '2005' });
  assert.equal(tagUndZeit(Date.parse('2026-11-26T23:30:00Z')).tag, '2026-11-27');
});

test('abschnitte: je ## ein Abschnitt, lange an Zeilengrenzen geteilt', () => {
  const lang = Array.from({ length: 60 }, (_, i) => `- Punkt ${i} ${'x'.repeat(40)}`).join('\n');
  const t = abschnitte(`## Auftrag\nNode-Rundgang\n## Erledigt\n${lang}\n## Leer\n\n## Entscheidungen und Regeln von Besitzer\n- nichts löschen`);
  assert.deepEqual([...new Set(t.map((x) => x.kopf))], ['Auftrag', 'Erledigt', 'Entscheidungen und Regeln von Besitzer']);
  const erledigt = t.filter((x) => x.kopf === 'Erledigt');
  assert.ok(erledigt.length >= 2 && erledigt.every((x) => x.text.length <= ABSCHNITT_MAX));
  assert.deepEqual(erledigt.map((x) => x.nr), erledigt.map((_, i) => i + 1));
});

test('verdichtungMerken: Episoden je Abschnitt mit Vorgangskennungen als Quellen, keine Fakten', async () => {
  const g = gedaechtnis();
  const n = await verdichtungMerken(g, '## Auftrag\nRundgang\n## Erledigt\n- INC-5709 gelöst, PRB-1 angelegt\n## Wichtige Bezüge\n- CHG-2', { jetzt: T, gespraech: 1 });
  assert.equal(n, 3);
  const namen = episoden(g, '2026-11-26');
  assert.deepEqual(namen, ['verdichtung-2005-Auftrag.json', 'verdichtung-2005-Erledigt.json', 'verdichtung-2005-Wichtige-Bezuge.json']);
  const e = lies(g, '2026-11-26', 'verdichtung-2005-Erledigt.json');
  assert.equal(e.art, 'episode');
  assert.deepEqual(e.quellen.sort(), ['INC-5709', 'PRB-1']);
  assert.match(e.text, /^Verdichtung 2026-11-26 20:05 \(Gespräch 1\), Erledigt:/);
  assert.equal(g.alleFakten().length, 0, 'nichts landet als Fakt (Zugkopf bleibt gleich)');
  assert.equal(await verdichtungMerken({ an: false }, '## A\nx'), 0);
});

test('vorgaengeEinarbeiten: je Vorgang und Tag, Kommentare einmal, höchstens drei, Stand wächst über Durchgänge', () => {
  const ev = (ts, ticket, event, detail = '', actor = 'persona') => ({ ts_ms: T - ts, ticket, event, detail, actor });
  const erst = vorgaengeEinarbeiten({}, [
    ev(1000, 'INC-1', 'created'),
    ev(2000, 'INC-1', 'comment', 'Befund A'),
    ev(3000, 'INC-2', 'updated', 'status in_progress→resolved'),
    ev(4000, 'INC-3', 'comment', 'von Besitzer', 'max'),
    ev(5000, 'INC-4', 'occurred'),
  ]);
  assert.deepEqual([...erst.geaendert].sort(), ['INC-1|2026-11-26', 'INC-2|2026-11-26']);
  const zweit = vorgaengeEinarbeiten(erst.stand, [ev(2000, 'INC-1', 'comment', 'Befund A'), ev(500, 'INC-1', 'comment', 'B'), ev(400, 'INC-1', 'comment', 'C'), ev(300, 'INC-1', 'comment', 'D')]);
  assert.deepEqual([...zweit.geaendert], ['INC-1|2026-11-26']);
  const v = zweit.stand['INC-1|2026-11-26'];
  assert.equal(v.angelegt, true, 'der Stand behält, was aus dem Fenster fiel');
  assert.deepEqual(v.kommentare.map((k) => k.text), ['D', 'C', 'B']);
  assert.equal(vorgaengeEinarbeiten(zweit.stand, [ev(300, 'INC-1', 'comment', 'D')]).geaendert.size, 0, 'nichts Neues, nichts zu schreiben');
  assert.equal(vorgangsText(erst.stand['INC-2|2026-11-26'], 'Guardian meldet'), 'Vorgang INC-2 „Guardian meldet“, 2026-11-26: von Persona erledigt.');
});

test('VorgangsErinnerung.lauf: schreibt Episoden mit Titel, merkt sich den Stand, zweiter Durchgang ohne Neues schreibt nichts', async () => {
  const g = gedaechtnis();
  const rufe = [];
  const hub = {
    aufrufen: async (tool, args, opt = {}) => {
      rufe.push(tool);
      assert.equal(opt.ansicht, 'voll', `${tool} braucht die volle Ansicht, sonst kürzt der Hub auf 8 Einträge`);
      if (tool === 'agenten.verlauf') return { ok: true, result: { ereignisse: [{ ts_ms: T - 60_000, ticket: 'PRB-6133', event: 'created', actor: 'persona', detail: '' }] } };
      if (tool === 'itsm.vorgang') return { ok: true, result: { id: args.id, titel: 'gitea-act-runner-hauptserver: Unhealthy 30× in 24 h' } };
      return { ok: false };
    },
  };
  const w = new VorgangsErinnerung({ gedaechtnis: g, hub, jetzt: () => T, log: () => {} });
  assert.deepEqual(await w.lauf(), { geschrieben: 1 });
  const e = lies(g, '2026-11-26', 'PRB-6133.json');
  assert.equal(e.id, 'e-2026-11-26-PRB-6133');
  assert.deepEqual(e.quellen, ['PRB-6133']);
  assert.match(e.text, /gitea-act-runner-hauptserver/);
  assert.ok(existsSync(join(g.ordner, 'erinnert-vorgaenge.json')));
  assert.deepEqual(await w.lauf(), { geschrieben: 0 });
  assert.equal(rufe.filter((t) => t === 'itsm.vorgang').length, 1, 'Titel nur einmal geholt');
  const kaputt = new VorgangsErinnerung({ gedaechtnis: g, hub: { aufrufen: async () => ({ ok: false, fehler: 'weg' }) }, jetzt: () => T, log: () => {} });
  assert.equal((await kaputt.lauf()).fehler, 'weg');
});

test('Verdichtungs-Haken gibt die gelieferte Zusammenfassung an merken, ein Fehler dort ändert nichts', async () => {
  const GUT = '## Auftrag\nRundgang.\n## Erledigt\n- INC-5709 gelöst\n' + 'x'.repeat(400);
  const api = {
    conversationId: 7,
    snapshot: async () => ({ model: { provider: 'hausmodell', modelId: 'hausmodell-max' } }),
    models: { getModel: (provider, modelId) => ({ id: modelId, provider, modelId }), completeSimple: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: GUT }] }) },
  };
  const stueck = { reason: 'manual', messages: [{ role: 'user', content: [{ type: 'text', text: 'Bitte.' }] }] };
  const gemerkt = [];
  const h = kurzverdichtungHaken({ cfg: { pi_durable: { verdichtung: { kurz: { an: true } } } }, log: () => {}, jetzt: () => T, merken: async (s, info) => gemerkt.push({ s, info }) });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, api, {}), { summary: GUT });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(gemerkt, [{ s: GUT, info: { jetzt: T, gespraech: 7 } }]);
  const boese = kurzverdichtungHaken({ cfg: { pi_durable: { verdichtung: { kurz: { an: true } } } }, log: () => {}, merken: async () => { throw new Error('voll'); } });
  assert.deepEqual(await boese.handlers.beforeCompact(stueck, api, {}), { summary: GUT });
});
