/**
 * Der Browser des Agenten im lokalen Einstieg (src/browser.js, Paket A6): woher er kommt, welche Adressen er öffnet, was die
 * Oberfläche über die Wege /api/browser bekommt und was der Mensch dort bedienen kann.
 *
 * Kein echter Browser: die Maschine von Playwright ist gestellt (sie merkt sich, was mit ihr geschah). So laufen die Tests
 * auf jedem Rechner gleich, ob dort ein Browser installiert ist oder nicht.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { Browser, browserQuelle, browserWerkzeuge, zielLokal } from '../src/browser.js';
import { durableKonfiguration } from '../src/durable.js';
import { einordnen } from '../src/modus.js';
import { baueRegistry } from '../src/registry.js';
import { Hub } from '../src/hub.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'browser-lokal-')));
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

function lokalKonfig(name, extra = {}) {
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: join(tmp, name), FYOS_RUNNER_PROAKTIV: '0' },
    {
      arbeitsbereiche: { standard: { pfad: join(tmp, name), titel: 'Test' } },
      pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, sprache: 'de', browser: { userDataDir: join(tmp, name, 'profil'), screenshotDir: join(tmp, name, 'bilder'), ...extra } },
    },
  );
  return { cfg, ordner };
}

/** Eine gestellte Maschine: merkt sich jeden Schritt in `protokoll`; das Bild einer Seite sind drei JPEG-Bytes und ihre Adresse. */
function gestellt(protokoll, name) {
  return {
    launchPersistentContext: async (profil, optionen) => {
      protokoll.push(['start', name, profil, optionen]);
      const hoerer = {};
      const rahmen = {};
      const seite = {
        adresse: 'about:blank',
        zu: false,
        url: () => seite.adresse,
        title: async () => `Titel ${seite.adresse}`,
        isClosed: () => seite.zu,
        on: (art, fn) => void (hoerer[art] ??= []).push(fn),
        melde: (art, wert) => (hoerer[art] ?? []).forEach((f) => f(wert)),
        mainFrame: () => rahmen,
        goto: async (url) => {
          protokoll.push(['goto', url]);
          seite.adresse = url;
          seite.melde('framenavigated', rahmen);
        },
        goBack: async () => void protokoll.push(['zurueck']),
        goForward: async () => void protokoll.push(['vor']),
        reload: async () => void protokoll.push(['neu']),
        waitForLoadState: async () => {},
        waitForTimeout: async () => {},
        screenshot: async () => Buffer.from([0xff, 0xd8, 0xff, ...Buffer.from(seite.adresse)]),
        mouse: { click: async (x, y) => void protokoll.push(['klick', x, y]), wheel: async (dx, dy) => void protokoll.push(['rad', dx, dy]) },
        keyboard: { type: async (t) => void protokoll.push(['tippen', t]), press: async (t) => void protokoll.push(['taste', t]) },
        locator: (auswahl) => ({
          innerText: async () => `Inhalt von ${seite.adresse}`,
          nth: () => ({ click: async () => void protokoll.push(['klick-auf', auswahl]), fill: async (t) => void protokoll.push(['fuellen', auswahl, t]) }),
        }),
        getByText: (t) => ({ nth: () => ({ click: async () => void protokoll.push(['klick-text', t]) }) }),
        evaluate: async () => [],
      };
      const kontext = {
        seite,
        pages: () => [seite],
        newPage: async () => seite,
        setDefaultTimeout: () => {},
        on: () => {},
        close: async () => {
          protokoll.push(['zu']);
          seite.zu = true;
        },
      };
      protokoll.kontext = kontext;
      return kontext;
    },
  };
}
const mitBrowser = (cfg, protokoll, quelle = { art: 'webkit', weg: null, herkunft: 'playwright' }) =>
  new Browser(cfg, { starter: { chromium: gestellt(protokoll, 'chromium'), webkit: gestellt(protokoll, 'webkit') }, quelle: () => quelle });

