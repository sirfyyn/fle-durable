/**
 * Stände vor jeder Dateiänderung und Zurückspulen im lokalen Einstieg (src/staende.js, `zurueck` in src/runner.js).
 *
 * Erst die reinen Funktionen (Pfad, Zeilenvergleich, Patch), dann die Ablage ohne Runner, dann ganze Züge am echten Runner
 * mit Faux-Modell und die Wege über HTTP.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as CTX } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { AgentMeta } from '../src/documents.js';
import { durableKonfiguration } from '../src/durable.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';
import { STAND_ANFANG, Staende, patchAus, relativZu, staendeOrdner, werkzeugPfad, zeilenDiff } from '../src/staende.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'staende-')));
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
const modelle = (entries) => entries.flatMap((e) => e.model ?? []);
const lies = (...teile) => readFileSync(join(...teile), 'utf8');

// --- reine Funktionen ---
test('werkzeugPfad und relativZu: relativ zum Ordner der Sitzung, absolut, Tilde, @ davor; die Anzeige kürzt nur im Ordner', () => {
  assert.equal(werkzeugPfad('/a/b', 'c/d.txt'), '/a/b/c/d.txt');
  assert.equal(werkzeugPfad('/a/b', './c/../d.txt'), '/a/b/d.txt');
  assert.equal(werkzeugPfad('/a/b', '/x/y.txt'), '/x/y.txt');
  assert.equal(werkzeugPfad('/a/b', '@c.txt'), '/a/b/c.txt');
  assert.equal(werkzeugPfad('/a/b', '~/c.txt'), join(homedir(), 'c.txt'));
  assert.equal(werkzeugPfad('/a/b', 'file:///x/y%20z.txt'), '/x/y z.txt');
  assert.equal(werkzeugPfad('/a/b', 'mit leer.txt'), '/a/b/mit leer.txt');
  assert.equal(relativZu('/a/b', '/a/b/c/d.txt'), 'c/d.txt');
  assert.equal(relativZu('/a/b', '/a/x.txt'), '/a/x.txt');
  assert.equal(relativZu(null, '/a/x.txt'), '/a/x.txt');
});

/** Einen Unified-Patch auf die Zeilen des alten Textes anwenden (prüft Zeilennummern und Inhalt der Bereiche). */
function wendeAn(alt, patch) {
  const a = alt.split('\n');
  if (a.at(-1) === '') a.pop();
  const aus = [];
  let i = 0; // nächste Zeile des alten Textes (0-basiert)
  const zeilen = patch.split('\n');
  let k = 0;
  while (k < zeilen.length) {
    const kopf = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(zeilen[k]);
    k += 1;
    if (!kopf) continue;
    const [altStart, altZahl, neuStart, neuZahl] = kopf.slice(1).map(Number);
    const ab = altZahl ? altStart - 1 : altStart;
    while (i < ab) aus.push(a[i++]);
    assert.equal(aus.length + 1, neuZahl ? neuStart : neuStart + 1, `Zeilennummer im neuen Text bei ${zeilen[k - 1]}`);
    let altRest = altZahl;
    let neuRest = neuZahl;
    while (altRest > 0 || neuRest > 0) {
      const z = zeilen[k++];
      const art = z[0];
      const text = z.slice(1);
      if (art === ' ') {
        assert.equal(a[i], text, 'Kontextzeile stimmt');
        aus.push(a[i++]);
        altRest -= 1;
        neuRest -= 1;
      } else if (art === '-') {
        assert.equal(a[i], text, 'entfernte Zeile stimmt');
        i += 1;
        altRest -= 1;
      } else if (art === '+') {
        aus.push(text);
        neuRest -= 1;
      } else assert.fail(`unbekannte Zeile im Patch: ${z}`);
    }
  }
  while (i < a.length) aus.push(a[i++]);
  return aus;
}

test('zeilenDiff und patchAus: kürzester Weg, echte Zeilennummern, Bereiche mit Kontext; angewandt ergibt der Patch den neuen Text', () => {
  assert.deepEqual(zeilenDiff(['a', 'b', 'c'], ['a', 'x', 'c']), [[' ', 'a'], ['-', 'b'], ['+', 'x'], [' ', 'c']]);
  assert.deepEqual(zeilenDiff([], ['a']), [['+', 'a']]);
  assert.deepEqual(zeilenDiff(['a'], []), [['-', 'a']]);
  assert.deepEqual(zeilenDiff(['a', 'b'], ['a', 'b']), [[' ', 'a'], [' ', 'b']]);

  assert.deepEqual(patchAus('x.txt', 'gleich\n', 'gleich\n'), { patch: '', plus: 0, minus: 0 });
  const neu = patchAus('neu.txt', '', 'eins\nzwei\n');
  assert.equal(neu.patch, '--- neu.txt\n+++ neu.txt\n@@ -0,0 +1,2 @@\n+eins\n+zwei\n');
  assert.deepEqual([neu.plus, neu.minus], [2, 0]);
  const leer = patchAus('weg.txt', 'eins\nzwei\n', '');
  assert.equal(leer.patch, '--- weg.txt\n+++ weg.txt\n@@ -1,2 +0,0 @@\n-eins\n-zwei\n');

  // zwei Änderungen weit auseinander: zwei Bereiche mit je drei Zeilen Kontext; nah beieinander: einer
  const alt = Array.from({ length: 30 }, (_, i) => `Zeile ${i + 1}`);
  const weit = alt.slice();
  weit[4] = 'geändert 5';
  weit[24] = 'geändert 25';
  const p = patchAus('d.txt', `${alt.join('\n')}\n`, `${weit.join('\n')}\n`);
  assert.deepEqual([p.plus, p.minus], [2, 2]);
  assert.deepEqual(p.patch.split('\n').filter((z) => z.startsWith('@@')), ['@@ -2,7 +2,7 @@', '@@ -22,7 +22,7 @@']);
  assert.deepEqual(wendeAn(alt.join('\n'), p.patch), weit);
  const nah = alt.slice();
  nah[4] = 'geändert 5';
  nah[9] = 'geändert 10';
  assert.deepEqual(patchAus('d.txt', alt.join('\n'), nah.join('\n')).patch.split('\n').filter((z) => z.startsWith('@@')), ['@@ -2,12 +2,12 @@']);

  // viele zufällige Paare (fester Keim): der Patch führt vom alten zum neuen Text, und die Zahlen stimmen
  let keim = 12345;
  const zufall = (n) => {
    keim = (keim * 1103515245 + 12345) & 0x7fffffff;
    return keim % n;
  };
  for (let lauf = 0; lauf < 300; lauf++) {
    const a = Array.from({ length: zufall(40) }, () => `z${zufall(12)}`);
    const b = a.slice();
    for (let s = zufall(8); s > 0; s--) {
      const stelle = zufall(b.length + 1);
      const art = zufall(3);
      if (art === 0) b.splice(stelle, 0, `n${zufall(12)}`);
      else if (art === 1 && b.length) b.splice(Math.min(stelle, b.length - 1), 1);
      else if (b.length) b[Math.min(stelle, b.length - 1)] = `e${zufall(12)}`;
    }
    const q = patchAus('z.txt', a.join('\n'), b.join('\n'));
    if (a.join('\n') === b.join('\n')) assert.equal(q.patch, '');
    else assert.deepEqual(wendeAn(a.join('\n'), q.patch), b, `Lauf ${lauf}`);
    const ops = zeilenDiff(a, b);
    assert.deepEqual(ops.filter(([art]) => art !== '+').map(([, z]) => z), a);
    assert.deepEqual(ops.filter(([art]) => art !== '-').map(([, z]) => z), b);
    assert.deepEqual([q.plus, q.minus], [ops.filter(([art]) => art === '+').length, ops.filter(([art]) => art === '-').length]);
  }
  // zu verschieden für den kurzen Weg: die Mitte gilt ganz als ersetzt, das Ergebnis stimmt trotzdem
  const viele = Array.from({ length: 50 }, (_, i) => `a${i}`);
  const andere = Array.from({ length: 50 }, (_, i) => `b${i}`);
  const grob = zeilenDiff(['kopf', ...viele, 'fuss'], ['kopf', ...andere, 'fuss'], { maxD: 10 });
  assert.deepEqual([grob[0], grob.at(-1), grob.filter(([art]) => art === '-').length, grob.filter(([art]) => art === '+').length], [[' ', 'kopf'], [' ', 'fuss'], 50, 50]);
});

