/**
 * Bilder und Dateien an einer Nachricht im lokalen Einstieg (src/anhaenge.js, `sende` in src/runner.js; Paket A7).
 *
 * Erst die reinen Funktionen (Bildart und Maße aus dem Kopf, Dateiname, Bildfähigkeit laut Modellliste), dann die Annahme
 * mit gestelltem und mit echtem Bildverarbeiter, dann ganze Züge am echten Runner mit Faux-Modell und die Wege über HTTP.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { ANHANG_GRENZEN, Anhaenge, Bildsicht, anhaengeOrdner, bildArt, bildMasse, bildfaehigLaut, nachrichtOhneBilddaten, ohneBilddaten, sichererName } from '../src/anhaenge.js';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'anhaenge-')));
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

// --- ein PNG aus dem Nichts (einfarbig, damit es klein bleibt) ---
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const stueck = (art, daten) => {
  const kopf = Buffer.alloc(8);
  kopf.writeUInt32BE(daten.length, 0);
  kopf.write(art, 4, 'ascii');
  const ende = Buffer.alloc(4);
  ende.writeUInt32BE(crc(Buffer.concat([kopf.subarray(4), daten])), 0);
  return Buffer.concat([kopf, daten, ende]);
};
function png(breite, hoehe, [r, g, b] = [200, 60, 60]) {
  const zeile = breite * 3 + 1;
  const roh = Buffer.alloc(zeile * hoehe);
  for (let y = 0; y < hoehe; y++) for (let x = 0; x < breite; x++) roh.set([r, g, (b + y) & 0xff], y * zeile + 1 + x * 3);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(breite, 0);
  ihdr.writeUInt32BE(hoehe, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), stueck('IHDR', ihdr), stueck('IDAT', deflateSync(roh)), stueck('IEND', Buffer.alloc(0))]);
}
const KLEIN = png(64, 48);
const b64 = (puffer) => Buffer.from(puffer).toString('base64');
/** Ein PNG aus Rauschen: lässt sich nicht packen und ist darum so groß wie seine Bildpunkte (3 Byte je Punkt). */
function rauschPng(breite, hoehe) {
  const zeile = breite * 3 + 1;
  const roh = randomBytes(zeile * hoehe);
  for (let y = 0; y < hoehe; y++) roh[y * zeile] = 0; // Filterart je Zeile: keine
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(breite, 0);
  ihdr.writeUInt32BE(hoehe, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), stueck('IHDR', ihdr), stueck('IDAT', deflateSync(roh, { level: 1 })), stueck('IEND', Buffer.alloc(0))]);
}

/** Ein Bildverarbeiter aus dem Test: merkt sich die Aufrufe und gibt je Grenze ein festes Ergebnis zurück. */
function gestellterVerarbeiter(protokoll = []) {
  return async () => ({
    prepare: async (bytes, typ, grenzen) => {
      protokoll.push({ bytes: bytes.length, typ, kante: grenzen.maxWidth });
      if (bytes.length < 20) return undefined;
      return { data: b64(`bild-${grenzen.maxWidth}`), mimeType: 'image/jpeg', resized: { from: { width: 2400, height: 1600 }, to: { width: grenzen.maxWidth, height: Math.round(grenzen.maxWidth / 1.5) } } };
    },
  });
}

// --- reine Funktionen ---
test('bildArt und bildMasse: Art und Maße aus den ersten Bytes, ohne das Bild zu entpacken', () => {
  assert.equal(bildArt(KLEIN), 'image/png');
  assert.deepEqual(bildMasse(KLEIN), { breite: 64, hoehe: 48 });
  const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([0x40, 0x01, 0xf0, 0x00, 0, 0, 0, 0])]);
  assert.deepEqual([bildArt(gif), bildMasse(gif)], ['image/gif', { breite: 320, hoehe: 240 }]);
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0xb0, 0x06, 0x40]), Buffer.alloc(12),
  ]);
  assert.deepEqual([bildArt(jpeg), bildMasse(jpeg)], ['image/jpeg', { breite: 1600, hoehe: 1200 }]);
  const webp = (art, rest) => Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1'), Buffer.from(art, 'latin1'), Buffer.alloc(4), rest]);
  const vp8x = webp('VP8X', Buffer.from([0, 0, 0, 0, 0xff, 0x03, 0x00, 0xff, 0x02, 0x00]));
  assert.deepEqual([bildArt(vp8x), bildMasse(vp8x)], ['image/webp', { breite: 1024, hoehe: 768 }]);
  const vp8 = webp('VP8 ', Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 0x20, 0x03, 0x58, 0x02]));
  assert.deepEqual(bildMasse(vp8), { breite: 800, hoehe: 600 });
  const n = (640 - 1) | ((480 - 1) << 14);
  const vp8l = webp('VP8L', Buffer.from([0x2f, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff, 0, 0, 0, 0, 0]));
  assert.deepEqual(bildMasse(vp8l), { breite: 640, hoehe: 480 });
  // kein Bild, zu kurz, abgeschnitten
  assert.equal(bildArt(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(bildArt(Buffer.from([0x89, 0x50])), null);
  assert.equal(bildMasse(jpeg.subarray(0, 24)), null);
});

