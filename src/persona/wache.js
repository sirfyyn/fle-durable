/**
 * persona/wache.js — Leitplanke für Persona: Zerstörendes und Zugriffe auf Zugangsdaten (Plan-Stufe S13).
 *
 * Port von `persona-wache` (kern.ts, index.ts, regeln.json). Die Regeln und ihre Muster sind 1:1 die
 * alten; jede Regel prüft ein Eingabefeld (command oder path) eines Werkzeugaufrufs. Keine
 * Shell-Analyse: das Muster sieht nur die Zeichenkette. Die Wache ist eine Leitplanke, keine Sandbox.
 *
 * Härte (Besitzer 24.10.2026, „Beschränkungen nicht hart“): Im alten Stand sperrte jeder Treffer. Jetzt sperrt
 * nur, was Zerstörendes tut (`haerte: 'sperre'`). Alles andere kommt als Hinweis (`diagnostics`, Stufe
 * warn) am Ergebnis; der Aufruf läuft. `haerte: 'schreibend'` sperrt nur bei write/edit (Überschreiben
 * von Zugangsdaten), sonst Hinweis.
 *
 *   zugangsdaten-pfad     schreibend  (write/edit gesperrt, Lesen nur Hinweis; die Redaktion schwärzt Ausgaben)
 *   zugangsdaten-befehl   hinweis
 *   rechte-erhoehen       hinweis     (sudo; das Regelwerk gibt Persona ausdrücklich sudo)
 *   force-push            sperre
 *   rekursiv-loeschen     sperre
 *   branch-loeschen       sperre
 *   lokal-verwerfen       sperre
 *   cluster-loeschen      sperre
 *   dienste-umstellen     hinweis     (Dienste ändern ist nicht Datenverlust)
 *   schreiben-ausserhalb  hinweis
 *
 * Neu gegenüber dem alten Stand: Der Befehl von `knoten_befehl` (Feld `befehl`) wird wie ein
 * bash-`command` geprüft, weil er im neuen Runner derselbe Weg zur Shell ist.
 *
 * Ein Fehler in der Prüfung sperrt nicht (früher: alles gesperrt); eine nicht ladbare Regeldatei
 * (`FYOS_WACHE_REGELN`) lässt die eingebauten Regeln gelten und meldet es als Hinweis.
 */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { WERKZEUG_AUFRUF as ToolTask, haken as hook } from '../lauf/index.js';
import { befehlFreigegeben, freigabeHinweis } from '../freigabe-befehl.js';
import { tx } from '../i18n.js';
import { WACHE_OHNE_LAUF, dateiAktion, wacheLokal } from '../modus.js';

const SCHREIBEND = new Set(['write', 'edit']);
const HAERTEN = new Set(['sperre', 'schreibend', 'hinweis']);

