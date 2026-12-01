import assert from 'node:assert/strict';
import { test } from 'node:test';
import { konfigurationLaden } from '../src/config.js';
import { abschnittText, entscheidungsbuchAbschnitt, MAX_ZEICHEN } from '../src/persona/entscheidungsbuch.js';

const ANTWORT = { ok: true, result: { fassung: 'v2', text: 'K1 Besitzer hat das Sagen.\nF02 KLD höchstens +0,0017.' } };

test('abschnittText: Kopf plus Text, gedeckelt; ohne Text null', () => {
  const t = abschnittText(ANTWORT);
  assert.match(t, /^Besitzer' geltende Entscheidungen/);
  assert.match(t, /F02 KLD/);
  assert.equal(abschnittText({ ok: false, fehler: 'x' }), null);
  assert.equal(abschnittText({ ok: true, result: { text: '  ' } }), null);
  assert.ok(abschnittText({ ok: true, result: { text: 'x'.repeat(MAX_ZEICHEN + 500) } }).length < MAX_ZEICHEN + 300);
});

test('Abschnitt holt einmal, bleibt bis zum Erneuern gleich, behält den letzten guten Stand', async () => {
  const uhr = { t: 0 };
  const rufe = [];
  let antwort = ANTWORT;
  const hub = {
    aufrufen: async (werkzeug, args, opts) => {
      rufe.push({ werkzeug, args, opts });
      if (antwort instanceof Error) throw antwort;
      return antwort;
    },
  };
  const s = entscheidungsbuchAbschnitt({ hub, cfg: { pi_durable: { entscheidungsbuch: { an: true, erneuern_ms: 1000 } } }, jetzt: () => uhr.t });
  assert.equal(s.key, 'entscheidungsbuch');
  const a = await s.render({}, {});
  assert.match(a, /K1 Besitzer hat das Sagen/);
  assert.equal(rufe[0].werkzeug, 'entscheidungen.aktuell');
  assert.deepEqual(rufe[0].args, { fuer: 'persona' });
  assert.equal(rufe[0].opts.ansicht, 'voll');
  uhr.t = 500;
  assert.equal(await s.render({}, {}), a);
  assert.equal(rufe.length, 1);
  // nach der Frist: Hub weg → alter Text bleibt
  uhr.t = 2000;
  antwort = new Error('Hub weg');
  assert.equal(await s.render({}, {}), a);
  assert.equal(rufe.length, 2);
  // nächste Frist: neuer Text
  uhr.t = 4000;
  antwort = { ok: true, result: { text: 'K1 neu.' } };
  assert.match(await s.render({}, {}), /K1 neu\./);
});

test('ausgeschaltet (Vorgabe) oder ohne Hub: kein Abschnitt; FYOS_ENTSCHEIDUNGSBUCH=1 schaltet ein', async () => {
  const an = { pi_durable: { entscheidungsbuch: { an: true } } };
  assert.equal(await entscheidungsbuchAbschnitt({ hub: null, cfg: an }).render({}, {}), undefined);
  const hub = { aufrufen: async () => ANTWORT };
  assert.equal(await entscheidungsbuchAbschnitt({ hub, cfg: konfigurationLaden({}, {}) }).render({}, {}), undefined);
  const cfg = konfigurationLaden({}, { FYOS_ENTSCHEIDUNGSBUCH: '1' });
  assert.equal(cfg.pi_durable.entscheidungsbuch.an, true);
  assert.match(await entscheidungsbuchAbschnitt({ hub, cfg }).render({}, {}), /K1 Besitzer hat das Sagen/);
});
