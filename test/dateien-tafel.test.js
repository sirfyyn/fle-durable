/**
 * Dateisuche und Punkt-Dateien für die Tafel „Dateien“ der Oberfläche (lokaler Einstieg):
 * `dateiLister` und `dateienSuchen` (src/dateisuche.js), `ordnerAuflisten` mit `versteckt` (src/ordner.js),
 * `GET /api/gespraech/<id>/dateien?q=` und `GET /api/ordner?…&versteckt=1` (src/server.js, src/runner.js).
 *
 * Der echte Runner mit einem Faux-Modell; der volle Runner kennt beides nicht und bleibt, wie er ist.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { dateiLister, dateienSuchen } from '../src/dateisuche.js';
import { durableKonfiguration } from '../src/durable.js';
import { ordnerAuflisten } from '../src/ordner.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';
import { SPERRE_STANDARD } from '../src/sperre.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dateien-tafel-')));
const projekt = join(tmp, 'projekt');

before(() => {
  const dateien = {
    'src/chat.js': 'a',
    'src/chat-renderer.js': 'b',
    'src/tief/unten/chat.test.js': 'c',
    'docs/chat.md': 'd',
    'docs/Plan Sommer.md': 'e',
    'liesmich.md': 'f',
    '.gitignore': 'ignoriert/\n',
    '.github/ci.yml': 'g',
    '.env': 'KEY=1\n',
    'geheim.pem': 'x',
    '.DS_Store': 'x',
    'node_modules/paket/chat.js': 'h',
    // ein zweiter Ordner mit der Ablage von Git darin (kein echtes Repository: `projekt` selbst bleibt ohne, damit kein Weg über git führt)
    '../mitgit/.git/HEAD': 'ref: refs/heads/main\n',
    '../mitgit/.DS_Store': 'x',
    '../mitgit/a.txt': 'a',
  };
  for (const [rel, inhalt] of Object.entries(dateien)) {
    mkdirSync(join(projekt, rel, '..'), { recursive: true });
    writeFileSync(join(projekt, rel), inhalt);
  }
  mkdirSync(join(projekt, 'leer'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test('dateienSuchen: jedes Wort muss im Pfad stehen; Treffer im Namen zuerst, Namensanfang davor, dann kürzere Pfade', () => {
  const pfade = ['src/chat.js', 'src/chat-renderer.js', 'docs/chat.md', 'chat/anderes.txt', 'src/tief/unten/chat.test.js', 'src/unchat.js', 'liesmich.md', 'docs/Plan Sommer.md'];
  assert.deepEqual(dateienSuchen(pfade, 'chat').treffer, ['src/chat.js', 'docs/chat.md', 'src/chat-renderer.js', 'src/tief/unten/chat.test.js', 'src/unchat.js', 'chat/anderes.txt']);
  assert.equal(dateienSuchen(pfade, 'chat').gesamt, 6);
  // mehrere Wörter, Groß und Klein, ein Wort darf im Ordner stehen
  assert.deepEqual(dateienSuchen(pfade, 'SRC renderer').treffer, ['src/chat-renderer.js']);
  assert.deepEqual(dateienSuchen(pfade, 'plan sommer').treffer, ['docs/Plan Sommer.md']);
  assert.deepEqual(dateienSuchen(pfade, 'docs/').treffer, ['docs/chat.md', 'docs/Plan Sommer.md']);
  // Grenze und Zahl aller Treffer
  assert.deepEqual(dateienSuchen(pfade, 'chat', 2), { treffer: ['src/chat.js', 'docs/chat.md'], gesamt: 6 });
  assert.deepEqual(dateienSuchen(pfade, '  '), { treffer: [], gesamt: 0 });
  assert.deepEqual(dateienSuchen(pfade, 'gibtsnicht'), { treffer: [], gesamt: 0 });
  assert.deepEqual(dateienSuchen([], 'x'), { treffer: [], gesamt: 0 });
});

test('dateiLister im eigenen Gang: alle Dateien relativ und sortiert, versteckte dabei, ohne .git und node_modules', async () => {
  const liste = dateiLister({ wege: ['gang'] });
  const r = await liste(projekt);
  assert.equal(r.weg, 'gang');
  assert.equal(r.mehr, false);
  assert.equal(r.fehler, '');
  assert.deepEqual(r.pfade, [
    '.DS_Store',
    '.env',
    '.github/ci.yml',
    '.gitignore',
    'docs/Plan Sommer.md',
    'docs/chat.md',
    'geheim.pem',
    'liesmich.md',
    'src/chat-renderer.js',
    'src/chat.js',
    'src/tief/unten/chat.test.js',
  ]);
  // der Lister nennt, welchen Weg er für einen Ordner nähme, ohne zu laufen
  assert.equal(liste.wegFuer(projekt), 'gang');
  assert.equal(liste.rg, null);
  // die Ablage von Git steht nie in der Liste
  assert.deepEqual((await liste(join(tmp, 'mitgit'))).pfade, ['.DS_Store', 'a.txt']);
});

test('ordnerAuflisten mit versteckt: Punkt-Einträge stehen dabei, .git, Finder-Reste und Gesperrtes nie; ohne die Dateiliste gilt es nicht', async () => {
  const namen = async (opt) => (await ordnerAuflisten([tmp], projekt, opt)).eintraege.map((e) => `${e.name}${e.ordner ? '/' : ''}`);
  assert.deepEqual(await namen({ dateien: true, sperre: SPERRE_STANDARD }), ['docs/', 'leer/', 'node_modules/', 'src/', 'liesmich.md'], 'wie bisher: nichts Verstecktes');
  assert.deepEqual(await namen({ dateien: true, versteckt: true, sperre: SPERRE_STANDARD }), ['.github/', 'docs/', 'leer/', 'node_modules/', 'src/', '.gitignore', 'liesmich.md']);
  // die Ordnerwahl (ohne Dateien) zeigt nie versteckte Ordner: dort greift keine Sperrliste
  assert.deepEqual(await namen({ versteckt: true }), ['docs/', 'leer/', 'node_modules/', 'src/']);
  // in einem versteckten Ordner geht es weiter
  assert.deepEqual((await ordnerAuflisten([tmp], join(projekt, '.github'), { dateien: true, versteckt: true, sperre: SPERRE_STANDARD })).eintraege, [{ name: 'ci.yml', ordner: false, groesse: 1 }]);
  // die Ablage von Git und Finder-Reste stehen auch mit `versteckt` nicht in der Liste
  assert.deepEqual((await ordnerAuflisten([tmp], join(tmp, 'mitgit'), { dateien: true, versteckt: true, sperre: SPERRE_STANDARD })).eintraege, [{ name: 'a.txt', ordner: false, groesse: 1 }]);
});

/** Der Runner mit HTTP-Server: lokal (wie die Hülle ihn startet) oder voll. */
async function mitRunner(name, lokal, fn, oberflaeche = undefined, ingress = undefined) {
  mkdirSync(join(tmp, name), { recursive: true });
  const cfg = lokal
    ? durableKonfiguration({ FYOS_RUNNER_ORDNER_ERLAUBT: projekt, FYOS_RUNNER_PROAKTIV: '0' }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } } })
    : konfigurationLaden(
        { hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false }, ...(oberflaeche ? { oberflaeche } : {}) } },
        { FYOS_RUNNER_ORDNER_ERLAUBT: projekt },
      );
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max, 'hausmodell', 'hausmodell-max'].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage('ok')));
  const hub = { konfiguriert: false, aufrufen: async () => ({ ok: true, result: {} }), melden: async () => ({ ok: true }), bereicheMelden: async () => ({ ok: true }), gesundheit: async () => ({ ok: true }), suchen: async () => [], schema: async () => ({}) };
  const runner = new Runner(cfg, lokal ? { models } : { models, hub });
  await runner.start();
  const server = erstelleServer({ runner, cfg, ...(ingress ? { ingress } : {}) });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (pfad, token = TOKEN) => {
    const r = await fetch(basis + pfad, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    await fn({ runner, cfg, rufe });
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
    await runner.close().catch(() => {});
  }
}
const q = (text) => encodeURIComponent(text);