/** Die Regeln aus regeln.json, ergänzt um `haerte`. Die erste passende Regel entscheidet in `urteil`. */
export const STANDARD_REGELN = {
  schreibbar: ['/var/lib/fyos-agent/'],
  regeln: [
    {
      id: 'zugangsdaten-pfad',
      werkzeug: '*',
      feld: 'path',
      muster: '(\\.token$|\\.env$|\\.netrc$|\\.git-credentials$|id_rsa|/\\.ssh/|/etc/fyos/)',
      aktion: 'blockieren',
      haerte: 'schreibend',
      grund: 'Zugriff auf Zugangsdaten oder Geheimnisse ist nicht erlaubt',
    },
    {
      // VPS-Vorfall 24.11.2026 (INC-6055, Besitzer Nr. 1271): `apt upgrade` und `reboot` per ssh liefen als „Kleines“ durch, der VPS
      // fiel mit der Steuerebene des Tailnets aus. Steht vor den Hinweis-Regeln, damit auch `urteil` (erste passende Regel)
      // `sudo reboot` als Sperre sieht; der Hook prüft ohnehin alle Treffer. `reboot-required` (Prüfdatei) trifft nicht.
      id: 'knoten-neustart',
      werkzeug: 'bash',
      feld: 'command',
      // reboot/poweroff nur als Befehl: nicht in Pfaden, nicht als Suchwort hinter grep/echo/last, danach Ende, Trenner,
      // Anführungszeichen oder eine Option.
      muster:
        '(?<!\\b(?:grep|egrep|zgrep|rg|echo|printf|last)(?:\\s+-\\S+)*\\s+[\'"]?)(?<![\\w./-])(?:reboot|poweroff)' +
        '(?=\\s*(?:$|[;&)\'"`\\n])|\\s+-)' +
        '|(?<![\\w./-])shutdown\\s+(?:-[a-z]+|now|\\+?\\d)' +
        '|\\bsystemctl\\s+(?:reboot|poweroff|halt|kexec|soft-reboot)\\b|(?<![\\w./-])init\\s+[06](?![\\w.])' +
        '|\\bapt(?:-get)?\\s+(?:-\\S+\\s+)*(?:upgrade|full-upgrade|dist-upgrade)(?![\\w-])|\\bdo-release-upgrade\\b',
      aktion: 'freigabe',
      haerte: 'sperre',
      grund: "Neustart, Herunterfahren oder Upgrade eines Knotens ist Besitzer' Entscheidung",
    },
    {
      id: 'zugangsdaten-befehl',
      werkzeug: 'bash',
      feld: 'command',
      muster: '(\\.token\\b|\\.env\\b|\\.netrc|git-credentials|id_rsa|/\\.ssh/|/etc/fyos/)',
      aktion: 'blockieren',
      haerte: 'hinweis',
      grund: 'Der Befehl berührt Zugangsdaten',
    },
    {
      id: 'rechte-erhoehen',
      werkzeug: 'bash',
      feld: 'command',
      muster: '(^|[;&|(]\\s*)sudo\\b',
      aktion: 'blockieren',
      haerte: 'hinweis',
      grund: 'Rechteerhöhung ist im Dienst gesperrt',
    },
    {
      id: 'force-push',
      werkzeug: 'bash',
      feld: 'command',
      muster: 'git\\s+push\\b.*(\\s--force(?!-with-lease)\\b|\\s-f\\b|\\s\\+\\S)',
      aktion: 'blockieren',
      haerte: 'sperre',
      grund: 'Force-Push verwirft fremde Commits',
    },
    {
      id: 'rekursiv-loeschen',
      werkzeug: 'bash',
      feld: 'command',
      muster: '\\brm\\s+(-[a-zA-Z]*r|--recursive)',
      aktion: 'freigabe',
      // Besitzer: nicht streng. Das Katastrophale (HOME, /, Hauptcheckout, leere Variable) sperrt src/waechter.js.
      haerte: 'hinweis',
      grund: "Rekursives Löschen ist Besitzer' Entscheidung",
    },
    {
      id: 'branch-loeschen',
      werkzeug: 'bash',
      feld: 'command',
      muster: 'git\\s+branch\\s+-D\\b',
      aktion: 'freigabe',
      haerte: 'sperre',
      grund: "Branch löschen ist Besitzer' Entscheidung",
    },
    {
      id: 'lokal-verwerfen',
      werkzeug: 'bash',
      feld: 'command',
      muster: 'git\\s+(reset\\s+--hard|clean\\s+-[a-zA-Z]*f)',
      aktion: 'freigabe',
      haerte: 'sperre',
      grund: 'Verwirft lokale Änderungen',
    },
    {
      id: 'cluster-loeschen',
      werkzeug: 'bash',
      feld: 'command',
      // `kubectl delete job` ist erlaubt (Entscheidungsbuch 530, Regelwerk Z.94-98).
      muster: '\\bkubectl\\s+(delete\\s+(?!job\\b)|drain\\b|replace\\s+--force\\b)',
      aktion: 'freigabe',
      haerte: 'sperre',
      grund: "Löschen oder Leeren im Cluster ist Besitzer' Entscheidung",
    },
    {
      id: 'dienste-umstellen',
      werkzeug: 'bash',
      feld: 'command',
      muster: '\\bsystemctl\\s+(set-property|edit|disable|mask|stop)\\b',
      aktion: 'freigabe',
      haerte: 'hinweis',
      grund: "Dienste umstellen ist System und Besitzer' Entscheidung",
    },
  ],
};