test('sichererName: nur der letzte Teil, ohne Steuerzeichen und führende Punkte', () => {
  assert.equal(sichererName('foto.png'), 'foto.png');
  assert.equal(sichererName('../../etc/passwd'), 'passwd');
  assert.equal(sichererName('C:\\Users\\x\\Bild 1.JPG'), 'Bild 1.JPG');
  assert.equal(sichererName('.versteckt'), 'versteckt');
  assert.equal(sichererName('a\u0000b\nc.txt'), 'abc.txt');
  assert.equal(sichererName(''), 'anhang');
  assert.equal(sichererName('///', 'bild'), 'bild');
  assert.equal(sichererName('x'.repeat(300)).length, 100);
});

test('bildfaehigLaut: was die Modellliste eines Servers über Bilder sagt', () => {
  // llama-server mit Bildteil, hinter einem Tor, das andere Namen nennt als der Server
  assert.equal(bildfaehigLaut({ models: [{ name: 'modell.gguf', capabilities: ['completion', 'multimodal'] }], data: [{ id: 'modell.gguf' }] }, ['bahn', 'bahn-max']), true);
  assert.equal(bildfaehigLaut({ models: [{ name: 'modell.gguf', capabilities: ['completion'] }] }, ['modell.gguf']), false);
  // mehrere Modelle: es zählt das gefragte
  const zwei = { data: [{ id: 'text', capabilities: ['completion'] }, { id: 'sehend', architecture: { input_modalities: ['text', 'image'] } }] };
  assert.equal(bildfaehigLaut(zwei, ['text']), false);
  assert.equal(bildfaehigLaut(zwei, ['sehend']), true);
  assert.equal(bildfaehigLaut(zwei, ['anders']), true, 'kein Name passt: es gelten alle Einträge');
  // die Liste sagt nichts dazu
  assert.equal(bildfaehigLaut({ data: [{ id: 'modell', object: 'model' }] }, ['modell']), null);
  assert.equal(bildfaehigLaut({}, ['modell']), null);
  assert.equal(bildfaehigLaut(null), null);
});

test('Bildsicht: die Einstellung gilt zuerst, sonst die Modellliste; ohne Auskunft sieht das Modell keine Bilder', async () => {
  const cfg = (model) => ({ pi_durable: { model: { baseUrl: 'http://modell.test/v1/', default: 'modell', max: 'modell', apiKey: 'k', ...model } } });
  let rufe = 0;
  const nie = async () => {
    rufe += 1;
    throw new Error('nicht fragen');
  };
  assert.deepEqual(await new Bildsicht({ cfg: cfg({ bilder: true }), fetchImpl: nie }).sieht(), { bilder: true, quelle: 'einstellung' });
  assert.deepEqual(await new Bildsicht({ cfg: cfg({ bilder: false }), fetchImpl: nie }).sieht(), { bilder: false, quelle: 'einstellung' });
  assert.equal(rufe, 0);

  let uhr = 1_000_000;
  const gefragt = [];
  let antwort = { status: 200, koerper: { models: [{ name: 'modell', capabilities: ['completion', 'multimodal'] }] } };
  const fetchImpl = async (url, o) => {
    gefragt.push([url, o.headers.Authorization]);
    if (antwort instanceof Error) throw antwort;
    return { status: antwort.status, text: async () => JSON.stringify(antwort.koerper), body: { cancel: async () => {} } };
  };
  const b = new Bildsicht({ cfg: cfg({}), fetchImpl, jetzt: () => uhr, frischMs: 60_000 });
  assert.deepEqual(await b.sieht(), { bilder: true, quelle: 'modellserver' });
  assert.deepEqual(gefragt, [['http://modell.test/v1/models', 'Bearer k']]);
  await b.sieht();
  assert.equal(gefragt.length, 1, 'innerhalb der Frist wird nicht neu gefragt');
  uhr += 61_000;
  antwort = { status: 200, koerper: { models: [{ name: 'modell', capabilities: ['completion'] }] } };
  assert.deepEqual(await b.sieht(), { bilder: false, quelle: 'modellserver' });
  // der Server antwortet nicht oder nennt keine Fähigkeiten: unbekannt, also nein; das wird nur kurz gemerkt
  uhr += 61_000;
  antwort = { status: 503, koerper: {} };
  assert.deepEqual(await b.sieht(), { bilder: false, quelle: 'unbekannt' });
  uhr += 6_000;
  antwort = new Error('ECONNREFUSED');
  assert.deepEqual(await b.sieht(), { bilder: false, quelle: 'unbekannt' });
  assert.equal(gefragt.length, 4);
});

test('ohneBilddaten: die Oberfläche bekommt Bilder einer Nachricht des Menschen ohne ihre Daten', () => {
  const nachricht = { role: 'user', content: [{ type: 'text', text: 'Was ist das?' }, { type: 'image', mimeType: 'image/png', data: 'QUJDRA==' }] };
  const eintrag = { id: 7, kind: 'fyos.mensch', data: { text: 'Was ist das?' }, model: [nachricht] };
  const leicht = ohneBilddaten(eintrag);
  assert.deepEqual(leicht.model[0].content, [{ type: 'text', text: 'Was ist das?' }, { type: 'image', mimeType: 'image/png', data: '', bytes: 4 }]);
  assert.equal(eintrag.model[0].content[1].data, 'QUJDRA==', 'der Eintrag selbst bleibt, wie er ist');
  assert.deepEqual(nachrichtOhneBilddaten(nachricht).content[1], { type: 'image', mimeType: 'image/png', data: '', bytes: 4 });
  // alles andere bleibt dasselbe Objekt: Text, Antworten, Werkzeugergebnisse mit Bild
  const nurText = { id: 8, kind: 'fyos.mensch', model: [{ role: 'user', content: 'hallo' }] };
  assert.equal(ohneBilddaten(nurText), nurText);
  const werkzeug = { id: 9, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'image', mimeType: 'image/png', data: 'QUJD' }] }] };
  assert.equal(ohneBilddaten(werkzeug), werkzeug);
  assert.equal(ohneBilddaten(null), null);
});

