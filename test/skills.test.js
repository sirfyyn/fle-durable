// Skills des Arbeitsordners für den Agenten selbst (src/skills.js): Verzeichnis im Systemtext und Werkzeug skill_lesen.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { skillListe, skillVerzeichnis, skillWerkzeuge } from '../src/skills.js';

const tmp = mkdtempSync(join(tmpdir(), 'fyos-skills-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const ordner = join(tmp, 'projekt');
const leer = join(tmp, 'leer');
mkdirSync(leer, { recursive: true });

function skill(wurzel, name, kopf, rumpf, weitere = {}) {
  const d = join(ordner, wurzel, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'SKILL.md'), `${kopf ? `---\n${kopf}\n---\n` : ''}${rumpf}`);
  for (const [rel, inhalt] of Object.entries(weitere)) {
    mkdirSync(join(d, rel, '..'), { recursive: true });
    writeFileSync(join(d, rel), inhalt);
  }
}

skill('skills/agenten', 'rechner', 'name: rechner\ndescription: Vor jedem ssh auf den Rechenknoten laden. Lagebild zuerst,\n  nichts parallel zu Messungen.', '# Rechner\n\nErst das Lagebild.\n', { 'references/kerne.md': 'Kerne', 'scripts/lage.sh': '#!/bin/sh' });
skill('skills/agenten', 'warten', 'name: warten\ndescription: Auf etwas warten, ohne zu schlafen.', '# Warten\n');
skill('.agents/skills', 'rechner', 'name: rechner\ndescription: Die Fassung aus .agents gewinnt.', '# Rechner aus .agents\n');
skill('.claude/skills', 'bauen', 'name: bauen\ndescription: Bauen und prüfen.', '# Bauen\n');
skill('skills/agenten', 'ohne-kopf', '', '# Nur Text\n');

const cfg = {};
const werkzeug = (cwd, welches) => {
  const w = skillWerkzeuge({ cfg, cwdFuer: async () => cwd }).find((t) => t.name === welches);
  return async (p) => {
    const r = await w.execute(p, { conversationId: 1 }, {});
    return { text: r.output[0].text, details: r.details ?? {} };
  };
};
const lesen = (cwd) => (name) => werkzeug(cwd, 'skill_lesen')({ name });
const suchen = (cwd) => (suche, anzahl) => werkzeug(cwd, 'skill_suchen')({ suche, ...(anzahl ? { anzahl } : {}) });

test('skillListe: alle drei Orte, nach Namen sortiert, der erste Fund eines Namens gilt', () => {
  const liste = skillListe(cfg, ordner);
  assert.deepEqual(liste.map((s) => s.name), ['bauen', 'ohne-kopf', 'rechner', 'warten']);
  assert.match(liste.find((s) => s.name === 'rechner').beschreibung, /aus \.agents gewinnt/);
  assert.deepEqual(skillListe(cfg, leer), []);
});

test('skillVerzeichnis: Kopf mit Anzahl und Auftrag, je Skill eine Zeile, Beschreibung einzeilig; ohne Skills nichts', () => {
  const text = skillVerzeichnis(cfg, ordner);
  const zeilen = text.split('\n');
  assert.match(zeilen[0], /Skills dieses Projekts \(4 Arbeitsanleitungen\)/);
  assert.match(zeilen[0], /skill_lesen/);
  assert.deepEqual(zeilen.slice(1), ['- bauen: Bauen und prüfen.', '- ohne-kopf', '- rechner: Die Fassung aus .agents gewinnt.', '- warten: Auf etwas warten, ohne zu schlafen.']);
  assert.equal(skillVerzeichnis(cfg, leer), undefined);
  assert.equal(skillVerzeichnis(cfg, ''), undefined);
});

test('skillVerzeichnis: wird es zu lang, werden alle Beschreibungen gleich gekürzt; ganz knapp stehen nur die Namen da', () => {
  const viele = join(tmp, 'viele');
  const lang = 'Wenn etwas gebaut, geprüft, ausgerollt, gemessen und danach wieder aufgeräumt werden soll, dann dies.';
  for (const name of ['aa', 'zz']) {
    mkdirSync(join(viele, 'skills', 'agenten', name), { recursive: true });
    writeFileSync(join(viele, 'skills', 'agenten', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${lang}\n---\nText\n`);
  }
  const kopf = skillVerzeichnis(cfg, viele).split('\n')[0];
  const fest = kopf.length + 2 * (2 + 5);
  assert.equal(skillVerzeichnis(cfg, viele).split('\n')[2], `- zz: ${lang}`);
  // 40 Zeichen je Skill: der letzte im Alphabet bekommt so viel wie der erste
  const knapp = skillVerzeichnis(cfg, viele, { zeichenMax: fest + 2 * 40 });
  assert.deepEqual(knapp.split('\n').slice(1), ['- aa: Wenn etwas gebaut, geprüft, ausgerollt,…', '- zz: Wenn etwas gebaut, geprüft, ausgerollt,…']);
  assert.ok(knapp.length <= fest + 2 * 40);
  // weniger als 24 Zeichen je Skill: nur noch die Namen, aber alle
  assert.equal(skillVerzeichnis(cfg, viele, { zeichenMax: fest + 2 * 10 }), `${kopf}\naa, zz`);
});

test('skill_suchen: beste Treffer zuerst über Name, Beschreibung und Anleitung, mit voller Beschreibung', async () => {
  const rufe = suchen(ordner);
  const r = await rufe('warten, schlafen');
  assert.match(r.text, /^1 von 4 Skills, beste zuerst:\n- warten: Auf etwas warten, ohne zu schlafen\.$/);
  assert.deepEqual(r.details.namen, ['warten']);
  // wer mehr Wörter der Frage trifft, steht vorn; ein Skill ohne Beschreibung sagt das
  const zwei = await rufe('warten ohne schlafen');
  assert.deepEqual(zwei.details.namen, ['warten', 'ohne-kopf']);
  assert.match(zwei.text, /- ohne-kopf: \(ohne Beschreibung\)$/);
  // ein Wort nur in der Anleitung zählt auch
  assert.deepEqual((await rufe('.agents')).details.namen, ['rechner']);
  assert.deepEqual((await rufe('bauen warten')).details.namen, ['bauen', 'warten']);
  assert.deepEqual((await rufe('bauen warten', 1)).details.namen, ['bauen']);
  assert.match((await rufe('gibtesnicht')).text, /Kein Skill passt zu „gibtesnicht“ \(4 durchsucht\)/);
  assert.match((await suchen(leer)('rechner')).text, /keine Skills/);
});

test('skill_lesen: Anleitung im Block mit Ort, weitere Dateien genannt, Groß- und Kleinschreibung egal', async () => {
  const rufe = lesen(ordner);
  const r = await rufe('warten');
  assert.match(r.text, /^<skill name="warten" location=".*skills\/agenten\/warten\/SKILL\.md">/);
  assert.match(r.text, /# Warten/);
  assert.equal(r.details.gefunden, true);
  assert.equal(r.details.dateien, 0);
  // der Skill aus .agents gewinnt; dessen Ordner hat keine weiteren Dateien
  assert.match((await rufe('RECHNER')).text, /# Rechner aus \.agents/);
  assert.match((await rufe('skill:bauen')).text, /# Bauen/);
});

test('skill_lesen: weitere Dateien des Ordners, zwei Ebenen tief, ohne SKILL.md', async () => {
  const eigen = join(tmp, 'eigen');
  mkdirSync(join(eigen, 'skills', 'agenten', 'mit-dateien', 'references', 'tief', 'zu-tief'), { recursive: true });
  const d = join(eigen, 'skills', 'agenten', 'mit-dateien');
  writeFileSync(join(d, 'SKILL.md'), '---\nname: mit-dateien\ndescription: x\n---\nText\n');
  writeFileSync(join(d, 'references', 'a.md'), 'a');
  writeFileSync(join(d, 'references', 'tief', 'b.md'), 'b');
  writeFileSync(join(d, 'references', 'tief', 'zu-tief', 'c.md'), 'c');
  const r = await lesen(eigen)('mit-dateien');
  assert.match(r.text, /Weitere Dateien im Skill-Ordner: references\/a\.md, references\/tief\/b\.md$/);
  assert.equal(r.details.dateien, 2);
});

test('skill_lesen: unbekannter Name nennt ähnliche; ohne Skills eine klare Auskunft', async () => {
  const r = await lesen(ordner)('rechner-messung');
  assert.match(r.text, /Kein Skill namens „rechner-messung“\. Ähnlich: rechner\./);
  assert.equal(r.details.gefunden, false);
  assert.match((await lesen(ordner)('xyz')).text, /Die Namen stehen im Verzeichnis/);
  assert.match((await lesen(leer)('rechner')).text, /keine Skills/);
});

test('skill_lesen: eine sehr lange Anleitung wird gekürzt und sagt, wo der Rest steht', async () => {
  const lang = join(tmp, 'lang');
  mkdirSync(join(lang, 'skills', 'agenten', 'lang'), { recursive: true });
  writeFileSync(join(lang, 'skills', 'agenten', 'lang', 'SKILL.md'), `---\nname: lang\ndescription: lang\n---\n${'zeile\n'.repeat(8000)}`);
  const r = await lesen(lang)('lang');
  assert.equal(r.details.gekuerzt, true);
  assert.match(r.text, /gekürzt; den Rest mit read lesen/);
  assert.ok(r.text.length < 31_000);
});