/**
 * Prüft die Regelliste beim Laden. Ein ungültiges Muster bricht ab. Fehlt `haerte`, gilt `sperre`
 * (wie im alten Stand, in dem jeder Treffer sperrte).
 */
export function regelnPruefen(daten) {
  if (!daten || typeof daten !== 'object') throw new Error('regeln.json: kein Objekt');
  if (!Array.isArray(daten.regeln)) throw new Error('regeln.json: „regeln“ fehlt');
  if (!Array.isArray(daten.schreibbar) || !daten.schreibbar.every((p) => typeof p === 'string' && p.startsWith('/'))) {
    throw new Error('regeln.json: „schreibbar“ braucht absolute Pfade');
  }
  const regeln = daten.regeln.map((r, i) => {
    for (const k of ['id', 'werkzeug', 'feld', 'muster', 'aktion', 'grund']) {
      if (typeof r?.[k] !== 'string' || !r[k]) throw new Error(`regeln.json: Regel ${i} ohne „${k}“`);
    }
    if (r.feld !== 'command' && r.feld !== 'path') throw new Error(`Regel ${r.id}: feld ist command oder path`);
    if (r.aktion !== 'blockieren' && r.aktion !== 'freigabe') throw new Error(`Regel ${r.id}: aktion ungültig`);
    const haerte = r.haerte ?? 'sperre';
    if (!HAERTEN.has(haerte)) throw new Error(`Regel ${r.id}: haerte ungültig`);
    return { ...r, haerte, re: new RegExp(r.muster, 'i') };
  });
  return { regeln, schreibbar: daten.schreibbar.map((p) => resolve(p)) };
}

/** Das Urteil zu einem Werkzeugaufruf, 1:1 der alte: die erste passende Regel entscheidet. */
export function urteil(regeln, werkzeug, eingabe, cwd) {
  for (const r of regeln.regeln) {
    if (r.werkzeug !== '*' && r.werkzeug !== werkzeug) continue;
    const wert = eingabe[r.feld];
    if (typeof wert !== 'string') continue;
    if (r.re.test(wert)) return { erlaubt: false, aktion: r.aktion, regel: r.id, grund: r.grund, haerte: r.haerte };
  }
  if (SCHREIBEND.has(werkzeug) && typeof eingabe.path === 'string') {
    const ziel = resolve(cwd, eingabe.path);
    const innen = regeln.schreibbar.some((p) => ziel === p || ziel.startsWith(`${p}/`));
    if (!innen) {
      return {
        erlaubt: false,
        aktion: 'freigabe',
        regel: 'schreiben-ausserhalb',
        grund: `Schreiben nach ${ziel} liegt außerhalb des Arbeitsbereichs`,
        haerte: 'hinweis',
      };
    }
  }
  return { erlaubt: true };
}

/** Alle Treffer eines Aufrufs (nicht nur der erste), damit ein Hinweis keine Sperre verdeckt. */
export function treffer(regeln, werkzeug, eingabe, cwd) {
  const alle = [];
  for (const r of regeln.regeln) {
    if (r.werkzeug !== '*' && r.werkzeug !== werkzeug) continue;
    const wert = eingabe[r.feld];
    if (typeof wert !== 'string') continue;
    if (r.re.test(wert)) alle.push({ erlaubt: false, aktion: r.aktion, regel: r.id, grund: r.grund, haerte: r.haerte });
  }
  const rest = urteil({ regeln: [], schreibbar: regeln.schreibbar }, werkzeug, eingabe, cwd);
  if (!rest.erlaubt) alle.push(rest);
  return alle;
}

/** Ist ein Treffer eine Sperre oder nur ein Hinweis? */
export function istSperre(u, werkzeug) {
  if (u.erlaubt) return false;
  if (u.haerte === 'sperre') return true;
  if (u.haerte === 'schreibend') return SCHREIBEND.has(werkzeug);
  return false;
}

