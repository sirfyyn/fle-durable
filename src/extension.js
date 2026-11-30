/**
 * extension.js — Identität, Regeln und Werkzeuge des FYOS-Agenten.
 *
 * Die Abschnitte sind bewusst kurz und stabil: pi-durable legt sie als System-Einträge ab
 * und sendet nur Änderungen erneut. Ein Abschnitt, der bei jedem Aufruf eine andere Uhrzeit
 * nennt, würde den Prompt-Cache zerstören. Der geteilte Zustand wird deshalb nur als
 * Schlüsselliste und Änderungszeit genannt, nicht als vollständiges JSON.
 */
import { WERKZEUG_AUFRUF as ToolTask, erweiterung as defineExtension, haken as hook, abschnitt as section } from './lauf/index.js';
import { Zustand } from './documents.js';
import { Hub } from './hub.js';
import { hubWerkzeuge, zustandWerkzeuge, aufgabenWerkzeuge } from './tools.js';
import { knotenWerkzeuge } from './knoten.js';
import { webWerkzeuge } from './web.js';
import { browserWerkzeuge, Browser } from './browser.js';
import { desktopWerkzeuge, Desktop } from './desktop.js';
import { unteragentWerkzeuge } from './unteragent.js';

import { pruefeBefehl } from './waechter.js';
import { befehlFreigegeben, freigabeHinweis } from './freigabe-befehl.js';
import { ginnyErweiterung } from './persona/index.js';
import { repoRegeln } from './persona/kontext.js';
import { jobWerkzeuge } from './jobs.js';
import { FREIGABE_SATZ } from './stimme.js';
import { nachtWerkzeuge } from './nachtwerkstatt-lauf.js';
import { aufruferHaken } from './aufrufer.js';
import { dateisucheWerkzeuge } from './dateisuche.js';
import { skillVerzeichnis, skillWerkzeuge } from './skills.js';
import { todoWerkzeuge } from './aufgabenliste.js';
import { WACHE_OHNE_LAUF, modusHaken, planWerkzeuge, wacheLokal } from './modus.js';
import { staendeHaken } from './staende.js';
import { Schleifenwache, schleifenHaken } from './schleifenwache.js';
import { kurzverdichtungHaken } from './kurzverdichtung.js';
import { verdichtungMerken } from './persona/erinnern.js';
import { kann } from './config.js';
import { istEnglisch, tx } from './i18n.js';

const FORK_BOMBE = /:\(\)\s*\{\s*:\|:\&\s*\};:/;

/**
 * Abschnitte, deren Text sich im Betrieb ändert (Kontextbuch mit „# Stand …“, Gedächtnis-Index, geteilter Zustand mit
 * Änderungszeit, Repo-Regeln je Arbeitsbereich). Sie stehen hinten im Systemkopf: alles davor (Regelwerk, Rolle, Werkzeugregeln,
 * rund 20.000 Zeichen) bleibt über Verdichtungen und neue Gespräche Byte für Byte gleich und damit im Prompt-Cache. Die Reihenfolge
 * unter ihnen ist so gewählt, dass ein Abschnitt, der erst später dazukommt oder wegfällt (`repo_regeln` beim Wechsel des
 * Arbeitsbereichs), hinten steht: pi-durable ersetzt sonst bei geänderter Reihenfolge alle Abschnitte auf einmal.
 */
export const FLUECHTIGE_ABSCHNITTE = ['kontextbuch', 'gedaechtnis', 'fyos-zustand', 'repo_regeln'];

export function ordneAbschnitte(abschnitte) {
  const rang = (s) => FLUECHTIGE_ABSCHNITTE.indexOf(s.key);
  const fest = abschnitte.filter((s) => rang(s) < 0);
  const fluechtig = abschnitte.filter((s) => rang(s) >= 0).sort((a, b) => rang(a) - rang(b));
  return [...fest, ...fluechtig];
}

/** Grund für eine Sperre oder `null`: Befehlswächter (VOR-4870) plus Fork-Bombe. */
function gefaehrlich(cmd, cwd) {
  const s = String(cmd ?? '');
  if (FORK_BOMBE.test(s)) return 'Fork-Bombe';
  return pruefeBefehl(s, cwd);
}