test('browserQuelle: eingestellter Pfad, installierter Chromium-Browser, dann die Ablage von Playwright; sonst keiner', () => {
  const ohne = { gibtEs: () => false, liste: () => [], heim: '/heim', plattform: 'darwin', env: {} };
  assert.equal(browserQuelle({}, ohne), null);
  assert.deepEqual(browserQuelle({ executablePath: '/opt/eigener' }, ohne), { art: 'chromium', weg: '/opt/eigener', herkunft: 'einstellung' });
  assert.deepEqual(browserQuelle({ executablePath: '/opt/eigener', engine: 'webkit' }, ohne).art, 'webkit');
  // installiert, auch im Programme-Ordner des Menschen
  const edge = '/heim/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  assert.deepEqual(browserQuelle({}, { ...ohne, gibtEs: (p) => p === edge }), { art: 'chromium', weg: edge, herkunft: 'installiert' });
  // Ablage von Playwright: Chromium (auch nur die Headless-Shell) vor WebKit; der Ordner hängt am Betriebssystem
  const orte = [];
  const ablage = (namen) => ({ ...ohne, liste: (o) => (orte.push(o), namen) });
  assert.deepEqual(browserQuelle({}, ablage(['webkit-2370', 'ffmpeg-1013'])), { art: 'webkit', weg: null, herkunft: 'playwright' });
  assert.deepEqual(browserQuelle({}, ablage(['webkit-2370', 'chromium_headless_shell-1248'])), { art: 'chromium', weg: null, herkunft: 'playwright' });
  assert.deepEqual(browserQuelle({ engine: 'webkit' }, ablage(['webkit-2370', 'chromium-1248'])).art, 'webkit');
  assert.equal(browserQuelle({ engine: 'chromium' }, ablage(['webkit-2370'])), null, 'eine festgelegte Art nimmt keine andere');
  assert.equal(orte[0], '/heim/Library/Caches/ms-playwright');
  browserQuelle({}, { ...ablage([]), plattform: 'linux' });
  assert.equal(orte.at(-1), '/heim/.cache/ms-playwright');
  browserQuelle({}, { ...ablage([]), plattform: 'linux', env: { PLAYWRIGHT_BROWSERS_PATH: '/eigene/ablage' } });
  assert.equal(orte.at(-1), '/eigene/ablage');
  // ein nicht lesbarer Ordner ist kein Fehler
  assert.equal(browserQuelle({}, { ...ohne, liste: () => { throw new Error('gibt es nicht'); } }), null);
  // Nennt Playwright den Pfad seiner Maschine, zählt nur der: eine ältere Fassung in der Ablage (nach einem Update) ist kein Browser
  const erwartet = { webkit: '/ablage/webkit-9999/pw_run.sh', chromium: '/ablage/chromium-7777/chrome' };
  const programm = (art) => erwartet[art];
  assert.equal(browserQuelle({}, { ...ablage(['webkit-2370', 'chromium-1248']), programm }), null, 'alte Fassungen liegen da, die passende nicht');
  assert.deepEqual(browserQuelle({}, { ...ablage(['webkit-9999']), gibtEs: (p) => p === erwartet.webkit, programm }), { art: 'webkit', weg: null, herkunft: 'playwright' });
  assert.deepEqual(browserQuelle({}, { ...ablage(['chromium-7777']), gibtEs: (p) => p === erwartet.chromium, programm }).art, 'chromium');
  // die Headless-Shell hat keinen solchen Pfad und gilt weiter am Ordnernamen; ein Fehler beim Fragen fällt auf den Ordnernamen zurück
  assert.deepEqual(browserQuelle({}, { ...ablage(['chromium_headless_shell-1248']), programm }).art, 'chromium');
  assert.deepEqual(browserQuelle({}, { ...ablage(['webkit-2370']), programm: () => { throw new Error('unbekannt'); } }).art, 'webkit');
  // die Klasse reicht den Pfad der echten Bibliothek durch; eine gestellte Maschine nennt keinen
  const gesehen = [];
  const b = new Browser(lokalKonfig('quelle').cfg, { starter: { webkit: { executablePath: () => '/ablage/webkit-1/pw_run.sh' }, chromium: {} }, quelle: (_b, o) => (gesehen.push([o.programm('webkit'), o.programm('chromium')]), null) });
  assert.equal(b.verfuegbar(), false);
  assert.deepEqual(gesehen, [['/ablage/webkit-1/pw_run.sh', null]]);
});

