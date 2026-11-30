/**
 * skills.js — der Agent findet und lädt die Skills seines Arbeitsordners selbst, ohne Hub (Teil von Lücke L2, Paket A1 in
 * docs/current/FYOS-AGENT-LOKAL-PLAN.md).
 *
 * Ein Skill ist ein Ordner mit `SKILL.md`: oben ein Kopf mit `name` und `description`, darunter die Arbeitsanleitung. Wo Skills
 * liegen, sagt `skillOrdner()` in src/befehle.js; es ist dieselbe Liste wie für den Slash-Befehl `/skill:name` des Menschen.
 *
 *   skillListe(cfg, cwd)             alle Skills des Ordners, nach Namen sortiert (der erste Fund eines Namens gilt)
 *   skillVerzeichnis(cfg, cwd)       Text für den Systemabschnitt: je Skill Name und Beschreibung, gedeckelt
 *   skillWerkzeuge({cfg, cwdFuer})   skill_suchen {suche, anzahl?}: beste Treffer über Name, Beschreibung und Anleitung;
 *                                    skill_lesen {name}: die Anleitung, dazu die weiteren Dateien des Skill-Ordners
 *
 * Das Verzeichnis steht im Systemtext, damit das Modell weiß, dass es eine Anleitung gibt, bevor es anfängt; die Anleitung
 * selbst kommt erst mit skill_lesen in den Kontext.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Schema as Type, werkzeug as defineTool } from './lauf/index.js';
import { skillOrdner, skillsLesen } from './befehle.js';
import { tx } from './i18n.js';

const VERZEICHNIS_MAX = 12_000;
const BESCHREIBUNG_MAX = 140;
const BESCHREIBUNG_MIN = 24;
const SUCHE_VORGABE = 8;
const SUCHE_MAX = 25;
const RUMPF_MAX = 30_000;
const DATEIEN_MAX = 40;

const textErgebnis = (text, details) => ({ output: [{ type: 'text', text: String(text ?? '') }], ...(details ? { details } : {}) });
const eineZeile = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function skillListe(cfg, cwd) {
  const gesehen = new Map();
  for (const o of skillOrdner(cfg, cwd)) for (const s of skillsLesen(o)) if (!gesehen.has(s.name)) gesehen.set(s.name, s);
  return [...gesehen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Der Abschnitt für den Systemtext, oder undefined ohne Skills. Jeder Skill bekommt gleich viel Platz für seine Beschreibung:
 * passt nicht alles in `zeichenMax`, werden alle Beschreibungen gleich gekürzt (gemessen 11.11.2026 an einem Repo mit 176
 * Skills und 32.000 Zeichen: eine Grenze nach dem Alphabet ließe alles ab der Mitte ohne Beschreibung). Unter
 * BESCHREIBUNG_MIN Zeichen je Skill stehen nur die Namen da; die volle Beschreibung findet skill_suchen.
 */
export function skillVerzeichnis(cfg, cwd, { zeichenMax = VERZEICHNIS_MAX } = {}) {
  if (!cwd) return undefined;
  const liste = skillListe(cfg, cwd);
  if (!liste.length) return undefined;
  const kopf = tx(
    `Skills dieses Projekts (${liste.length} Arbeitsanleitungen). Passt einer zur Aufgabe, lade ihn mit skill_lesen, bevor du anfängst, und halte dich daran. Bist du unsicher, welcher passt: skill_suchen. Rate keinen Inhalt.`,
    `Skills of this project (${liste.length} work instructions). If one fits the task, load it with skill_lesen before you start and follow it. If unsure which one fits: skill_suchen. Never guess their content.`,
  );
  const fest = kopf.length + liste.reduce((s, x) => s + x.name.length + 5, 0); // „- name: “ und Zeilenende
  const voll = liste.reduce((s, x) => s + Math.min(BESCHREIBUNG_MAX, eineZeile(x.beschreibung, BESCHREIBUNG_MAX).length), 0);
  const jeSkill = fest + voll <= zeichenMax ? BESCHREIBUNG_MAX : Math.floor((zeichenMax - fest) / liste.length);
  if (jeSkill < BESCHREIBUNG_MIN) return `${kopf}\n${liste.map((s) => s.name).join(', ')}`;
  return [kopf, ...liste.map((s) => (s.beschreibung ? `- ${s.name}: ${eineZeile(s.beschreibung, jeSkill)}` : `- ${s.name}`))].join('\n');
}

/** Wörter der Frage in Name (dreifach), Beschreibung (doppelt) und Anleitung (einfach) zählen. */
function rang(skill, woerter) {
  const name = skill.name.toLowerCase();
  const beschreibung = String(skill.beschreibung ?? '').toLowerCase();
  const rumpf = skill.rumpf.toLowerCase();
  let punkte = 0;
  let getroffen = 0;
  for (const w of woerter) {
    const p = (name.includes(w) ? 3 : 0) + (beschreibung.includes(w) ? 2 : 0) + (rumpf.includes(w) ? 1 : 0);
    if (p) getroffen++;
    punkte += p;
  }
  return { punkte, getroffen };
}