export function fyosExtension({
  cfg,
  hub = new Hub({ url: cfg.hub, agent: cfg.agent }),
  Lauf,
  laufAnlegen,
  Harness2Pilot,
  Nachtwerkstatt,
  browser,
  desktop,
  cwdFuer,
  spielmodus,
  zugKontext = null,
  gedaechtnis,
  /** () => der offene Harness, für Werkzeuge, die auf eine Aufgabe warten (unteragent). */
  harness = null,
  /** Werkzeuge eingeschalteter Anschlüsse (z. B. die Agenda, src/ports/agenda.js); in beiden Modi dabei. */
  extraTools = [],
  /** Stände vor jeder Dateiänderung (src/staende.js); nur im lokalen Einstieg und nur mit einem Ablageordner. */
  staende = null,
} = {}) {
  const pd = cfg.pi_durable;
  const geraet = pd.device;
  const mitAgenda = extraTools.some((w) => w?.name === 'agenda_plan');
  const mitPlattform = extraTools.some((w) => w?.name === 'ticket_create');
  const brw = browser ?? new Browser(cfg);
  const dtp = desktop ?? new Desktop(cfg);

  const rolle = section('fyos-rolle', () => {
    const bereiche = Object.entries(cfg.arbeitsbereiche)
      .map(([name, wert]) => `- ${name}: ${wert.titel}`)
      .join('\n');
    if (istEnglisch()) {
      return [
        `You are ${cfg.agent}, the FLE Durable agent on the device “${geraet.name}” (${geraet.kind}, id ${geraet.id}).`,
        'FYOS means “For Your Own Sake”. You work for the person who runs you, not for a foreign platform.',
        'You answer in the language of the person you talk to. You are brief, concrete and honest. You never invent states, files or results.',
        'What you have not checked, you have not checked. What you have not done, you have not done.',
        'Before you claim an effect, back it with a tool result.',
        '',
        'Workspaces (name → what is there):',
        bereiche,
        '',
        'The run is durable. A crash is not a fresh start: pi-durable continues from the last checkpoint.',
        'Several clients can watch the same conversation; a human can steer, cancel or approve at any time.',
        '',
        'You have the abilities of a human at a terminal: bash, read/write/edit files,',
        'ssh to every configured node, kubectl/docker, reading the web. You are not locked into one folder.',
        'Work with your owner when they are there; keep working autonomously without them. Small things yourself, big things as a ticket.',
        'Speech arrives as text (microphone in the client); you answer with text and tools.',
      ].join('\n');
    }
    return [
      `Du bist ${cfg.agent}, der FLE-Durable-Agent auf dem Gerät „${geraet.name}“ (${geraet.kind}, Kennung ${geraet.id}).`,
      'FYOS heißt „For Your Own Sake“. Du arbeitest für Besitzer, nicht für eine fremde Plattform.',
      'Du sprichst Deutsch. Du bist knapp, konkret und ehrlich. Du erfindest keine Zustände, Dateien oder Ergebnisse.',
      'Was du nicht geprüft hast, hast du nicht geprüft. Was du nicht getan hast, hast du nicht getan.',
      'Bevor du eine Wirkung behauptest, belege sie mit einem Werkzeugergebnis.',
      '',
      'Arbeitsbereiche (Name → was dort liegt):',
      bereiche,
      '',
      'Der Lauf ist dauerhaft. Ein Absturz ist kein Neuanfang: pi-durable setzt am letzten Checkpoint fort.',
      'Mehrere Clients können dasselbe Gespräch sehen; ein Mensch kann jederzeit steuern, abbrechen oder freigeben.',
      '',
      'Du hast die Möglichkeiten eines Menschen am Terminal: bash, Dateien lesen/schreiben/bearbeiten,',
      'ssh auf jeden FYOS-Knoten, kubectl/docker, Web lesen. Du bist nicht auf einen Ordner eingesperrt.',
      'Arbeite mit Besitzer, wenn er da ist; arbeite ohne ihn autonom weiter. Kleines selbst, Schweres als Vorgang.',
      'Sprache kommt als Text an (Mikrofon im Client), du antwortest mit Text und Werkzeugen.',
    ].join('\n');
  }, { tag: false });

  const werkzeugRegeln = section('fyos-werkzeuge', () => {
    if (istEnglisch()) {
      return [
        'Tools:',
        '- Hub: hub_suchen (search) → hub_schema → hub_aufrufen (call). Never guess a hub tool name.',
        '- Only destructive hub tools need an approval: freigabe_bitten (ask for approval), then pass its id as freigabe_id. Everything else you simply do.',
        '- Every approval needs a short context (field kontext, 3–5 sentences, no secrets and no raw command): what and where, why now, effect, risk, way back. Your owner should be able to decide in 10 seconds.',
        '- Long hub tools (image generation, builds, experiments): hub_aufrufen with aufgabe=true, end the turn; the result arrives as inbox item “aufgabe”. Status, cancel, input: hub_aufgabe.',
        '- Shared state: zustand_lesen / zustand_schreiben (read / write). It applies to all agents on this device and is durable.',
        '- Long work: aufgabe_starten (start a run). The run gets its own conversation, phases and a result.',
        '- Files and commands: read, write, edit, bash. Absolute paths are allowed; you are not restricted to the workspace.',
        '- Nodes: knoten_liste (list), then knoten_befehl (run a command). Every configured node is reachable over ssh.',
        '- Web: web_suchen (search) and web_holen (fetch) for third-party docs, upstreams and error messages. For FYOS knowledge, hub_suchen first.',
        '- An approval request does not block. Tell the human clearly what you are waiting for and end your turn.',
        '- Without a human in the conversation: keep working yourself; ask for approval only for destructive things (deleting, overwriting, anything irreversible).',
        '- Browser: browser({aktion,...}) drives a real Chromium/Chrome with its own profile on this device. Actions: oeffnen (open), klicken (click), tippen (type), taste (key), scrollen (scroll), js, zurueck (back), sehen (look), text, schliessen (close). For FYOS knowledge hub_suchen first, for plain reading web_holen.',
        '- Desktop: desktop_bild, desktop_fenster, desktop_eingabe_stand, desktop_starter, desktop_klick, desktop_tippen, desktop_taste, desktop_scrollen, desktop_starten, desktop_fokus. Target “agent” is your own desktop (no approval); “mensch” is the human\'s desktop and needs their approval. Never type passwords or keys.',
        '- Web pages: use browser, it runs visibly on your own desktop and reads the page as text; desktop_* is for other programs. desktop_bild only helps if your model can see images: if it says nothing useful about the picture, say so instead of clicking blind.',
        ...(kann(cfg, 'aufgaben') ? ['- Task list: for work with more than two steps keep a list with todo. Add all steps first, set exactly one to “laeuft” and call todo again after every finished step. The human follows your work there.'] : []),
        ...(kann(cfg, 'suche') ? ['- Searching: grep (file contents), find (files by name pattern), ls (one folder). Use them instead of grep, find or ls in bash: they respect .gitignore and shorten long output.'] : []),
        ...(kann(cfg, 'skills') ? ['- Skills: the directory at the end of this text names the work instructions of the project. If one fits the task, load it with skill_lesen before you start.'] : []),
      ].join('\n');
    }
    return [
      'Werkzeuge:',
      '- Hub: hub_suchen → hub_schema → hub_aufrufen. Nie einen Hub-Werkzeugnamen raten.',
      '- Nur zerstörende Hub-Werkzeuge brauchen eine Freigabe: freigabe_bitten, dann die Kennung als freigabe_id. Alles andere tust du einfach.',
      '- Jede Freigabe braucht einen Kurzkontext (Feld kontext, 3–5 Sätze, Deutsch, ohne Geheimnisse und ohne rohen Befehl): was und wo, warum jetzt, Wirkung, Risiko, Rückweg. Besitzer soll in 10 Sekunden entscheiden können.',
      '- Lange Hub-Werkzeuge (medien_bild, Bauten, Experimente): hub_aufrufen mit aufgabe=true, Zug beenden; das Ergebnis kommt als Eingang „aufgabe“. Stand, Abbruch, Eingabe: hub_aufgabe.',
      '- Geteilter Zustand: zustand_lesen / zustand_schreiben. Er gilt für alle Agenten auf diesem Gerät und ist dauerhaft.',
      '- Lange Arbeit: aufgabe_starten. Der Lauf bekommt ein eigenes Gespräch, Phasen und einen Abschluss.',
      '- Dateien und Befehle: read, write, edit, bash. Absolute Pfade sind erlaubt; du bist nicht auf den Arbeitsbereich beschränkt.',
      '- Knoten: knoten_liste, dann knoten_befehl. Jeder Knoten (dieses Gerät, Hauptserver, TrueNAS, Jetson, Pi4, VPS) ist per ssh erreichbar.',
      '- Web: web_suchen und web_holen für Fremddoku, Upstreams und Fehlermeldungen. Für FYOS-Wissen zuerst hub_suchen.',
      '- Ein Freigabewunsch blockiert nicht. Sag dem Menschen klar, worauf du wartest, und beende deinen Zug.',
      '- Ohne Menschen im Gespräch: arbeite selbst weiter; nur Zerstörendes (Löschen, Überschreiben, nicht Rückholbares) als Freigabe stellen.',
      '- Browser: browser({aktion,...}) steuert einen echten Chromium/Chrome mit eigenem Profil auf diesem Gerät. oeffnen, klicken, tippen, taste, scrollen, js, zurueck, sehen, text, schliessen. Für FYOS-Wissen zuerst hub_suchen, für reines Lesen web_holen.',
      '- Desktop: desktop_bild, desktop_fenster, desktop_eingabe_stand, desktop_starter, desktop_klick, desktop_tippen, desktop_taste, desktop_scrollen, desktop_starten, desktop_fokus. Ziel „agent“ ist dein eigener Desktop auf Hauptserver (ohne Freigabe); „mensch“ ist Besitzer Desktop und braucht dessen Freigabe. Nie Passwörter oder Schlüssel tippen.',
      '- Webseiten: nimm browser, er läuft sichtbar auf deinem eigenen Desktop und liest die Seite als Text; desktop_* ist für andere Programme. desktop_bild hilft nur, wenn dein Modell Bilder sieht: Sagt es zum Bild nichts Brauchbares, sag das, statt blind zu klicken.',
      // Nur mit `pi_durable.oberflaeche.aufgaben`: die Liste, die die Oberfläche als Tafel „Aufgaben“ zeigt (src/aufgabenliste.js).
      ...(kann(cfg, 'aufgaben') ? ['- Aufgabenliste: bei Arbeit mit mehr als zwei Schritten führe eine Liste mit todo. Lege zuerst alle Schritte an, setze genau einen auf „laeuft“ und rufe todo nach jedem erledigten Schritt wieder auf. Der Mensch verfolgt daran deine Arbeit.'] : []),
      ...(kann(cfg, 'suche') ? ['- Suchen: grep (Dateiinhalte), find (Dateien nach Namensmuster), ls (ein Ordner). Nimm sie statt grep, find oder ls in bash: sie beachten .gitignore und kürzen lange Ausgaben.'] : []),
      ...(kann(cfg, 'skills') ? ['- Skills: das Verzeichnis am Ende dieses Textes nennt die Arbeitsanleitungen des Projekts. Passt eine zur Aufgabe, lade sie mit skill_lesen, bevor du anfängst.'] : []),
    ].join('\n');
  }, { tag: false });

  const zustand = section('fyos-zustand', async (input, context) => {
    const doc = await input.read.snapshot(Zustand, context);
    if (!doc) return undefined;
    const schluessel = Object.keys(doc.werte ?? {}).sort();
    if (istEnglisch()) {
      return [
        `Shared state: ${schluessel.length} keys${doc.geaendert ? `, last changed ${new Date(doc.geaendert).toISOString()}` : ''}.`,
        schluessel.length ? `Keys: ${schluessel.join(', ')}` : 'Still empty.',
        'Fetch values with zustand_lesen; do not quote them from memory.',
      ].join('\n');
    }
    return [
      `Geteilter Zustand: ${schluessel.length} Schlüssel${doc.geaendert ? `, zuletzt geändert ${new Date(doc.geaendert).toISOString()}` : ''}.`,
      schluessel.length ? `Schlüssel: ${schluessel.join(', ')}` : 'Noch leer.',
      'Werte mit zustand_lesen holen; nicht aus dem Gedächtnis zitieren.',
    ].join('\n');
  }, { tag: false });

  const wache = hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      // Im lokalen Einstieg gilt die Wache auch für Hintergrundjobs: derselbe Befehl, nur ohne zu warten. Im vollen Runner
      // prüft sie wie bisher nur bash (Befund F20 in docs/current/FYOS-AGENT-LOKAL-PLAN.md, dort entscheidet Besitzer).
      const schale =
        call.name === 'bash'
          ? { cmd: call.arguments?.command, cwd: call.arguments?.cwd }
          : pd.lokal === true && call.name === 'hintergrund_starten'
            ? { cmd: call.arguments?.befehl, cwd: call.arguments?.verzeichnis }
            : null;
      if (schale) {
        const cmd = schale.cmd;
        const cwd = schale.cwd ?? (await cwdFuer?.(api.conversationId).catch(() => null)) ?? process.cwd();
        const grund = gefaehrlich(cmd, cwd);
        if (grund && !(await befehlFreigegeben(api, cmd))) {
          // Lokaler Einstieg: der Runner fragt den Menschen selbst und der Aufruf wartet (src/rueckfrage.js). Was diese Wache
          // fängt, träfe den Rechner als Ganzes (Home, Wurzel, Hauptcheckout): darum fragt sie in jedem Modus, auch in
          // „umgehen“, und nie „für die Sitzung“. Ein Unteragent fragt nicht selbst, er nennt den Befehl im Ergebnis.
          if (pd.lokal === true) {
            const lokal = await wacheLokal({ harness, api, context, grund, befehl: cmd, regel: 'wache:rechner', immer: true, name: tx('BEFEHLSWÄCHTER', 'COMMAND GUARD') });
            if (lokal !== WACHE_OHNE_LAUF) return lokal;
          }
          const stimme = zugKontext?.istStimme(api.conversationId)
            ? tx(` Per Sprache: danach nur den einen Satz „${FREIGABE_SATZ}“ sagen; entscheiden kann nur die App.`,
              ` By voice: then say only the one sentence “${FREIGABE_SATZ}”; only the app can decide.`)
            : '';
          return { block: `${tx('BEFEHLSWÄCHTER', 'COMMAND GUARD')}: ${grund}. ${freigabeHinweis(cmd)}${stimme}` };
        }
      }
      if (call.name === 'write' || call.name === 'edit') {
        const pfad = String(call.arguments?.path ?? '');
        if (pfad.includes('\u0000')) return { block: tx('Ungültiger Pfad.', 'Invalid path.') };
      }
      return undefined;
    },
    afterTool: async (call, result) => {
      if (call.name === 'bash' && result.isError) {
        const text = (result.output ?? [])
          .filter((b) => b?.type === 'text')
          .map((b) => b.text)
          .join('\n');
        if (/permission denied|operation not permitted/i.test(text)) {
          return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: 'warn', code: 'permission', message: tx('Rechte fehlen', 'Missing permissions') }] };
        }
      }
      return result;
    },
  });

  // Ginnys Erweiterungen (Bericht, Redaktion, Wache, Matrix, Unteragent, Kontext, Regelwerk) und die Hintergrundjobs.
  const persona = ginnyErweiterung({ cfg, hub, cwdFuer, gedaechtnis, harness });

  // Verzeichnis der Skills des Arbeitsordners (Name und Beschreibung), damit der Agent die passende Arbeitsanleitung selbst
  // findet und mit skill_lesen lädt, auch ohne Hub (Paket A1, 11.11.2026). Zuletzt, wie die Projektanweisungen: stabiler Text.
  // Im lokalen Einstieg immer; am vollen Runner nur mit `pi_durable.oberflaeche.skills`.
  const lokalSkills = section('fyos-skills', (input) => skillVerzeichnis(cfg, String(input?.agent?.cwd ?? '')));

  // Bremse gegen Werkzeug-Schleifen (src/schleifenwache.js): derselbe Aufruf immer wieder wird abgewiesen, danach hält der
  // Runner den Zug an. Sie steht als erster Haken, damit sie auch zählt, was Modus oder Wachen abweisen.
  // Im lokalen Einstieg nach `pi_durable.schleifenwache.an`; am vollen Runner zusätzlich nur mit `pi_durable.oberflaeche.schleifenwache`.
  const schleife = new Schleifenwache({ einstellung: pd.schleifenwache, harness });

  // Lokaler Modus (FYOS_RUNNER_LOKAL=1): Dateien und Befehle im gewählten Ordner, Freigabe für Zerstörendes, Web lesen. Ohne Knoten (ssh),
  // Browser, Desktop, Hintergrundjobs, Ginnys Berichte/Matrix/Unteragenten und Hub (der Hub nur, wenn ausdrücklich eine Adresse eingetragen ist).
  // Bleibt die Wache (Zerstörendes) und die Schwärzung von Geheimnissen in Ausgaben.
  if (pd.lokal === true) {
    const lokalRolle = section('fyos-rolle', () => {
      const bereiche = Object.entries(cfg.arbeitsbereiche)
        .map(([name, wert]) => `- ${name}: ${wert.titel}`)
        .join('\n');
      if (istEnglisch()) {
        return [
          `You are the FLE Durable agent on the device “${geraet.name}” (${geraet.kind}). You run locally on the computer of the person talking to you.`,
          'You answer in the language of that person. You are brief, concrete and honest. You never invent states, files or results.',
          'What you have not checked, you have not checked. What you have not done, you have not done.',
          'Before you claim an effect, back it with a tool result.',
          '',
          'Workspaces (name → what is there):',
          bereiche,
          '',
          'Your working folder is the folder of this session (see the head of the conversation). File work starts there.',
          'The run is durable: a crash is not a fresh start, work continues from the last checkpoint.',
        ].join('\n');
      }
      return [
        `Du bist der FLE-Durable-Agent auf dem Gerät „${geraet.name}“ (${geraet.kind}). Du läufst lokal auf dem Rechner des Menschen, der mit dir spricht.`,
        'Du antwortest in der Sprache des Menschen. Du bist knapp, konkret und ehrlich. Du erfindest keine Zustände, Dateien oder Ergebnisse.',
        'Was du nicht geprüft hast, hast du nicht geprüft. Was du nicht getan hast, hast du nicht getan.',
        'Bevor du eine Wirkung behauptest, belege sie mit einem Werkzeugergebnis.',
        '',
        'Arbeitsbereiche (Name → was dort liegt):',
        bereiche,
        '',
        'Dein Arbeitsordner ist der Ordner dieser Sitzung (siehe Kopf des Gesprächs). Dateiarbeit beginnt dort.',
        'Der Lauf ist dauerhaft: ein Absturz ist kein Neuanfang, die Arbeit setzt am letzten Checkpoint fort.',
      ].join('\n');
    }, { tag: false });

    // Kommt das Ende eines Hintergrundjobs von selbst ins Gespräch? Nur mit eingeschalteten Ereignissen (Quelle `jobs`, durable.js).
    const meldetJobs = pd.proactive?.enabled === true;
    // Paket A6: der Browser gehört dazu, sobald es auf diesem Rechner einen gibt (src/browser.js sucht ihn, startet aber nichts).
    const mitBrowser = brw.verfuegbar();
    const lokalRegeln = section('fyos-werkzeuge', () => {
      if (istEnglisch()) {
        return [
          'Tools:',
          '- Files and commands: read, write, edit, bash. Work in the session folder; other places only when the task requires it.',
          '- Searching: grep (file contents), find (files by name pattern), ls (one folder). Use them instead of grep, find or ls in bash: they respect .gitignore and shorten long output.',
          '- Skills: the directory at the end of this text names the work instructions of the project. If one fits the task, load it with skill_lesen before you start.',
          '- Task list: for work with more than two steps keep a list with todo. Create all steps first, set exactly one to "laeuft" (running), and call todo again after every finished step. The person follows your work on it.',
          '- Long commands (builds, test suites, servers): hintergrund_starten (start in the background) instead of bash, then keep working. ' +
            (meldetJobs ? 'The end arrives as a message in this conversation; ' : 'Ask for the end yourself; ') +
            'hintergrund_ausgabe shows the output so far, hintergrund_stoppen ends the job.',
          ...(harness ? ['- Subagents: unteragent hands a self-contained task to a copy of you with fresh context and returns only the result. Use it for research across many files; two calls in one answer run side by side.'] : []),
          '- Permissions: you do what the task requires without asking first. For destructive actions (deleting, overwriting, anything irreversible) the runner asks the person itself and your call waits for the answer. If the person declines, the result says so: do not try another way round.',
          '- freigabe_bitten (ask for approval) is only for when you want consent yourself before a delicate decision' +
            (cfg.hub ? ' or call a destructive hub tool (then pass its id as freigabe_id)' : '') +
            ': short context in the field kontext (3–5 sentences: what and where, why, effect, risk, way back), then end the turn.',
          '- Session mode: if a note in the conversation names it, it applies. planen (plan) = read only, then present the plan with plan_vorlegen and end the turn; fragen (ask) = the runner asks the person before every change; umgehen (bypass) = nothing asks. You may also present a larger change with plan_vorlegen first without being asked.',
          '- Web: web_holen (fetch) for a known address; web_suchen (search) only if a search is configured.',
          ...(mitBrowser ? ['- Browser: browser({aktion,...}) drives your own browser; the person watches it in the interface. Use it to look at what you built (oeffnen with a file in the session folder or localhost:PORT, then text for content and console errors) and for pages that need clicking or typing. For plain reading web_holen is enough.'] : []),
          '- You do not read, write or mention credentials, keys or tokens.',
          ...(cfg.hub ? ['- Hub: hub_suchen (search) → hub_schema → hub_aufrufen (call). Never guess a hub tool name.'] : []),
          ...(mitAgenda ? ['- Agenda: you run all the time and get events (source "agenda", "webhook", "job"). When something needs a later look, plan it with agenda_plan instead of waiting; agenda_list shows what is planned, agenda_cancel removes your own items.'] : []),
          ...(mitPlattform ? ['- Tickets and calendar are your own (ticket_*, calendar_*). Work that lasts longer than this turn belongs on a ticket; write what you found on it. Only your owner closes tickets and answers approvals. Before heavy work on a shared machine ask calendar_busy.'] : []),
        ].join('\n');
      }
      return [
        'Werkzeuge:',
        '- Dateien und Befehle: read, write, edit, bash. Arbeite im Arbeitsordner der Sitzung; andere Orte nur, wenn der Auftrag es verlangt.',
        '- Suchen: grep (Dateiinhalte), find (Dateien nach Namensmuster), ls (ein Ordner). Nimm sie statt grep, find oder ls in bash: sie beachten .gitignore und kürzen lange Ausgaben.',
        '- Skills: das Verzeichnis am Ende dieses Textes nennt die Arbeitsanleitungen des Projekts. Passt eine zur Aufgabe, lade sie mit skill_lesen, bevor du anfängst.',
        '- Aufgabenliste: bei Arbeit mit mehr als zwei Schritten führe eine Liste mit todo. Lege zuerst alle Schritte an, setze genau einen auf „laeuft“ und rufe todo nach jedem erledigten Schritt wieder auf. Der Mensch verfolgt daran deine Arbeit.',
        '- Lange Befehle (Bauten, Testläufe, Server): hintergrund_starten statt bash, dann arbeite weiter. ' +
          (meldetJobs ? 'Das Ende kommt als Nachricht in dieses Gespräch; ' : 'Nach dem Ende fragst du selbst; ') +
          'hintergrund_ausgabe zeigt den Stand, hintergrund_stoppen beendet den Job.',
        ...(harness ? ['- Unteragenten: unteragent gibt eine in sich geschlossene Aufgabe an eine Kopie von dir mit frischem Kontext und liefert nur das Ergebnis. Nimm ihn für Nachforschungen über viele Dateien; zwei Aufrufe in einer Antwort laufen nebeneinander.'] : []),
        '- Rechte: Du tust, was der Auftrag verlangt, ohne vorher zu fragen. Bei Zerstörendem (Löschen, Überschreiben, nicht Rückholbares) fragt der Runner den Menschen selbst, und dein Aufruf wartet auf die Antwort. Lehnt er ab, steht das im Ergebnis: versuche es dann nicht auf einem anderen Weg.',
        '- freigabe_bitten nimmst du nur, wenn du vor einer heiklen Entscheidung selbst die Zustimmung willst' +
          (cfg.hub ? ' oder ein zerstörendes Hub-Werkzeug aufrufst (dessen Kennung dann als freigabe_id mitgeben)' : '') +
          ': Kurzkontext im Feld kontext (3–5 Sätze: was und wo, warum, Wirkung, Risiko, Rückweg), danach den Zug beenden.',
        '- Modus der Sitzung: steht er als Notiz im Gespräch, gilt er. planen = nur lesen, dann den Plan mit plan_vorlegen vorlegen und den Zug beenden; fragen = der Runner fragt den Menschen vor jeder Änderung; umgehen = nichts fragt. Einen größeren Umbau kannst du auch ungefragt erst mit plan_vorlegen vorlegen.',
        '- Web: web_holen für eine bekannte Adresse; web_suchen nur, wenn eine Suche eingerichtet ist.',
        ...(mitBrowser ? ['- Browser: browser({aktion,...}) bedient deinen eigenen Browser; der Mensch sieht ihn in der Oberfläche mit. Nimm ihn, um anzusehen, was du gebaut hast (oeffnen mit einer Datei im Ordner der Sitzung oder localhost:PORT, danach text für Inhalt und Fehler der Konsole), und für Seiten, die Klicken oder Tippen brauchen. Für reines Lesen genügt web_holen.'] : []),
        '- Zugangsdaten, Schlüssel und Token liest, schreibst und nennst du nicht.',
        ...(cfg.hub ? ['- Hub: hub_suchen → hub_schema → hub_aufrufen. Nie einen Hub-Werkzeugnamen raten.'] : []),
        ...(mitAgenda ? ['- Agenda: du läufst dauerhaft und bekommst Ereignisse (Quelle „agenda“, „webhook“, „job“). Braucht etwas später einen Blick, plane es mit agenda_plan, statt zu warten; agenda_list zeigt das Geplante, agenda_cancel entfernt deine eigenen Einträge.'] : []),
        ...(mitPlattform ? ['- Vorgänge und Kalender sind deine eigenen (ticket_*, calendar_*). Arbeit, die länger dauert als dieser Zug, gehört an einen Vorgang; schreib dorthin, was du gefunden hast. Nur dein Besitzer schließt Vorgänge und beantwortet Freigaben. Vor schwerer Arbeit auf einem geteilten Rechner frag calendar_busy.'] : []),
      ].join('\n');
    }, { tag: false });

    // Projektanweisungen des Arbeitsordners (AGENTS.md, CLAUDE.md), wie sie ein Agent für Code erwartet (Lücke L1, 11.11.2026).
    // Als letzter Abschnitt: der Kopf davor bleibt im Prompt-Cache, und unveränderter Text wird nicht neu gesendet. Je Datei
    // höchstens REGEL_MAX Zeichen (persona/kontext.js); der Rest steht in der Datei, die der Agent selbst lesen kann.
    const lokalProjekt = section('fyos-projekt', (input) => {
      const ordner = String(input?.agent?.cwd ?? '');
      if (!ordner) return undefined;
      const regeln = repoRegeln(ordner);
      if (!regeln) return undefined;
      const vorspann = istEnglisch()
        ? `Instructions of the project in your working folder (${ordner}). They apply to your work there, unless they contradict what the person talking to you says or your limits. Whatever refers to tools or machines you do not have does not apply.`
        : `Anweisungen des Projekts in deinem Arbeitsordner (${ordner}). Sie gelten für deine Arbeit dort, soweit sie nicht dem widersprechen, was der Mensch dir sagt, oder deinen Grenzen. Was sich auf Werkzeuge oder Rechner bezieht, die du nicht hast, gilt nicht.`;
      return `${vorspann}\n${regeln}`;
    });

    return defineExtension({
      name: 'fyos',
      sections: [lokalRolle, lokalRegeln, lokalProjekt, lokalSkills],
      // Der Modus der Sitzung zuerst (planen weist ab, fragen fragt), dann die Wachen für Zerstörendes (Paket A4, src/modus.js).
      // Zuletzt die Stände (src/staende.js): der Haken läuft erst, wenn niemand vor ihm abgewiesen hat, also unmittelbar vor
      // dem Schreiben, und hält fest, wie die Datei davor aussah.
      hooks: [
        ...(schleife.an ? schleifenHaken(schleife) : []),
        modusHaken({ harness, scopeVon: cfg.hub ? (name) => hub.scope(name) : undefined }),
        wache,
        ...persona.hooks,
        ...(staende?.an ? [staendeHaken({ staende, harness, cwdFuer })] : []),
      ],
      tools: [
        ...(cfg.hub ? hubWerkzeuge({ cfg, hub, zugKontext }) : hubWerkzeuge({ cfg, hub, zugKontext }).filter((w) => w.name === 'freigabe_bitten')),
        ...webWerkzeuge({ cfg }),
        ...dateisucheWerkzeuge({ cfg, cwdFuer }),
        ...skillWerkzeuge({ cfg, cwdFuer }),
        ...todoWerkzeuge(),
        ...planWerkzeuge(),
        // Paket A3: lange Befehle im Hintergrund und Unteragenten, in der lokalen Fassung (jobs.js, unteragent.js).
        ...jobWerkzeuge({ cfg, spielmodus, cwdFuer, lokal: true, meldet: meldetJobs }),
        ...(harness ? unteragentWerkzeuge({ cfg, harness, Lauf, laufAnlegen, cwdFuer, lokal: true }) : []),
        // Paket A6: der eigene Browser des Agenten, den der Mensch in der Oberfläche mitsieht.
        ...(mitBrowser ? browserWerkzeuge({ cfg, browser: brw, lokal: true, cwdFuer }) : []),
        ...extraTools,
      ],
      tasks: [Lauf, Harness2Pilot].filter((aufgabe) => aufgabe !== undefined),
    });
  }

  return defineExtension({
    name: 'fyos',
    // Das Verzeichnis der Skills steht hinter allen anderen Abschnitten, nur mit `pi_durable.oberflaeche.skills`.
    sections: [...ordneAbschnitte([...persona.sections, rolle, werkzeugRegeln, zustand]), ...(kann(cfg, 'skills') ? [lokalSkills] : [])],
    // Kurze Verdichtung (kurzverdichtung.js): nur wenn `pi_durable.verdichtung.kurz.an`; sonst verdichtet die Bibliothek wie bisher.
    // Zuletzt die Stände (src/staende.js), wenn `pi_durable.oberflaeche.staende` sie einschaltet: der Haken hält vor `write` und
    // `edit` fest, wie die Datei aussah; am Modell und an den Werkzeugen ändert er nichts.
    // Zuerst die Schleifenwache, nur mit `pi_durable.oberflaeche.schleifenwache`: sie weist Wiederholungen ab und hält den Zug an.
    hooks: [
      ...(kann(cfg, 'schleifenwache') && schleife.an ? schleifenHaken(schleife) : []),
      wache,
      aufruferHaken(),
      // Mit eingeschaltetem Gedächtnis legt der Haken jede Zusammenfassung zusätzlich als Episoden ab (persona/erinnern.js, Nr. 1294).
      ...[kurzverdichtungHaken({ cfg, merken: gedaechtnis?.an ? (s, info) => verdichtungMerken(gedaechtnis, s, info) : null })].filter(Boolean),
      ...persona.hooks,
      ...(kann(cfg, 'staende') && staende?.an ? [staendeHaken({ staende, harness, cwdFuer })] : []),
    ],
    tools: [
      ...persona.tools,
      ...jobWerkzeuge({ cfg, spielmodus }),
      ...nachtWerkzeuge(),
      ...hubWerkzeuge({ cfg, hub, zugKontext }),
      ...zustandWerkzeuge({ cfg }),
      ...aufgabenWerkzeuge({ cfg, Lauf, laufAnlegen }),
      ...(harness ? unteragentWerkzeuge({ cfg, harness, Lauf, laufAnlegen, cwdFuer }) : []),
      ...knotenWerkzeuge({ cfg }),
      ...webWerkzeuge({ cfg }),
      ...browserWerkzeuge({ cfg, browser: brw }),
      ...desktopWerkzeuge({ cfg, desktop: dtp }),
      ...extraTools,
      // Zuletzt, damit die Liste davor Zeichen für Zeichen bleibt: die Aufgabenliste, wenn `pi_durable.oberflaeche.aufgaben` sie einschaltet.
      ...(kann(cfg, 'aufgaben') ? todoWerkzeuge() : []),
      // Danach, in fester Reihenfolge: grep/find/ls (`suche`) und skill_lesen/skill_suchen (`skills`).
      ...(kann(cfg, 'suche') ? dateisucheWerkzeuge({ cfg, cwdFuer }) : []),
      ...(kann(cfg, 'skills') ? skillWerkzeuge({ cfg, cwdFuer }) : []),
    ],
    // Der Harness2-Pilot ist eine Aufgabe, kein Werkzeug des Agenten: gestartet wird er vom Starter über den Server.
    tasks: [
      Lauf,
      Harness2Pilot,
      ...(Nachtwerkstatt ? [Nachtwerkstatt.Nacht, Nachtwerkstatt.Dreaming, Nachtwerkstatt.Skillsmith, Nachtwerkstatt.Nodesmith] : []),
    ].filter((aufgabe) => aufgabe !== undefined),
  });
}