test('zielLokal: localhost ohne Schema, Dateien nur im Ordner der Sitzung und in freigegebenen Ordnern, sonst wie bisher', () => {
  const { ordner } = lokalKonfig('ziel');
  writeFileSync(join(ordner, 'seite.html'), '<h1>da</h1>');
  mkdirSync(join(ordner, 'bau'), { recursive: true });
  writeFileSync(join(ordner, 'bau', 'index.html'), '<h1>bau</h1>');
  const fremd = join(tmp, 'fremd');
  mkdirSync(fremd, { recursive: true });
  writeFileSync(join(fremd, 'geheim.html'), 'x');
  const o = { ordner, wurzeln: [] };
  assert.equal(zielLokal('localhost:5173/app', o), 'http://localhost:5173/app');
  assert.equal(zielLokal('127.0.0.1:8080', o), 'http://127.0.0.1:8080');
  assert.equal(zielLokal('https://example.com/a', o), 'https://example.com/a');
  assert.equal(zielLokal('example.com', o), 'https://example.com');
  // relativ zum Ordner der Sitzung, absolut und als file:-Adresse
  assert.equal(zielLokal('seite.html', o), pathToFileURL(join(ordner, 'seite.html')).href);
  assert.equal(zielLokal('bau/index.html', o), pathToFileURL(join(ordner, 'bau', 'index.html')).href);
  assert.equal(zielLokal(join(ordner, 'seite.html'), o), pathToFileURL(join(ordner, 'seite.html')).href);
  assert.equal(zielLokal(pathToFileURL(join(ordner, 'seite.html')).href, o), pathToFileURL(join(ordner, 'seite.html')).href);
  // außerhalb: nein; mit freigegebenem Ordner: ja; über .. hinaus: nein
  assert.throws(() => zielLokal(join(fremd, 'geheim.html'), o), /nur im Ordner der Sitzung/);
  assert.throws(() => zielLokal('../../fremd/geheim.html', o), /nur im Ordner der Sitzung/);
  assert.equal(zielLokal(join(fremd, 'geheim.html'), { ordner, wurzeln: [fremd] }), pathToFileURL(join(fremd, 'geheim.html')).href);
  assert.throws(() => zielLokal(pathToFileURL(join(ordner, 'fehlt.html')).href, o), /Datei nicht gefunden/);
  assert.throws(() => zielLokal('', o), /url fehlt/);
  assert.throws(() => zielLokal('ftp://example.com/x', o), /Nur http, https und about/);
});