test('staendeOrdner: nur im lokalen Einstieg und nur neben einer festen Datenbank', () => {
  assert.equal(staendeOrdner({ pi_durable: { lokal: true, storage: '/daten/x/fyos.sqlite' } }), '/daten/x/staende');
  assert.equal(staendeOrdner({ pi_durable: { lokal: true, storage: ':memory:' } }), null);
  assert.equal(staendeOrdner({ pi_durable: { lokal: false, storage: '/daten/x/fyos.sqlite' } }), null);
  assert.equal(staendeOrdner({ pi_durable: { lokal: true, storage: '/daten/x/fyos.sqlite' } }, '/woanders/a.sqlite'), '/woanders/staende');
});

// --- die Ablage ohne Runner ---
test('Ablage: festhalten, Übersicht, Unterschied, zurück auf einen Stand, Konflikt, eine Datei zurück, Aufräumen', () => {
  const basis = join(tmp, 'ablage');
  const projekt = join(basis, 'projekt');
  mkdirSync(join(projekt, 'src'), { recursive: true });
  let uhr = 1000;
  const s = new Staende({ ordner: join(basis, 'staende'), jetzt: () => (uhr += 1) });
  assert.equal(new Staende({ ordner: null }).an, false);
  assert.deepEqual(new Staende({ ordner: null }).lesen(1), { aenderungen: [], zurueck: [] });
  const a = join(projekt, 'a.txt');
  const b = join(projekt, 'src', 'b.txt');
  const c = join(projekt, 'c.txt');
  writeFileSync(b, 'eins\nzwei\ndrei\n');
  /** Ein Aufruf: davor festhalten, schreiben, danach festhalten. */
  let nr = 0;
  const aendere = (pfad, inhalt, stand, werkzeug = 'write') => {
    const schluessel = `1\nruf-${++nr}`;
    const satz = s.vorher({ gespraech: 1, schluessel, aufruf: `ruf-${nr}`, werkzeug, pfad, stand });
    if (inhalt !== null) writeFileSync(pfad, inhalt);
    return { satz, danach: s.nachher({ schluessel, name: pfad }) };
  };

  // Stand 10: a neu, b geändert
  const erstes = aendere(a, 'A1\n', 10);
  assert.deepEqual([erstes.satz.gabEs, erstes.satz.vorher, erstes.danach.neu, erstes.danach.plus, erstes.danach.minus], [false, null, true, 1, 0]);
  const zweites = aendere(b, 'eins\nZWEI\ndrei\n', 10, 'edit');
  assert.deepEqual([zweites.satz.gabEs, zweites.satz.bild, zweites.danach.plus, zweites.danach.minus, zweites.danach.neu], [true, true, 1, 1, false]);
  assert.match(zweites.danach.patch, /^--- .*b\.txt\n\+\+\+ .*b\.txt\n@@ -1,3 \+1,3 @@\n eins\n-zwei\n\+ZWEI\n drei\n$/);
  // ein Aufruf, der nichts ändert (gescheitert), zählt nicht
  const nichts = aendere(b, null, 10, 'edit');
  assert.equal(nichts.danach.unveraendert, true);
  // Stand 20: a überschrieben, b noch einmal, c neu; für Stand 20 wird der Inhalt jeder Datei einmal gesichert
  assert.equal(aendere(a, 'A2\nmehr\n', 20).satz.bild, true);
  const viertes = aendere(b, 'eins\nZWEI\ndrei\nvier\n', 20, 'edit');
  assert.equal(viertes.satz.bild, true);
  const fuenftes = aendere(b, 'eins\nZWEI\ndrei\nvier\nfünf\n', 20, 'edit');
  assert.equal(fuenftes.satz.bild, false, 'die zweite Änderung derselben Datei im selben Stand sichert den Inhalt nicht noch einmal');
  aendere(c, 'C\n', 20);
  assert.equal(s.lesen(1).aenderungen.length, 6);

  const eintraege = [
    { id: 10, kind: 'fyos.mensch', data: { text: 'Erste   Bitte\nmit Umbruch', zeit: 500 } },
    { id: 15, kind: 'fyos.mensch', data: { text: 'vom Runner', von: 'runner', zeit: 600 } },
    { id: 20, kind: 'fyos.mensch', data: { text: 'Zweite Bitte', zeit: 700 } },
  ];
  const u = s.uebersicht(1, { ordner: projekt, eintraege });
  assert.deepEqual(u.dateien, [
    { pfad: a, relativ: 'a.txt', zustand: 'neu', plus: 2, minus: 0, aenderungen: 2, fremd: false, gesichert: true },
    { pfad: b, relativ: 'src/b.txt', zustand: 'geaendert', plus: 3, minus: 1, aenderungen: 3, fremd: false, gesichert: true },
    { pfad: c, relativ: 'c.txt', zustand: 'neu', plus: 1, minus: 0, aenderungen: 1, fremd: false, gesichert: true },
  ]);
  assert.deepEqual(u.gesamt, { dateien: 3, plus: 6, minus: 1 });
  assert.deepEqual(u.staende, [
    { id: '10', zeit: 500, titel: 'Erste Bitte mit Umbruch', aenderungen: 2, dateien: 2, gespraech: true },
    { id: '20', zeit: 700, titel: 'Zweite Bitte', aenderungen: 4, dateien: 3, gespraech: true },
  ]);
  // liegt ein Neuanfang des Kontexts nach der Nachricht, kann das Gespräch nicht mit zurück
  const verdichtet = s.uebersicht(1, { ordner: projekt, eintraege: [eintraege[0], { id: 17, kind: 'pi.compaction' }, eintraege[2]] });
  assert.deepEqual(verdichtet.staende.map((x) => x.gespraech), [false, true]);
  assert.equal(s.uebersicht(1, { ordner: projekt }).staende[0].titel, null, 'ohne Verlauf bleibt der Stand, nur ohne Titel');

  const d = s.diff(1, b, { ordner: projekt });
  assert.deepEqual([d.relativ, d.plus, d.minus], ['src/b.txt', 3, 1]);
  assert.equal(d.patch, '--- src/b.txt\n+++ src/b.txt\n@@ -1,3 +1,5 @@\n eins\n-zwei\n+ZWEI\n drei\n+vier\n+fünf\n');
  assert.throws(() => s.diff(1, join(projekt, 'fremd.txt')), /keine Änderung festgehalten/);

  // Probe und zurück auf Stand 20: a und b wie nach Stand 10, c weg
  assert.deepEqual(s.pruefen(1, { stand: 20, ordner: projekt }).dateien, [
    { pfad: a, relativ: 'a.txt', aktion: 'wiederherstellen', fremd: false },
    { pfad: b, relativ: 'src/b.txt', aktion: 'wiederherstellen', fremd: false },
    { pfad: c, relativ: 'c.txt', aktion: 'loeschen', fremd: false },
  ]);
  assert.equal(lies(a), 'A2\nmehr\n', 'die Probe ändert nichts');
  const r = s.zurueck(1, { stand: 20, ordner: projekt });
  assert.deepEqual(r.dateien.map((x) => [x.relativ, x.aktion]), [['a.txt', 'wiederhergestellt'], ['src/b.txt', 'wiederhergestellt'], ['c.txt', 'geloescht']]);
  assert.deepEqual([lies(a), lies(b), existsSync(c)], ['A1\n', 'eins\nZWEI\ndrei\n', false]);
  const danach = s.uebersicht(1, { ordner: projekt, eintraege });
  assert.deepEqual(danach.staende.map((x) => x.id), ['10']);
  assert.deepEqual(danach.dateien.map((x) => [x.relativ, x.plus, x.minus]), [['a.txt', 1, 0], ['src/b.txt', 1, 1]]);
  // was dabei überschrieben und gelöscht wurde, ist gesichert
  const marke = s.lesen(1).zurueck.at(-1);
  assert.deepEqual([marke.stand, marke.aenderungen.length, marke.dateien.map((x) => x.aktion)], ['20', 4, ['wiederhergestellt', 'wiederhergestellt', 'geloescht']]);
  const bilder = join(basis, 'staende', 'g-1', 'bilder');
  assert.equal(lies(bilder, marke.dateien[0].davor), 'A2\nmehr\n');
  assert.equal(lies(bilder, marke.dateien[2].davor), 'C\n');

  // Konflikt: jemand anders ändert b; zurück auf Stand 10 tut dann nichts und nennt die Datei, mit `trotzdem` geht es
  writeFileSync(b, 'eins\nZWEI\ndrei\nvon Hand\n');
  assert.equal(s.uebersicht(1, { ordner: projekt }).dateien.find((x) => x.relativ === 'src/b.txt').fremd, true);
  assert.throws(
    () => s.zurueck(1, { stand: 10, ordner: projekt }),
    (f) => f.status === 409 && f.konflikte.length === 1 && f.konflikte[0].relativ === 'src/b.txt' && /src\/b\.txt\. Nichts wurde zurückgesetzt\.$/.test(f.message),
  );
  assert.deepEqual([lies(a), lies(b)], ['A1\n', 'eins\nZWEI\ndrei\nvon Hand\n']);
  const t = s.zurueck(1, { stand: 10, trotzdem: true, ordner: projekt });
  assert.deepEqual(t.dateien.map((x) => [x.relativ, x.aktion]), [['a.txt', 'geloescht'], ['src/b.txt', 'wiederhergestellt']]);
  assert.deepEqual([existsSync(a), lies(b)], [false, 'eins\nzwei\ndrei\n']);
  assert.equal(lies(bilder, s.lesen(1).zurueck.at(-1).dateien[1].davor), 'eins\nZWEI\ndrei\nvon Hand\n', 'auch die Fassung von Hand ist gesichert');
  assert.deepEqual(s.uebersicht(1, { ordner: projekt }), { dateien: [], staende: [], gesamt: { dateien: 0, plus: 0, minus: 0 } });

  // eine Datei zurück: nur ihre Änderungen, die anderen bleiben; danach sichert derselbe Stand den Inhalt wieder
  aendere(a, 'A3\n', 30);
  aendere(b, 'B3\n', 30);
  const eine = s.zurueck(1, { datei: b, ordner: projekt });
  assert.deepEqual(eine.dateien.map((x) => [x.relativ, x.aktion]), [['src/b.txt', 'wiederhergestellt']]);
  assert.deepEqual([lies(a), lies(b)], ['A3\n', 'eins\nzwei\ndrei\n']);
  assert.deepEqual(s.uebersicht(1, { ordner: projekt }).dateien.map((x) => x.relativ), ['a.txt']);
  writeFileSync(b, 'von Hand, vor der nächsten Änderung\n');
  assert.equal(aendere(b, 'B4\n', 30).satz.bild, true);
  s.zurueck(1, { stand: 30, ordner: projekt });
  assert.deepEqual([existsSync(a), lies(b)], [false, 'von Hand, vor der nächsten Änderung\n']);

  // ohne festgehaltenes Ergebnis (Absturz): die Änderung zählt, wenn die Datei anders ist; ein Stand ohne Nachricht heißt „anfang“
  s.vorher({ gespraech: 1, schluessel: '1\noffen', aufruf: 'offen', werkzeug: 'write', pfad: c, stand: null });
  writeFileSync(c, 'halb\n');
  const offen = s.uebersicht(1, { ordner: projekt });
  assert.deepEqual(offen.dateien.map((x) => [x.relativ, x.zustand, x.fremd]), [['c.txt', 'neu', false]]);
  assert.deepEqual(offen.staende.map((x) => [x.id, x.gespraech]), [[STAND_ANFANG, false]]);
  assert.deepEqual(s.zurueck(1, { stand: STAND_ANFANG, ordner: projekt }).dateien.map((x) => x.aktion), ['geloescht']);

  // eine zweite Ablage auf demselben Ordner liest dasselbe (Neustart); ein anderes Gespräch ist getrennt
  aendere(a, 'A5\n', 40);
  const neu = new Staende({ ordner: join(basis, 'staende') });
  assert.deepEqual(neu.uebersicht(1, { ordner: projekt }).dateien.map((x) => x.relativ), ['a.txt']);
  assert.deepEqual(neu.uebersicht(2, { ordner: projekt }).dateien, []);

  // Aufräumen: nur Gespräche, in denen lange nichts mehr festgehalten wurde
  neu.vorher({ gespraech: 'alt/../x', schluessel: 'x\n1', aufruf: '1', werkzeug: 'write', pfad: join(projekt, 'alt.txt'), stand: 1 });
  const ordnerAlt = join(basis, 'staende', 'g-alt____x');
  assert.equal(existsSync(join(ordnerAlt, 'aenderungen.jsonl')), true, 'die Kennung wird zu einem harmlosen Ordnernamen');
  const frueher = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(join(ordnerAlt, 'aenderungen.jsonl'), frueher, frueher);
  assert.equal(new Staende({ ordner: join(basis, 'staende') }).aufraeumen({ tage: 30 }), 1);
  assert.deepEqual(readdirSync(join(basis, 'staende')), ['g-1']);
});

