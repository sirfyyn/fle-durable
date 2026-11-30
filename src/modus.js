/**
 * modus.js — der Modus einer Sitzung im lokalen Einstieg (Lücke L6, Paket A4 in docs/current/FYOS-AGENT-LOKAL-PLAN.md).
 *
 *   planen    nur lesen. Was etwas ändert, wird abgewiesen; der Agent legt seinen Plan mit `plan_vorlegen` vor, der Mensch
 *             entscheidet (ausführen, ändern, ablehnen), danach gilt wieder der Modus von vorher.
 *   fragen    vor jeder Änderung (Datei schreiben, Befehl, der nicht nur liest) fragt der Runner den Menschen und der
 *             Aufruf wartet (src/rueckfrage.js). Der Mensch kann eine Art von Änderung für die Sitzung erlauben.
 *   frei      Vorgabe, wie bisher: alles läuft, nur Zerstörendes fragt (die Wachen in extension.js und persona/wache.js).
 *   umgehen   nichts fragt („Berechtigungen umgehen“). Nur was den Rechner als Ganzes träfe (Home, Wurzel, Hauptcheckout
 *             löschen), fragt weiter.
 *
 * Der Modus steht in `AgentMeta.modus` des Gesprächs; ein Unteragent arbeitet im Modus seines Auftraggebers. Das Modell
 * erfährt den Modus aus einer Notiz vor der nächsten Nachricht (`modusNotiz`), nicht aus dem Systemtext: der bleibt gleich
 * und damit im Prompt-Cache.
 *
 * Eine Leitplanke, keine Sandbox: ob ein Befehl „nur liest“, entscheidet eine Liste bekannter Programme.
 */
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { Schema as Type, WERKZEUG_AUFRUF as ToolTask, haken as hook, werkzeug as defineTool } from './lauf/index.js';
import { AgentMeta, BEFEHL_GRENZE, Freigaben, LaufListe, neueFreigabe } from './documents.js';
import { tx } from './i18n.js';
import { ablehnungText, metaVon, rueckfragen, schonErlaubt, sitzungErlaubt } from './rueckfrage.js';
import { zerlege } from './waechter.js';

export const MODI = Object.freeze(['planen', 'fragen', 'frei', 'umgehen']);
export const MODUS_VORGABE = 'frei';
export const PLAN_MAX = 12000;

export const modusGueltig = (m) => (MODI.includes(m) ? m : null);
export const modusVon = (meta) => modusGueltig(meta?.modus) ?? MODUS_VORGABE;

const textErgebnis = (text, details) => ({ output: [{ type: 'text', text: String(text ?? '') }], ...(details ? { details } : {}) });

// --- Liest ein Befehl nur? -----------------------------------------------------------------------------------------

/** Programme, die nichts verändern, gleich mit welchen Argumenten. */
const LESE_PROGRAMME = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'bat', 'grep', 'egrep', 'fgrep', 'rg', 'fd', 'ls', 'eza', 'tree', 'pwd', 'echo', 'printf', 'wc', 'uniq', 'cut',
  'tr', 'nl', 'column', 'diff', 'cmp', 'comm', 'file', 'stat', 'du', 'df', 'which', 'whereis', 'type', 'printenv', 'uname', 'whoami', 'id', 'date', 'cal',
  'uptime', 'ps', 'free', 'hostname', 'basename', 'dirname', 'realpath', 'readlink', 'test', '[', 'true', 'false', 'jq', 'md5', 'md5sum', 'shasum',
  'sha256sum', 'strings', 'hexdump', 'xxd', 'od', 'nproc', 'sw_vers', 'lsb_release', 'arch', 'tty', 'locale', 'seq', 'sleep', 'cd',
]);