test('Vorgaben lokal: Browser an, kleineres Fenster, schließt nach fünf Minuten ohne Benutzung; der volle Runner bleibt', () => {
  const { cfg } = lokalKonfig('vorgaben');
  assert.deepEqual([cfg.pi_durable.browser.enabled, cfg.pi_durable.browser.viewport, cfg.pi_durable.browser.leerlauf_min, cfg.pi_durable.browser.headless], [true, { width: 1280, height: 800 }, 5, true]);
  const voll = konfigurationLaden({ arbeitsbereiche: { standard: { pfad: tmp } }, pi_durable: { storage: join(tmp, 'voll.sqlite'), security: { token: TOKEN } } }, {});
  assert.deepEqual([voll.pi_durable.browser.enabled, voll.pi_durable.browser.viewport, voll.pi_durable.browser.leerlauf_min], [true, { width: 1440, height: 900 }, undefined]);
  // Startoptionen: lokal mit Sandbox und in der Sprache der Oberfläche, WebKit ohne Chromium-Schalter; voll wie bisher
  const lokal = new Browser(cfg, { quelle: () => null });
  const c = lokal.startOptionen({ art: 'chromium', umgebung: { PATH: '/bin', MEIN_TOKEN: 'geheim' } });
  assert.deepEqual([c.headless, c.locale, c.acceptDownloads, c.viewport], [true, 'de-DE', false, { width: 1280, height: 800 }]);
  assert.ok(!c.args.includes('--no-sandbox'), 'die Sandbox des Browsers bleibt an');
  assert.deepEqual(c.env, { PATH: '/bin' }, 'der Browser erbt kein Token');
  assert.equal(lokal.startOptionen({ art: 'webkit', umgebung: {} }).args, undefined);
  const alt = new Browser(voll).startOptionen({ umgebung: {} });
  assert.ok(alt.args.includes('--no-sandbox') && alt.locale === 'de-DE' && alt.timezoneId === 'Europe/Berlin' && alt.acceptDownloads === true);
});

test('Stand, Bild und Bedienung durch den Menschen: startet erst beim Öffnen, Klick im Fenster, nur bekannte Tasten', async () => {
  const { cfg, ordner } = lokalKonfig('mensch');
  writeFileSync(join(ordner, 'seite.html'), '<h1>da</h1>');
  const protokoll = [];
  const b = mitBrowser(cfg, protokoll);
  // vor dem ersten Öffnen: verfügbar, aber nicht gestartet, kein Bild
  const vorher = await b.stand();
  assert.deepEqual([vorher.verfuegbar, vorher.laeuft, vorher.art, vorher.herkunft, vorher.url, vorher.breite, vorher.hoehe, vorher.grund], [true, false, 'webkit', 'playwright', null, 1280, 800, null]);
  assert.equal(await b.bildRoh(), null);
  assert.equal(protokoll.length, 0, 'nichts gestartet');

  await b.mensch({ aktion: 'oeffnen', url: 'seite.html' }, { ordner });
  assert.deepEqual(protokoll[0].slice(0, 3), ['start', 'webkit', join(tmp, 'mensch', 'profil')]);
  assert.equal(protokoll[0][3].args, undefined, 'WebKit bekommt keine Chromium-Schalter');
  const datei = pathToFileURL(join(ordner, 'seite.html')).href;
  assert.deepEqual(protokoll[1], ['goto', datei]);
  const stand = await b.stand();
  assert.deepEqual([stand.laeuft, stand.url, stand.titel], [true, datei, `Titel ${datei}`]);
  const bild = await b.bildRoh();
  assert.deepEqual([bild.typ, Buffer.from(bild.base64, 'base64').subarray(3).toString(), bild.kenn.length], ['image/jpeg', datei, 16]);
  assert.equal((await b.bildRoh()).kenn, bild.kenn, 'dieselbe Seite, dieselbe Kennung');

  // Klick und Rad bleiben im Fenster der Seite, Text ist begrenzt
  await b.mensch({ aktion: 'klick', x: 640.4, y: 99999 });
  await b.mensch({ aktion: 'scroll', dx: 0, dy: 99999 });
  await b.mensch({ aktion: 'tippen', text: 'hallo' });
  await b.mensch({ aktion: 'taste', taste: 'Enter' });
  await b.mensch({ aktion: 'taste', taste: 'Meta+ArrowLeft' });
  await b.mensch({ aktion: 'zurueck' });
  await b.mensch({ aktion: 'vor' });
  await b.mensch({ aktion: 'neu' });
  assert.deepEqual(protokoll.slice(2), [['klick', 640, 800], ['rad', 0, 5000], ['tippen', 'hallo'], ['taste', 'Enter'], ['taste', 'Meta+ArrowLeft'], ['zurueck'], ['vor'], ['neu']]);
  await assert.rejects(b.mensch({ aktion: 'taste', taste: 'Enter; rm' }), /Taste kennt die Oberfläche nicht/);
  await assert.rejects(b.mensch({ aktion: 'quatsch' }), /Unbekannte Aktion/);
  // eine Datei außerhalb des Ordners der Sitzung öffnet auch der Mensch hier nicht
  mkdirSync(join(tmp, 'mensch-fremd'), { recursive: true });
  writeFileSync(join(tmp, 'mensch-fremd', 'x.html'), 'x');
  await assert.rejects(b.mensch({ aktion: 'oeffnen', url: join(tmp, 'mensch-fremd', 'x.html') }, { ordner }), /nur im Ordner der Sitzung/);
  assert.ok(!protokoll.some((p) => p[0] === 'goto' && String(p[1]).includes('mensch-fremd')));
  // ein Fehler hält die Reihe nicht an
  await b.mensch({ aktion: 'schliessen' });
  assert.deepEqual(protokoll.at(-1), ['zu']);
  assert.equal((await b.stand()).laeuft, false);

  // kein Browser auf dem Rechner: der Stand sagt, was zu tun ist; abgeschaltet: ebenso
  const keiner = new Browser(cfg, { quelle: () => null });
  const k = await keiner.stand();
  assert.deepEqual([k.verfuegbar, k.laeuft], [false, false]);
  assert.match(k.grund, /Kein Browser gefunden.*npx playwright install webkit/);
  await assert.rejects(keiner.mensch({ aktion: 'oeffnen', url: 'localhost:1' }), /Kein Browser gefunden/);
  const aus = new Browser(lokalKonfig('aus', { enabled: false }).cfg, { quelle: () => ({ art: 'chromium', weg: null, herkunft: 'installiert' }) });
  assert.deepEqual([(await aus.stand()).verfuegbar, (await aus.stand()).grund], [false, 'Der Browser ist in der Konfiguration abgeschaltet.']);
});

