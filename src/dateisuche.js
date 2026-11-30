/**
 * dateisuche.js — im Arbeitsordner suchen, als Werkzeuge statt über bash (Lücke L3, docs/current/FYOS-AGENT-LOKAL-PLAN.md, Paket A1).
 *
 *   grep {pattern, path?, glob?, ignoreCase?, literal?, context?, limit?}  Inhalt durchsuchen: Zeilen `pfad:zeile:text`
 *   find {pattern, path?, limit?}                                          Dateien, deren Name oder Pfad auf das Muster (Glob) passt
 *   ls   {path?, limit?}                                                   Einträge eines Ordners, Ordner mit `/` am Ende
 *
 * Drei Wege, in dieser Reihenfolge: ripgrep (`rg`), sonst `git` in einem Arbeitsbaum, sonst ein eigener Gang durch den Ordner.
 * rg und git beachten .gitignore; der eigene Gang lässt die Ordner in GANG_OHNE aus. Versteckte Dateien zählen mit, `.git` nie.
 * Dateien der Sperrliste (src/sperre.js: `.env`, Schlüssel, Token-Dateien) fallen aus den Treffern.
 * Nur lesend, keine Freigabe. Grenzen: 20 s, höchstens `limit` Treffer, Zeilen über 300 Zeichen gekürzt.
 * Pfade in der Ausgabe gelten ab dem Ordner der Sitzung (außerhalb davon absolut); ein Glob mit `/` gilt ab dem Suchordner `path`.
 * Der Ausdruck ist bei rg dessen Dialekt (wie Rust), bei git erweitertes POSIX (ohne `\d`, `\w`), im eigenen Gang JavaScript.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { Schema as Type, werkzeug as defineTool } from './lauf/index.js';
import { tx } from './i18n.js';
import { pfadGesperrt, SPERRE_STANDARD } from './sperre.js';

const ZEIT_MS = 20_000;
const BYTES_MAX = 2_000_000;
const LISTE_BYTES_MAX = 20_000_000;
const ZEILE_MAX = 300;
const TREFFER_VORGABE = 100;
const TREFFER_MAX = 500;
const DATEIEN_VORGABE = 200;
const DATEIEN_MAX = 2000;
const EINTRAEGE_VORGABE = 300;
const EINTRAEGE_MAX = 2000;
const GANG_DATEIEN_MAX = 20_000;
const GANG_DATEI_BYTES = 1_000_000;
/** Ordner, die der eigene Gang auslässt (er kennt .gitignore nicht). */
export const GANG_OHNE = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'target', 'dist', 'build', '.next', '.cache']);

const textErgebnis = (text, details) => ({ output: [{ type: 'text', text: String(text ?? '') }], ...(details ? { details } : {}) });
const kurz = (z) => (z.length > ZEILE_MAX ? `${z.slice(0, ZEILE_MAX)}…` : z);
const zahl = (wert, vorgabe, max) => (Number.isInteger(wert) ? Math.min(max, Math.max(1, wert)) : vorgabe);
const posix = (p) => (sep === '/' ? p : p.split(sep).join('/'));
const ohnePunkt = (z) => z.replace(/^\.\//, '');
const zeitText = () => tx('Zeitgrenze überschritten; die Suche enger fassen.', 'Time limit exceeded; narrow the search.');
const fehlerZeilen = (err) => String(err ?? '').trim().split('\n').slice(0, 3).join(' ');

/**
 * Glob wie in .gitignore: `*` (ohne `/`), `**` (über Ordner hinweg), `?`, `[abc]`, `{a,b}` (Alternativen ohne Platzhalter).
 */
export function globZuRegExp(muster) {
  const m = String(muster);
  let aus = '';
  for (let i = 0; i < m.length; i++) {
    const c = m[i];
    if (c === '*') {
      if (m[i + 1] === '*') {
        if (m[i + 2] === '/') {
          aus += '(?:.*/)?';
          i += 2;
        } else {
          aus += '.*';
          i += 1;
        }
      } else aus += '[^/]*';
    } else if (c === '?') aus += '[^/]';
    else if (c === '{' && m.indexOf('}', i) > i) {
      const ende = m.indexOf('}', i);
      aus += `(?:${m
        .slice(i + 1, ende)
        .split(',')
        .map((t) => t.replace(/[.+^$()|[\]\\*?{}]/g, '\\$&'))
        .join('|')})`;
      i = ende;
    } else if (c === '[' && m.indexOf(']', i + 2) > i) {
      const ende = m.indexOf(']', i + 2);
      aus += `[${m.slice(i + 1, ende).replace(/\\/g, '\\\\')}]`;
      i = ende;
    } else aus += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`^${aus}$`);
}

/** Ein Muster ohne `/` gilt für den Dateinamen in jeder Tiefe, eines mit `/` für den Pfad ab dem Suchordner. */
export function passtGlob(relativ, muster) {
  const m = String(muster).replace(/^\.?\//, '');
  return globZuRegExp(m).test(m.includes('/') ? relativ : relativ.split('/').pop());
}

function programmFinden(name, pfad) {
  for (const d of String(pfad ?? '').split(delimiter)) {
    if (d && existsSync(join(d, name))) return join(d, name);
  }
  return null;
}

/** Liegt `ordner` in einem Git-Arbeitsbaum (ein `.git` hier oder weiter oben)? */
function inGit(ordner) {
  let o = ordner;
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(o, '.git'))) return true;
    const eltern = dirname(o);
    if (eltern === o) return false;
    o = eltern;
  }
  return false;
}