// --- die Annahme ---
test('anhaengeOrdner: nur im lokalen Einstieg und nur neben einer festen Datenbank', () => {
  assert.equal(anhaengeOrdner({ pi_durable: { lokal: true, storage: '/daten/x/fyos.sqlite' } }), '/daten/x/anhaenge');
  assert.equal(anhaengeOrdner({ pi_durable: { lokal: false, storage: '/daten/x/fyos.sqlite' } }), null);
  assert.equal(anhaengeOrdner({ pi_durable: { lokal: true, storage: ':memory:' } }), null);
  assert.equal(new Anhaenge({ ordner: null }).an, false);
});

test('Annahme: Bilder mit und ohne sehendes Modell, kleine und große Textdatei, Binärdatei; alles liegt im Datenordner', async () => {
  const ordner = join(tmp, 'annahme', 'anhaenge');
  const protokoll = [];
  const a = new Anhaenge({ ordner, bilder: gestellterVerarbeiter(protokoll), jetzt: () => 1_700_000_000_000 });
  const gross = `${Array.from({ length: 500 }, (_, i) => `Zeile ${i + 1}`).join('\n')}\n`;
  const roh = [
    { art: 'bild', name: '../foto 1.png', daten: b64(KLEIN) },
    { art: 'datei', name: 'kurz.txt', text: 'eins\nzwei\n' },
    { art: 'datei', name: 'lang.log', text: gross },
    { art: 'datei', name: 'paket.bin', daten: b64(Buffer.from([1, 2, 0, 3])) },
  ];
  const r = await a.annehmen(5, roh, { bilderAnsModell: true });
  // das Bild: einmal fürs Modell (Kante 1568), einmal als Vorschau (256)
  assert.deepEqual(protokoll.map((p) => [p.typ, p.kante]), [['image/png', 1568], ['image/png', 256]]);
  assert.deepEqual(r.bilder, [{ daten: b64('bild-1568'), typ: 'image/jpeg' }]);
  const dir = join(ordner, 'g-5');
  const namen = readdirSync(dir).sort();
  assert.deepEqual(namen.map((n) => n.replace(/^[0-9a-z]+-\d+-/, '')), ['foto 1.png', 'kurz.txt', 'lang.log', 'paket.bin']);
  assert.ok(readFileSync(join(dir, namen[0])).equals(KLEIN), 'das Original liegt unverändert da');
  assert.deepEqual(r.eintraege.map((e) => [e.art, e.name, e.typ, e.groesse]), [
    ['bild', 'foto 1.png', 'image/png', KLEIN.length], ['datei', 'kurz.txt', 'text', 10], ['datei', 'lang.log', 'text', Buffer.byteLength(gross)], ['datei', 'paket.bin', 'binaer', 4],
  ]);
  assert.deepEqual([r.eintraege[0].breite, r.eintraege[0].hoehe, r.eintraege[0].ansModell, r.eintraege[0].vorschau], [64, 48, true, `data:image/jpeg;base64,${b64('bild-256')}`]);
  assert.ok(r.eintraege.every((e) => e.pfad.startsWith(`${dir}/`)));
  // was das Modell dazu liest
  const zeilen = r.text.split('\n\n');
  assert.match(zeilen[0], /^Angehängtes Bild: foto 1\.png \(\d+ B, 64 × 48\)\. Es folgt als Bild; die Datei liegt unter .+foto 1\.png\.$/);
  assert.match(r.text, /Angehängte Datei: kurz\.txt \(10 B, 2 Zeilen\), gespeichert unter .+kurz\.txt\. Ihr ganzer Inhalt:\n```\neins\nzwei\n```/);
  assert.match(r.text, /Angehängte Datei: lang\.log \([\d,]+ KB, 500 Zeilen\), gespeichert unter .+lang\.log\. Sie steht nicht ganz im Gespräch: lies mit read, was du brauchst \(offset und limit\)\. Ihr Anfang:\n```\nZeile 1\n/);
  assert.ok(r.text.includes('Zeile 40\n```') && !r.text.includes('Zeile 41'), 'nur die ersten 40 Zeilen stehen in der Nachricht');
  assert.match(r.text, /Angehängte Datei: paket\.bin \(4 B, kein Text\), gespeichert unter .+paket\.bin\.$/);

  // dasselbe Bild für ein Modell, das keine Bilder sieht: kein Bild-Block, ein ehrlicher Satz
  const ohne = await a.annehmen(5, [roh[0]], { bilderAnsModell: false });
  assert.deepEqual([ohne.bilder, ohne.eintraege[0].ansModell], [[], false]);
  assert.match(ohne.text, /^Angehängtes Bild: foto 1\.png \(\d+ B, 64 × 48\), gespeichert unter .+\. Dein Modell sieht keine Bilder: du kannst es nicht ansehen, nur als Datei verwenden\. Sag das, statt den Inhalt zu raten\.$/);
  // ein Zaun im Inhalt beendet den Block nicht
  const mitZaun = await a.annehmen(5, [{ art: 'datei', name: 'md.md', text: 'vor\n```js\ncode\n```\nnach\n' }], {});
  assert.ok(mitZaun.text.includes('\n````\nvor\n```js\ncode\n```\nnach\n````'));
  assert.deepEqual(await a.annehmen(5, [], {}), { text: '', bilder: [], eintraege: [] });
});

test('Annahme: Grenzen und Fehler; scheitert ein Anhang, bleibt von der Nachricht nichts liegen', async () => {
  const ordner = join(tmp, 'grenzen', 'anhaenge');
  const a = new Anhaenge({ ordner, bilder: gestellterVerarbeiter() });
  const scheitert = (roh, status, muster) => assert.rejects(a.annehmen(1, roh, {}), (f) => f.status === status && muster.test(f.message), `${status} ${muster}`);
  await scheitert('kein Feld', 400, /muss eine Liste sein/);
  await scheitert(Array.from({ length: ANHANG_GRENZEN.anzahl + 1 }, () => ({ art: 'datei', name: 'x', text: 'x' })), 400, /Höchstens 8 Anhänge/);
  await scheitert([{ art: 'video', name: 'x', daten: 'QUJD' }], 400, /„bild“ oder „datei“/);
  await scheitert([{ art: 'bild', name: 'x.png', daten: 'kein base64 !!!' }], 400, /kein gültiges Base64/);
  await scheitert([{ art: 'bild', name: 'x.svg', daten: b64('<svg xmlns="http://www.w3.org/2000/svg"></svg>') }], 415, /kein Bild, das der Runner annimmt/);
  // ein Bild, das entpackt den Speicher sprengte: abgewiesen am Kopf, bevor es jemand entpackt
  const riesig = Buffer.from(KLEIN);
  riesig.writeUInt32BE(30000, 16);
  riesig.writeUInt32BE(30000, 20);
  await scheitert([{ art: 'bild', name: 'riesig.png', daten: b64(riesig) }], 413, /zu viele Bildpunkte \(30000 × 30000\)/);
  await scheitert([{ art: 'datei', name: 'gross.bin', daten: b64(Buffer.alloc(ANHANG_GRENZEN.dateiBytes + 1)) }], 413, /Datei gross\.bin ist zu groß/);
  assert.equal(existsSync(join(ordner, 'g-1')), false, 'vor dem Prüfen wird nichts geschrieben');

  // der Verarbeiter kann das zweite Bild nicht lesen: auch das erste und die Datei davor bleiben nicht liegen
  const kaputt = Buffer.concat([KLEIN.subarray(0, 12), Buffer.alloc(4)]); // sieht nach PNG aus, ist aber keines (16 Bytes)
  await scheitert([{ art: 'datei', name: 'a.txt', text: 'a' }, { art: 'bild', name: 'gut.png', daten: b64(KLEIN) }, { art: 'bild', name: 'kaputt.png', daten: b64(kaputt) }], 415, /Bild kaputt\.png lässt sich nicht lesen/);
  assert.deepEqual(readdirSync(join(ordner, 'g-1')), []);

  // ohne Ablageordner nimmt der Runner nichts an
  await assert.rejects(new Anhaenge({ ordner: null }).annehmen(1, [{ art: 'datei', name: 'a', text: 'a' }], {}), (f) => f.status === 404);

  // Aufräumen: nur Gespräche, an denen lange nichts mehr angehängt wurde
  await a.annehmen('alt', [{ art: 'datei', name: 'a.txt', text: 'a' }], {});
  await a.annehmen('neu', [{ art: 'datei', name: 'a.txt', text: 'a' }], {});
  const frueher = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(join(ordner, 'g-alt'), frueher, frueher);
  assert.equal(a.aufraeumen({ tage: 30 }), 1);
  assert.deepEqual(readdirSync(ordner).sort(), ['g-1', 'g-neu']);
});

test('Echter Bildverarbeiter: ein großes PNG wird für das Modell verkleinert, die Vorschau ist klein, ein kaputtes Bild wird abgewiesen', async () => {
  const ordner = join(tmp, 'echt', 'anhaenge');
  const a = new Anhaenge({ ordner });
  const bild = png(2000, 1200, [20, 120, 200]);
  const r = await a.annehmen(3, [{ art: 'bild', name: 'gross.png', daten: b64(bild) }, { art: 'bild', name: 'klein.png', daten: b64(KLEIN) }], { bilderAnsModell: true });
  assert.equal(r.bilder.length, 2);
  // das große: höchstens 1568 an der längsten Kante, als Bild lesbar, deutlich unter der Grenze
  const gross = Buffer.from(r.bilder[0].daten, 'base64');
  const art = bildArt(gross);
  assert.ok(['image/jpeg', 'image/png'].includes(art) && r.bilder[0].typ === art, `Art ${art}`);
  assert.deepEqual(bildMasse(gross), { breite: 1568, hoehe: 941 });
  assert.ok(r.bilder[0].daten.length < ANHANG_GRENZEN.bildBase64);
  assert.deepEqual([r.eintraege[0].breite, r.eintraege[0].hoehe], [2000, 1200]);
  // die Vorschau: höchstens 256 an der längsten Kante und klein genug für den Verlauf
  const vorschau = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(r.eintraege[0].vorschau);
  assert.ok(vorschau, 'Vorschau als data-Adresse');
  assert.deepEqual(bildMasse(Buffer.from(vorschau[2], 'base64')), { breite: 256, hoehe: 154 });
  assert.ok(vorschau[2].length < ANHANG_GRENZEN.vorschauBase64);
  // das kleine bleibt, wie es ist
  assert.deepEqual(bildMasse(Buffer.from(r.bilder[1].daten, 'base64')), { breite: 64, hoehe: 48 });
  // sieht aus wie ein PNG, lässt sich aber nicht entpacken
  const kaputt = Buffer.concat([KLEIN.subarray(0, 40), Buffer.alloc(60, 7)]);
  await assert.rejects(a.annehmen(3, [{ art: 'bild', name: 'kaputt.png', daten: b64(kaputt) }], {}), (f) => f.status === 415 && /lässt sich nicht lesen/.test(f.message));
});

// --- ganze Züge ---
/** Der Runner im lokalen Modus mit einem Faux-Modell, das jede Anfrage festhält und kurz antwortet. */
async function mitRunner(name, fn, { bilder = true, lokal = true, nurProjekt = false, geber = null } = {}) {
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const cfg = lokal
    ? durableKonfiguration(
        // nurProjekt: erlaubt ist allein der Ordner des Projekts; der Datenordner (und damit die Anhänge) liegt daneben
        { FYOS_RUNNER_ORDNER_ERLAUBT: nurProjekt ? ordner : tmp, FYOS_RUNNER_PROAKTIV: '0' },
        { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, model: { bilder } } },
      )
    : konfigurationLaden(
        { hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } },
        { FYOS_RUNNER_ORDNER_ERLAUBT: tmp },
      );
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max, 'hausmodell', 'hausmodell-max'].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id, input: ['text', 'image'] })) });
  const models = createModels();
  models.setProvider(faux.provider);
  const anfragen = [];
  faux.setResponses(
    Array.from({ length: 30 }, () => (context) => {
      anfragen.push(context.messages.slice());
      return (geber && geber(context.messages)) || fauxAssistantMessage(`ENDE ${anfragen.length}`);
    }),
  );
  const hub = { konfiguriert: false, aufrufen: async () => ({ ok: true, result: {} }), melden: async () => ({ ok: true }), bereicheMelden: async () => ({ ok: true }), gesundheit: async () => ({ ok: true }), suchen: async () => [], schema: async () => ({}) };
  const runner = new Runner(cfg, lokal ? { models } : { models, hub });
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (methode, pfad, body) => {
    const r = await fetch(basis + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const fertig = (id, n) => bis(async () => (await runner.verlauf(id)).flatMap((e) => e.model ?? []).filter((m) => m.role === 'assistant' && textVon(m).startsWith('ENDE')).length >= n, `Antwort ${n}`);
  try {
    await fn({ runner, cfg, ordner, anfragen, rufe, fertig });
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
    await runner.close().catch(() => {});
  }
}

test('Zug: ein Bild geht als Bild-Block ans Modell, liegt als Datei bereit und steht mit Vorschau im Verlauf; die Oberfläche bekommt es ohne Daten', async () => {
  await mitRunner('zug', async ({ runner, ordner, anfragen, rufe, fertig }) => {
    const id = (await runner.neuesGespraech({ titel: 'bild', ordner })).id;
    const stand = await rufe('GET', '/api/anhaenge');
    assert.deepEqual([stand.status, stand.json.an, stand.json.bilder, stand.json.bilderQuelle, stand.json.grenzen], [200, true, true, 'einstellung', { anzahl: 8, bildBytes: ANHANG_GRENZEN.bildBytes, dateiBytes: ANHANG_GRENZEN.dateiBytes, gesamtBytes: ANHANG_GRENZEN.gesamtBytes, bildKante: 1568 }]);

    // der Ereignisstrom der Oberfläche läuft mit
    const ereignisse = [];
    const strom = await runner.watchConversation(id, { voll: true });
    strom.start(async (ev) => ereignisse.push(...(Array.isArray(ev) ? ev : [ev])));

    const bild = png(400, 300, [10, 200, 90]);
    const r = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: 'Was siehst du?', anhaenge: [{ art: 'bild', name: 'skizze.png', daten: b64(bild) }, { art: 'datei', name: 'notiz.txt', text: 'Hinweis\n' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.anhaenge, [{ art: 'bild', name: 'skizze.png', groesse: bild.length, ansModell: true }, { art: 'datei', name: 'notiz.txt', groesse: 8 }]);
    await fertig(id, 1);

    // das Modell: Satz, die Zeilen zu den Anhängen und das Bild als Block
    const frage = anfragen[0].at(-1);
    assert.equal(frage.role, 'user');
    assert.deepEqual(frage.content.map((b) => b.type), ['text', 'image']);
    assert.match(frage.content[0].text, /^Was siehst du\?\n\nAngehängtes Bild: skizze\.png \([\d,]+ (?:B|KB), 400 × 300\)\. Es folgt als Bild; die Datei liegt unter .+skizze\.png\.\n\nAngehängte Datei: notiz\.txt \(8 B, 1 Zeilen\), gespeichert unter .+notiz\.txt\. Ihr ganzer Inhalt:\n```\nHinweis\n```$/);
    assert.deepEqual([frage.content[1].mimeType, bildMasse(Buffer.from(frage.content[1].data, 'base64'))], ['image/png', { breite: 400, hoehe: 300 }]);

    // der Verlauf: der Satz des Menschen ohne die Zeilen, die Anhänge mit Vorschau und Ort
    const roh = (await runner.verlauf(id)).find((e) => e.kind === 'fyos.mensch');
    assert.equal(roh.data.text, 'Was siehst du?');
    assert.deepEqual(roh.data.anhaenge.map((a) => [a.art, a.name, a.typ, a.ansModell]), [['bild', 'skizze.png', 'image/png', true], ['datei', 'notiz.txt', 'text', undefined]]);
    assert.match(roh.data.anhaenge[0].vorschau, /^data:image\/(jpeg|png);base64,/);
    assert.deepEqual([roh.data.anhaenge[0].breite, roh.data.anhaenge[0].hoehe], [400, 300]);
    assert.ok(readFileSync(roh.data.anhaenge[0].pfad).equals(bild), 'das Original liegt im Datenordner');
    assert.ok(roh.data.anhaenge[0].pfad.startsWith(join(tmp, 'zug', 'anhaenge', `g-${id}`)));
    assert.equal(existsSync(join(ordner, 'skizze.png')), false, 'im Ordner des Projekts liegt nichts');
    assert.ok(roh.model[0].content[1].data.length > 100, 'im gespeicherten Verlauf steht das Bild für das Modell');

    // die Oberfläche: Ansicht und Strom ohne die Daten des Bildes
    const ansicht = await rufe('GET', `/api/gespraech/${id}/ansicht?voll=1`);
    const gesehen = ansicht.json.entries.find((e) => e.kind === 'fyos.mensch');
    assert.deepEqual(gesehen.model[0].content[1], { type: 'image', mimeType: 'image/png', data: '', bytes: Buffer.from(frage.content[1].data, 'base64').length });
    assert.match(gesehen.data.anhaenge[0].vorschau, /^data:image\//);
    await bis(() => ereignisse.some((e) => e.type === 'message_end' && e.entry?.kind === 'fyos.mensch'), 'Ereignis zur Nachricht');
    const bildBloecke = ereignisse.flatMap((e) => [e.message, ...(e.entry?.model ?? []), ...(e.entries ?? []).flatMap((x) => x.model ?? [])]).filter((m) => m?.role === 'user').flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'image');
    assert.ok(bildBloecke.length >= 1 && bildBloecke.every((b) => b.data === ''), 'kein Ereignis trägt die Daten des Bildes');
    await strom.stop();

    // die nächste Anfrage enthält das Bild weiter (es gehört zum Gespräch)
    await runner.sende(id, 'Und jetzt?');
    await fertig(id, 2);
    assert.equal(anfragen[1].filter((m) => m.role === 'user')[0].content[1].type, 'image');

    // nur Anhänge, kein Satz: geht
    const nur = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: '', anhaenge: [{ art: 'datei', name: 'allein.txt', text: 'x\n' }] });
    assert.equal(nur.status, 200);
    await fertig(id, 3);
    assert.match(textVon(anfragen[2].at(-1)), /^Angehängte Datei: allein\.txt/);
    assert.equal((await runner.verlauf(id)).filter((e) => e.kind === 'fyos.mensch').at(-1).data.text, '');
    // ohne Satz und ohne Anhang bleibt die Nachricht leer
    await assert.rejects(runner.sende(id, '  ', { anhaenge: [] }), /Nachricht ist leer/);

    // ein Anhang, der nicht stimmt: Fehler der Anfrage, nichts geht ans Modell
    const vorher = anfragen.length;
    const falsch = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: 'Schau', anhaenge: [{ art: 'bild', name: 'x.png', daten: b64('kein bild, nur text') }] });
    assert.deepEqual([falsch.status, /kein Bild, das der Runner annimmt/.test(falsch.json.fehler)], [415, true]);
    await warte(150);
    assert.equal(anfragen.length, vorher);
  });
});

