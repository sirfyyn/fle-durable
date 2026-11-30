/**
 * Die Bahnen (ADR-209) folgen dem Modell der Konfiguration.
 *
 * Befund vom 30.11.2026 (FLE Durable 0.2.3 mit einem anders benannten Modell): Die Vorgabe `bahnen` nannte fest `hausmodell` und
 * `hausmodell-max`. `FYOS_MODELL_NAME` (und ein eigenes `pi_durable.model`) änderte nur das Modell, nicht die Bahnen. Vor jedem Zug
 * aus dem Eingang stellte `Runner.bahnEinstellen` das Gespräch dann auf ein Modell, das nirgends angemeldet war; pi-durable
 * beendete den Zug mit `no_model`, die Eingabe blieb `unanswered`, die Oberfläche zeigte weiter „Bereit“. Betroffen war jeder
 * Runner mit anders benanntem Modell: der lokale Einstieg (FLE Durable, Hülle) und FYOS OS mit `FYOS_MODELL_NAME`.
 *
 * Alles ohne Modell: der echte Runner mit Faux-Modell und die Warteschlange wie in src/durable.js.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { DURABLE_DEFAULT_SOURCES, durableKonfiguration } from '../src/durable.js';
import { Ingress } from '../src/ingress.js';
import { ownerName } from '../src/ports/contracts.js';
import { loadPort } from '../src/ports/load.js';
import { builtinSources } from '../src/ports/sources.js';
import { Runner } from '../src/runner.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bahnen-modellname-')));
after(() => rmSync(tmp, { recursive: true, force: true }));
const wach = setInterval(() => {}, 1000);
after(() => clearInterval(wach));

const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bis(fn, was, ms = 20000) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    const w = await fn();
    if (w) return w;
    await warte(25);
  }
  assert.fail(`nicht erreicht: ${was}`);
}
const textVon = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n'));
const antworten = (entries) => entries.flatMap((e) => e.model ?? []).filter((m) => m.role === 'assistant').map(textVon);
const speicher = (name) => {
  mkdirSync(join(tmp, name), { recursive: true });
  return join(tmp, name, 'fyos.sqlite');
};

test('Vorgabe unverändert: ohne eigenes Modell bleiben die Bahnen hausmodell und hausmodell-max', () => {
  const cfg = konfigurationLaden({ pi_durable: { storage: speicher('vorgabe') } }, {});
  assert.deepEqual(cfg.bahnen, { max: { provider: 'hausmodell', modelId: 'hausmodell-max' }, hintergrund: { provider: 'hausmodell', modelId: 'hausmodell' } });
});

test('FYOS_MODELL_NAME: beide Bahnen zeigen auf das genannte Modell', () => {
  const cfg = konfigurationLaden({ pi_durable: { storage: speicher('name') } }, { FYOS_MODELL_NAME: 'mein-modell' });
  assert.equal(cfg.pi_durable.model.default, 'mein-modell');
  assert.deepEqual(cfg.bahnen, { max: { provider: 'hausmodell', modelId: 'mein-modell' }, hintergrund: { provider: 'hausmodell', modelId: 'mein-modell' } });
});

test('Eigenes pi_durable.model in der Datei: die Bahnen folgen default und max', () => {
  const cfg = konfigurationLaden({ pi_durable: { storage: speicher('datei'), model: { default: 'klein', max: 'gross' } } }, {});
  assert.deepEqual(cfg.bahnen, { max: { provider: 'hausmodell', modelId: 'gross' }, hintergrund: { provider: 'hausmodell', modelId: 'klein' } });
});

test('null in der Datei schaltet alle Bahnen oder eine einzelne ab wie bisher', () => {
  const alle = konfigurationLaden({ bahnen: null, pi_durable: { storage: speicher('aus') } }, { FYOS_MODELL_NAME: 'mein-modell' });
  assert.equal(alle.bahnen, null);
  const eine = konfigurationLaden({ bahnen: { max: null }, pi_durable: { storage: speicher('aus-eine') } }, { FYOS_MODELL_NAME: 'mein-modell' });
  assert.deepEqual(eine.bahnen, { max: null, hintergrund: { provider: 'hausmodell', modelId: 'mein-modell' } });
});

test('Bahnen, die die Datei ausdrücklich nennt, bleiben, wie sie sind (auch nur eine von beiden)', () => {
  const beide = konfigurationLaden(
    { bahnen: { max: { provider: 'hausmodell', modelId: 'hausmodell-max' }, hintergrund: { provider: 'hausmodell', modelId: 'hausmodell' } }, pi_durable: { storage: speicher('beide') } },
    { FYOS_MODELL_NAME: 'mein-modell' },
  );
  assert.deepEqual(beide.bahnen, { max: { provider: 'hausmodell', modelId: 'hausmodell-max' }, hintergrund: { provider: 'hausmodell', modelId: 'hausmodell' } });
  const eine = konfigurationLaden({ bahnen: { max: { provider: 'hausmodell', modelId: 'vorfahrt' } }, pi_durable: { storage: speicher('eine') } }, { FYOS_MODELL_NAME: 'mein-modell' });
  assert.deepEqual(eine.bahnen, { max: { provider: 'hausmodell', modelId: 'vorfahrt' }, hintergrund: { provider: 'hausmodell', modelId: 'mein-modell' } });
});

test('Lokaler Einstieg mit anders benanntem Modell: ein Ereignis und eine eigene Nachricht bekommen ihren Zug', async () => {
  const cfg = durableKonfiguration(
    { FYOS_MODELL_NAME: 'mein-modell', FYOS_RUNNER_ORDNER_ERLAUBT: tmp },
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: speicher('lokal'), security: { token: TOKEN } } },
  );
  // Angemeldet ist nur das Modell, das der Mensch geladen hat. So meldet es auch der Runner selbst an (models.js, rheaModelle).
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: 'mein-modell' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage('gesehen')));
  const runner = new Runner(cfg, { models });
  await runner.start();
  const ingress = new Ingress({ cfg, runner, hub: null, spielmodus: runner.spielmodusEinlass, tor: null, ruhe: runner.ruhe });
  const quellen = await loadPort('sources', {
    cfg,
    ctx: { cfg, hub: null, harness: runner.harness, enqueue: (e) => ingress.einreihen(e), runner, owner: ownerName(cfg) },
    known: builtinSources,
    defaults: DURABLE_DEFAULT_SOURCES,
  });
  await ingress.start();
  for (const q of quellen) q.variant.start();
  try {
    const wurzel = runner.root.id;
    // Hintergrundklasse, wie ein Webhook oder ein fälliger Agenda-Eintrag
    await ingress.einreihen({ id: 'webhook:ci-42', text: 'Build 42 ist fehlgeschlagen.', quelle: 'webhook' });
    await bis(async () => antworten((await runner.ansicht(wurzel, { voll: true })).entries).length >= 1, 'Antwort auf das Ereignis');
    // Besitzerklasse, wie eine Nachricht aus dem Chat von FLE Link
    await runner.sende(wurzel, 'Was ist offen?', { klasse: 'max' });
    await bis(async () => antworten((await runner.ansicht(wurzel, { voll: true })).entries).length >= 2, 'Antwort auf die eigene Nachricht');
    assert.deepEqual(antworten((await runner.ansicht(wurzel, { voll: true })).entries), ['gesehen', 'gesehen']);
  } finally {
    await Promise.allSettled(quellen.map((q) => q.variant.stop()));
    await ingress.stop().catch(() => {});
    await runner.close().catch(() => {});
  }
});