test('Werkzeug lokal: Dateien im Sitzungsordner, Fehler der Konsole im Text, Bild nur für den Menschen (außer es ist eingeschaltet)', async () => {
  const { cfg, ordner } = lokalKonfig('werkzeug');
  writeFileSync(join(ordner, 'index.html'), '<h1>da</h1>');
  const protokoll = [];
  const b = mitBrowser(cfg, protokoll, { art: 'chromium', weg: null, herkunft: 'playwright' });
  const [w] = browserWerkzeuge({ cfg, browser: b, lokal: true, cwdFuer: async () => ordner });
  assert.match(w.description, /der Mensch sieht ihn in der Oberfläche mit/);
  assert.match(w.description, /Datei im Ordner der Sitzung/);
  assert.ok(!/hub_suchen|FYOS-Wissen/.test(w.description), 'kein Verweis auf einen Hub');
  const ruf = (p) => w.execute(p, { conversationId: 7 }, {});

  const auf = await ruf({ aktion: 'oeffnen', url: 'index.html' });
  const datei = pathToFileURL(join(ordner, 'index.html')).href;
  assert.deepEqual(protokoll[0].slice(0, 2), ['start', 'chromium']);
  assert.ok(protokoll[0][3].args.includes('--no-first-run'));
  assert.deepEqual(protokoll[1], ['goto', datei]);
  assert.equal(JSON.parse(auf.output[0].text).url, datei);
  assert.equal('konsolenfehler' in JSON.parse(auf.output[0].text), false);
  // die Seite meldet Fehler: sie stehen im Text, bis neu geladen wird
  protokoll.kontext.seite.melde('console', { type: () => 'error', text: () => 'Uncaught TypeError: x is undefined' });
  protokoll.kontext.seite.melde('console', { type: () => 'log', text: () => 'nur ein Hinweis' });
  protokoll.kontext.seite.melde('pageerror', new Error('Skript nicht geladen'));
  const text = JSON.parse((await ruf({ aktion: 'text' })).output[0].text);
  assert.deepEqual(text.konsolenfehler, ['Uncaught TypeError: x is undefined', 'Skript nicht geladen']);
  // sehen: ohne Bild ans Modell, mit dem Hinweis, wie es die Seite prüft
  const sehen = await ruf({ aktion: 'sehen' });
  assert.equal(sehen.output.length, 1);
  assert.match(sehen.output[0].text, /^Bildschirmfoto: .*bilder.*\nDer Mensch sieht die Seite in der Oberfläche\. Du bekommst hier kein Bild/);
  assert.match(sehen.output[0].text, /konsolenfehler/);
  assert.equal((await ruf({ aktion: 'klicken', text: 'Los', bild: true })).output.length, 1);
  await ruf({ aktion: 'oeffnen', url: 'localhost:5173' });
  assert.deepEqual(protokoll.at(-1), ['goto', 'http://localhost:5173']);
  assert.equal('konsolenfehler' in JSON.parse((await ruf({ aktion: 'text' })).output[0].text), false, 'nach dem Laden beginnt die Liste neu');
  await assert.rejects(ruf({ aktion: 'oeffnen', url: '/etc/hosts' }), /nur im Ordner der Sitzung/);

  // mit eingeschaltetem Bild bekommt das Modell es wie im vollen Runner
  const k2 = lokalKonfig('werkzeug-bild', { bildAnsModell: true });
  const p2 = [];
  const [w2] = browserWerkzeuge({ cfg: k2.cfg, browser: mitBrowser(k2.cfg, p2), lokal: true, cwdFuer: async () => k2.ordner });
  const s2 = await w2.execute({ aktion: 'sehen' }, { conversationId: 1 }, {});
  assert.deepEqual(s2.output.map((x) => x.type), ['text', 'image']);
});

