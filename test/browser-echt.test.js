/**
 * Der Browser des Agenten mit einer echten Maschine (src/browser.js, lokaler Einstieg): öffnen, Bild, Text mit Fehlern der
 * Konsole, Klick, Tippen, schließen. Läuft nur auf Wunsch, weil er einen Browser startet:
 *
 *   FYOS_TEST_BROWSER=1 node --test test/browser-echt.test.js
 *
 * Ohne die Variable oder ohne Browser auf dem Rechner wird er übersprungen. Was ohne echten Browser prüfbar ist, steht in
 * test/browser-lokal.test.js (mit gestellter Maschine).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Browser, browserQuelle, browserWerkzeuge } from '../src/browser.js';
import { durableKonfiguration } from '../src/durable.js';

const quelle = browserQuelle({});
const skip = process.env.FYOS_TEST_BROWSER !== '1' ? 'nur mit FYOS_TEST_BROWSER=1 (startet einen Browser)' : quelle === null ? 'auf diesem Rechner gibt es keinen Browser' : false;

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'browser-echt-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('Echter Browser: Seite aus dem Ordner der Sitzung öffnen, ansehen, bedienen und wieder schließen', { skip, timeout: 120_000 }, async () => {
  const ordner = join(tmp, 'projekt');
  mkdirSync(ordner, { recursive: true });
  writeFileSync(
    join(ordner, 'probe.html'),
    `<!doctype html><html lang="de"><meta charset="utf-8"><title>Probe</title><body>
<h1 id="kopf">Probe-Seite</h1>
<button id="los" style="position:absolute;left:100px;top:200px;width:200px;height:60px">Los</button>
<input id="feld" style="position:absolute;left:100px;top:300px;width:300px;height:30px">
<script>
document.getElementById('los').addEventListener('click', () => { document.title = 'Geklickt'; });
console.error('Absichtlicher Fehler der Probe');
</script></body></html>`,
  );
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
    {
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      pi_durable: { storage: join(tmp, 'fyos.sqlite'), security: { token: 'test-token-test-token-test-token-00' }, sprache: 'de', browser: { userDataDir: join(tmp, 'profil'), screenshotDir: join(tmp, 'bilder') } },
    },
  );
  const b = new Browser(cfg);
  try {
    assert.equal(b.verfuegbar(), true);
    assert.equal((await b.stand()).laeuft, false, 'vor dem ersten Öffnen läuft nichts');
    await b.mensch({ aktion: 'oeffnen', url: 'probe.html' }, { ordner });
    const stand = await b.stand();
    assert.deepEqual([stand.laeuft, stand.url, stand.titel, stand.breite, stand.hoehe], [true, pathToFileURL(join(ordner, 'probe.html')).href, 'Probe', 1280, 800]);

    // das Bild für die Oberfläche: ein JPEG, mit einer Kennung, die sich mit der Seite ändert
    const bild = await b.bildRoh();
    const roh = Buffer.from(bild.base64, 'base64');
    assert.equal(bild.typ, 'image/jpeg');
    assert.deepEqual([roh[0], roh[1]], [0xff, 0xd8]);
    assert.ok(roh.length > 2000, `Bild mit ${roh.length} Bytes`);

    // Text der Seite mit den Fehlern der Konsole
    const info = await b.info();
    assert.match(info.text, /Probe-Seite/);
    assert.deepEqual(info.konsolenfehler, ['Absichtlicher Fehler der Probe']);
    assert.deepEqual(info.felder.map((f) => f.selector), ['#los', '#feld']);

    // der Mensch klickt und tippt (auch Umlaute)
    await b.mensch({ aktion: 'klick', x: 200, y: 230 });
    assert.equal((await b.stand()).titel, 'Geklickt');
    await b.mensch({ aktion: 'klick', x: 250, y: 315 });
    await b.mensch({ aktion: 'tippen', text: 'hallo äöü' });
    await b.mensch({ aktion: 'taste', taste: 'Backspace' });
    assert.equal(await b.seite.evaluate(() => document.getElementById('feld').value), 'hallo äö');
    assert.notEqual((await b.bildRoh()).kenn, bild.kenn);

    // das Werkzeug des Agenten: `sehen` gibt lokal nur Text ans Modell
    const [w] = browserWerkzeuge({ cfg, browser: b, lokal: true, cwdFuer: async () => ordner });
    const sehen = await w.execute({ aktion: 'sehen' }, { conversationId: 1 }, {});
    assert.deepEqual(sehen.output.map((x) => x.type), ['text']);
    assert.equal(JSON.parse((await w.execute({ aktion: 'text' }, { conversationId: 1 }, {})).output[0].text).titel, 'Geklickt');
    // außerhalb des Ordners der Sitzung öffnet auch der echte Browser keine Datei
    await assert.rejects(w.execute({ aktion: 'oeffnen', url: '/etc/hosts' }, { conversationId: 1 }, {}), /nur im Ordner der Sitzung/);
  } finally {
    await b.schliessen();
  }
  assert.equal(b.laeuft(), false);
});