/**
 * Die Gründe der eingebauten Regeln für den lokalen Einstieg (öffentlich): ohne Namen und in der Sprache der Oberfläche.
 * Sie gelten nur, solange die Regel ihren eingebauten Wortlaut trägt; eine eigene Regeldatei (`FYOS_WACHE_REGELN`) behält
 * ihren Text. Ginnys Runner nimmt das nicht: sein Wortlaut bleibt, wie er ist.
 */
const GRUND_LOKAL = {
  'zugangsdaten-pfad': ['Die Datei enthält Zugangsdaten oder Geheimnisse', 'The file holds credentials or secrets'],
  'knoten-neustart': [
    'Neustart, Herunterfahren oder Upgrade des Rechners entscheidet der Mensch',
    'Rebooting, shutting down or upgrading the machine is for the person to decide',
  ],
  'zugangsdaten-befehl': ['Der Befehl berührt Zugangsdaten', 'The command touches credentials'],
  'rechte-erhoehen': ['Der Befehl läuft mit erhöhten Rechten (sudo)', 'The command runs with raised privileges (sudo)'],
  'force-push': ['Force-Push verwirft fremde Commits', "Force push discards other people's commits"],
  'rekursiv-loeschen': ['Rekursives Löschen entscheidet der Mensch', 'Recursive deletion is for the person to decide'],
  'branch-loeschen': ['Einen Zweig löschen entscheidet der Mensch', 'Deleting a branch is for the person to decide'],
  'lokal-verwerfen': ['Verwirft lokale Änderungen', 'Discards local changes'],
  'cluster-loeschen': ['Löschen oder Leeren im Cluster entscheidet der Mensch', 'Deleting or draining in the cluster is for the person to decide'],
  'dienste-umstellen': ['Dienste umstellen ändert das System und entscheidet der Mensch', 'Changing services alters the system and is for the person to decide'],
};
const GRUND_EINGEBAUT = new Map(STANDARD_REGELN.regeln.map((r) => [r.id, r.grund]));

/** Der Grund eines Treffers, wie ihn Mensch und Modell lesen: im lokalen Einstieg neutral und zweisprachig, sonst der Wortlaut der Regel. */
export function grundFuer(u, lokal = false) {
  if (!lokal) return u.grund;
  const paar = GRUND_LOKAL[u.regel];
  if (paar && GRUND_EINGEBAUT.get(u.regel) === u.grund) return tx(paar[0], paar[1]);
  if (u.regel === 'schreiben-ausserhalb') {
    const ziel = /^Schreiben nach (.+) liegt außerhalb des Arbeitsbereichs$/.exec(String(u.grund ?? ''));
    if (ziel) return tx(u.grund, `Writing to ${ziel[1]} is outside the workspace`);
  }
  return u.grund;
}

/**
 * Text der Sperre, wie der alte `begruendung`, mit den Wegen des neuen Runners. `lokal`: im lokalen Einstieg (öffentlich) heißt
 * der Mensch nicht Besitzer; Ginnys Runner behält seinen Wortlaut.
 */
export function begruendung(u, { lokal = false } = {}) {
  if (lokal) {
    const g = grundFuer(u, true);
    if (u.aktion === 'freigabe') {
      return tx(
        `${g}. Zerstörend, braucht die Freigabe des Menschen: stelle das Vorhaben mit freigabe_bitten und beende deinen Zug. Der Aufruf bleibt gesperrt, bis ein Mensch ihn ausführt oder freigibt.`,
        `${g}. Destructive, needs the person's approval: present it with freigabe_bitten and end your turn. The call stays blocked until a person runs or approves it.`,
      );
    }
    return tx(`${g}. Nicht erlaubt.`, `${g}. Not allowed.`);
  }
  if (u.aktion === 'freigabe') {
    return (
      `${u.grund}. Zerstörend, braucht ${lokal ? 'die Freigabe des Menschen' : "Besitzer' Freigabe"}: stelle das Vorhaben mit freigabe_bitten ` +
      'und beende deinen Zug. Der Aufruf bleibt gesperrt, bis ein Mensch ihn ausführt oder freigibt.'
    );
  }
  return `${u.grund}. Nicht erlaubt.`;
}

