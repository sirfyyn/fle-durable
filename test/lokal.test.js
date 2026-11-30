/**
 * lokal.test.js — der lokale Modus (FYOS_RUNNER_LOKAL=1, Vertrag des lokalen Runners der Hülle).
 *
 * Geprüft: Vorgaben (kein Hub, keine Knoten, kein Browser/Desktop/Eingang), Bindung nur an Loopback und nur mit Token,
 * `POST /api/ordner/erlauben` (nur lokal, sonst 404; dieselben Prüfungen wie die Ordnerwahl), Werkzeuge (nur Dateien/Befehle aus
 * dem Kern, Freigabe, Web; kein Hub, keine Knoten) und dass sich ohne den Schalter nichts ändert. Der echte Runner läuft mit einem Faux-Modell.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fauxProvider } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { Browser } from '../src/browser.js';
import { bindungPruefen, konfigurationLaden } from '../src/config.js';
import { Hub } from '../src/hub.js';
import { hubAufrufer, lokalerAufrufer, modellDefinition, modellListe } from '../src/models.js';
import { OrdnerFehler, wurzelHinzufuegen } from '../src/ordner.js';
import { baueRegistry } from '../src/registry.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lokal-test-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const eins = join(tmp, 'eins');
const zwei = join(tmp, 'zwei');
const arbeit = join(tmp, 'arbeit');
const nichtOrdner = join(tmp, 'datei.txt');

before(() => {
  for (const d of [eins, join(eins, 'unter'), zwei, arbeit]) mkdirSync(d, { recursive: true });
  writeFileSync(nichtOrdner, 'x');
  symlinkSync(zwei, join(tmp, 'link-zu-zwei'));
});

const lokalConfig = (name, extra = {}) =>
  konfigurationLaden(
    {
      arbeitsbereiche: { standard: { pfad: arbeit, titel: 'Test' } },
      pi_durable: { storage: join(tmp, `${name}.sqlite`), security: { token: TOKEN }, ...extra },
    },
    { FYOS_RUNNER_LOKAL: '1', FYOS_RUNNER_ORDNER_ERLAUBT: eins },
  );

async function mitServer(name, cfg, fn) {
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: 'hausmodell' }, { id: 'hausmodell-max' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const runner = new Runner(cfg, { models });
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (methode, pfad, { body, token = TOKEN } = {}) => {
    const r = await fetch(basis + pfad, {
      method: methode,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    await fn({ rufe, cfg, runner });
  } finally {
    await new Promise((ok) => server.close(ok));
    await runner.close().catch(() => {});
  }
}

test('Vorgaben des lokalen Modus: kein Hub, keine Knoten, kein Browser/Desktop/Eingang, Wurzeln aus der Umgebung', () => {
  const cfg = lokalConfig('vorgaben');
  assert.equal(cfg.pi_durable.lokal, true);
  assert.equal(cfg.hub, '');
  assert.equal(cfg.hub_agent_token, '');
  assert.equal(cfg.hintergrund_tor, null);
  assert.deepEqual(cfg.spielmodus, []);
  assert.deepEqual(cfg.pi_durable.nodes, []);
  assert.equal(cfg.pi_durable.proactive.enabled, false);
  assert.equal(cfg.pi_durable.egress.enabled, false);
  // Der Browser ist lokal an; ob das Werkzeug dazugehört, hängt daran, ob es auf dem Rechner einen gibt (test/browser-lokal.test.js).
  assert.equal(cfg.pi_durable.browser.enabled, true);
  assert.equal(cfg.pi_durable.desktop.enabled, false);
  assert.equal(cfg.pi_durable.gedaechtnis.an, false);
  assert.deepEqual(cfg.pi_durable.ordnerErlaubt, [eins]);
  assert.equal(modellListe(cfg)[0].name.startsWith('Lokales Modell'), true);
  // eine Modellanfrage darf lokal länger auf den Beginn der Antwort warten (Befund F16)
  assert.equal(cfg.pi_durable.model.zeitlimitS, 600);
});

test('Ohne den Schalter bleibt alles beim Alten (Hauptserver-Vorgaben, Route unbekannt)', async () => {
  const cfg = konfigurationLaden({ arbeitsbereiche: { standard: { pfad: arbeit } }, pi_durable: { storage: join(tmp, 'alt.sqlite'), security: { token: TOKEN } } }, {});
  assert.equal(cfg.pi_durable.lokal, false);
  assert.equal(cfg.hub, 'http://127.0.0.1:30840');
  assert.deepEqual(cfg.pi_durable.nodes, []); // Release 0.2: Knoten nur aus der Konfiguration
  assert.equal(cfg.pi_durable.proactive.enabled, true);
  assert.equal(modellListe(cfg)[0].name.startsWith('Hausmodell'), true);
  // Zeitlimit der Modellanfrage: Vorgabe wie bisher 180 s; einstellbar zwischen 30 und 3600 s, Unbrauchbares fällt auf die Vorgabe
  assert.equal(cfg.pi_durable.model.zeitlimitS, 180);
  const mit = (zeitlimitS) =>
    konfigurationLaden({ arbeitsbereiche: { standard: { pfad: arbeit } }, pi_durable: { storage: join(tmp, 'alt.sqlite'), security: { token: TOKEN }, model: { zeitlimitS } } }, {}).pi_durable.model.zeitlimitS;
  assert.deepEqual([mit(420), mit(5), mit(99999), mit(null), mit('quatsch')], [420, 30, 3600, 180, 180]);
});

test('Bindung: lokal nur Loopback und nur mit Token; ohne den Schalter unverändert', () => {
  const ok = { lokal: true, host: '127.0.0.1', security: { token: TOKEN } };
  assert.equal(bindungPruefen(ok).fehler, null);
  assert.match(bindungPruefen({ ...ok, host: '192.0.2.10' }).fehler, /nur an Loopback/);
  assert.match(bindungPruefen({ ...ok, host: '0.0.0.0' }).fehler, /nur an Loopback/);
  assert.match(bindungPruefen({ ...ok, security: { token: '' } }).fehler, /FYOS_RUNNER_TOKEN/);
  // Ohne lokalen Modus gilt weiter: LAN-Adresse mit langem Token ist erlaubt.
  assert.equal(bindungPruefen({ host: '192.0.2.10', security: { token: TOKEN } }).fehler, null);
});

test('wurzelHinzufuegen: gleiche Prüfungen wie die Ordnerwahl', async () => {
  const w = [];
  await wurzelHinzufuegen(w, eins);
  await wurzelHinzufuegen(w, `${eins}//`);
  assert.deepEqual(w, [eins], 'Doppelte fallen weg');
  await wurzelHinzufuegen(w, join(tmp, 'link-zu-zwei'));
  assert.deepEqual(w, [eins, join(tmp, 'link-zu-zwei')], 'der Pfad bleibt textlich, realpath wurde geprüft');
  const fehler = async (roh) => {
    try {
      await wurzelHinzufuegen([], roh);
    } catch (f) {
      assert.ok(f instanceof OrdnerFehler);
      return `${f.status}:${f.code}`;
    }
    return 'kein Fehler';
  };
  assert.equal(await fehler('relativ/pfad'), '400:ungueltig');
  assert.equal(await fehler(''), '400:ungueltig');
  assert.equal(await fehler(undefined), '400:ungueltig');
  assert.equal(await fehler(`${eins}\0x`), '400:ungueltig');
  assert.equal(await fehler('/'), '403:ausserhalb');
  assert.equal(await fehler('//'), '403:ausserhalb');
  assert.equal(await fehler(`${eins}/../zwei`), '403:ausserhalb');
  assert.equal(await fehler(join(tmp, 'gibtsnicht')), '404:nicht_gefunden');
  assert.equal(await fehler(nichtOrdner), '400:kein_ordner');
});

test('POST /api/ordner/erlauben: nimmt Ordner auf, danach wählbar und als Sitzungsordner nutzbar; Token Pflicht', async () => {
  await mitServer('erlauben', lokalConfig('erlauben'), async ({ rufe, cfg }) => {
    assert.deepEqual((await rufe('GET', '/api/ordner')).json.wurzeln, [eins]);
    // Ein Ordner außerhalb der Wurzeln wird abgelehnt, bis er erlaubt wird.
    assert.equal((await rufe('POST', '/api/gespraeche', { body: { ordner: zwei } })).status, 400);
    assert.equal((await rufe('GET', `/api/ordner?pfad=${encodeURIComponent(zwei)}`)).status, 403);

    const r = await rufe('POST', '/api/ordner/erlauben', { body: { pfad: zwei } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.wurzeln, [eins, zwei]);
    assert.deepEqual(cfg.pi_durable.ordnerErlaubt, [eins, zwei]);
    // Zweimal ist dasselbe.
    assert.deepEqual((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: zwei } })).json.wurzeln, [eins, zwei]);

    assert.equal((await rufe('GET', `/api/ordner?pfad=${encodeURIComponent(zwei)}`)).status, 200);
    const g = await rufe('POST', '/api/gespraeche', { body: { ordner: zwei } });
    assert.equal(g.status, 201);
    assert.equal(g.json.gespraech.agent.cwd, zwei);

    // Fehler: Status und Maschinenname wie bei der Ordnerwahl.
    const rel = await rufe('POST', '/api/ordner/erlauben', { body: { pfad: 'rel' } });
    assert.equal(rel.status, 400);
    assert.equal(rel.json.fehler, 'ungueltig');
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: '/' } })).status, 403);
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: join(tmp, 'gibtsnicht') } })).status, 404);
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: {} })).status, 400);
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: nichtOrdner } })).status, 400);
    assert.deepEqual(cfg.pi_durable.ordnerErlaubt, [eins, zwei], 'abgelehnte Pfade ändern nichts');

    // Ohne und mit falschem Token: 401, und es ändert sich nichts.
    const neu = join(tmp, 'eins', 'unter');
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: neu }, token: null })).status, 401);
    assert.equal((await rufe('POST', '/api/ordner/erlauben', { body: { pfad: neu }, token: 'falsch' })).status, 401);
    assert.deepEqual(cfg.pi_durable.ordnerErlaubt, [eins, zwei]);
    assert.equal((await rufe('GET', '/api/health', { token: null })).status, 401);
    assert.equal((await rufe('GET', '/api/health')).json.ok, true);
  });
});

test('POST /api/ordner/erlauben gibt es ohne lokalen Modus nicht (404)', async () => {
  const cfg = konfigurationLaden(
    {
      hub: 'http://hub.test',
      arbeitsbereiche: { standard: { pfad: arbeit, titel: 'Test' } },
      pi_durable: { storage: join(tmp, 'nichtlokal.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } },
    },
    { FYOS_RUNNER_ORDNER_ERLAUBT: eins },
  );
  await mitServer('nichtlokal', cfg, async ({ rufe }) => {
    const r = await rufe('POST', '/api/ordner/erlauben', { body: { pfad: zwei } });
    assert.equal(r.status, 404);
    assert.deepEqual((await rufe('GET', '/api/ordner')).json.wurzeln, [eins]);
  });
});

test('Werkzeuge im lokalen Modus: Freigabe, Web, Suchen und Skills; kein Hub, keine Knoten, kein Desktop; Browser nur, wenn es einen gibt', () => {
  const cfg = lokalConfig('werkzeuge');
  // Ob auf diesem Rechner ein Browser installiert ist, soll den Test nicht entscheiden: hier gibt es keinen.
  const ohneBrowser = (c) => new Browser(c, { quelle: () => null });
  const namen = baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), browser: ohneBrowser(cfg) }).extension.tools.map((t) => t.name);
  assert.deepEqual(namen.sort(), [
    'find',
    'freigabe_bitten',
    'grep',
    'hintergrund_ausgabe',
    'hintergrund_liste',
    'hintergrund_starten',
    'hintergrund_stoppen',
    'ls',
    'plan_vorlegen',
    'skill_lesen',
    'skill_suchen',
    'todo',
    'web_holen',
    'web_suchen',
  ]);
  // Mit offenem Harness (im Betrieb immer) kommt der Unteragent dazu (Paket A3, test/lokal-hintergrund.test.js).
  assert.ok(baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), harness: () => null, browser: ohneBrowser(cfg) }).extension.tools.some((t) => t.name === 'unteragent'));
  // Mit ausdrücklich eingetragener Hub-Adresse kommen die Hub-Werkzeuge dazu.
  const mitHub = lokalConfig('mithub', {});
  mitHub.hub = 'http://hub.test';
  const mehr = baueRegistry(mitHub, { hub: new Hub({ url: mitHub.hub }), browser: ohneBrowser(mitHub) }).extension.tools.map((t) => t.name);
  assert.ok(mehr.includes('hub_suchen') && mehr.includes('freigabe_bitten'));
  assert.ok(!mehr.some((n) => /^(knoten|browser|desktop)/.test(n)));
  // Gibt es einen Browser, gehört das Werkzeug dazu (Paket A6); Knoten und Desktop bleiben weg.
  const mitBrowser = baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), browser: new Browser(cfg, { quelle: () => ({ art: 'webkit', weg: null, herkunft: 'playwright' }) }) }).extension.tools.map((t) => t.name);
  assert.ok(mitBrowser.includes('browser'));
  assert.ok(!mitBrowser.some((n) => /^(knoten|desktop)/.test(n)));
});

test('Container: Wildcard nur mit FYOS_RUNNER_CONTAINER und Token, sonst weiter verboten', () => {
  const lang = 'x'.repeat(32);
  assert.equal(bindungPruefen({ host: '0.0.0.0', container: true, security: { token: lang } }).fehler, null);
  assert.match(bindungPruefen({ host: '0.0.0.0', container: true, security: { token: '' } }).fehler, /Token/);
  assert.match(bindungPruefen({ host: '0.0.0.0', security: { token: lang } }).fehler, /keine Wildcard/);
  const cfg = konfigurationLaden({}, { FYOS_RUNNER_CONTAINER: '1', FYOS_RUNNER_HOST: '0.0.0.0' });
  assert.equal(cfg.pi_durable.container, true);
});

test('Der lokale Einstieg nennt sich dem Modellserver mit X-Aufrufer; Ginnys Runner sendet den Kopf nicht (Mangel F8)', () => {
  assert.deepEqual(modellDefinition(lokalConfig('aufrufer'), 'm', 'M').headers, { 'X-Aufrufer': 'agent-lokal' });
  // Einstellbar; Leerraum, Steuerzeichen und Nicht-ASCII fallen weg, höchstens 60 Zeichen.
  assert.equal(lokalerAufrufer(lokalConfig('aufrufer-eigen', { aufrufer: 'mac-agent' })), 'mac-agent');
  assert.equal(lokalerAufrufer(lokalConfig('aufrufer-roh', { aufrufer: ' mäc agent\n' })), 'mcagent');
  assert.equal(lokalerAufrufer(lokalConfig('aufrufer-lang', { aufrufer: 'x'.repeat(200) })).length, 60);
  const hauptserver = konfigurationLaden({}, {});
  assert.equal(lokalerAufrufer(hauptserver), null);
  assert.equal(modellDefinition(hauptserver, 'hausmodell', 'Hausmodell').headers, undefined);
});

test('Am Hub meldet sich der lokale Einstieg unter eigenem Namen (X-Hub-Caller, Nr. 1046), der volle Runner als <agent>-runner (Nr. 1109)', async () => {
  const lokal = lokalConfig('hub-name');
  lokal.hub = 'http://hub.test';
  const r = new Runner(lokal, {});
  assert.equal(r.hub.aufrufer, 'agent-lokal');
  assert.equal(r.hub.kopf({}, '/hub/call')['X-Hub-Caller'], 'agent-lokal');
  assert.equal(r.hub.kopf({}, '/hub/call').Authorization, undefined, 'die Werkzeug-Schiene braucht kein Token');
  // derselbe einstellbare Name wie am Modellserver
  const eigen = lokalConfig('hub-name-eigen', { aufrufer: 'mac-agent' });
  eigen.hub = 'http://hub.test';
  assert.equal(new Runner(eigen, {}).hub.kopf()['X-Hub-Caller'], 'mac-agent');
  // Der volle Runner: bis 13.11.2026 ohne Kopf (im Audit-Log `rest:node`, nicht zählbar), seitdem `<agent>-runner`; `aus` schaltet zurück.
  const voll = konfigurationLaden({ hub: 'http://hub.test' }, {});
  const hubVoll = new Hub({ url: voll.hub, agent: voll.agent, aufrufer: hubAufrufer(voll) });
  assert.equal(hubVoll.kopf()['X-Hub-Caller'], 'persona-runner');
  assert.equal(lokalerAufrufer(voll), null, 'am Modellserver bleibt der volle Runner ohne X-Aufrufer');
  const ohne = konfigurationLaden({ hub: 'http://hub.test' }, { FYOS_HUB_AUFRUFER: 'aus' });
  assert.equal(new Hub({ url: ohne.hub, agent: ohne.agent, aufrufer: hubAufrufer(ohne) }).kopf()['X-Hub-Caller'], undefined);
  // Ein Aufruf darf einen eigenen Namen und eine Art mitgeben (Vorabruf: persona-vorab, abfrage); der gewinnt gegen den des Clients.
  const gesendet = [];
  const altFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    gesendet.push(init.headers);
    return new Response(JSON.stringify({ ok: true, result: { treffer: [] } }), { status: 200 });
  };
  try {
    await hubVoll.aufrufen('wissen.suchen', { q: 'x' }, { kopf: { 'X-Hub-Caller': 'persona-vorab', 'X-Hub-Art': 'abfrage' } });
    await hubVoll.aufrufen('wissen.suchen', { q: 'x' });
  } finally {
    globalThis.fetch = altFetch;
  }
  assert.equal(gesendet[0]['X-Hub-Caller'], 'persona-vorab');
  assert.equal(gesendet[0]['X-Hub-Art'], 'abfrage');
  assert.equal(gesendet[0]['Content-Type'], 'application/json');
  assert.equal(gesendet[1]['X-Hub-Caller'], 'persona-runner');
  assert.equal(gesendet[1]['X-Hub-Art'], undefined);
});

test('GET /api/werkzeuge ohne Hub: leere Liste statt 500, das Schema eines Werkzeugs 404 (Mangel F7)', async () => {
  await mitServer('werkzeuge-ohne-hub', lokalConfig('werkzeuge-ohne-hub'), async ({ rufe }) => {
    const liste = await rufe('GET', '/api/werkzeuge');
    assert.equal(liste.status, 200);
    assert.deepEqual(liste.json.werkzeuge, []);
    assert.equal((await rufe('GET', '/api/werkzeuge/haus.licht')).status, 404);
  });
});

test('Lokal mit eingetragenem Hub: seine Werkzeuge sind da, die Arbeitsbereiche werden ihm nicht gemeldet (Lücke L2)', async () => {
  const cfg = lokalConfig('mit-hub-start');
  cfg.hub = 'http://hub.test';
  let gemeldet = 0;
  const hub = {
    konfiguriert: true,
    bereicheMelden: async () => {
      gemeldet += 1;
      return { ok: true };
    },
    suchen: async () => [{ name: 'skills.suchen' }],
    schema: async () => ({ name: 'skills.suchen' }),
    aufrufen: async () => ({ ok: true, result: {} }),
    gesundheit: async () => ({ ok: true }),
  };
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: 'hausmodell' }, { id: 'hausmodell-max' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const runner = new Runner(cfg, { models, hub });
  await runner.start();
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(gemeldet, 0, 'der lokale Einstieg gehört nicht in die Agentenliste des Hubs');
    assert.deepEqual(await runner.werkzeuge(''), [{ name: 'skills.suchen' }]);
    assert.deepEqual(await runner.werkzeugSchema('skills.suchen'), { name: 'skills.suchen' });
  } finally {
    await runner.close().catch(() => {});
  }
});

test('Anpinnen: PATCH angepinnt hält eine Sitzung in der Liste fest, ändert sonst nichts und lässt sich lösen (Paket B1)', async () => {
  await mitServer('anpinnen', lokalConfig('anpinnen'), async ({ rufe }) => {
    const a = (await rufe('POST', '/api/gespraeche', { body: { titel: 'wichtig', ordner: eins } })).json.gespraech;
    const b = (await rufe('POST', '/api/gespraeche', { body: { titel: 'nebenbei', ordner: eins } })).json.gespraech;
    const eintrag = async (id) => (await rufe('GET', '/api/gespraeche')).json.gespraeche.find((g) => g.id === id);
    assert.equal((await eintrag(a.id)).angepinnt, false);
    const p = await rufe('PATCH', `/api/gespraech/${a.id}`, { body: { angepinnt: true } });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(p.json.gespraech.meta.angepinnt, true);
    assert.deepEqual(p.json.gespraech.agent, a.agent, 'Anpinnen stellt den Agenten nicht um');
    assert.equal((await eintrag(a.id)).angepinnt, true);
    assert.equal((await eintrag(a.id)).titel, 'wichtig');
    assert.equal((await eintrag(b.id)).angepinnt, false);
    // Umbenennen behält die Nadel, Lösen nimmt sie weg.
    await rufe('PATCH', `/api/gespraech/${a.id}`, { body: { titel: 'sehr wichtig' } });
    assert.deepEqual([(await eintrag(a.id)).titel, (await eintrag(a.id)).angepinnt], ['sehr wichtig', true]);
    await rufe('PATCH', `/api/gespraech/${a.id}`, { body: { angepinnt: false } });
    assert.equal((await eintrag(a.id)).angepinnt, false);
  });
});

test('Modell aus FYOS_MODELL_* wie im Installer', () => {
  const cfg = konfigurationLaden({}, { FYOS_MODELL_BASIS_URL: 'http://modell:8080/v1/', FYOS_MODELL_NAME: 'mein-modell', FYOS_MODELL_SCHLUESSEL: 'geheim' });
  assert.equal(cfg.pi_durable.model.baseUrl, 'http://modell:8080/v1');
  assert.equal(cfg.pi_durable.model.default, 'mein-modell');
  assert.equal(cfg.pi_durable.model.max, 'mein-modell');
  assert.equal(cfg.pi_durable.model.apiKey, 'geheim');
});