test('Lokaler Runner: Dateisuche im Ordner der Sitzung, ohne Gesperrtes; Grenzen und Fehler', async () => {
  await mitRunner('lokal', true, async ({ runner, rufe }) => {
    // der Weg hängt davon ab, was auf dem Rechner installiert ist; für feste Erwartungen der eigene Gang
    runner.dateiLister = dateiLister({ wege: ['gang'] });
    const a = await runner.neuesGespraech({ titel: 'mit Ordner', ordner: projekt });
    const r = await rufe(`/api/gespraech/${a.id}/dateien?q=chat`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, {
      ok: true,
      ordner: projekt,
      weg: 'gang',
      treffer: [
        { relativ: 'src/chat.js', name: 'chat.js' },
        { relativ: 'docs/chat.md', name: 'chat.md' },
        { relativ: 'src/chat-renderer.js', name: 'chat-renderer.js' },
        { relativ: 'src/tief/unten/chat.test.js', name: 'chat.test.js' },
      ],
      gesamt: 4,
      gekuerzt: false,
      unvollstaendig: false,
    });
    // die Grenze kürzt und nennt die Zahl aller Treffer
    const kurz = (await rufe(`/api/gespraech/${a.id}/dateien?q=chat&limit=1`)).json;
    assert.deepEqual([kurz.treffer.map((t) => t.relativ), kurz.gesamt, kurz.gekuerzt], [['src/chat.js'], 4, true]);
    // versteckte Dateien zählen mit, Gesperrtes nie (auch wenn der Name passt)
    assert.deepEqual((await rufe(`/api/gespraech/${a.id}/dateien?q=${q('ci.yml')}`)).json.treffer, [{ relativ: '.github/ci.yml', name: 'ci.yml' }]);
    assert.deepEqual((await rufe(`/api/gespraech/${a.id}/dateien?q=geheim`)).json.treffer, []);
    assert.deepEqual((await rufe(`/api/gespraech/${a.id}/dateien?q=${q('.env')}`)).json.treffer, []);
    assert.deepEqual((await rufe(`/api/gespraech/${a.id}/dateien?q=${q('Plan Sommer')}`)).json.treffer, [{ relativ: 'docs/Plan Sommer.md', name: 'Plan Sommer.md' }]);
    // Fehler: ohne Text, ohne Token, unbekanntes Gespräch, Sitzung ohne eigenen Ordner
    assert.equal((await rufe(`/api/gespraech/${a.id}/dateien?q=`)).status, 400);
    assert.equal((await rufe(`/api/gespraech/${a.id}/dateien`)).status, 400);
    assert.equal((await rufe(`/api/gespraech/${a.id}/dateien?q=chat`, null)).status, 401);
    assert.equal((await rufe('/api/gespraech/987654/dateien?q=chat')).status, 404);
    const ohne = await runner.neuesGespraech({ titel: 'ohne Ordner' });
    const k = await rufe(`/api/gespraech/${ohne.id}/dateien?q=chat`);
    assert.equal(k.status, 409);
    assert.match(JSON.stringify(k.json), /keinen eigenen Ordner/);

    // die Dateiliste mit Punkt-Dateien
    const liste = await rufe(`/api/ordner?pfad=${q(projekt)}&dateien=1&versteckt=1`);
    assert.equal(liste.status, 200);
    assert.deepEqual(liste.json.eintraege.map((e) => e.name), ['.github', 'docs', 'leer', 'node_modules', 'src', '.gitignore', 'liesmich.md']);
    assert.deepEqual((await rufe(`/api/ordner?pfad=${q(projekt)}&dateien=1`)).json.eintraege.map((e) => e.name), ['docs', 'leer', 'node_modules', 'src', 'liesmich.md']);
  });
});