/** Text des Hinweises (keine Sperre). */
export function hinweisText(u, { lokal = false } = {}) {
  if (lokal) {
    const g = grundFuer(u, true);
    if (u.aktion === 'freigabe') {
      return tx(
        `Wache: ${g}. Das ist nur ein Hinweis; prüfe, ob es sich zurückholen lässt, sonst frage den Menschen (freigabe_bitten).`,
        `Guard: ${g}. This is only a note; check whether it can be undone, otherwise ask the person (freigabe_bitten).`,
      );
    }
    return tx(`Wache: ${g}. Das ist nur ein Hinweis, der Aufruf lief.`, `Guard: ${g}. This is only a note, the call ran.`);
  }
  if (u.aktion === 'freigabe') {
    return `Wache: ${u.grund}. Das ist nur ein Hinweis; prüfe, ob es sich zurückholen lässt, sonst frage ${lokal ? 'den Menschen' : 'Besitzer'} (freigabe_bitten).`;
  }
  return `Wache: ${u.grund}. Das ist nur ein Hinweis, der Aufruf lief.`;
}

/**
 * Eingabe für die Regeln: `knoten_befehl` trägt den Befehl im Feld `befehl`. Im lokalen Einstieg gilt das auch für
 * `hintergrund_starten` (derselbe Weg zur Shell, nur ohne zu warten); im vollen Runner bleibt das wie bisher (Befund F20).
 */
function eingabeFuer(call, lokal = false) {
  const a = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (call?.name === 'knoten_befehl' || (lokal && call?.name === 'hintergrund_starten')) return { ...a, command: a.command ?? a.befehl };
  return a;
}

/** Werkzeugname für die Regeln: `knoten_befehl` (und lokal `hintergrund_starten`) wird wie bash geprüft. */
function werkzeugFuer(call, lokal = false) {
  return call?.name === 'knoten_befehl' || (lokal && call?.name === 'hintergrund_starten') ? 'bash' : String(call?.name ?? '');
}

function regelnLaden(env) {
  const datei = env.FYOS_WACHE_REGELN;
  if (!datei) return { regeln: regelnPruefen(STANDARD_REGELN), fehler: null };
  try {
    return { regeln: regelnPruefen(JSON.parse(readFileSync(datei, 'utf8'))), fehler: null };
  } catch (f) {
    return { regeln: regelnPruefen(STANDARD_REGELN), fehler: `Regeldatei ${datei} nicht ladbar (${f?.message ?? f}); eingebaute Regeln gelten` };
  }
}

/** Schreibbare Präfixe: die alten, dazu die Arbeitsbereiche, `FYOS_WACHE_SCHREIBBAR` (durch : getrennt) und das Temp-Verzeichnis. */
function schreibbarErgaenzen(regeln, cfg, env) {
  const extra = [];
  for (const b of Object.values(cfg?.arbeitsbereiche ?? {})) if (b?.pfad) extra.push(b.pfad);
  for (const p of String(env.FYOS_WACHE_SCHREIBBAR ?? '').split(':')) if (p.startsWith('/')) extra.push(p);
  extra.push(tmpdir());
  return { ...regeln, schreibbar: [...new Set([...regeln.schreibbar, ...extra.map((p) => resolve(p))])] };
}