/** Die Dateien eines Skill-Ordners außer SKILL.md, relativ, höchstens DATEIEN_MAX (zwei Ebenen tief). */
function weitereDateien(ordner) {
  const aus = [];
  const lesen = (rel, tiefe) => {
    let eintraege = [];
    try {
      eintraege = readdirSync(join(ordner, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of eintraege.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (aus.length >= DATEIEN_MAX) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (tiefe < 2 && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '__pycache__') lesen(r, tiefe + 1);
      } else if (e.isFile() && r !== 'SKILL.md') aus.push(r);
    }
  };
  lesen('', 0);
  return aus;
}

/**
 * @param cfg      Konfiguration (`befehle.skillordner`)
 * @param cwdFuer  (conversationId) => Ordner der Sitzung
 */
export function skillWerkzeuge({ cfg, cwdFuer } = {}) {
  const ordnerVon = async (api) => (await Promise.resolve(cwdFuer?.(api?.conversationId)).catch(() => null)) || cfg?.arbeitsbereiche?.standard?.pfad || null;

  const suchen = defineTool({
    name: 'skill_suchen',
    description: tx(
      `Sucht in den Skills des Projekts (Name, Beschreibung, Anleitung) nach Wörtern und nennt die besten Treffer mit voller Beschreibung (Vorgabe ${SUCHE_VORGABE}). Danach skill_lesen.`,
      `Searches the skills of the project (name, description, instructions) for words and names the best hits with their full description (default ${SUCHE_VORGABE}). Then skill_lesen.`,
    ),
    parameters: Type.Object({
      suche: Type.String({ minLength: 2, maxLength: 200, description: tx('Wörter zur Aufgabe', 'Words about the task') }),
      anzahl: Type.Optional(Type.Integer({ minimum: 1, maximum: SUCHE_MAX })),
    }),
    replay: 'safe',
    execute: async (p, api) => {
      const liste = skillListe(cfg, await ordnerVon(api));
      if (!liste.length) return textErgebnis(tx('In diesem Arbeitsordner gibt es keine Skills.', 'There are no skills in this working folder.'));
      const woerter = [...new Set(String(p?.suche ?? '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((w) => w.length > 1))];
      if (!woerter.length) return textErgebnis(tx('Leere Suche.', 'Empty search.'));
      const n = Number.isInteger(p?.anzahl) ? Math.min(SUCHE_MAX, Math.max(1, p.anzahl)) : SUCHE_VORGABE;
      const treffer = liste
        .map((s) => ({ s, ...rang(s, woerter) }))
        .filter((t) => t.punkte > 0)
        .sort((a, b) => b.getroffen - a.getroffen || b.punkte - a.punkte || (a.s.name < b.s.name ? -1 : 1))
        .slice(0, n);
      if (!treffer.length) return textErgebnis(tx(`Kein Skill passt zu „${woerter.join(' ')}“ (${liste.length} durchsucht).`, `No skill fits “${woerter.join(' ')}” (${liste.length} searched).`), { treffer: 0 });
      const zeilen = treffer.map((t) => `- ${t.s.name}: ${eineZeile(t.s.beschreibung, 200) || tx('(ohne Beschreibung)', '(no description)')}`);
      return textErgebnis(`${tx(`${treffer.length} von ${liste.length} Skills, beste zuerst`, `${treffer.length} of ${liste.length} skills, best first`)}:\n${zeilen.join('\n')}`, { treffer: treffer.length, namen: treffer.map((t) => t.s.name) });
    },
  });

  const lesen = defineTool({
    name: 'skill_lesen',
    description: tx(
      'Lädt die Arbeitsanleitung eines Skills aus dem Verzeichnis im Systemtext (Feld name, genau wie dort). ' +
        'Vor einer Aufgabe aufrufen, zu der ein Skill passt; danach nach der Anleitung arbeiten. Nennt auch die weiteren Dateien des Skills, die du mit read liest.',
      'Loads the work instructions of a skill from the directory in the system text (field name, exactly as listed there). ' +
        'Call it before a task a skill fits; then work by its instructions. Also names the further files of the skill, which you read with read.',
    ),
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 80, description: tx('Name des Skills', 'Name of the skill') }),
    }),
    replay: 'safe',
    execute: async (p, api) => {
      const name = String(p?.name ?? '').trim().replace(/^skill:/, '');
      const liste = skillListe(cfg, await ordnerVon(api));
      if (!liste.length) return textErgebnis(tx('In diesem Arbeitsordner gibt es keine Skills.', 'There are no skills in this working folder.'));
      const klein = name.toLowerCase();
      const skill = liste.find((s) => s.name === name) ?? liste.find((s) => s.name.toLowerCase() === klein);
      if (!skill) {
        const teile = klein.split(/[^a-z0-9äöüß]+/).filter((t) => t.length > 2);
        const nah = liste.filter((s) => s.name.toLowerCase().includes(klein) || teile.some((t) => s.name.toLowerCase().includes(t))).slice(0, 12);
        return textErgebnis(
          tx(`Kein Skill namens „${name}“.`, `No skill named “${name}”.`) +
            (nah.length ? tx(` Ähnlich: ${nah.map((s) => s.name).join(', ')}.`, ` Similar: ${nah.map((s) => s.name).join(', ')}.`) : tx(' Die Namen stehen im Verzeichnis im Systemtext.', ' The names are in the directory in the system text.')),
          { gefunden: false },
        );
      }
      const gekuerzt = skill.rumpf.length > RUMPF_MAX;
      const rumpf = gekuerzt ? `${skill.rumpf.slice(0, RUMPF_MAX)}\n[… ${tx('gekürzt; den Rest mit read lesen', 'cut; read the rest with read')}: ${skill.datei}]` : skill.rumpf;
      const dateien = weitereDateien(skill.ordner);
      const block = `<skill name="${skill.name}" location="${skill.datei}">\nReferences are relative to ${skill.ordner}.\n\n${rumpf}\n</skill>`;
      const fuss = dateien.length ? `\n\n${tx('Weitere Dateien im Skill-Ordner', 'Further files in the skill folder')}: ${dateien.join(', ')}` : '';
      return textErgebnis(`${block}${fuss}`, { gefunden: true, name: skill.name, datei: skill.datei, zeichen: skill.rumpf.length, gekuerzt, dateien: dateien.length });
    },
  });
  return [suchen, lesen];
}