test('Lokaler Runner ohne Vorgabe des Wegs: die Suche findet dieselben Dateien, welches Programm auch auflistet', async () => {
  await mitRunner('weg', true, async ({ runner, rufe }) => {
    const a = await runner.neuesGespraech({ titel: 'mit Ordner', ordner: projekt });
    const r = await rufe(`/api/gespraech/${a.id}/dateien?q=${q('src chat')}`);
    assert.equal(r.status, 200);
    assert.ok(['rg', 'git', 'gang'].includes(r.json.weg), r.json.weg);
    assert.deepEqual(r.json.treffer.map((t) => t.relativ), ['src/chat.js', 'src/chat-renderer.js', 'src/tief/unten/chat.test.js']);
    assert.deepEqual((await rufe(`/api/gespraech/${a.id}/dateien?q=geheim`)).json.treffer, []);
  });
});

test('Der volle Runner kennt weder die Suche noch versteckt: 404 und die Liste wie bisher', async () => {
  await mitRunner('voll', false, async ({ runner, cfg, rufe }) => {
    assert.equal(cfg.pi_durable.lokal, false);
    const a = await runner.neuesGespraech({ titel: 'voll', ordner: projekt });
    assert.equal((await rufe(`/api/gespraech/${a.id}/dateien?q=chat`)).status, 404);
    const liste = await rufe(`/api/ordner?pfad=${q(projekt)}&dateien=1&versteckt=1`);
    assert.deepEqual(liste.json.eintraege.map((e) => e.name), ['docs', 'leer', 'node_modules', 'src', 'liesmich.md']);
    await assert.rejects(runner.dateienSuche(a.id, 'chat'), (f) => f.status === 404);
    // ebenso Stände und die Browser-Fläche
    assert.equal((await rufe(`/api/gespraech/${a.id}/staende`)).status, 404);
    assert.equal((await rufe('/api/browser')).status, 404);
  });
});