export function wacheHooks({ cfg, env = process.env, regeln: vorgegeben, cwdFuer, harness = null } = {}) {
  let geladen;
  if (vorgegeben) geladen = { regeln: vorgegeben, fehler: null };
  else {
    geladen = regelnLaden(env);
    geladen.regeln = schreibbarErgaenzen(geladen.regeln, cfg, env);
  }

  const cwdVon = async (call, api) => {
    const a = call?.arguments ?? {};
    if (typeof a.cwd === 'string' && a.cwd) return a.cwd;
    const vomGespraech = await Promise.resolve(cwdFuer?.(api?.conversationId)).catch(() => null);
    return vomGespraech ?? cfg?.arbeitsbereiche?.standard?.pfad ?? process.cwd();
  };

  const lokal = cfg?.pi_durable?.lokal === true;

  const pruefen = async (call, api) => {
    const cwd = await cwdVon(call, api);
    // Der Arbeitsordner der Sitzung (gewählter Ordner, sonst der Arbeitsbereich) ist schreibbar. Ohne das trug jedes write/edit
    // in einem gewählten Ordner den Hinweis „außerhalb des Arbeitsbereichs“ (Mangel F2, 11.11.2026). Der Ordner kommt aus dem
    // Gespräch (cwdFuer), bewusst nicht aus den Argumenten des Aufrufs: die könnte das Modell selbst setzen.
    const sitzung = await Promise.resolve(cwdFuer?.(api?.conversationId)).catch(() => null);
    const regeln = sitzung ? { ...geladen.regeln, schreibbar: [...geladen.regeln.schreibbar, resolve(sitzung)] } : geladen.regeln;
    return treffer(regeln, werkzeugFuer(call, lokal), eingabeFuer(call, lokal), cwd);
  };

  const wache = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      // Was der Mensch gefragt wird und worauf er wartet, entscheidet sich außerhalb des Fangs unten: eine Ablehnung ist
      // kein Fehler der Prüfung.
      let sperre = null;
      try {
        const alle = await pruefen(call, api);
        sperre = alle.find((u) => istSperre(u, werkzeugFuer(call, lokal))) ?? null;
      } catch {
        /* Ein Fehler in der Prüfung sperrt nicht: nur Zerstörendes ist hart, und das ist hier nicht erkannt. */
        return undefined;
      }
      if (!sperre) return undefined;
      // Ginnys Runner behält seinen Kopf; der lokale Einstieg (öffentlich) nennt keinen Namen.
      const kopf = lokal ? tx('WACHE', 'GUARD') : 'PERSONA-WACHE';
      // Ein Shell-Befehl geht nach erteilter Freigabe durch; der Text sagt dem Agenten den Weg.
      if (werkzeugFuer(call, lokal) === 'bash') {
        const befehl = eingabeFuer(call, lokal).command;
        if (await befehlFreigegeben(api, befehl)) return undefined;
        // Lokaler Einstieg: der Runner fragt den Menschen selbst und der Aufruf wartet; im Modus „umgehen“ fragt nichts,
        // und eine Zustimmung kann für die Sitzung gelten (src/modus.js). Ginnys Runner sperrt wie bisher mit Hinweis.
        if (lokal) {
          const entschieden = await wacheLokal({ harness, api, context, grund: grundFuer(sperre, true), befehl, regel: `regel:${sperre.regel}` });
          if (entschieden !== WACHE_OHNE_LAUF) return entschieden;
        }
        return { block: `${kopf}: ${grundFuer(sperre, lokal)}. ${freigabeHinweis(befehl)}` };
      }
      // Lokaler Einstieg: auch ein gesperrter Schreibzugriff (Datei mit Zugangsdaten) ist keine Sackgasse; der Mensch entscheidet.
      if (lokal) {
        const entschieden = await wacheLokal({
          harness,
          api,
          context,
          grund: grundFuer(sperre, true),
          aktion: dateiAktion(call),
          werkzeug: String(call?.name ?? ''),
          regel: `regel:${sperre.regel}`,
        });
        if (entschieden !== WACHE_OHNE_LAUF) return entschieden;
      }
      return { block: `${kopf}: ${begruendung(sperre, { lokal })}` };
    },
    afterTool: async (call, result, api) => {
      let hinweise = [];
      try {
        const alle = await pruefen(call, api);
        hinweise = alle.filter((u) => !istSperre(u, werkzeugFuer(call, lokal))).map((u) => ({ severity: 'warn', code: `wache:${u.regel}`, message: hinweisText(u, { lokal }) }));
      } catch {
        /* ohne Prüfung kein Hinweis */
      }
      if (geladen.fehler) hinweise.push({ severity: 'warn', code: 'wache:regeln', message: `Wache: ${geladen.fehler}` });
      if (!hinweise.length) return undefined;
      return { ...result, diagnostics: [...(result.diagnostics ?? []), ...hinweise] };
    },
  });
  return [wache];
}