test('Ablage: Binärdateien gehen zurück, zeigen aber keinen Unterschied; zu große Dateien werden nicht gesichert und bleiben, wie sie sind', () => {
  const basis = join(tmp, 'grenzen');
  const projekt = join(basis, 'projekt');
  mkdirSync(projekt, { recursive: true });
  const s = new Staende({ ordner: join(basis, 'staende'), bildGrenze: 1000 });
  const ruf = (name, pfad, inhalt) => {
    s.vorher({ gespraech: 1, schluessel: `1\n${name}`, aufruf: name, werkzeug: 'write', pfad, stand: 10 });
    writeFileSync(pfad, inhalt);
    return s.nachher({ schluessel: `1\n${name}`, name: pfad });
  };
  // binär: ein Nullbyte im Inhalt
  const bin = join(projekt, 'bild.bin');
  const vorher = Buffer.from([1, 2, 0, 3, 4]);
  writeFileSync(bin, vorher);
  const danach = ruf('a', bin, Buffer.from([9, 0, 9]));
  assert.deepEqual([danach.plus, danach.minus, danach.patch], [null, null, null]);
  // zu groß für die Ablage: 2000 Zeichen bei einer Grenze von 1000
  const gross = join(projekt, 'gross.txt');
  writeFileSync(gross, 'x'.repeat(2000));
  ruf('b', gross, 'kurz\n');
  const satz = s.lesen(1).aenderungen[1];
  assert.deepEqual([satz.zuGross, satz.bild, satz.groesse], [true, false, 2000]);

  const u = s.uebersicht(1, { ordner: projekt });
  assert.deepEqual(u.dateien.map((d) => [d.relativ, d.zustand, d.plus, d.minus, d.gesichert]), [['bild.bin', 'geaendert', null, null, true], ['gross.txt', 'geaendert', null, null, false]]);
  assert.deepEqual(u.gesamt, { dateien: 2, plus: 0, minus: 0 });
  assert.deepEqual([s.diff(1, bin, { ordner: projekt }).grund, s.diff(1, gross, { ordner: projekt }).grund], ['kein_text', 'nicht_gesichert']);
  assert.deepEqual(s.pruefen(1, { stand: 10, ordner: projekt }).dateien.map((d) => [d.relativ, d.aktion]), [['bild.bin', 'wiederherstellen'], ['gross.txt', 'nicht_gesichert']]);

  const r = s.zurueck(1, { stand: 10, ordner: projekt });
  assert.deepEqual(r.dateien.map((d) => [d.relativ, d.aktion]), [['bild.bin', 'wiederhergestellt'], ['gross.txt', 'nicht_gesichert']]);
  assert.deepEqual([readFileSync(bin).equals(vorher), lies(gross)], [true, 'kurz\n']);
  // was sich nicht wiederherstellen ließ, steht weiter als geändert da
  assert.deepEqual(s.uebersicht(1, { ordner: projekt }).dateien.map((d) => [d.relativ, d.gesichert]), [['gross.txt', false]]);
  assert.deepEqual(s.lesen(1).zurueck.at(-1).aenderungen.length, 1);
});