/** Programme mit Unterbefehl: nur diese Unterbefehle lesen. `*` = jeder Unterbefehl, `''` = ohne Unterbefehl. */
const LESE_UNTERBEFEHLE = {
  git: new Set(['status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'ls-remote', 'rev-parse', 'rev-list', 'describe', 'blame', 'shortlog', 'grep', 'cat-file', 'merge-base', 'name-rev', 'show-ref', 'for-each-ref', 'count-objects', 'whatchanged', 'diff-tree', 'var', 'help', 'version']),
  npm: new Set(['list', 'ls', 'll', 'view', 'info', 'show', 'search', 'outdated', 'root', 'prefix', 'why', 'explain', 'help', 'bin']),
  pnpm: new Set(['list', 'ls', 'why', 'outdated', 'root', 'help']),
  yarn: new Set(['list', 'info', 'why', 'help']),
  pip: new Set(['list', 'show', 'freeze', 'help', 'check']),
  pip3: new Set(['list', 'show', 'freeze', 'help', 'check']),
  cargo: new Set(['tree', 'metadata', 'search', 'help', 'version']),
  go: new Set(['version', 'env', 'list', 'help', 'doc']),
  kubectl: new Set(['get', 'describe', 'logs', 'top', 'version', 'api-resources', 'explain', 'cluster-info']),
  docker: new Set(['ps', 'images', 'logs', 'inspect', 'version', 'info', 'stats', 'top']),
  brew: new Set(['list', 'info', 'outdated', 'search', 'deps', 'help', 'config']),
  systemctl: new Set(['status', 'show', 'list-units', 'list-unit-files', 'is-active', 'is-enabled', 'cat']),
  launchctl: new Set(['list', 'print']),
};

/** Wer nur seine Version nennt, liest. */
const VERSION = new Set(['--version', '-v', '-V', 'version', '--help', '-h']);

/**
 * Zerlegt den Befehl wie die Shell in Segmente und meldet Umleitungen in Dateien. Anführungszeichen schützen ihren Inhalt.
 * → { segmente: [[token, …], …], schreibt: boolean, unklar: boolean }
 */
function lesen(befehl) {
  const s = String(befehl ?? '');
  let q = null;
  let schreibt = false;
  let unklar = false;
  // `sauber`: der Befehl ohne die harmlosen Umleitungen (nach /dev/null, auf einen anderen Kanal), für das Zerlegen danach
  let sauber = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      sauber += c;
      if (c === '\\' && q === '"' && i + 1 < s.length) sauber += s[++i];
      else if (c === q) q = null;
      // in doppelten Anführungszeichen führt die Shell Ersetzungen weiter aus
      else if (q === '"' && (c === '`' || (c === '$' && s[i + 1] === '('))) unklar = true;
      continue;
    }
    if (c === '\\') {
      sauber += c;
      if (i + 1 < s.length) sauber += s[++i];
    } else if (c === "'" || c === '"') {
      q = c;
      sauber += c;
    } else if (c === '`' || (c === '$' && s[i + 1] === '(') || (c === '<' && s[i + 1] === '(')) {
      unklar = true; // Befehl im Befehl: was darin läuft, sieht diese Prüfung nicht
      sauber += c;
    } else if (c === '>') {
      let j = i + 1;
      if (s[j] === '>') j += 1;
      while (s[j] === ' ') j += 1;
      const ziel = s[j] === '&' ? (/^&(\d|-)/.exec(s.slice(j))?.[0] ?? '&') : s.slice(j).split(/[\s;|&)]/)[0];
      if (ziel === '/dev/null' || /^&(\d|-)$/.test(ziel)) {
        sauber = `${sauber.replace(/[\d&]+$/, '')} `; // die Kanalnummer davor (2>, &>) gehört zur Umleitung
        i = j + ziel.length - 1;
      } else {
        schreibt = true;
        sauber += c;
      }
    } else {
      sauber += c;
    }
  }
  if (q) unklar = true;
  const tokens = zerlege(sauber);
  if (!tokens) return { segmente: [], schreibt, unklar: true };
  const segmente = [[]];
  for (const t of tokens) {
    if (t === '&&' || t === '||' || t === ';' || t === '|') segmente.push([]);
    else segmente[segmente.length - 1].push(t);
  }
  return { segmente: segmente.filter((x) => x.length), schreibt, unklar };
}