/** Programm laufen lassen und stdout sammeln; endet hart an Zeit, Größe, Zeilenzahl oder Abbruch. */
function lauf(befehl, args, { cwd, env, signal, zeilenMax = 0, bytesMax = BYTES_MAX }) {
  return new Promise((fertig) => {
    let kind;
    try {
      kind = spawn(befehl, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      fertig({ code: -1, aus: '', err: String(e?.message ?? e), voll: false, zeit: false });
      return;
    }
    let aus = '';
    let err = '';
    let zeilen = 0;
    let voll = false;
    let zeit = false;
    const stop = () => {
      try {
        kind.kill('SIGKILL');
      } catch {
        /* schon weg */
      }
    };
    const uhr = setTimeout(() => {
      zeit = true;
      stop();
    }, ZEIT_MS);
    const ab = () => stop();
    signal?.addEventListener?.('abort', ab, { once: true });
    const ende = (code, fehler) => {
      clearTimeout(uhr);
      signal?.removeEventListener?.('abort', ab);
      // hart beendet: die letzte Zeile kann halb sein
      if (voll || zeit) aus = aus.slice(0, aus.lastIndexOf('\n') + 1);
      fertig({ code, aus, err: fehler ?? err, voll, zeit });
    };
    kind.stdout.setEncoding('utf8');
    kind.stderr.setEncoding('utf8');
    kind.stdout.on('data', (d) => {
      if (voll) return;
      aus += d;
      for (let i = 0; i < d.length; i++) if (d.charCodeAt(i) === 10) zeilen++;
      if (aus.length > bytesMax || (zeilenMax && zeilen > zeilenMax)) {
        voll = true;
        stop();
      }
    });
    kind.stderr.on('data', (d) => {
      if (err.length < 4000) err += d;
    });
    kind.once('error', (e) => ende(-1, String(e?.message ?? e)));
    kind.once('close', (code) => ende(code));
  });
}

/** Alle Dateien unter `wurzel` (relativ, mit `/`), ohne GANG_OHNE; bricht an GANG_DATEIEN_MAX und an der Zeit ab. */
function gang(wurzel, bis) {
  const dateien = [];
  let abgebrochen = false;
  const stapel = [''];
  while (stapel.length) {
    const rel = stapel.pop();
    let eintraege;
    try {
      eintraege = readdirSync(join(wurzel, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of eintraege) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!GANG_OHNE.has(e.name)) stapel.push(r);
      } else if (e.isFile()) dateien.push(r);
    }
    if (dateien.length > GANG_DATEIEN_MAX || Date.now() > bis) {
      abgebrochen = true;
      break;
    }
  }
  return { dateien: dateien.sort(), abgebrochen };
}

function textDatei(pfad) {
  try {
    if (statSync(pfad).size > GANG_DATEI_BYTES) return null;
    const roh = readFileSync(pfad);
    if (roh.subarray(0, 4096).includes(0)) return null;
    return roh.toString('utf8');
  } catch {
    return null;
  }
}