// --- ganze Züge ---
/** Der Runner im lokalen Modus mit einem Faux-Modell, das je Nachricht eine Folge von Werkzeugaufrufen abspielt. */
async function mitRunner(name, fn) {
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const anfragen = [];
  const bauen = async () => {
    const cfg = durableKonfiguration(
      { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
      { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } } },
    );
    const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
    const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
    const models = createModels();
    models.setProvider(faux.provider);
    // Drehbuch: die letzte Nachricht des Menschen nennt die Schritte als JSON nach „SPIEL “; je Werkzeugergebnis der nächste Schritt.
    faux.setResponses(
      Array.from({ length: 80 }, () => (context) => {
        anfragen.push(context.messages.slice());
        const ms = context.messages;
        let i = ms.length - 1;
        while (i >= 0 && ms[i].role !== 'user') i -= 1;
        const m = /SPIEL (\[[\s\S]*\])\s*$/.exec(textVon(ms[i]));
        const schritte = m ? JSON.parse(m[1]) : [];
        const n = ms.slice(i + 1).filter((x) => x.role === 'toolResult').length;
        if (n < schritte.length) return fauxAssistantMessage([fauxToolCall(schritte[n][0], schritte[n][1])], { stopReason: 'toolUse' });
        return fauxAssistantMessage(`ENDE ${n}`);
      }),
    );
    const runner = new Runner(cfg, { models });
    await runner.start();
    return { runner, cfg };
  };
  let { runner, cfg } = await bauen();
  const h = {
    get runner() {
      return runner;
    },
    cfg,
    ordner,
    anfragen,
    eintraege: async (id) => (await runner.ansicht(id, { voll: true })).entries,
    ergebnisse: async (id) => modelle((await runner.ansicht(id, { voll: true })).entries).filter((m) => m.role === 'toolResult'),
    enden: async (id) => modelle((await runner.ansicht(id, { voll: true })).entries).filter((m) => m.role === 'assistant' && textVon(m).startsWith('ENDE')).length,
    spiele: (id, text, schritte, opt) => runner.sende(id, `${text} SPIEL ${JSON.stringify(schritte)}`, opt),
    fertig: (id, n) => bis(async () => (await h.enden(id)) >= n, `Zug ${n} zu Ende`),
    neuStarten: async () => {
      await runner.close().catch(() => {});
      ({ runner } = await bauen());
    },
  };
  try {
    await fn(h);
  } finally {
    await runner.close().catch(() => {});
  }
}

