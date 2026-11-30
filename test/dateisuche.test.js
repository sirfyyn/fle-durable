// Suchwerkzeuge grep, find, ls (src/dateisuche.js): dieselben Fälle über alle Wege, die es auf diesem Rechner gibt
// (ripgrep, git, eigener Gang). Ohne Modell, ohne Netz.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { dateisucheWerkzeuge, globZuRegExp, passtGlob } from '../src/dateisuche.js';

const tmp = mkdtempSync(join(tmpdir(), 'fyos-dateisuche-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const ordner = join(tmp, 'projekt');
const fremd = join(tmp, 'fremd');

function datei(rel, inhalt, wurzel = ordner) {
  const p = join(wurzel, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, inhalt);
}

datei('src/a.js', 'const alpha = 1;\nconst Beta = 2;\na.b\naxb\n');
datei('src/tief/b.test.js', "test('alpha im test', () => {});\n");
datei('docs/notiz-2026-11-06-x.md', 'eins\nzwei alpha\ndrei\nvier alpha:9:tarnung\nfuenf\n');
datei('.versteckt/d.md', 'versteckt alpha\n');
datei('.env', 'GEHEIM=alpha\n');
datei('aus/c.js', 'alpha in ignoriertem Ordner\n');
datei('node_modules/x/index.js', 'alpha in node_modules\n');
datei('.gitignore', 'aus/\nnode_modules/\n');
datei('leer/.halte', '');
datei('eins.txt', 'alpha draussen\n', fremd);

const hat = (name) => (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, name)));
if (hat('git')) execFileSync('git', ['init', '-q'], { cwd: ordner });
const WEGE = [...(hat('rg') ? ['rg'] : []), ...(hat('git') ? ['git'] : []), 'gang'];

function aufbau(weg) {
  const w = new Map();
  for (const t of dateisucheWerkzeuge({ cfg: {}, cwdFuer: async () => ordner, umg: { wege: [weg], env: { PATH: process.env.PATH, HOME: process.env.HOME } } })) w.set(t.name, t);
  return async (name, p) => {
    const r = await w.get(name).execute(p, { conversationId: 1 }, {});
    return { text: r.output[0].text, zeilen: r.output[0].text.split('\n'), details: r.details ?? {} };
  };
}

test('globZuRegExp und passtGlob: Stern, Doppelstern, Fragezeichen, Klassen, Alternativen', () => {
  assert.ok(globZuRegExp('*.js').test('a.js'));
  assert.ok(!globZuRegExp('*.js').test('src/a.js'));
  assert.ok(globZuRegExp('src/**/*.js').test('src/a.js'));
  assert.ok(globZuRegExp('src/**/*.js').test('src/tief/b.test.js'));
  assert.ok(globZuRegExp('**/Dockerfile').test('Dockerfile'));
  assert.ok(globZuRegExp('**/Dockerfile').test('a/b/Dockerfile'));
  assert.ok(globZuRegExp('a?c.[jt]s').test('abc.ts'));
  assert.ok(globZuRegExp('*.{js,mjs}').test('x.mjs'));
  assert.ok(!globZuRegExp('*.{js,mjs}').test('x.ts'));
  assert.ok(globZuRegExp('a+b(1).txt').test('a+b(1).txt'));
  // ohne Schrägstrich gilt das Muster für den Namen in jeder Tiefe, mit Schrägstrich für den Pfad
  assert.ok(passtGlob('src/tief/b.test.js', '*.test.js'));
  assert.ok(!passtGlob('src/tief/b.test.js', 'tief/*.js'));
  assert.ok(passtGlob('tief/b.test.js', 'tief/*.js'));
});