test('Werkzeugliste lokal: browser nur, wenn es auf dem Rechner einen Browser gibt; Modus: ansehen ja, bedienen fragt', async () => {
  const { cfg } = lokalKonfig('liste');
  const namen = (browser) => baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), browser }).extension.tools.map((t) => t.name);
  assert.equal(namen(new Browser(cfg, { quelle: () => null })).includes('browser'), false);
  assert.equal(namen(mitBrowser(cfg, [])).includes('browser'), true);
  const e = (args) => einordnen({ name: 'browser', arguments: args });
  for (const aktion of ['oeffnen', 'sehen', 'text', 'scrollen', 'zurueck', 'schliessen']) assert.deepEqual(await e({ aktion }), { aendert: false }, aktion);
  const klick = await e({ aktion: 'klicken', text: 'Jetzt kaufen' });
  assert.deepEqual([klick.aendert, klick.schluessel, klick.aktion], [true, 'werkzeug:browser', 'Im Browser klicken: Jetzt kaufen']);
  assert.equal((await e({ aktion: 'tippen', selector: '#name', eingabe: 'x' })).aktion, 'Im Browser tippen: #name');
  assert.equal((await e({ aktion: 'js', code: 'document.title' })).aktion, 'Im Browser JavaScript ausführen');
  assert.equal((await e({ aktion: 'taste', taste: 'Enter' })).aktion, 'Im Browser eine Taste drücken: Enter');
});