test('Züge: der Runner hält vor write und edit den Stand fest; zurück auf einen Stand setzt Dateien und Gespräch gemeinsam zurück', async () => {
  await mitRunner('zuege', async (h) => {
    const { ordner, anfragen } = h;
    writeFileSync(join(ordner, 'b.txt'), 'eins\nzwei\ndrei\n');
    const g = await h.runner.neuesGespraech({ titel: 'zurück', ordner });
    const id = g.id;
    assert.deepEqual(await h.runner.staendeVon(id), { ordner, dateien: [], staende: [], gesamt: { dateien: 0, plus: 0, minus: 0 } });

    await h.spiele(id, 'Erste Bitte', [
      ['todo', { eintraege: [{ text: 'a anlegen', zustand: 'laeuft' }, { text: 'b ändern', zustand: 'offen' }] }],
      ['write', { path: 'a.txt', content: 'A1\n' }],
      ['edit', { path: 'b.txt', edits: [{ oldText: 'zwei', newText: 'ZWEI' }] }],
      ['todo', { eintraege: [{ text: 'a anlegen', zustand: 'fertig' }, { text: 'b ändern', zustand: 'fertig' }] }],
    ]);
    await h.fertig(id, 1);
    await h.spiele(id, 'Zweite Bitte', [
      ['todo', { eintraege: [{ text: 'umbauen', zustand: 'laeuft' }] }],
      ['write', { path: 'a.txt', content: 'A2\nmehr\n' }],
      ['write', { path: 'tief/c.txt', content: 'C\n' }],
      ['edit', { path: join(ordner, 'b.txt'), edits: [{ oldText: 'drei', newText: 'DREI' }] }],
      ['edit', { path: 'b.txt', edits: [{ oldText: 'gibt es nicht', newText: 'x' }] }],
    ]);
    await h.fertig(id, 2);
    assert.deepEqual([lies(ordner, 'a.txt'), lies(ordner, 'b.txt'), lies(ordner, 'tief', 'c.txt')], ['A2\nmehr\n', 'eins\nZWEI\nDREI\n', 'C\n']);

    // das Überschreiben trägt den echten Unterschied am Ergebnis, das Anlegen nicht (die Oberfläche zeigt dort die neuen Zeilen)
    const ergebnisse = await h.ergebnisse(id);
    const schreiben = ergebnisse.filter((m) => m.toolName === 'write');
    assert.deepEqual(schreiben.map((m) => typeof m.details?.patch), ['undefined', 'string', 'undefined']);
    assert.equal(schreiben[1].details.patch, '--- a.txt\n+++ a.txt\n@@ -1,1 +1,2 @@\n-A1\n+A2\n+mehr\n');
    assert.equal(ergebnisse.at(-1).isError, true, 'das gescheiterte edit');

    const menschen = (await h.eintraege(id)).filter((e) => e.kind === 'fyos.mensch');
    const u = await h.runner.staendeVon(id);
    assert.deepEqual(u.dateien.map((d) => [d.relativ, d.zustand, d.plus, d.minus, d.aenderungen, d.fremd]), [
      ['a.txt', 'neu', 2, 0, 2, false],
      ['b.txt', 'geaendert', 2, 2, 2, false],
      ['tief/c.txt', 'neu', 1, 0, 1, false],
    ]);
    assert.deepEqual(u.staende.map((s) => [s.id, s.titel.slice(0, 13), s.aenderungen, s.dateien, s.gespraech]), [
      [String(menschen[0].id), 'Erste Bitte S', 2, 2, true],
      [String(menschen[1].id), 'Zweite Bitte ', 3, 3, true],
    ]);
    assert.equal(u.staende[1].zeit, menschen[1].data.zeit);
    assert.equal((await h.runner.staendeDiff(id, join(ordner, 'b.txt'))).patch, '--- b.txt\n+++ b.txt\n@@ -1,3 +1,3 @@\n eins\n-zwei\n-drei\n+ZWEI\n+DREI\n');
    assert.deepEqual((await h.runner.aufgaben(id)).eintraege, [{ text: 'umbauen', zustand: 'laeuft' }]);

    // Probe: sagt, was geschähe, und ändert nichts
    const stand2 = String(menschen[1].id);
    const probe = await h.runner.zurueck(id, { stand: stand2, probe: true });
    assert.deepEqual([probe.probe, probe.gespraech, probe.zeit, probe.dateien.map((d) => [d.relativ, d.aktion])], [
      true, true, menschen[1].data.zeit, [['a.txt', 'wiederherstellen'], ['tief/c.txt', 'loeschen'], ['b.txt', 'wiederherstellen']],
    ]);
    assert.ok(probe.eintraege >= 9, `Einträge, die nicht mehr zählen: ${probe.eintraege}`);
    assert.equal(lies(ordner, 'a.txt'), 'A2\nmehr\n');

    // zurück auf den Stand vor der zweiten Bitte
    const vorher = (await h.eintraege(id)).length;
    const r = await h.runner.zurueck(id, { stand: stand2 });
    assert.deepEqual([r.ok, r.gespraech, r.nachricht.slice(0, 12), r.dateien.map((d) => [d.relativ, d.aktion])], [
      true, true, 'Zweite Bitte', [['a.txt', 'wiederhergestellt'], ['tief/c.txt', 'geloescht'], ['b.txt', 'wiederhergestellt']],
    ]);
    assert.deepEqual([lies(ordner, 'a.txt'), lies(ordner, 'b.txt'), existsSync(join(ordner, 'tief', 'c.txt'))], ['A1\n', 'eins\nZWEI\ndrei\n', false]);
    // der Verlauf bleibt stehen und bekommt einen Eintrag, der sagt, ab wo nichts mehr zählt
    const nachher = await h.eintraege(id);
    assert.equal(nachher.length, vorher + 1);
    const marke = nachher.at(-1);
    assert.equal(marke.kind, 'fyos.zurueck');
    assert.deepEqual([marke.data.art, marke.data.stand, marke.data.ab, marke.data.gespraech, marke.data.standZeit, marke.data.dateien], [
      'stand', stand2, menschen[1].id, true, menschen[1].data.zeit,
      [{ relativ: 'a.txt', aktion: 'wiederhergestellt' }, { relativ: 'tief/c.txt', aktion: 'geloescht' }, { relativ: 'b.txt', aktion: 'wiederhergestellt' }],
    ]);
    // die Aufgabenliste zeigt wieder, was das Modell vor dem Stand zuletzt gesetzt hatte
    assert.deepEqual((await h.runner.aufgaben(id)).eintraege, [{ text: 'a anlegen', zustand: 'fertig' }, { text: 'b ändern', zustand: 'fertig' }]);
    const danach = await h.runner.staendeVon(id);
    assert.deepEqual(danach.staende.map((s) => s.id), [String(menschen[0].id)]);
    assert.deepEqual(danach.dateien.map((d) => [d.relativ, d.plus, d.minus]), [['a.txt', 1, 0], ['b.txt', 1, 1]]);

    // die nächste Anfrage ans Modell kennt die zweite Bitte nicht mehr, die erste samt Werkzeugen schon; der Systemtext bleibt
    const zahl = anfragen.length;
    await h.spiele(id, 'Dritte Bitte', []);
    await h.fertig(id, 3);
    const gesehen = anfragen[zahl].map((m) => `${m.role}:${textVon(m).slice(0, 12)}`);
    assert.equal(gesehen.some((t) => t.startsWith('user:Zweite Bitte')), false);
    assert.equal(gesehen.filter((t) => t.startsWith('user:')).length, 2);
    assert.deepEqual([gesehen[0].startsWith('system:'), gesehen[1], gesehen.at(-1)], [true, 'user:Erste Bitte ', 'user:Dritte Bitte']);
    assert.equal(anfragen[zahl].filter((m) => m.role === 'toolResult').length, 4);

    // ein Stand, der schon zurückgenommen ist, lässt sich nicht noch einmal als Gespräch zurückspulen
    await assert.rejects(h.runner.zurueck(id, { stand: stand2, dateien: false }), (f) => f.status === 409 && /nicht zurückspulen/.test(f.message));

    // zurück auf den ersten Stand: alles wie vor der Arbeit des Agenten, und das Gespräch beginnt von vorn (der Systemtext bleibt)
    const stand1 = String(menschen[0].id);
    const erster = await h.runner.zurueck(id, { stand: stand1 });
    assert.deepEqual(erster.dateien.map((d) => [d.relativ, d.aktion]), [['a.txt', 'geloescht'], ['b.txt', 'wiederhergestellt']]);
    assert.deepEqual([existsSync(join(ordner, 'a.txt')), lies(ordner, 'b.txt')], [false, 'eins\nzwei\ndrei\n']);
    assert.deepEqual((await h.runner.aufgaben(id)).eintraege, []);
    const z2 = anfragen.length;
    await h.spiele(id, 'Vierte Bitte', []);
    await h.fertig(id, 4);
    assert.deepEqual(anfragen[z2].map((m) => m.role), ['system', 'user']);
    assert.match(textVon(anfragen[z2][1]), /^Vierte Bitte/);
    assert.deepEqual(await h.runner.staendeVon(id), { ordner, dateien: [], staende: [], gesamt: { dateien: 0, plus: 0, minus: 0 } });
  });
});

