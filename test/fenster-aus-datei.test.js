/**
 * Das Kontextfenster des Hauptmodells folgt im lokalen Einstieg dem Abschnitt `model` auf oberster Ebene der Konfigurationsdatei.
 *
 * Befund vom 30.11.2026: FLE Link schreibt für den Agenten { "agent", "model": { "name", "contextWindow", "maxTokens" },
 * "agenda": { "zone" } }, und die README von FLE Durable nennt dieselbe Form. Gelesen wurde das Fenster nur aus
 * `pi_durable.provider.hausmodell`; mit der Datei von FLE Link blieb es bei 262.144 und 16.384, gleich welches Modell geladen war
 * (gemessen: Datei 32.768, `GET /api/modelle` 262.144; in FLE Durable 0.2.3 genauso).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { modellDefinition } from '../src/models.js';

const UMGEBUNG = { FYOS_MODELL_NAME: 'mein-modell', FYOS_MODELL_BASIS_URL: 'http://127.0.0.1:8080/v1', FYOS_RUNNER_TOKEN: 'test-token-test-token-test-token-00' };
/** Die Datei, wie FLE Link 0.1.18 sie schreibt. */
const dateiVonFleLink = (fenster, antwort) => ({ agent: 'agent', model: { name: 'FLE Link', contextWindow: fenster, maxTokens: antwort }, agenda: { zone: 'Europe/Berlin' } });
const haupt = (cfg) => cfg.pi_durable.provider[cfg.pi_durable.model.provider];

test('Lokaler Einstieg: Fenster und längste Antwort kommen aus dem Abschnitt model der Datei', () => {
  const cfg = durableKonfiguration(UMGEBUNG, dateiVonFleLink(32768, 4096));
  assert.equal(haupt(cfg).contextWindow, 32768);
  assert.equal(haupt(cfg).maxTokens, 4096);
  // was das Modell wirklich bekommt: die Definition, mit der pi-durable verdichtet und die /api/modelle nennt
  const definition = modellDefinition(cfg, 'mein-modell', 'mein-modell');
  assert.equal(definition.contextWindow, 32768);
  assert.equal(definition.maxTokens, 4096);
  // der Rest der Datei bleibt, wie er war
  assert.equal(cfg.agent, 'agent');
  assert.equal(cfg.agenda.zone, 'Europe/Berlin');
});

test('Ein großes Modell bekommt sein großes Fenster, die Antwort höchstens das halbe Fenster', () => {
  const gross = durableKonfiguration(UMGEBUNG, dateiVonFleLink(163840, 16384));
  assert.equal(haupt(gross).contextWindow, 163840);
  assert.equal(haupt(gross).maxTokens, 16384);
  const eng = durableKonfiguration(UMGEBUNG, dateiVonFleLink(8192, 8192));
  assert.equal(haupt(eng).contextWindow, 8192);
  assert.equal(haupt(eng).maxTokens, 4096);
});

test('Ohne den Abschnitt und bei unbrauchbaren Werten gelten die bisherigen Vorgaben', () => {
  for (const datei of [{}, { model: null }, { model: 'gross' }, { model: [32768] }, { model: {} }, { model: { contextWindow: 'viel', maxTokens: -1 } }, { model: { contextWindow: 0, maxTokens: 0 } }]) {
    const cfg = durableKonfiguration(UMGEBUNG, datei);
    assert.equal(haupt(cfg).contextWindow, 262144, JSON.stringify(datei));
    assert.equal(haupt(cfg).maxTokens, 16384, JSON.stringify(datei));
  }
  // nur eines der beiden genannt: das andere bleibt bei der Vorgabe
  const nurFenster = durableKonfiguration(UMGEBUNG, { model: { contextWindow: 65536 } });
  assert.equal(haupt(nurFenster).contextWindow, 65536);
  assert.equal(haupt(nurFenster).maxTokens, 16384);
});

test('Was pi_durable.provider selbst nennt, geht vor', () => {
  const cfg = durableKonfiguration(UMGEBUNG, { ...dateiVonFleLink(32768, 4096), pi_durable: { provider: { hausmodell: { contextWindow: 131072 } } } });
  assert.equal(haupt(cfg).contextWindow, 131072);
  assert.equal(haupt(cfg).maxTokens, 4096, 'nicht genannt: aus dem Abschnitt model');
});

test('Der volle Runner (nicht lokal) liest den Abschnitt nicht', () => {
  const cfg = konfigurationLaden({ ...dateiVonFleLink(32768, 4096), arbeitsbereiche: { standard: { pfad: '/tmp' } } }, {});
  assert.equal(cfg.pi_durable.lokal, false);
  assert.equal(haupt(cfg).contextWindow, 262144);
  assert.equal(haupt(cfg).maxTokens, 16384);
});