/** JavaScript-Ausdruck zum Muster, oder null, wenn er sich nicht bauen lässt. */
function ausdruck(muster, { literal, ignoreCase }) {
  try {
    return new RegExp(literal ? muster.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : muster, ignoreCase ? 'i' : '');
  } catch {
    return null;
  }
}

/**
 * Alle Dateien eines Ordners auflisten (relativ, mit `/`, sortiert), auf demselben Weg wie `find`: rg, sonst git in einem
 * Arbeitsbaum, sonst der eigene Gang. rg und git beachten .gitignore, der eigene Gang lässt GANG_OHNE aus; versteckte
 * Dateien zählen mit, `.git` nie. Gebraucht von `find` und von der Dateisuche der Oberfläche (runner.js `dateienSuche`).
 * Die Sperrliste wendet der Aufrufer an.
 * @param o.env   Umgebung, in der rg und git gesucht werden (PATH) und laufen
 * @param o.wege  welche Wege es gibt, z. B. ['gang'] ohne rg und git (für Tests)
 * @returns {((basis: string, signal?: AbortSignal) => Promise<{pfade: string[], weg: 'rg'|'git'|'gang', mehr: boolean, fehler: string}>) & {rg, git, kindEnv, wegFuer}}
 */
export function dateiLister({ env = process.env, wege = ['rg', 'git', 'gang'] } = {}) {
  const rg = wege.includes('rg') ? programmFinden('rg', env.PATH) : null;
  const git = wege.includes('git') ? programmFinden('git', env.PATH) : null;
  const kindEnv = { PATH: env.PATH ?? '', HOME: env.HOME ?? '', LC_MESSAGES: 'C', GIT_OPTIONAL_LOCKS: '0' };
  const wegFuer = (basis) => (rg ? 'rg' : git && inGit(basis) ? 'git' : 'gang');
  const liste = async (basis, signal) => {
    const weg = wegFuer(basis);
    if (weg === 'rg') {
      // Ein Muster filtert der Aufrufer, nicht rg: ein Glob, der auch auf Ordner passt (`**/*`), hebt bei rg die .gitignore auf
      // (gemessen 11.11.2026). Alle Dateien eines großen Repos listet rg in rund 0,1 s.
      const r = await lauf(rg, ['--files', '--hidden', '--sort', 'path', '--glob', '!.git', '--', '.'], { cwd: basis, env: kindEnv, signal, bytesMax: LISTE_BYTES_MAX });
      const fehler = r.zeit ? zeitText() : r.code === 2 || r.code === -1 ? fehlerZeilen(r.err) : '';
      return { pfade: r.aus.split('\n').filter(Boolean).map(ohnePunkt), weg, mehr: r.voll, fehler };
    }
    if (weg === 'git') {
      const r = await lauf(git, ['ls-files', '-co', '--exclude-standard', '--', '.'], { cwd: basis, env: kindEnv, signal, bytesMax: LISTE_BYTES_MAX });
      const fehler = r.zeit ? zeitText() : r.code > 0 || r.code === -1 ? fehlerZeilen(r.err) : '';
      return { pfade: r.aus.split('\n').filter(Boolean).sort(), weg, mehr: r.voll, fehler };
    }
    const g = gang(basis, Date.now() + ZEIT_MS);
    return { pfade: g.dateien, weg, mehr: g.abgebrochen, fehler: '' };
  };
  return Object.assign(liste, { rg, git, kindEnv, wegFuer });
}

/**
 * Dateien nach einem getippten Text suchen (für die Tafel „Dateien“ der Oberfläche): jedes Wort muss im Pfad vorkommen,
 * ohne Beachtung der Groß-/Kleinschreibung. Reihenfolge: stehen alle Wörter im Dateinamen, kommt die Datei vor Treffern
 * nur im Pfad; beginnt der Name mit dem ersten Wort, noch davor; dann kürzere Pfade, dann alphabetisch.
 * @param {string[]} pfade  relative Pfade mit `/`
 * @returns {{treffer: string[], gesamt: number}}  die ersten `limit` Treffer und die Zahl aller Treffer
 */