test('Züge: Konflikt, eine Datei zurück mit Hinweis ans Modell, nur Dateien, und der Stand übersteht einen Neustart', async () => {
  await mitRunner('konflikt', async (h) => {
    const { ordner, anfragen } = h;
    writeFileSync(join(ordner, 'b.txt'), 'eins\n');
    const id = (await h.runner.neuesGespraech({ titel: 'konflikt', ordner })).id;
    await h.spiele(id, 'Erste Bitte', [['write', { path: 'a.txt', content: 'A1\n' }], ['write', { path: 'b.txt', content: 'B1\n' }]]);
    await h.fertig(id, 1);
    const stand1 = (await h.runner.staendeVon(id)).staende[0].id;

    // jemand anders ändert a.txt: nichts geschieht, die Datei wird genannt; mit `trotzdem` geht es
    writeFileSync(join(ordner, 'a.txt'), 'von Hand\n');
    assert.equal((await h.runner.staendeVon(id)).dateien.find((d) => d.relativ === 'a.txt').fremd, true);
    const vorher = (await h.eintraege(id)).length;
    await assert.rejects(h.runner.zurueck(id, { stand: stand1 }), (f) => f.status === 409 && f.konflikte[0].relativ === 'a.txt');
    assert.deepEqual([lies(ordner, 'a.txt'), lies(ordner, 'b.txt'), (await h.eintraege(id)).length], ['von Hand\n', 'B1\n', vorher], 'weder Dateien noch Gespräch geändert');

    // nur eine Datei zurück: das Gespräch bleibt, das Modell erfährt es vor der nächsten Nachricht, einmal
    const eine = await h.runner.zurueck(id, { datei: join(ordner, 'b.txt') });
    assert.deepEqual([eine.gespraech, eine.nachricht, eine.dateien.map((d) => [d.relativ, d.aktion])], [false, null, [['b.txt', 'wiederhergestellt']]]);
    assert.equal(lies(ordner, 'b.txt'), 'eins\n');
    const marke = (await h.eintraege(id)).at(-1);
    assert.deepEqual([marke.kind, marke.data.art, marke.data.gespraech, marke.data.ab, marke.edits], ['fyos.zurueck', 'datei', false, undefined, undefined]);
    assert.deepEqual((await h.runner.harness.snapshot(AgentMeta, id, CTX)).notizen.length, 1);
    let zahl = anfragen.length;
    await h.spiele(id, 'Zweite Bitte', [['write', { path: 'b.txt', content: 'B2\n' }]]);
    await h.fertig(id, 2);
    const frage = textVon(anfragen[zahl].at(-1));
    assert.match(frage, /^\[Hinweis des Runners: Der Mensch hat Dateien auf einen früheren Stand zurückgesetzt: b\.txt \(wiederhergestellt\)\. Deine späteren Änderungen daran gelten nicht mehr\. Lies eine Datei neu, bevor du sie wieder bearbeitest\.\]\n\nZweite Bitte SPIEL /);
    assert.equal(anfragen[zahl].filter((m) => m.role === 'user').length, 2, 'das Gespräch ist noch ganz da');
    assert.deepEqual((await h.runner.harness.snapshot(AgentMeta, id, CTX)).notizen, []);
    // im sichtbaren Verlauf steht die Nachricht ohne den Hinweis
    assert.match((await h.eintraege(id)).filter((e) => e.kind === 'fyos.mensch').at(-1).data.text, /^Zweite Bitte SPIEL/);
    zahl = anfragen.length;
    await h.spiele(id, 'Dritte Bitte', []);
    await h.fertig(id, 3);
    assert.doesNotMatch(textVon(anfragen[zahl].at(-1)), /Hinweis des Runners/);

    // Neustart: die Stände liegen neben der Datenbank und sind danach dieselben
    const davor = await h.runner.staendeVon(id);
    assert.deepEqual(davor.dateien.map((d) => [d.relativ, d.zustand, d.fremd]), [['a.txt', 'neu', true], ['b.txt', 'geaendert', false]]);
    await h.neuStarten();
    assert.deepEqual(await h.runner.staendeVon(id), davor);

    // nur die Dateien zurück auf den zweiten Stand (das Gespräch bleibt): Hinweis ans Modell, Eintrag ohne `ab`
    const stand2 = davor.staende.at(-1).id;
    const nur = await h.runner.zurueck(id, { stand: stand2, gespraech: false });
    assert.deepEqual([nur.gespraech, nur.nachricht, nur.dateien.map((d) => [d.relativ, d.aktion])], [false, null, [['b.txt', 'wiederhergestellt']]]);
    assert.equal(lies(ordner, 'b.txt'), 'eins\n');
    const m2 = (await h.eintraege(id)).at(-1);
    assert.deepEqual([m2.data.art, m2.data.stand, m2.data.gespraech, m2.data.ab, m2.edits], ['stand', stand2, false, undefined, undefined]);
    assert.equal((await h.runner.harness.snapshot(AgentMeta, id, CTX)).notizen.length, 1);

    // mit `trotzdem` auf den ersten Stand: auch die von Hand geänderte Datei geht zurück (sie ist gesichert)
    const t = await h.runner.zurueck(id, { stand: stand1, trotzdem: true });
    assert.deepEqual(t.dateien.map((d) => [d.relativ, d.aktion]), [['a.txt', 'geloescht']]);
    assert.equal(existsSync(join(ordner, 'a.txt')), false);
    const sicher = join(tmp, 'konflikt', 'staende', `g-${id}`, 'bilder');
    assert.ok(readdirSync(sicher).some((n) => lies(sicher, n) === 'von Hand\n'), 'die Fassung von Hand liegt in der Ablage');

    // unbekannter Stand, fehlende Angabe, fremdes Gespräch
    await assert.rejects(h.runner.zurueck(id, {}), (f) => f.status === 400);
    await assert.rejects(h.runner.zurueck(987654, { stand: stand1 }), (f) => f.status === 404);
    assert.deepEqual((await h.runner.zurueck(id, { stand: '999999', probe: true })).dateien, []);
  });
});