test('Wege für die Oberfläche: Stand, Bild mit Kennung, Bedienung; im Plan-Modus sieht der Agent an, klickt aber nicht', async () => {
  const { cfg, ordner } = lokalKonfig('wege');
  writeFileSync(join(ordner, 'seite.html'), '<h1>da</h1>');
  const protokoll = [];
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  const schritte = [['browser', { aktion: 'oeffnen', url: 'seite.html' }], ['browser', { aktion: 'klicken', text: 'Senden' }]];
  faux.setResponses(
    Array.from({ length: 8 }, () => (context) => {
      const n = context.messages.filter((x) => x.role === 'toolResult').length;
      if (n < schritte.length) return fauxAssistantMessage([fauxToolCall(schritte[n][0], schritte[n][1])], { stopReason: 'toolUse' });
      return fauxAssistantMessage('ENDE');
    }),
  );
  const runner = new Runner(cfg, { models, browser: mitBrowser(cfg, protokoll) });
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const rufe = async (methode, pfad, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${pfad}`, {
      method: methode,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/browser`)).status, 401, 'ohne Token nichts');
    const vorher = await rufe('GET', '/api/browser');
    assert.deepEqual([vorher.status, vorher.json.browser.verfuegbar, vorher.json.browser.laeuft], [200, true, false]);
    const leer = await rufe('GET', '/api/browser/bild');
    assert.deepEqual([leer.json.browser.laeuft, leer.json.browser.bild], [false, null]);
    assert.equal(protokoll.length, 0, 'ein Blick auf den Stand startet den Browser nicht');

    // der Mensch öffnet eine Datei der sichtbaren Sitzung
    const a = await runner.neuesGespraech({ titel: 'browser', ordner, modus: 'planen' });
    const auf = await rufe('POST', '/api/browser/aktion', { aktion: 'oeffnen', url: 'seite.html', gespraech: a.id });
    const datei = pathToFileURL(join(ordner, 'seite.html')).href;
    assert.deepEqual([auf.status, auf.json.browser.laeuft, auf.json.browser.url, auf.json.browser.typ], [200, true, datei, 'image/jpeg']);
    assert.equal(Buffer.from(auf.json.browser.bild, 'base64').subarray(3).toString(), datei);
    // dasselbe Bild kommt nicht noch einmal
    const gleich = await rufe('GET', `/api/browser/bild?kenn=${auf.json.browser.kenn}`);
    assert.deepEqual([gleich.json.browser.unveraendert, 'bild' in gleich.json.browser], [true, false]);
    const klick = await rufe('POST', '/api/browser/aktion', { aktion: 'klick', x: 10, y: 20 });
    assert.equal(klick.status, 200);
    assert.deepEqual(protokoll.at(-1), ['klick', 10, 20]);
    assert.deepEqual([(await rufe('POST', '/api/browser/aktion', {})).status, (await rufe('POST', '/api/browser/aktion', { aktion: 'taste', taste: 'x y' })).status], [400, 400]);

    // der Agent im Plan-Modus: öffnen läuft, klicken wird abgewiesen
    await runner.sende(a.id, 'bitte ansehen');
    const ergebnisse = await bis(async () => {
      const e = (await runner.ansicht(a.id, { voll: true })).entries.flatMap((x) => x.model ?? []);
      return e.some((m) => m.role === 'assistant' && textVon(m) === 'ENDE') ? e.filter((m) => m.role === 'toolResult') : null;
    }, 'Zug zu Ende');
    assert.deepEqual(ergebnisse.map((m) => m.isError), [false, true]);
    assert.match(textVon(ergebnisse[1]), /PLAN-MODUS: Im Browser klicken: Senden/);
    assert.ok(!protokoll.some((p) => p[0] === 'klick-text'), 'der Klick des Agenten lief nicht');

    const zu = await rufe('POST', '/api/browser/aktion', { aktion: 'schliessen' });
    assert.deepEqual([zu.status, zu.json.browser.laeuft], [200, false]);
  } finally {
    await new Promise((ok) => server.close(ok));
    await runner.close().catch(() => {});
  }

  // der volle Runner kennt die Wege nicht
  const voll = konfigurationLaden(
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'wege', 'voll.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } },
    {},
  );
  const r2 = new Runner(voll, { models });
  await r2.start();
  const s2 = erstelleServer({ runner: r2, cfg: voll });
  await new Promise((ok) => s2.listen(0, '127.0.0.1', ok));
  try {
    const r = await fetch(`http://127.0.0.1:${s2.address().port}/api/browser`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(r.status, 404);
  } finally {
    await new Promise((ok) => s2.close(ok));
    await r2.close().catch(() => {});
  }
});