test('Zug: sieht das Modell keine Bilder, bekommt es keinen Bild-Block, sondern Ort und einen ehrlichen Satz', async () => {
  await mitRunner(
    'blind',
    async ({ runner, ordner, anfragen, rufe, fertig }) => {
      const id = (await runner.neuesGespraech({ titel: 'blind', ordner })).id;
      assert.deepEqual([(await rufe('GET', '/api/anhaenge')).json.bilder, (await rufe('GET', '/api/anhaenge')).json.bilderQuelle], [false, 'einstellung']);
      const r = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: 'Was siehst du?', anhaenge: [{ art: 'bild', name: 'skizze.png', daten: b64(KLEIN) }] });
      assert.deepEqual([r.status, r.json.anhaenge], [200, [{ art: 'bild', name: 'skizze.png', groesse: KLEIN.length, ansModell: false }]]);
      await fertig(id, 1);
      const frage = anfragen[0].at(-1);
      assert.equal(typeof frage.content === 'string' || frage.content.every((b) => b.type === 'text'), true, 'kein Bild-Block');
      assert.match(textVon(frage), /Dein Modell sieht keine Bilder: du kannst es nicht ansehen, nur als Datei verwenden\./);
      const eintrag = (await runner.verlauf(id)).find((e) => e.kind === 'fyos.mensch');
      assert.equal(eintrag.data.anhaenge[0].ansModell, false);
      assert.match(eintrag.data.anhaenge[0].vorschau, /^data:image\//, 'die Vorschau für den Menschen gibt es trotzdem');
    },
    { bilder: false },
  );
});