for (const weg of WEGE) {
  const rufe = aufbau(weg);
  const kenntGitignore = weg !== 'gang';

  test(`[${weg}] grep: Treffer als pfad:zeile:text, versteckte Ordner dabei, .git und Gesperrtes nie`, async () => {
    const r = await rufe('grep', { pattern: 'alpha' });
    assert.equal(r.details.weg, weg);
    assert.ok(r.zeilen.includes('src/a.js:1:const alpha = 1;'), r.text);
    assert.ok(r.zeilen.includes('docs/notiz-2026-11-06-x.md:2:zwei alpha'), r.text);
    assert.ok(r.zeilen.includes('docs/notiz-2026-11-06-x.md:4:vier alpha:9:tarnung'), r.text);
    assert.ok(r.zeilen.includes('.versteckt/d.md:1:versteckt alpha'), r.text);
    assert.ok(!r.text.includes('GEHEIM'), 'Zeile aus .env darf nicht erscheinen');
    assert.ok(!r.text.includes('node_modules'), r.text);
    assert.equal(r.text.includes('aus/c.js'), !kenntGitignore, 'nur der eigene Gang kennt .gitignore nicht');
    assert.equal(r.details.gesperrt, 1);
    assert.match(r.text, /1 Zeilen aus gesperrten Dateien ausgelassen/);
    // Ein Glob, der alles trifft, hebt die .gitignore nicht auf (bei rg träfe er auch die ignorierten Ordner selbst)
    const alles = await rufe('grep', { pattern: 'alpha', glob: '**/*' });
    assert.ok(!alles.text.includes('node_modules'), alles.text);
    assert.equal(alles.text.includes('aus/c.js'), !kenntGitignore);
  });

  test(`[${weg}] grep: glob, literal, ignoreCase, path auf Ordner und Datei`, async () => {
    const md = await rufe('grep', { pattern: 'alpha', glob: '*.md' });
    assert.ok(md.zeilen.filter((z) => /:\d+:/.test(z)).every((z) => /\.md:\d+:/.test(z)), md.text);
    assert.equal(md.details.treffer, 3);
    const tief = await rufe('grep', { pattern: 'alpha', path: 'src', glob: 'tief/*.js' });
    assert.deepEqual(tief.zeilen, ["src/tief/b.test.js:1:test('alpha im test', () => {});"]);
    assert.equal((await rufe('grep', { pattern: 'a.b', path: 'src/a.js' })).details.treffer, 2);
    const woertlich = await rufe('grep', { pattern: 'a.b', path: 'src/a.js', literal: true });
    assert.deepEqual(woertlich.zeilen, ['src/a.js:3:a.b']);
    assert.equal((await rufe('grep', { pattern: 'beta', path: 'src' })).details.treffer, 0);
    assert.deepEqual((await rufe('grep', { pattern: 'beta', path: 'src', ignoreCase: true })).zeilen, ['src/a.js:2:const Beta = 2;']);
  });

  test(`[${weg}] grep: Kontextzeilen als pfad-zeile-text, Treffer richtig gezählt, auch mit Datum im Dateinamen`, async () => {
    const r = await rufe('grep', { pattern: 'alpha', path: 'docs', context: 1 });
    assert.deepEqual(r.zeilen, [
      'docs/notiz-2026-11-06-x.md-1-eins',
      'docs/notiz-2026-11-06-x.md:2:zwei alpha',
      'docs/notiz-2026-11-06-x.md-3-drei',
      'docs/notiz-2026-11-06-x.md:4:vier alpha:9:tarnung',
      'docs/notiz-2026-11-06-x.md-5-fuenf',
    ]);
    assert.equal(r.details.treffer, 2);
  });

  test(`[${weg}] grep: limit kürzt und sagt es, keine Treffer, kaputter Ausdruck, fehlender Pfad`, async () => {
    const eins = await rufe('grep', { pattern: 'alpha', limit: 1 });
    assert.equal(eins.details.treffer, 1);
    assert.equal(eins.details.gekuerzt, true);
    assert.match(eins.text, /mehr als 1 Treffer/);
    const nichts = await rufe('grep', { pattern: 'gibtesnicht_xyz' });
    assert.match(nichts.text, /Keine Treffer/);
    const kaputt = await rufe('grep', { pattern: '(' });
    assert.equal(kaputt.details.treffer ?? 0, 0);
    assert.ok(kaputt.text.length > 0);
    assert.match((await rufe('grep', { pattern: 'x', path: 'gibt/es/nicht' })).text, /Pfad nicht gefunden/);
  });

  test(`[${weg}] grep: außerhalb des Sitzungsordners stehen absolute Pfade`, async () => {
    const r = await rufe('grep', { pattern: 'alpha', path: fremd });
    assert.deepEqual(r.zeilen, [`${fremd.split('\\').join('/')}/eins.txt:1:alpha draussen`]);
  });

  test(`[${weg}] find: Name in jeder Tiefe, Pfadmuster, path, Gesperrtes fehlt, Grenze`, async () => {
    assert.deepEqual((await rufe('find', { pattern: '*.test.js' })).zeilen, ['src/tief/b.test.js']);
    assert.deepEqual((await rufe('find', { pattern: 'src/**/*.js' })).zeilen, ['src/a.js', 'src/tief/b.test.js']);
    assert.deepEqual((await rufe('find', { pattern: '*.js', path: 'src' })).zeilen, ['src/a.js', 'src/tief/b.test.js']);
    assert.deepEqual((await rufe('find', { pattern: '*.md' })).zeilen, ['.versteckt/d.md', 'docs/notiz-2026-11-06-x.md']);
    assert.match((await rufe('find', { pattern: '.env*' })).text, /Keine Datei passt/);
    assert.match((await rufe('find', { pattern: '*.rs' })).text, /Keine Datei passt/);
    const eins = await rufe('find', { pattern: '*.js', path: 'src', limit: 1 });
    assert.equal(eins.details.gekuerzt, true);
    assert.match(eins.text, /mehr als 1 Dateien/);
    assert.match((await rufe('find', { pattern: '*', path: 'src/a.js' })).text, /Ordner nicht gefunden/);
    const alle = (await rufe('find', { pattern: '**/*' })).text;
    assert.ok(!alle.includes('node_modules') && !alle.includes('.git/'), alle);
    assert.equal(alle.includes('aus/c.js'), !kenntGitignore);
  });
}