test('Züge: der Stand wird erst unmittelbar vor dem Schreiben festgehalten; während der Agent arbeitet, spult nichts zurück', async () => {
  await mitRunner('reihenfolge', async (h) => {
    const { ordner } = h;
    const id = (await h.runner.neuesGespraech({ titel: 'reihenfolge', ordner, modus: 'planen' })).id;
    // Plan-Modus: das Schreiben wird abgewiesen, also gibt es auch keinen Stand
    await h.spiele(id, 'Erste Bitte', [['write', { path: 'a.txt', content: 'A\n' }]]);
    await h.fertig(id, 1);
    assert.equal(existsSync(join(ordner, 'a.txt')), false);
    assert.deepEqual((await h.runner.staendeVon(id)).staende, []);

    // Modus fragen: solange der Mensch nicht entschieden hat, ist nichts festgehalten und Zurückspulen ist gesperrt
    await h.runner.aendereGespraech(id, { modus: 'fragen' });
    writeFileSync(join(ordner, 'b.txt'), 'vorher\n');
    await h.spiele(id, 'Zweite Bitte', [['write', { path: 'b.txt', content: 'B\n' }]]);
    const frage = await bis(async () => (await h.runner.freigaben()).find((f) => f.status === 'offen'), 'Rückfrage');
    // der Mensch ändert die Datei, während die Frage offen ist: festgehalten wird der Inhalt unmittelbar vor dem Schreiben
    writeFileSync(join(ordner, 'b.txt'), 'während der Frage geändert\n');
    assert.equal(h.runner.staende.lesen(id).aenderungen.length, 0);
    await assert.rejects(h.runner.zurueck(id, { stand: STAND_ANFANG }), (f) => f.status === 409 && /arbeitet gerade/.test(f.message));
    assert.equal((await h.runner.zurueck(id, { stand: STAND_ANFANG, probe: true })).probe, true, 'die Probe geht auch während der Arbeit');
    await h.runner.entscheideFreigabe(frage.id, { entscheidung: 'erteilt' });
    await h.fertig(id, 2);
    assert.equal(lies(ordner, 'b.txt'), 'B\n');
    const u = await h.runner.staendeVon(id);
    assert.deepEqual(u.dateien.map((d) => [d.relativ, d.zustand, d.plus, d.minus]), [['b.txt', 'geaendert', 1, 1]]);
    const r = await h.runner.zurueck(id, { stand: u.staende[0].id });
    assert.equal(r.gespraech, true);
    assert.equal(lies(ordner, 'b.txt'), 'während der Frage geändert\n');

    // der Modus wurde in einer Nachricht genannt, die jetzt nicht mehr zählt: vor der nächsten Nachricht steht er wieder da
    const zahl = h.anfragen.length;
    await h.spiele(id, 'Dritte Bitte', []);
    await h.fertig(id, 3);
    assert.match(textVon(h.anfragen[zahl].at(-1)), /^\[Modus der Sitzung: fragen\]/);
  });
});

test('Züge: liegt ein Leeren zwischen Stand und jetzt, gehen nur die Dateien zurück und das Modell bekommt einen Hinweis', async () => {
  await mitRunner('geleert', async (h) => {
    const { ordner } = h;
    const id = (await h.runner.neuesGespraech({ titel: 'geleert', ordner })).id;
    await h.spiele(id, 'Erste Bitte', [['write', { path: 'a.txt', content: 'A\n' }]]);
    await h.fertig(id, 1);
    await h.runner.leeren(id);
    await bis(async () => (await h.eintraege(id)).some((e) => e.kind === 'pi.reset'), 'geleert');
    const u = await h.runner.staendeVon(id);
    assert.deepEqual(u.staende.map((s) => [s.aenderungen, s.gespraech]), [[1, false]]);
    const probe = await h.runner.zurueck(id, { stand: u.staende[0].id, probe: true });
    assert.deepEqual([probe.gespraech, probe.gespraechGrund, probe.eintraege], [false, 'verdichtet', 0]);
    const r = await h.runner.zurueck(id, { stand: u.staende[0].id });
    assert.deepEqual([r.gespraech, r.nachricht, r.dateien.map((d) => d.aktion)], [false, null, ['geloescht']]);
    assert.equal(existsSync(join(ordner, 'a.txt')), false);
    assert.equal((await h.runner.harness.snapshot(AgentMeta, id, CTX)).notizen.length, 1);
    await assert.rejects(h.runner.zurueck(id, { stand: u.staende[0].id, dateien: false }), (f) => f.status === 409);
  });
});

test('Unteragent: was er ändert, zählt zum Gespräch des Auftraggebers und geht mit dessen Stand zurück', async () => {
  const name = 'unter';
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } } },
  );
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(
    Array.from({ length: 20 }, () => (context) => {
      const letzte = context.messages.at(-1);
      const kind = /Du bist ein Unteragent/.test(textVon(context.messages.find((x) => x.role === 'user')));
      if (letzte.role === 'toolResult') return fauxAssistantMessage(kind ? 'Befund: Datei angelegt.' : 'ENDE');
      if (kind) return fauxAssistantMessage([fauxToolCall('write', { path: 'vom-kind.txt', content: 'Kind\n' })], { stopReason: 'toolUse' });
      return fauxAssistantMessage([fauxToolCall('unteragent', { aufgabe: 'Lege die Datei vom-kind.txt an.', art: 'arbeiten' })], { stopReason: 'toolUse' });
    }),
  );
  const runner = new Runner(cfg, { models });
  await runner.start();
  try {
    const id = (await runner.neuesGespraech({ titel: 'unter', ordner })).id;
    await runner.sende(id, 'Bitte mit Unteragent');
    await bis(async () => modelle((await runner.ansicht(id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'ENDE'), 'Zug zu Ende');
    assert.equal(lies(ordner, 'vom-kind.txt'), 'Kind\n');
    const u = await runner.staendeVon(id);
    assert.deepEqual(u.dateien.map((d) => [d.relativ, d.zustand, d.plus]), [['vom-kind.txt', 'neu', 1]]);
    const mensch = (await runner.ansicht(id, { voll: true })).entries.find((e) => e.kind === 'fyos.mensch');
    assert.deepEqual(u.staende.map((s) => [s.id, s.gespraech]), [[String(mensch.id), true]]);
    const [a] = runner.staende.lesen(id).aenderungen;
    assert.ok(a.kind && a.kind !== String(id), 'die Änderung nennt das Gespräch des Unteragenten');
    const r = await runner.zurueck(id, { stand: u.staende[0].id });
    assert.deepEqual(r.dateien.map((d) => [d.relativ, d.aktion]), [['vom-kind.txt', 'geloescht']]);
    assert.equal(existsSync(join(ordner, 'vom-kind.txt')), false);
  } finally {
    await runner.close().catch(() => {});
  }
});