test('Zug: eine große Datei steht nur mit ihrem Anfang im Gespräch; den Rest liest der Agent mit read an ihrem Ort im Datenordner', async () => {
  const inhalt = `${Array.from({ length: 300 }, (_, i) => `Zeile ${i + 1}`).join('\n')}\n`;
  await mitRunner(
    'lesen',
    async ({ runner, ordner, anfragen, rufe, fertig }) => {
      const id = (await runner.neuesGespraech({ titel: 'lesen', ordner })).id;
      const r = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: 'Was steht in Zeile 250?', anhaenge: [{ art: 'datei', name: 'lauf.log', text: inhalt }] });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      await fertig(id, 1);
      const verlauf = await runner.verlauf(id);
      const pfad = verlauf.find((e) => e.kind === 'fyos.mensch').data.anhaenge[0].pfad;
      assert.equal(pfad.startsWith(`${ordner}/`), false, 'die Datei liegt nicht im Projekt (und nicht in einem erlaubten Ordner)');
      const frage = textVon(anfragen[0].at(-1));
      assert.match(frage, /Angehängte Datei: lauf\.log \([\d,]+ KB, 300 Zeilen\), gespeichert unter .+lauf\.log\. Sie steht nicht ganz im Gespräch: lies mit read, was du brauchst \(offset und limit\)\. Ihr Anfang:\n```\nZeile 1\n/);
      assert.deepEqual([frage.includes(`Zeile ${ANHANG_GRENZEN.kopfZeilen}\n`), frage.includes(`Zeile ${ANHANG_GRENZEN.kopfZeilen + 1}\n`), frage.includes('Zeile 251')], [true, false, false]);
      const gelesen = verlauf.flatMap((e) => e.model ?? []).find((m) => m.role === 'toolResult' && m.toolName === 'read');
      assert.equal(gelesen.isError, false, textVon(gelesen));
      assert.match(textVon(gelesen), /Zeile 250\nZeile 251/);
    },
    {
      nurProjekt: true,
      // das Modell liest, was der Runner ihm als Ort nennt
      geber: (ms) => {
        const letzte = ms.findLastIndex((m) => m.role === 'user');
        if (ms.slice(letzte + 1).some((m) => m.role === 'toolResult')) return null;
        const ort = /gespeichert unter (.+?)\. Sie steht nicht ganz/.exec(textVon(ms[letzte]));
        return ort ? fauxAssistantMessage([fauxToolCall('read', { path: ort[1], offset: 250, limit: 2 })], { stopReason: 'toolUse' }) : null;
      },
    },
  );
});

test('Ansicht eines Bildes: klein unverändert, groß verkleinert; kein Bild und zu viele Bildpunkte mit Grund', async () => {
  const a = new Anhaenge({ ordner: join(tmp, 'ansicht-rein') });
  const klein = await a.ansicht(KLEIN, 'klein.png');
  assert.deepEqual([klein.typ, klein.breite, klein.hoehe, klein.verkleinert, Buffer.from(klein.bild, 'base64').equals(KLEIN)], ['image/png', 64, 48, false, true]);
  // 2400 × 1200 aus Rauschen: rund 8,6 MB, also über der Grenze für „unverändert“ und breiter als die Kante der Ansicht
  const gross = rauschPng(2400, 1200);
  assert.ok(gross.length > ANHANG_GRENZEN.ansichtDirektBytes && gross.length < ANHANG_GRENZEN.bildBytes, String(gross.length));
  const g = await a.ansicht(gross, 'gross.png');
  const gezeigt = Buffer.from(g.bild, 'base64');
  assert.deepEqual([g.breite, g.hoehe, g.verkleinert, bildMasse(gezeigt)], [2400, 1200, true, { breite: 2048, hoehe: 1024 }], 'die Antwort nennt die Maße des Originals');
  assert.ok(g.bild.length <= ANHANG_GRENZEN.ansichtBase64 && ['image/jpeg', 'image/png'].includes(g.typ));
  await assert.rejects(a.ansicht(Buffer.from('nur text, kein bild'), 'notiz.txt'), (f) => f.status === 415 && /kein Bild/.test(f.message));
  // ein PNG, dessen Kopf mehr Bildpunkte nennt, als der Runner entpackt: abgewiesen, bevor etwas entpackt wird
  const riesig = Buffer.from(KLEIN);
  riesig.writeUInt32BE(20000, 16);
  riesig.writeUInt32BE(20000, 20);
  await assert.rejects(a.ansicht(riesig, 'riesig.png'), (f) => f.status === 413 && /zu viele Bildpunkte/.test(f.message));
  // kaputte Daten hinter einem gültigen Kopf, groß genug für den Verarbeiter: nicht lesbar
  const kaputt = Buffer.concat([KLEIN.subarray(0, 40), randomBytes(ANHANG_GRENZEN.ansichtDirektBytes + 10)]);
  await assert.rejects(a.ansicht(kaputt, 'kaputt.png'), (f) => f.status === 415);
});

test('Ansicht über den Datei-Weg: Anhänge des eigenen Gesprächs als Text und als Bild; fremde Gespräche, Rückwege und die Datenbank bleiben zu', async () => {
  await mitRunner(
    'ansicht',
    async ({ runner, ordner, rufe, fertig }) => {
      const id = (await runner.neuesGespraech({ titel: 'ansicht', ordner })).id;
      const anderes = (await runner.neuesGespraech({ titel: 'anderes', ordner })).id;
      const bild = png(400, 300);
      const r = await rufe('POST', `/api/gespraech/${id}/nachricht`, {
        text: 'Schau',
        anhaenge: [{ art: 'bild', name: 'skizze.png', daten: b64(bild) }, { art: 'datei', name: 'lauf.log', text: 'eins\nzwei\n' }, { art: 'datei', name: 'roh.bin', daten: b64(Buffer.from([1, 0, 2])) }],
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      await fertig(id, 1);
      const [a, b, c] = (await runner.verlauf(id)).find((e) => e.kind === 'fyos.mensch').data.anhaenge;
      assert.equal(a.pfad.startsWith(`${ordner}/`), false, 'die Anhänge liegen außerhalb des einzigen erlaubten Ordners');
      const lies = (pfad, extra = '', g = id) => rufe('GET', `/api/datei?pfad=${encodeURIComponent(pfad)}${g === null ? '' : `&gespraech=${g}`}${extra}`);

      // Text wie jede andere Datei
      const text = await lies(b.pfad);
      assert.deepEqual([text.status, text.json.text, text.json.binaer, text.json.abgeschnitten, text.json.groesse], [200, 'eins\nzwei\n', false, false, 10]);
      // ein Bild ist ohne `bild=1` eine Binärdatei (wie bisher), mit `bild=1` kommt es als Bild
      const ohne = await lies(a.pfad);
      assert.deepEqual([ohne.status, ohne.json.binaer, 'bild' in ohne.json], [200, true, false]);
      const mit = await lies(a.pfad, '&bild=1');
      assert.deepEqual([mit.status, mit.json.typ, mit.json.breite, mit.json.hoehe, mit.json.verkleinert, mit.json.groesse, mit.json.pfad], [200, 'image/png', 400, 300, false, bild.length, a.pfad]);
      assert.ok(Buffer.from(mit.json.bild, 'base64').equals(bild));
      // was kein Bild ist, kommt mit Kennwort zurück
      const keins = await lies(b.pfad, '&bild=1');
      assert.deepEqual([keins.status, keins.json.fehler], [415, 'kein_bild']);
      assert.deepEqual([(await lies(c.pfad, '&bild=1')).status, (await lies(c.pfad)).json.binaer], [415, true]);

      // nicht lesbar: ohne Gespräch, über ein anderes Gespräch, über einen Rückweg, die Datenbank daneben, ein erfundener Name
      assert.equal((await lies(a.pfad, '', null)).json.fehler, 'ausserhalb');
      assert.equal((await lies(a.pfad, '&bild=1', anderes)).json.fehler, 'ausserhalb');
      assert.equal((await lies(`${dirname(a.pfad)}/../g-${id}/${basename(a.pfad)}`)).json.fehler, 'ausserhalb');
      assert.equal((await lies(join(dirname(dirname(dirname(a.pfad))), 'fyos.sqlite'), '&bild=1')).json.fehler, 'ausserhalb');
      assert.deepEqual([(await lies(join(dirname(a.pfad), 'gibt-es-nicht.png'), '&bild=1')).status], [404]);
      assert.equal((await lies(a.pfad, '&bild=1', 99999)).json.fehler, 'gespraech_nicht_gefunden');

      // eine Bilddatei im Ordner der Sitzung geht genauso; eine zu große wird nicht gelesen
      writeFileSync(join(ordner, 'logo.png'), KLEIN);
      const logo = await lies(join(ordner, 'logo.png'), '&bild=1');
      assert.deepEqual([logo.status, logo.json.breite, logo.json.hoehe, logo.json.verkleinert], [200, 64, 48, false]);
      writeFileSync(join(ordner, 'riesig.png'), Buffer.concat([KLEIN, Buffer.alloc(ANHANG_GRENZEN.bildBytes)]));
      const riesig = await lies(join(ordner, 'riesig.png'), '&bild=1');
      assert.deepEqual([riesig.status, riesig.json.fehler], [413, 'zu_gross']);
    },
    { nurProjekt: true },
  );
});

test('Der volle Runner nimmt keine Anhänge an: der Weg fehlt, das Feld wird wie bisher nicht gelesen', async () => {
  await mitRunner(
    'voll',
    async ({ runner, anfragen, rufe, fertig }) => {
      assert.equal(runner.anhaenge.an, false);
      assert.equal((await rufe('GET', '/api/anhaenge')).status, 404);
      const neu = await rufe('POST', '/api/gespraeche', { titel: 'voll' });
      const id = neu.json.gespraech.id;
      const r = await rufe('POST', `/api/gespraech/${id}/nachricht`, { text: 'Hallo', anhaenge: [{ art: 'bild', name: 'x.png', daten: b64(KLEIN) }] });
      assert.equal(r.status, 200);
      assert.equal('anhaenge' in r.json, false);
      await fertig(id, 1);
      assert.equal(textVon(anfragen[0].at(-1)).endsWith('Hallo'), true);
      assert.equal(JSON.stringify(anfragen[0]).includes('"image"'), false);
      await assert.rejects(runner.sende(id, 'Hallo', { anhaenge: [{ art: 'datei', name: 'a', text: 'a' }] }), (f) => f.status === 400 && /nimmt keine Anhänge an/.test(f.message));
      // der Datei-Weg kennt dort `bild=1` nicht: ein Bild in einem erlaubten Ordner bleibt eine Binärdatei
      writeFileSync(join(tmp, 'voll', 'logo.png'), KLEIN);
      const logo = await rufe('GET', `/api/datei?pfad=${encodeURIComponent(join(tmp, 'voll', 'logo.png'))}&gespraech=${id}&bild=1`);
      assert.deepEqual([logo.status, logo.json.binaer, 'bild' in logo.json], [200, true, false]);
    },
    { lokal: false },
  );
});