export function dateienSuchen(pfade, q, limit = 50) {
  const worte = String(q ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (!worte.length) return { treffer: [], gesamt: 0 };
  const funde = [];
  for (const p of pfade) {
    const klein = p.toLowerCase();
    if (!worte.every((w) => klein.includes(w))) continue;
    const name = klein.slice(klein.lastIndexOf('/') + 1);
    const rang = (worte.every((w) => name.includes(w)) ? 0 : 2) + (name.startsWith(worte[0]) ? 0 : 1);
    funde.push([rang, p.length, p]);
  }
  funde.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  return { treffer: funde.slice(0, Math.max(1, limit)).map((f) => f[2]), gesamt: funde.length };
}

/**
 * @param cfg      Konfiguration (Sperrliste `pi_durable.dateiSperre`, Umgebung der Befehle `pi_durable.env`)
 * @param cwdFuer  (conversationId) => Ordner der Sitzung
 * @param umg      für Tests: `{env, wege}`; `wege` legt fest, welche Wege es gibt, z. B. ['gang'] ohne rg und git
 */
export function dateisucheWerkzeuge({ cfg, cwdFuer, umg = {} } = {}) {
  const env = umg.env ?? { ...process.env, ...(cfg?.pi_durable?.env ?? {}) };
  const sperre = cfg?.pi_durable?.dateiSperre ?? SPERRE_STANDARD;
  const wege = umg.wege ?? ['rg', 'git', 'gang'];
  const lister = dateiLister({ env, wege });
  const { rg, git, kindEnv, wegFuer } = lister;

  /** Wo gesucht wird: `basis` ist der Ordner, in dem das Programm läuft, `sub` das Ziel darin (`.` oder ein Dateiname). */
  async function ort(p, api) {
    const vomGespraech = await Promise.resolve(cwdFuer?.(api?.conversationId)).catch(() => null);
    const cwd = vomGespraech || cfg?.arbeitsbereiche?.standard?.pfad || process.cwd();
    const angabe = String(p?.path ?? '').trim() || '.';
    const ziel = resolve(cwd, angabe);
    let art = null;
    try {
      art = statSync(ziel).isDirectory() ? 'ordner' : 'datei';
    } catch {
      /* gibt es nicht */
    }
    const basis = art === 'datei' ? dirname(ziel) : ziel;
    const zeigen = (rel) => {
      const voll = resolve(basis, rel);
      const ab = posix(relative(cwd, voll));
      return ab && !ab.startsWith('..') ? ab : posix(voll);
    };
    return { ziel, angabe, art, basis, sub: art === 'datei' ? basename(ziel) : '.', zeigen };
  }

  const grep = defineTool({
    name: 'grep',
    description: tx(
      'Durchsucht Dateiinhalte nach einem regulären Ausdruck und liefert Zeilen der Form pfad:zeile:text. ' +
        'path grenzt auf einen Ordner oder eine Datei ein, glob auf Dateinamen (z. B. "*.js" oder "src/**/*.test.js"), literal sucht den Text wörtlich, ' +
        `context gibt Zeilen davor und danach mit (als pfad-zeile-text). Beachtet .gitignore. Höchstens limit Treffer (Vorgabe ${TREFFER_VORGABE}); bei mehr die Suche enger fassen. ` +
        'Nimm dieses Werkzeug statt grep oder rg in bash.',
      'Searches file contents for a regular expression and returns lines of the form path:line:text. ' +
        'path narrows to a folder or file, glob to file names (e.g. "*.js" or "src/**/*.test.js"), literal searches the text verbatim, ' +
        `context adds lines before and after (as path-line-text). Respects .gitignore. At most limit matches (default ${TREFFER_VORGABE}); narrow the search if there are more. ` +
        'Use this tool instead of grep or rg in bash.',
    ),
    parameters: Type.Object({
      pattern: Type.String({ minLength: 1, maxLength: 500, description: tx('Regulärer Ausdruck (mit literal: Text)', 'Regular expression (with literal: text)') }),
      path: Type.Optional(Type.String({ maxLength: 1000, description: tx('Ordner oder Datei, Vorgabe: Ordner der Sitzung', 'Folder or file, default: the session folder') })),
      glob: Type.Optional(Type.String({ maxLength: 200, description: tx('Nur Dateien, deren Name oder Pfad passt', 'Only files whose name or path matches') })),
      ignoreCase: Type.Optional(Type.Boolean()),
      literal: Type.Optional(Type.Boolean()),
      context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TREFFER_MAX })),
    }),
    replay: 'safe',
    execute: async (p, api, context) => {
      const muster = String(p?.pattern ?? '');
      if (!muster) return textErgebnis(tx('Leeres Muster.', 'Empty pattern.'));
      const o = await ort(p, api);
      if (!o.art) return textErgebnis(tx(`Pfad nicht gefunden: ${o.angabe}`, `Path not found: ${o.angabe}`));
      const limit = zahl(p?.limit, TREFFER_VORGABE, TREFFER_MAX);
      const kontext = Number.isInteger(p?.context) ? Math.min(5, Math.max(0, p.context)) : 0;
      // Ein Glob, der alles trifft, ist keiner (bei rg höbe er als Muster für Ordner die .gitignore auf)
      const globRoh = String(p?.glob ?? '').trim();
      const glob = /^(\*\*\/)?\*{1,2}$/.test(globRoh) ? '' : globRoh;
      const zeilenMax = limit * (1 + 2 * kontext) + 50;
      const weg = wegFuer(o.basis);
      /** Einträge: {pfad (ab basis), zeile, text, treffer} oder null für eine Trennzeile zwischen Gruppen */
      const funde = [];
      let mehr = false;
      let fehler = '';

      if (weg === 'rg') {
        const args = ['--line-number', '--no-heading', '--with-filename', '--null', '--color', 'never', '--sort', 'path', '--hidden', '--max-columns', String(ZEILE_MAX), '--max-columns-preview'];
        if (p?.ignoreCase) args.push('--ignore-case');
        if (p?.literal) args.push('--fixed-strings');
        if (kontext) args.push('--context', String(kontext));
        if (glob) args.push('--glob', glob);
        args.push('--glob', '!.git', '--regexp', muster, '--', o.sub);
        const r = await lauf(rg, args, { cwd: o.basis, env: kindEnv, signal: context?.signal, zeilenMax });
        if (r.zeit) fehler = zeitText();
        else if (r.code === 2 || r.code === -1) fehler = fehlerZeilen(r.err) || tx('Suche fehlgeschlagen.', 'Search failed.');
        mehr = r.voll;
        for (const roh of r.aus.split('\n')) {
          if (roh === '--') funde.push(null);
          const n = roh.indexOf('\0');
          const m = n < 0 ? null : /^(\d+)([:-])/.exec(roh.slice(n + 1));
          if (m) funde.push({ pfad: ohnePunkt(roh.slice(0, n)), zeile: Number(m[1]), treffer: m[2] === ':', text: roh.slice(n + 1 + m[0].length) });
        }
      } else if (weg === 'git') {
        const args = ['grep', '-n', '-I', '-z', '--no-color', '--untracked', p?.literal ? '-F' : '-E'];
        if (p?.ignoreCase) args.push('-i');
        if (kontext) args.push(`-C${kontext}`);
        args.push('-e', muster, '--', o.sub);
        const r = await lauf(git, args, { cwd: o.basis, env: kindEnv, signal: context?.signal, zeilenMax: glob ? 0 : zeilenMax });
        if (r.zeit) fehler = zeitText();
        else if (r.code > 1 || r.code === -1) fehler = fehlerZeilen(r.err) || tx('Suche fehlgeschlagen.', 'Search failed.');
        mehr = r.voll;
        // git trennt Treffer und Kontext mit -z nicht: am Text selbst prüfen
        const re = kontext ? ausdruck(muster, p ?? {}) : null;
        for (const roh of r.aus.split('\n')) {
          if (roh === '--') funde.push(null);
          const teile = roh.split('\0');
          if (teile.length < 3 || !/^\d+$/.test(teile[1])) continue;
          if (glob && !passtGlob(teile[0], glob)) continue;
          const text = teile.slice(2).join('\0');
          funde.push({ pfad: teile[0], zeile: Number(teile[1]), treffer: re ? re.test(text) : true, text });
        }
      } else {
        const re = ausdruck(muster, p ?? {});
        if (!re) return textErgebnis(tx(`Ungültiger Ausdruck: ${muster}`, `Invalid expression: ${muster}`));
        const bis = Date.now() + ZEIT_MS;
        const g = o.art === 'datei' ? { dateien: [o.sub], abgebrochen: false } : gang(o.basis, bis);
        mehr = g.abgebrochen;
        aussen: for (const rel of g.dateien) {
          if (glob && !passtGlob(rel, glob)) continue;
          const inhalt = textDatei(join(o.basis, rel));
          if (inhalt === null) continue;
          const z = inhalt.split('\n');
          let letzte = -1; // letzte schon ausgegebene Zeile dieser Datei
          for (let i = 0; i < z.length; i++) {
            if (!re.test(z[i])) continue;
            const von = Math.max(letzte + 1, i - kontext);
            if (kontext && funde.length && (letzte < 0 || von > letzte + 1)) funde.push(null);
            for (let k = von; k < i; k++) funde.push({ pfad: rel, zeile: k + 1, treffer: false, text: z[k] });
            funde.push({ pfad: rel, zeile: i + 1, treffer: true, text: z[i] });
            letzte = i;
            for (let k = i + 1; k <= Math.min(z.length - 1, i + kontext) && !re.test(z[k]); k++) {
              funde.push({ pfad: rel, zeile: k + 1, treffer: false, text: z[k] });
              letzte = k;
            }
            if (funde.length > zeilenMax) {
              mehr = true;
              break aussen;
            }
          }
          if (Date.now() > bis) {
            fehler = zeitText();
            break;
          }
        }
      }

      // Pfade ab dem Ordner der Sitzung, gesperrte Dateien heraus, auf `limit` Treffer kürzen
      let gesperrt = 0;
      let treffer = 0;
      const aus = [];
      for (const f of funde) {
        if (f === null) {
          if (aus.length && aus[aus.length - 1] !== '--') aus.push('--');
          continue;
        }
        const pfad = o.zeigen(f.pfad);
        if (pfadGesperrt(pfad, sperre)) {
          gesperrt++;
          continue;
        }
        if (f.treffer && treffer >= limit) {
          mehr = true;
          break;
        }
        if (f.treffer) treffer++;
        aus.push(kurz(`${pfad}${f.treffer ? ':' : '-'}${f.zeile}${f.treffer ? ':' : '-'}${f.text}`));
      }
      while (aus.length && aus[aus.length - 1] === '--') aus.pop();
      const details = { weg, treffer, gekuerzt: mehr, ...(gesperrt ? { gesperrt } : {}) };
      if (fehler && !treffer) return textErgebnis(fehler, details);
      if (!treffer) return textErgebnis(tx(`Keine Treffer für ${JSON.stringify(muster)} in ${o.angabe}.`, `No matches for ${JSON.stringify(muster)} in ${o.angabe}.`), details);
      const fuss = [
        mehr ? tx(`[mehr als ${treffer} Treffer; mit path, glob oder einem genaueren Muster enger fassen]`, `[more than ${treffer} matches; narrow with path, glob or a more precise pattern]`) : '',
        gesperrt ? tx(`[${gesperrt} Zeilen aus gesperrten Dateien ausgelassen]`, `[${gesperrt} lines from locked files left out]`) : '',
        fehler ? `[${fehler}]` : '',
      ].filter(Boolean);
      return textErgebnis([...aus, ...fuss].join('\n'), details);
    },
  });

  const find = defineTool({
    name: 'find',
    description: tx(
      'Findet Dateien nach einem Muster für Namen oder Pfad (Glob: "*.md", "src/**/*.test.js", "**/Dockerfile") und liefert die Pfade, sortiert. ' +
        `path grenzt auf einen Ordner ein. Beachtet .gitignore. Höchstens limit Pfade (Vorgabe ${DATEIEN_VORGABE}). Nimm dieses Werkzeug statt find oder ls -R in bash.`,
      'Finds files by a pattern for name or path (glob: "*.md", "src/**/*.test.js", "**/Dockerfile") and returns the paths, sorted. ' +
        `path narrows to a folder. Respects .gitignore. At most limit paths (default ${DATEIEN_VORGABE}). Use this tool instead of find or ls -R in bash.`,
    ),
    parameters: Type.Object({
      pattern: Type.String({ minLength: 1, maxLength: 300, description: tx('Glob für Dateiname oder Pfad', 'Glob for file name or path') }),
      path: Type.Optional(Type.String({ maxLength: 1000, description: tx('Ordner, Vorgabe: Ordner der Sitzung', 'Folder, default: the session folder') })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: DATEIEN_MAX })),
    }),
    replay: 'safe',
    execute: async (p, api, context) => {
      const muster = String(p?.pattern ?? '').trim();
      if (!muster) return textErgebnis(tx('Leeres Muster.', 'Empty pattern.'));
      const o = await ort(p, api);
      if (o.art !== 'ordner') return textErgebnis(tx(`Ordner nicht gefunden: ${o.angabe}`, `Folder not found: ${o.angabe}`));
      const limit = zahl(p?.limit, DATEIEN_VORGABE, DATEIEN_MAX);
      // Das Muster filtert hier, nicht das Programm, das die Dateien auflistet (siehe `dateiLister`).
      const alle = await lister(o.basis, context?.signal);
      const weg = alle.weg;
      const fehler = alle.fehler;
      let mehr = alle.mehr;
      let pfade = alle.pfade.filter((d) => passtGlob(d, muster));
      pfade = pfade.map((d) => o.zeigen(d)).filter((d) => !pfadGesperrt(d, sperre));
      if (pfade.length > limit) {
        pfade = pfade.slice(0, limit);
        mehr = true;
      }
      const details = { weg, dateien: pfade.length, gekuerzt: mehr };
      if (fehler && !pfade.length) return textErgebnis(fehler, details);
      if (!pfade.length) return textErgebnis(tx(`Keine Datei passt auf ${JSON.stringify(muster)} in ${o.angabe}.`, `No file matches ${JSON.stringify(muster)} in ${o.angabe}.`), details);
      const fuss = mehr ? [tx(`[mehr als ${pfade.length} Dateien; das Muster oder path enger fassen]`, `[more than ${pfade.length} files; narrow the pattern or path]`)] : [];
      return textErgebnis([...pfade, ...fuss].join('\n'), details);
    },
  });

  const ls = defineTool({
    name: 'ls',
    description: tx(
      `Listet die Einträge eines Ordners, Ordner mit "/" am Ende, alphabetisch, auch versteckte. Höchstens limit Einträge (Vorgabe ${EINTRAEGE_VORGABE}). Für Unterordner find benutzen.`,
      `Lists the entries of a folder, folders with a trailing "/", alphabetically, hidden ones included. At most limit entries (default ${EINTRAEGE_VORGABE}). Use find for subfolders.`,
    ),
    parameters: Type.Object({
      path: Type.Optional(Type.String({ maxLength: 1000, description: tx('Ordner, Vorgabe: Ordner der Sitzung', 'Folder, default: the session folder') })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: EINTRAEGE_MAX })),
    }),
    replay: 'safe',
    execute: async (p, api) => {
      const o = await ort(p, api);
      let eintraege;
      try {
        eintraege = readdirSync(o.ziel, { withFileTypes: true });
      } catch (e) {
        return textErgebnis(tx(`Ordner nicht lesbar: ${o.angabe} (${e.code ?? e.message})`, `Folder not readable: ${o.angabe} (${e.code ?? e.message})`));
      }
      const limit = zahl(p?.limit, EINTRAEGE_VORGABE, EINTRAEGE_MAX);
      const namen = eintraege
        .map((e) => {
          let ordner = e.isDirectory();
          if (e.isSymbolicLink()) {
            try {
              ordner = statSync(join(o.ziel, e.name)).isDirectory();
            } catch {
              /* Link ins Leere: als Datei zeigen */
            }
          }
          return ordner ? `${e.name}/` : e.name;
        })
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const details = { eintraege: namen.length, gekuerzt: namen.length > limit };
      if (!namen.length) return textErgebnis(tx(`Leerer Ordner: ${o.angabe}`, `Empty folder: ${o.angabe}`), details);
      const fuss = namen.length > limit ? [tx(`[${namen.length - limit} weitere Einträge; limit erhöhen oder find benutzen]`, `[${namen.length - limit} more entries; raise limit or use find]`)] : [];
      return textErgebnis([...namen.slice(0, limit), ...fuss].join('\n'), details);
    },
  });

  return [grep, find, ls];
}