test('Wege über HTTP: Stände, Unterschied, Probe, zurück, Konflikt als 409 mit Liste; der volle Runner kennt die Wege nicht', async () => {
  mkdirSync(join(tmp, 'http', 'projekt'), { recursive: true });
  const ordner = join(tmp, 'http', 'projekt');
  const start = async (c) => {
    const faux = fauxProvider({ provider: c.pi_durable.model.provider, models: [...new Set([c.pi_durable.model.default, c.pi_durable.model.max, 'hausmodell', 'hausmodell-max'].filter(Boolean))].map((id) => ({ id })) });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 20 }, () => (context) => {
        const ms = context.messages;
        let i = ms.length - 1;
        while (i >= 0 && ms[i].role !== 'user') i -= 1;
        const n = ms.slice(i + 1).filter((x) => x.role === 'toolResult').length;
        return n === 0 ? fauxAssistantMessage([fauxToolCall('write', { path: 'a b.txt', content: 'neu\n' })], { stopReason: 'toolUse' }) : fauxAssistantMessage('ENDE');
      }),
    );
    const hub = { konfiguriert: false, aufrufen: async () => ({ ok: true, result: {} }), melden: async () => ({ ok: true }), bereicheMelden: async () => ({ ok: true }), gesundheit: async () => ({ ok: true }), suchen: async () => [], schema: async () => ({}) };
    const runner = new Runner(c, c.pi_durable.lokal ? { models } : { models, hub });
    await runner.start();
    const server = erstelleServer({ runner, cfg: c });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const basis = `http://127.0.0.1:${server.address().port}`;
    const rufe = async (methode, pfad, body) => {
      const r = await fetch(basis + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    const zu = async () => {
      server.closeAllConnections?.();
      await new Promise((ok) => server.close(ok));
      await runner.close().catch(() => {});
    };
    return { runner, rufe, zu, basis };
  };
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'http', 'fyos.sqlite'), security: { token: TOKEN } } },
  );
  const lokal = await start(cfg);
  try {
    writeFileSync(join(ordner, 'a b.txt'), 'alt\n');
    const id = (await lokal.runner.neuesGespraech({ titel: 'http', ordner })).id;
    await lokal.runner.sende(id, 'Bitte schreiben');
    await bis(async () => modelle((await lokal.runner.ansicht(id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'ENDE'), 'Zug zu Ende');

    const s = await lokal.rufe('GET', `/api/gespraech/${id}/staende`);
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.deepEqual([s.json.ok, s.json.ordner, s.json.dateien.map((d) => [d.relativ, d.zustand, d.plus, d.minus]), s.json.staende.length, s.json.gesamt], [true, ordner, [['a b.txt', 'geaendert', 1, 1]], 1, { dateien: 1, plus: 1, minus: 1 }]);
    const d = await lokal.rufe('GET', `/api/gespraech/${id}/staende/diff?pfad=${encodeURIComponent(join(ordner, 'a b.txt'))}`);
    assert.deepEqual([d.status, d.json.patch], [200, '--- a b.txt\n+++ a b.txt\n@@ -1,1 +1,1 @@\n-alt\n+neu\n']);
    assert.equal((await lokal.rufe('GET', `/api/gespraech/${id}/staende/diff`)).status, 400);
    assert.equal((await lokal.rufe('GET', `/api/gespraech/${id}/staende/diff?pfad=${encodeURIComponent('/gibt/es/nicht')}`)).status, 404);
    assert.equal((await lokal.rufe('GET', '/api/gespraech/424242/staende')).status, 404);

    const stand = s.json.staende[0].id;
    const probe = await lokal.rufe('POST', `/api/gespraech/${id}/zurueck`, { stand, probe: true });
    assert.deepEqual([probe.status, probe.json.probe, probe.json.gespraech, probe.json.dateien.map((x) => x.aktion)], [200, true, true, ['wiederherstellen']]);
    writeFileSync(join(ordner, 'a b.txt'), 'von Hand\n');
    const konflikt = await lokal.rufe('POST', `/api/gespraech/${id}/zurueck`, { stand });
    assert.deepEqual([konflikt.status, konflikt.json.ok, konflikt.json.konflikte], [409, false, [{ relativ: 'a b.txt' }]]);
    assert.match(konflikt.json.fehler, /Nichts wurde zurückgesetzt/);
    const r = await lokal.rufe('POST', `/api/gespraech/${id}/zurueck`, { stand, trotzdem: true });
    assert.deepEqual([r.status, r.json.ok, r.json.gespraech, r.json.nachricht, r.json.dateien.map((x) => [x.relativ, x.aktion])], [200, true, true, 'Bitte schreiben', [['a b.txt', 'wiederhergestellt']]]);
    assert.equal(lies(ordner, 'a b.txt'), 'alt\n');
    assert.equal((await lokal.rufe('POST', `/api/gespraech/${id}/zurueck`, {})).status, 400);
    // ohne Token geht nichts
    assert.equal((await fetch(`${lokal.basis}/api/gespraech/${id}/staende`)).status, 401);
  } finally {
    await lokal.zu();
  }

  // Stände lassen sich abschalten: dann kennt auch der lokale Runner die Wege nicht, und nichts wird festgehalten
  const ohne = await start(
    durableKonfiguration(
      { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
      { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'http', 'ohne.sqlite'), security: { token: TOKEN }, staende: { an: false } } },
    ),
  );
  try {
    const id = (await ohne.runner.neuesGespraech({ titel: 'ohne', ordner })).id;
    await ohne.runner.sende(id, 'Bitte schreiben');
    await bis(async () => modelle((await ohne.runner.ansicht(id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'ENDE'), 'Zug zu Ende');
    assert.equal(lies(ordner, 'a b.txt'), 'neu\n');
    assert.equal((await ohne.rufe('GET', `/api/gespraech/${id}/staende`)).status, 404);
    assert.equal((await ohne.rufe('POST', `/api/gespraech/${id}/zurueck`, { stand: '1' })).status, 404);
  } finally {
    await ohne.zu();
  }

  const vollCfg = konfigurationLaden(
    { hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'http', 'voll.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } },
    {},
  );
  const voll = await start(vollCfg);
  try {
    assert.equal(voll.runner.staende.an, false);
    const neu = await voll.rufe('POST', '/api/gespraeche', { titel: 'voll' });
    const id = neu.json.gespraech.id;
    assert.equal((await voll.rufe('GET', `/api/gespraech/${id}/staende`)).status, 404);
    assert.equal((await voll.rufe('GET', `/api/gespraech/${id}/staende/diff?pfad=x`)).status, 404);
    assert.equal((await voll.rufe('POST', `/api/gespraech/${id}/zurueck`, { stand: '1' })).status, 404);
  } finally {
    await voll.zu();
  }
});