test('Der volle Runner mit pi_durable.oberflaeche: Dateien, Stände und Browser-Fläche sind je für sich einschaltbar, er bleibt sonst der volle', async () => {
  await mitRunner(
    'voll-an',
    false,
    async ({ runner, cfg, rufe }) => {
      assert.equal(cfg.pi_durable.lokal, false);
      runner.dateiLister = dateiLister({ wege: ['gang'] });
      const a = await runner.neuesGespraech({ titel: 'voll', ordner: projekt });
      const r = await rufe(`/api/gespraech/${a.id}/dateien?q=${q('src chat')}`);
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.treffer.map((t) => t.relativ), ['src/chat.js', 'src/chat-renderer.js', 'src/tief/unten/chat.test.js']);
      const liste = await rufe(`/api/ordner?pfad=${q(projekt)}&dateien=1&versteckt=1`);
      assert.ok(liste.json.eintraege.some((e) => e.name === '.gitignore'), 'Punkt-Dateien stehen dabei');
      const st = await rufe(`/api/gespraech/${a.id}/staende`);
      assert.equal(st.status, 200);
      assert.deepEqual([st.json.dateien, st.json.staende], [[], []]);
      // ausgeschaltet bleibt aus: die Browser-Fläche ist hier nicht genannt
      assert.equal((await rufe('/api/browser')).status, 404);
      // und was nur der lokale Einstieg hat, bleibt weg (Anhänge, Modus)
      assert.equal((await rufe('/api/anhaenge')).status, 404);
    },
    { dateien: true, staende: true },
  );
});

test('Der volle Runner mit oberflaeche.anhaenge: er sagt, was er annimmt, nimmt eine Datei an der Nachricht an und legt sie ab', async () => {
  await mitRunner(
    'voll-anhang',
    false,
    async ({ runner, cfg, rufe }) => {
      assert.equal(cfg.pi_durable.lokal, false);
      const stand = await rufe('/api/anhaenge');
      assert.equal(stand.status, 200);
      assert.equal(stand.json.an, true);
      assert.equal(typeof stand.json.bilder, 'boolean');
      assert.ok(stand.json.grenzen.anzahl > 0);
      const a = await runner.neuesGespraech({ titel: 'voll', ordner: projekt });
      const r = await runner.sende(a.id, 'Sieh dir das an.', { anhaenge: [{ art: 'datei', name: 'notiz.txt', text: 'Hallo Anhang' }] });
      assert.equal(r.anhaenge.length, 1);
      assert.deepEqual([r.anhaenge[0].art, r.anhaenge[0].name], ['datei', 'notiz.txt']);
      // die anderen Schalter bleiben aus
      assert.equal((await rufe(`/api/gespraech/${a.id}/staende`)).status, 404);
    },
    { anhaenge: true },
  );
});

test('GET /api/health am vollen Runner nennt den Stand des Hintergrund-Tors als `arbeit`; ohne Tor fehlt das Feld', async () => {
  const tor = { zustand: () => ({ offen: false, warum: `das Tor antwortet nicht ${'x'.repeat(400)}`, geprueft: 1234 }) };
  await mitRunner('voll-tor', false, async ({ rufe }) => {
    const r = await rufe('/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json.arbeit), ['offen', 'warum', 'geprueft']);
    assert.equal(r.json.arbeit.offen, false);
    assert.equal(r.json.arbeit.warum.length, 200);
    assert.equal(r.json.arbeit.geprueft, 1234);
  }, undefined, { tor });
  await mitRunner('voll-ohne-tor', false, async ({ rufe }) => {
    const r = await rufe('/api/health');
    assert.equal(r.status, 200);
    assert.equal('arbeit' in r.json, false);
  });
});

test('Der volle Runner ohne den Schalter weist Anhänge ab wie bisher', async () => {
  await mitRunner('voll-ohne-anhang', false, async ({ runner, rufe }) => {
    assert.equal((await rufe('/api/anhaenge')).status, 404);
    const a = await runner.neuesGespraech({ titel: 'voll', ordner: projekt });
    await assert.rejects(runner.sende(a.id, 'x', { anhaenge: [{ art: 'datei', name: 'n.txt', text: 'x' }] }), (f) => f.status === 400 && /keine Anhänge/.test(f.message));
  });
});
