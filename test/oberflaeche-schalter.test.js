/**
 * Schalter `pi_durable.oberflaeche` am vollen Runner (src/config.js `kann`): ohne Angabe bleibt die Werkzeugliste, wie sie war;
 * mit `aufgaben: true` kommt das Werkzeug `todo` ans Ende, und die Werkzeugregeln nennen es in ihrer letzten Zeile.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { kann, konfigurationLaden } from '../src/config.js';
import { Hub } from '../src/hub.js';
import { baueRegistry } from '../src/registry.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'oberflaeche-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const konfig = (oberflaeche) =>
  konfigurationLaden(
    {
      hub: 'http://hub.test',
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      pi_durable: { storage: join(tmp, 'fyos.sqlite'), proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false }, ...(oberflaeche ? { oberflaeche } : {}) },
    },
    {},
  );
const namen = (cfg) => baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }) }).extension.tools.map((t) => t.name);

test('kann: ohne Angabe gilt der Einstieg (lokal an, voll aus); eine Angabe gilt für genau diesen Namen', () => {
  assert.equal(kann({ pi_durable: { lokal: true } }, 'aufgaben'), true);
  assert.equal(kann({ pi_durable: { lokal: false } }, 'aufgaben'), false);
  assert.equal(kann({ pi_durable: { lokal: false, oberflaeche: { aufgaben: true } } }, 'aufgaben'), true);
  assert.equal(kann({ pi_durable: { lokal: false, oberflaeche: { aufgaben: true } } }, 'staende'), false);
  assert.equal(kann({ pi_durable: { lokal: true, oberflaeche: { staende: false } } }, 'staende'), false);
  assert.equal(kann({ pi_durable: { lokal: false, oberflaeche: { aufgaben: 'ja' } } }, 'aufgaben'), false, 'nur true und false zählen');
  assert.equal(kann(null, 'aufgaben'), false);
});

test('Voller Runner: ohne Schalter kein todo; mit aufgaben steht todo am Ende, die Liste davor bleibt gleich', () => {
  const ohne = namen(konfig());
  assert.equal(ohne.includes('todo'), false);
  const mit = namen(konfig({ aufgaben: true }));
  assert.deepEqual(mit.slice(0, -1), ohne, 'davor Zeichen für Zeichen dieselbe Reihenfolge');
  assert.equal(mit.at(-1), 'todo');
  assert.deepEqual(namen(konfig({ aufgaben: false, staende: true })), ohne, 'andere Schalter ändern die Werkzeugliste nicht');
});

const erweiterung = (cfg) => baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }) }).extension;

test('Voller Runner: suche hängt grep, find, ls an, skills danach skill_suchen und skill_lesen; die Liste davor bleibt gleich', () => {
  const ohne = namen(konfig());
  for (const n of ['grep', 'find', 'ls', 'skill_suchen', 'skill_lesen']) assert.equal(ohne.includes(n), false, n);
  const suche = namen(konfig({ suche: true }));
  assert.deepEqual(suche.slice(0, ohne.length), ohne);
  assert.deepEqual(suche.slice(ohne.length), ['grep', 'find', 'ls']);
  const alle = namen(konfig({ aufgaben: true, suche: true, skills: true }));
  assert.deepEqual(alle.slice(0, ohne.length), ohne);
  assert.deepEqual(alle.slice(ohne.length), ['todo', 'grep', 'find', 'ls', 'skill_suchen', 'skill_lesen']);
  assert.equal(new Set(alle).size, alle.length, 'kein Name doppelt');
});

test('Voller Runner: das Verzeichnis der Skills steht nur mit skills als letzter Abschnitt; die Abschnitte davor bleiben', () => {
  const ohne = erweiterung(konfig()).sections.map((s) => s.key);
  assert.ok(ohne.length > 0 && ohne.every((k) => typeof k === 'string'));
  assert.equal(ohne.includes('fyos-skills'), false);
  const mit = erweiterung(konfig({ skills: true })).sections.map((s) => s.key);
  assert.deepEqual(mit.slice(0, -1), ohne);
  assert.equal(mit.at(-1), 'fyos-skills');
  assert.deepEqual(erweiterung(konfig({ suche: true })).sections.map((s) => s.key), ohne, 'suche bringt keinen Abschnitt');
});

test('Voller Runner: die Haken der Schleifenwache kommen nur mit ihrem Schalter dazu (gezählt, nicht ausgeführt)', () => {
  const ohne = erweiterung(konfig()).hooks;
  const mit = erweiterung(konfig({ schleifenwache: true })).hooks;
  assert.ok(mit.length > ohne.length, 'mit Schalter kommen Haken dazu');
  assert.equal(erweiterung(konfig({ suche: true, skills: true, aufgaben: true })).hooks.length, ohne.length, 'andere Schalter bringen keinen Haken');
});