function segmentLiest(seg) {
  // vorangestellte Zuweisungen (FOO=bar befehl) gehören zur Umgebung des Befehls
  let i = 0;
  while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i])) i += 1;
  if (i >= seg.length) return true; // nur Zuweisungen: verändert die Shell des Aufrufs, sonst nichts
  const programm = basename(seg[i]);
  const rest = seg.slice(i + 1).filter((a) => !/^\d*>/.test(a)); // Umleitungen sind oben geprüft
  if (LESE_PROGRAMME.has(programm)) return true;
  if (rest.length === 1 && VERSION.has(rest[0])) return true;
  if (programm === 'find') return !rest.some((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'].includes(a));
  if (programm === 'sort') return !rest.some((a) => a === '-o' || a.startsWith('--output'));
  if (programm === 'sed') return rest.includes('-n') && !rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'));
  if (programm === 'awk' || programm === 'gawk') return !rest.some((a) => /system\s*\(|>|\|/.test(a));
  if (programm === 'env') return rest.length === 0;
  if (programm === 'command') return rest[0] === '-v' || rest[0] === '-V';
  if (programm === 'curl') {
    const schreibend = ['-o', '-O', '--output', '--remote-name', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-F', '--form', '-T', '--upload-file', '-K', '--config'];
    if (rest.some((a) => schreibend.includes(a) || a.startsWith('--output=') || a.startsWith('--data'))) return false;
    const x = rest.findIndex((a) => a === '-X' || a === '--request');
    return x < 0 || ['GET', 'HEAD'].includes(String(rest[x + 1] ?? '').toUpperCase());
  }
  if (programm === 'wget') return rest.some((a) => a === '-O-' || a === '-qO-') || (rest.includes('-O') && rest[rest.indexOf('-O') + 1] === '-');
  if (programm === 'git') {
    // Schalter vor dem Unterbefehl: -C <ordner> und --no-pager sind harmlos, -c (Konfiguration, kann Befehle setzen) nicht
    let k = 0;
    while (k < rest.length && rest[k].startsWith('-')) {
      if (rest[k] === '-C') k += 2;
      else if (rest[k] === '--no-pager' || rest[k] === '--paginate' || rest[k] === '-P') k += 1;
      else return false;
    }
    const unter = rest[k];
    const args = rest.slice(k + 1);
    if (unter === undefined) return true;
    if (LESE_UNTERBEFEHLE.git.has(unter)) return true;
    if (unter === 'branch') {
      // listen ja; anlegen (ein Name ohne Listenschalter), löschen, umbenennen, verfolgen nein
      const aendernd = ['-d', '-D', '-m', '-M', '-c', '-C', '-f', '-u', '--delete', '--move', '--copy', '--force', '--unset-upstream', '--edit-description'];
      if (args.some((a) => aendernd.includes(a) || a.startsWith('--set-upstream'))) return false;
      const listet = args.some((a) => ['--list', '-l', '--contains', '--no-contains', '--merged', '--no-merged', '--show-current', '-a', '-r', '--all', '--remotes'].includes(a));
      return listet || args.every((a) => a.startsWith('-'));
    }
    if (unter === 'remote') return args.length === 0 || ['-v', 'show', 'get-url'].includes(args[0]);
    if (unter === 'config') return args.some((a) => ['--get', '--get-all', '--list', '-l', '--get-regexp'].includes(a));
    if (unter === 'tag') {
      if (args.some((a) => ['-d', '--delete', '-a', '-s', '-f', '-m', '-F', '--force'].includes(a))) return false;
      return args.length === 0 || args.some((a) => ['-l', '--list', '-n', '--contains', '--points-at'].includes(a));
    }
    if (unter === 'stash') return ['list', 'show'].includes(args[0]);
    if (unter === 'worktree') return args[0] === 'list';
    if (unter === 'submodule') return args.length === 0 || args[0] === 'status';
    if (unter === 'reflog') return args.length === 0 || args[0] === 'show';
    return false;
  }
  const unter = LESE_UNTERBEFEHLE[programm];
  if (unter) {
    const erstes = rest.find((a) => !a.startsWith('-'));
    if (erstes === undefined) return true;
    if (programm === 'npm' && erstes === 'audit') return !rest.includes('fix');
    if (programm === 'npm' && erstes === 'config') return ['get', 'list', 'ls'].includes(rest[rest.indexOf('config') + 1]);
    if (programm === 'kubectl' && erstes === 'config') return ['view', 'get-contexts', 'current-context'].includes(rest[rest.indexOf('config') + 1]);
    return unter.has(erstes);
  }
  return false;
}

/** Liest der Shell-Befehl nur? Im Zweifel nein: dann fragt der Modus oder weist ab, mehr passiert nicht. */
export function nurLesend(befehl) {
  const t = String(befehl ?? '').trim();
  if (!t) return true;
  const { segmente, schreibt, unklar } = lesen(t);
  if (schreibt || unklar || !segmente.length) return false;
  return segmente.every(segmentLiest);
}

/** Das Programm eines Befehls (erstes Wort des ersten Segments, ohne Pfad und ohne Zuweisungen), für „Befehle mit … erlauben“. */
export function programmVon(befehl) {
  const { segmente } = lesen(String(befehl ?? ''));
  const seg = segmente[0] ?? [];
  const erstes = seg.find((a) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
  return erstes ? basename(erstes).slice(0, 40) : '';
}

// --- Verändert ein Werkzeugaufruf etwas? ---------------------------------------------------------------------------

/** Werkzeuge, die nur lesen oder nur die eigene Buchführung des Agenten berühren (Aufgabenliste, Agenda, Vorgänge). */
const HARMLOS = new Set([
  'read', 'grep', 'find', 'ls', 'skill_suchen', 'skill_lesen', 'web_holen', 'web_suchen', 'todo', 'plan_vorlegen', 'freigabe_bitten', 'karte_vorlegen',
  'hintergrund_liste', 'hintergrund_ausgabe', 'hintergrund_stoppen', 'hub_suchen', 'hub_schema', 'hub_aufgabe', 'agenda_plan', 'agenda_list', 'agenda_cancel',
  'ticket_create', 'ticket_get', 'ticket_list', 'ticket_update', 'ticket_comment', 'calendar_list', 'calendar_add', 'calendar_update', 'calendar_busy',
]);
const DATEI = new Set(['write', 'edit', 'multiedit', 'str_replace']);

/** Die Überschrift für einen Schreibzugriff auf eine Datei („Datei schreiben: <pfad>“). */
export function dateiAktion(call) {
  const name = String(call?.name ?? '');
  const a = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  const pfad = String(a.path ?? a.file_path ?? '').slice(0, 300);
  return tx(`Datei ${name === 'write' ? 'schreiben' : 'ändern'}: ${pfad || '(ohne Pfad)'}`, `${name === 'write' ? 'Write' : 'Edit'} file: ${pfad || '(no path)'}`);
}

/** Ein Befehl, der länger ist als das, was eine Freigabe festhält, wird nicht erfragt: der Mensch sähe nur den Anfang. */
const befehlZuLang = () =>
  tx(
    `RÜCKFRAGE: Der Befehl ist länger als ${BEFEHL_GRENZE} Zeichen und lässt sich dem Menschen nicht ganz zeigen. Nicht ausgeführt. Lege ihn als Skriptdatei ab und führe die Datei aus.`,
    `PROMPT: The command is longer than ${BEFEHL_GRENZE} characters and cannot be shown to the person in full. Not executed. Put it into a script file and run that file.`,
  );

/**
 * Ordnet einen Aufruf ein. → { aendert: false } oder { aendert: true, art, schluessel, aktion, titel?, befehl?, werkzeug }
 * `schluessel` ist das, wofür eine Zustimmung „für die Sitzung“ gilt: `datei`, `befehl:<programm>`, `werkzeug:<name>`.
 * `aktion` nennt bei einem Befehl den Befehl mit (für Texte an das Modell); `titel` ist die Überschrift der Karte, die den
 * Befehl daneben ganz zeigt. `scopeVon(name)`: Wirkungsgrad eines Hub-Werkzeugs (READ, WRITE, DESTRUCTIVE), wenn ein Hub
 * eingetragen ist.
 */
export async function einordnen(call, { scopeVon } = {}) {
  const name = String(call?.name ?? '');
  const a = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (HARMLOS.has(name)) return { aendert: false };
  if (DATEI.has(name)) return { aendert: true, art: 'datei', schluessel: 'datei', werkzeug: name, aktion: dateiAktion(call) };
  if (name === 'bash' || name === 'hintergrund_starten') {
    const befehl = String((name === 'bash' ? a.command : a.befehl) ?? '');
    if (nurLesend(befehl)) return { aendert: false };
    const programm = programmVon(befehl);
    const kurz = befehl.replace(/\s+/g, ' ').trim();
    return {
      aendert: true,
      art: 'befehl',
      schluessel: programm ? `befehl:${programm}` : 'befehl',
      werkzeug: 'bash',
      befehl,
      programm,
      titel: name === 'bash' ? tx('Befehl ausführen', 'Run command') : tx('Befehl im Hintergrund starten', 'Start command in the background'),
      aktion: tx(`Befehl ausführen${name === 'bash' ? '' : ' (im Hintergrund)'}: ${kurz.length > 140 ? `${kurz.slice(0, 139)}…` : kurz}`, `Run command${name === 'bash' ? '' : ' (in the background)'}: ${kurz.length > 140 ? `${kurz.slice(0, 139)}…` : kurz}`),
    };
  }
  if (name === 'browser') {
    // Ansehen und Lesen ändern nichts; Klicken, Tippen, Tasten und eigenes JavaScript können auf einer Seite etwas auslösen.
    const was = String(a.aktion ?? '');
    if (['oeffnen', 'sehen', 'text', 'scrollen', 'zurueck', 'schliessen'].includes(was)) return { aendert: false };
    const ziel = String(a.selector ?? a.text ?? a.taste ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const tat = { klicken: ['klicken', 'click'], tippen: ['tippen', 'type'], taste: ['eine Taste drücken', 'press a key'], js: ['JavaScript ausführen', 'run JavaScript'] }[was] ?? [was || 'bedienen', was || 'operate'];
    return { aendert: true, art: 'werkzeug', schluessel: 'werkzeug:browser', werkzeug: name, aktion: tx(`Im Browser ${tat[0]}${ziel ? `: ${ziel}` : ''}`, `In the browser: ${tat[1]}${ziel ? `: ${ziel}` : ''}`) };
  }
  if (name === 'unteragent') {
    if (a.art !== 'arbeiten') return { aendert: false };
    return { aendert: true, art: 'unteragent', schluessel: 'werkzeug:unteragent', werkzeug: name, aktion: tx('Unteragent, der ändern darf', 'Subagent that may change things') };
  }
  if (name === 'hub_aufrufen') {
    const werkzeug = String(a.werkzeug ?? '');
    let scope = '';
    try {
      scope = String((await scopeVon?.(werkzeug)) ?? '').toUpperCase();
    } catch {
      scope = '';
    }
    if (scope === 'READ') return { aendert: false };
    return { aendert: true, art: 'hub', schluessel: `hub:${werkzeug.slice(0, 60)}`, werkzeug: name, aktion: tx(`Hub-Werkzeug aufrufen: ${werkzeug}`, `Call hub tool: ${werkzeug}`) };
  }
  // Unbekanntes Werkzeug: im Zweifel verändert es etwas.
  return { aendert: true, art: 'werkzeug', schluessel: `werkzeug:${name.slice(0, 60)}`, werkzeug: name, aktion: tx(`Werkzeug ${name}`, `Tool ${name}`) };
}

// --- Was das Modell über den Modus erfährt -------------------------------------------------------------------------

/** Die Notiz, die dem Modell vor der nächsten Nachricht sagt, in welchem Modus die Sitzung jetzt ist. */
export function modusNotiz(modus) {
  const m = modusGueltig(modus) ?? MODUS_VORGABE;
  if (m === 'planen') {
    return tx(
      '[Modus der Sitzung: planen] Du darfst jetzt nur lesen und nachsehen (read, grep, find, ls, lesende Befehle, Web, Unteragent zum Lesen). Ändere nichts. ' +
        'Wenn du weißt, was zu tun ist, lege den Plan mit plan_vorlegen vor und beende deinen Zug; erst nach der Zustimmung des Menschen setzt du ihn um.',
      '[Session mode: planen (plan)] You may only read and look things up now (read, grep, find, ls, read-only commands, web, subagent for reading). Change nothing. ' +
        'When you know what to do, present the plan with plan_vorlegen and end your turn; you carry it out only after the person agreed.',
    );
  }
  if (m === 'fragen') {
    return tx(
      '[Modus der Sitzung: fragen] Vor jeder Änderung (Datei schreiben, Befehl, der nicht nur liest) fragt der Runner den Menschen, und dein Aufruf wartet auf die Antwort. ' +
        'Arbeite normal weiter; fasse zusammengehörige Änderungen in wenige Aufrufe.',
      '[Session mode: fragen (ask)] Before every change (writing a file, a command that does more than read) the runner asks the person and your call waits for the answer. ' +
        'Keep working normally; group related changes into few calls.',
    );
  }
  if (m === 'umgehen') {
    return tx(
      '[Modus der Sitzung: Berechtigungen umgehen] Nichts fragt mehr nach, auch Zerstörendes läuft sofort. Der Mensch hat das für diese Sitzung so gewählt: ' +
        'bitte nicht um Freigabe, aber prüfe selbst, was du löschst oder überschreibst.',
      '[Session mode: bypass permissions] Nothing asks any more, destructive actions run at once too. The person chose this for the session: ' +
        'do not ask for approval, but check yourself what you delete or overwrite.',
    );
  }
  return tx(
    '[Modus der Sitzung: frei] Du arbeitest wieder ohne Rückfragen; nur bei Zerstörendem fragt der Runner den Menschen.',
    '[Session mode: frei (free)] You work without questions again; only for destructive actions the runner asks the person.',
  );
}

// --- Haken ---------------------------------------------------------------------------------------------------------

/**
 * Der Modus, in dem ein Aufruf läuft: der des Gesprächs; ein Unteragent (Kindgespräch) arbeitet im Modus seines Auftraggebers.
 * → { modus, meta (AgentMeta des maßgebenden Gesprächs), kind, auftraggeber? (Kennung des Gesprächs, für das ein Unteragent arbeitet) }
 */
export async function modusFuer(api, context) {
  const meta = await metaVon(api, context);
  if (!String(meta?.aufrufer ?? '').startsWith('persona-kind')) return { modus: modusVon(meta), meta, kind: false };
  try {
    const liste = await api.snapshot(LaufListe, context);
    const lauf = Object.values(liste?.eintraege ?? {}).find((l) => l.kindId !== null && l.kindId !== undefined && String(l.kindId) === String(api.conversationId));
    if (lauf && lauf.eltern !== null && lauf.eltern !== undefined) {
      const eltern = (await api.snapshot(AgentMeta, lauf.eltern, context)) ?? null;
      return { modus: modusVon(eltern), meta: eltern, kind: true, auftraggeber: lauf.eltern };
    }
  } catch {
    /* ohne Auftraggeber gilt die Vorgabe */
  }
  return { modus: MODUS_VORGABE, meta, kind: true };
}

/**
 * Der Haken des Modus: weist im Modus „planen“ ab, was etwas ändert, und fragt im Modus „fragen“ den Menschen.
 * `harness`: () => der offene Lauf (für die Rückfrage). `scopeVon`: Wirkungsgrad eines Hub-Werkzeugs.
 */
export function modusHaken({ harness, scopeVon, rueckfrage = rueckfragen } = {}) {
  return hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const { modus, meta, kind } = await modusFuer(api, context);
      if (modus === 'frei' || modus === 'umgehen') return undefined;
      const e = await einordnen(call, { scopeVon });
      if (!e.aendert) return undefined;
      if (modus === 'planen') {
        return {
          block: tx(
            `PLAN-MODUS: ${e.aktion} ändert etwas und läuft jetzt nicht. Lies und sieh nach; lege dann den Plan mit plan_vorlegen vor und beende deinen Zug.`,
            `PLAN MODE: ${e.aktion} changes something and does not run now. Read and look things up; then present the plan with plan_vorlegen and end your turn.`,
          ),
        };
      }
      // fragen
      if (sitzungErlaubt(meta, e.schluessel) || (await schonErlaubt(api, context))) return undefined;
      if (kind || !harness) {
        // Ein Unteragent fragt nicht selbst: sein Auftraggeber hat den Menschen im Gespräch.
        return {
          block: tx(
            `MODUS FRAGEN: ${e.aktion} braucht die Zustimmung des Menschen. Als Unteragent führst du es nicht aus: nenne es in deinem Ergebnis, dein Auftraggeber fragt.`,
            `ASK MODE: ${e.aktion} needs the person's consent. As a subagent you do not run it: name it in your result, whoever asked you will ask.`,
          ),
        };
      }
      if (e.befehl && e.befehl.length > BEFEHL_GRENZE) return { block: befehlZuLang() };
      const r = await rueckfrage({
        harness,
        api,
        context,
        frage: {
          aktion: e.titel ?? e.aktion,
          risiko: 'low',
          kontext: tx(
            'Diese Sitzung ist im Modus „fragen“: vor jeder Änderung entscheidest du. Ablehnen lässt alles, wie es ist; der Agent erfährt es und schlägt etwas anderes vor.',
            'This session is in mode “fragen” (ask): you decide before every change. Declining leaves everything as it is; the agent learns of it and proposes something else.',
          ),
          werkzeug: e.werkzeug,
          befehl: e.befehl,
          regel: e.schluessel,
          sitzungMoeglich: true,
        },
      });
      if (r.status === 'erteilt') return undefined;
      return { block: ablehnungText(r, e.aktion) };
    },
  });
}

// --- Die Wachen im lokalen Einstieg --------------------------------------------------------------------------------

/** Rückgabe von `wacheLokal`, wenn es keinen Lauf zum Fragen gibt: der Aufrufer nimmt dann den alten Weg (Sperre mit Hinweis). */
export const WACHE_OHNE_LAUF = Symbol('wache-ohne-lauf');

/**
 * Was die Wachen (extension.js, persona/wache.js) im lokalen Einstieg tun, wenn ein Aufruf Zerstörendes enthält:
 *  - Modus „umgehen“: nichts (außer `immer`: was den Rechner als Ganzes träfe, fragt in jedem Modus);
 *  - für die Sitzung schon erlaubt, oder eben von einem anderen Haken erfragt: durchlassen;
 *  - Unteragent: abweisen, er nennt den Befehl in seinem Ergebnis;
 *  - sonst den Menschen fragen und warten.
 * → undefined (der Aufruf läuft), { block } oder WACHE_OHNE_LAUF.
 * `befehl`: der Shell-Befehl, wenn es einer ist; sonst nennt `aktion` das Vorhaben (z. B. „Datei schreiben: <pfad>“) und
 * `werkzeug` das Werkzeug.
 */
export async function wacheLokal({ harness, api, context, grund, befehl, aktion, werkzeug, regel, immer = false, name, rueckfrage = rueckfragen }) {
  const { modus, meta, kind } = await modusFuer(api, context);
  // Im Plan-Modus weist der Modus-Haken den Aufruf schon ab; hier wird dann niemand mehr gefragt.
  if (modus === 'planen') return undefined;
  if (!immer && (modus === 'umgehen' || sitzungErlaubt(meta, regel))) return undefined;
  if (await schonErlaubt(api, context)) return undefined;
  const titel = name ?? tx('WACHE', 'GUARD');
  const istBefehl = String(befehl ?? '').trim() !== '';
  if (kind) {
    return {
      block: `${titel}: ${grund}. ${tx(
        `Als Unteragent führst du nichts Zerstörendes aus und bittest nicht um Freigabe: nenne ${istBefehl ? 'den Befehl' : 'das Vorhaben'} und den Grund in deinem Ergebnis, dein Auftraggeber holt die Freigabe.`,
        `As a subagent you run nothing destructive and do not ask for approval: name the ${istBefehl ? 'command' : 'action'} and the reason in your result, whoever asked you gets the approval.`,
      )}`,
    };
  }
  if (!harness?.()) return WACHE_OHNE_LAUF;
  if (istBefehl && String(befehl).length > BEFEHL_GRENZE) return { block: befehlZuLang() };
  const r = await rueckfrage({
    harness,
    api,
    context,
    frage: {
      // Die Karte zeigt den Befehl daneben ganz; die Überschrift nennt nur, worum es geht.
      aktion: istBefehl ? tx('Befehl ausführen', 'Run command') : aktion || grund,
      risiko: 'high',
      zerstoererisch: true,
      kontext: tx(
        `Die Wache hat diesen Aufruf angehalten: ${grund}. Erlauben führt ihn jetzt aus. Ablehnen lässt alles, wie es ist; der Agent erfährt es und schlägt etwas anderes vor.`,
        `The guard paused this call: ${grund}. Allow runs it now. Decline leaves everything as it is; the agent learns of it and proposes something else.`,
      ),
      werkzeug: istBefehl ? 'bash' : werkzeug,
      befehl: istBefehl ? String(befehl) : undefined,
      regel,
      sitzungMoeglich: !immer,
    },
  });
  if (r.status === 'erteilt') return undefined;
  return { block: `${titel}: ${ablehnungText(r, grund)}` };
}

// --- Plan vorlegen -------------------------------------------------------------------------------------------------

/** Die Überschrift eines Plans für Karte und Liste: die erste nichtleere Zeile ohne Markdown-Zeichen. */
export function planTitel(plan, titel) {
  const t = String(titel ?? '').replace(/\s+/g, ' ').trim();
  if (t) return t.slice(0, 160);
  const erste = String(plan ?? '').split('\n').map((z) => z.replace(/^[#>*\-\s\d.)]+/, '').trim()).find(Boolean) ?? '';
  return (erste || tx('Plan', 'Plan')).slice(0, 160);
}

export function planWerkzeuge() {
  const vorlegen = defineTool({
    name: 'plan_vorlegen',
    description: tx(
      'Legt dem Menschen deinen Plan vor, bevor du etwas änderst (im Modus „planen“ der einzige Weg weiter). plan: die Schritte als kurze, nummerierte Liste in Markdown, ' +
        'mit den Dateien, die du anfasst, und wie du prüfst, dass es stimmt. Danach beendest du deinen Zug: der Mensch führt aus, ändert oder lehnt ab, und seine Antwort kommt als Nachricht.',
      'Presents your plan to the person before you change anything (in mode “planen” the only way forward). plan: the steps as a short numbered list in Markdown, ' +
        'with the files you will touch and how you check the result. Then you end your turn: the person runs it, changes it or declines, and the answer arrives as a message.',
    ),
    parameters: Type.Object({
      plan: Type.String({ minLength: 20, maxLength: PLAN_MAX, description: tx('Der Plan in Markdown', 'The plan in Markdown') }),
      titel: Type.Optional(Type.String({ maxLength: 160, description: tx('Worum es geht, eine Zeile', 'What it is about, one line') })),
    }),
    replay: 'safe',
    execute: async ({ plan, titel }, api, context) => {
      const text = String(plan ?? '').trim();
      if (text.length < 20) return textErgebnis(tx('Der Plan ist zu kurz: nenne die Schritte.', 'The plan is too short: name the steps.'));
      const id = await api.memo('plan_id', `pl-${randomUUID().slice(0, 12)}`, context);
      const aktion = planTitel(text, titel);
      let neu = false;
      await api.commit(async (t) => {
        const doc = await t.doc(Freigaben);
        if (doc.eintraege[id]) return;
        doc.eintraege[id] = neueFreigabe({
          id,
          art: 'plan',
          conversationId: api.conversationId,
          taskId: api.taskId,
          aktion,
          risiko: 'low',
          kontext: tx('Der Agent hat einen Plan vorgelegt. „Ausführen“ lässt ihn danach arbeiten, „Ändern“ gibt ihm deine Anmerkung zurück, „Ablehnen“ verwirft den Plan.', 'The agent presented a plan. “Run” lets it work on it, “Change” returns your note to it, “Decline” discards the plan.'),
          kontextHerkunft: 'rueckfall',
          plan: text,
        });
        neu = true;
        await t.appendEntry(api.conversationId, { kind: 'fyos.freigabe', data: { id, art: 'plan', aktion, risiko: 'low', kontext: doc.eintraege[id].kontext, plan: doc.eintraege[id].plan, werkzeug: null, status: 'offen' } });
      }, context);
      return textErgebnis(
        neu
          ? tx(`Plan ${id} liegt beim Menschen. Beende jetzt deinen Zug; seine Antwort kommt als Nachricht.`, `Plan ${id} is with the person. End your turn now; the answer arrives as a message.`)
          : tx(`Plan ${id} lag schon vor.`, `Plan ${id} was already presented.`),
        { id, art: 'plan', titel: aktion },
      );
    },
  });
  return [vorlegen];
}

/** Die Nachricht an den Agenten nach der Entscheidung über einen Plan (runner.js, entscheideFreigabe). */
/**
 * Die kurze Zeile, mit der die Oberfläche zeigt, was der Runner dem Agenten nach einer Entscheidung geschrieben hat
 * (statt der ganzen Nachricht, die für das Modell bestimmt ist). `f`: die Freigabe (Plan, Karte oder Freigabe).
 */
export function antwortKurz(f, entscheidung) {
  if (f?.art === 'plan') {
    if (entscheidung === 'erteilt') return tx('Plan genehmigt', 'Plan approved');
    return entscheidung === 'geaendert' ? tx('Plan: Änderung gewünscht', 'Plan: change requested') : tx('Plan abgelehnt', 'Plan declined');
  }
  if (f?.art === 'karte') {
    if (entscheidung === 'erteilt') return tx('Karte: ja', 'Card: yes');
    return entscheidung === 'geaendert' ? tx('Karte: Änderung gewünscht', 'Card: change requested') : tx('Karte: nein', 'Card: no');
  }
  return entscheidung === 'erteilt' ? tx('Freigabe erteilt', 'Approval granted') : tx('Freigabe abgelehnt', 'Approval declined');
}

export function planAntwort(f, entscheidung, notiz, modus) {
  // Die Anmerkung des Menschen endet als Satz, damit der Text danach nicht an ihr klebt
  const roh = String(notiz ?? '').trim();
  const n = roh && !/[.!?…]$/.test(roh) ? `${roh}.` : roh;
  if (entscheidung === 'erteilt') {
    return (
      tx(`Der Plan ${f.id} („${f.aktion}“) ist genehmigt. Setze ihn jetzt Schritt für Schritt um und führe dabei die Aufgabenliste (todo).`, `Plan ${f.id} (“${f.aktion}”) is approved. Carry it out step by step now and keep the task list (todo) while you do.`) +
      (n ? tx(` Anmerkung: ${n}`, ` Note: ${n}`) : '') +
      `\n${modusNotiz(modus)}`
    );
  }
  if (entscheidung === 'geaendert') {
    return tx(
      `Der Mensch will den Plan ${f.id} („${f.aktion}“) anders: ${n} Ändere weiter nichts; überarbeite den Plan und lege ihn mit plan_vorlegen neu vor.`,
      `The person wants plan ${f.id} (“${f.aktion}”) changed: ${n} Still change nothing; revise the plan and present it again with plan_vorlegen.`,
    );
  }
  return tx(
    `Der Plan ${f.id} („${f.aktion}“) ist abgelehnt.${n ? ` Begründung: ${n}` : ''} Ändere nichts. Frage nach, was stattdessen gewünscht ist, oder lege einen anderen Plan vor.`,
    `Plan ${f.id} (“${f.aktion}”) is declined.${n ? ` Reason: ${n}` : ''} Change nothing. Ask what is wanted instead, or present another plan.`,
  );
}