test('ls: Ordner mit Schrägstrich, versteckte dabei, sortiert, Grenze, leerer und fehlender Ordner', async () => {
  const rufe = aufbau('gang');
  const r = await rufe('ls', {});
  for (const name of ['.env', '.gitignore', '.versteckt/', 'aus/', 'docs/', 'leer/', 'node_modules/', 'src/']) assert.ok(r.zeilen.includes(name), `${name} fehlt in ${r.text}`);
  assert.deepEqual([...r.zeilen], [...r.zeilen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.deepEqual((await rufe('ls', { path: 'src' })).zeilen, ['a.js', 'tief/']);
  const zwei = await rufe('ls', { limit: 2 });
  assert.equal(zwei.zeilen.length, 3);
  assert.match(zwei.zeilen[2], /weitere Einträge/);
  assert.match((await rufe('ls', { path: 'gibt/es/nicht' })).text, /Ordner nicht lesbar/);
  assert.deepEqual((await rufe('ls', { path: 'leer' })).zeilen, ['.halte']);
});

test('ohne Angabe gilt der Ordner der Sitzung; ohne Sitzung der Standard-Arbeitsbereich', async () => {
  const [, , ls] = dateisucheWerkzeuge({ cfg: { arbeitsbereiche: { standard: { pfad: join(ordner, 'src') } } }, cwdFuer: async () => null, umg: { wege: ['gang'], env: { PATH: '', HOME: '' } } });
  const r = await ls.execute({}, {}, {});
  assert.equal(r.output[0].text, 'a.js\ntief/');
});
