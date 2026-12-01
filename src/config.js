/**
 * config.js — eine Konfiguration für alle drei Geräte.
 *
 * Gelesen wird zuerst die bestehende Runner-Konfiguration (`deploy/runner/agent-runner.json`):
 * Hub, Agenten-ID, Arbeitsbereiche, Modelle und Bahnen stehen dort schon für den RPC-Runner.
 * Der eigene Abschnitt `pi_durable` ergänzt nur, was der dauerhafte Lauf zusätzlich braucht
 * (Gerät, Port, SQLite-Datei, Client). So gibt es keine zweite Wahrheit über den Hub.
 *
 * Reihenfolge: Vorgaben < Konfigurationsdatei < Umgebung. Kein Geheimnis steht im Code.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARBEIT_VORGABE, arbeitKonfig } from './arbeit-konfig.js';
import { schattenKonfig } from './schatten-konfig.js';
import { wurzelnLesen } from './ordner.js';
import { sperreLesen } from './sperre.js';
import { SPRACHE_VORGABE, spracheNormalisieren } from './i18n.js';

export const PAKET = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_RUNNER = resolve(PAKET, '..');

const VORGABEN = {
  hub: 'http://127.0.0.1:30840',
  agent: 'persona',
  arbeitsbereiche: {},
  modelle: {
    hausmodell: { tier: 'normal', ctx_max: 262144 },
    'hausmodell-max': { tier: 'normal', ctx_max: 262144 },
  },
  bahnen: {
    max: { provider: 'hausmodell', modelId: 'hausmodell-max' },
    hintergrund: { provider: 'hausmodell', modelId: 'hausmodell' },
  },
  kurs_usd_eur: null,
  eingang: { an: true, warte_s: 20, anzahl: 20, fehler_pause_s: 10 },
  // Marken, die den Knoten dem Spiel oder Besitzer' Pause überlassen (wie im RPC-Runner).
  spielmodus: ['/var/lib/spielmodus.kid', '/var/lib/spielmodus.nachhut'],
  // Tor für Hintergrundarbeit über ein Hub-Werkzeug; null = immer offen.
  // Quellen-Token der Rolle `runner` (Datei nur für den Dienstbenutzer lesbar); fehlt sie, läuft es ohne Token.
  hub_token_datei: '/etc/fyos/agent-runner.token',
  hintergrund_tor: { werkzeug: 'schleifen.darf', argumente: { schleife: 'arbeit' }, pruefen_s: 60 },
  pi_durable: {},
};

const PD_VORGABEN = {
  host: '127.0.0.1',
  // 18430 gehört auf Hauptserver Ginnys Stimme (Caddy → :18430 /hoeren, /sprechen); 18438 ist frei und nirgends belegt.
  port: 18438,
  token: '',
  device: { id: 'macbook', name: 'MacBook', kind: 'mac' },
  storage: '~/.fyos/runner/fyos.sqlite',
  clientDir: 'public',
  shellPath: '',
  env: { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' },
  // Rechner, auf die der Agent per ssh darf: nur aus der Konfiguration (`pi_durable.nodes`), im Code keine
  // (Release 0.2, 01.11.2026: die eigenen Adressen stehen in deploy/runner/agent-runner.json und live).
  nodes: [],
  model: {
    provider: 'hausmodell',
    baseUrl: 'http://127.0.0.1:18421/v1',
    apiKey: 'lokal',
    default: 'hausmodell',
    max: 'hausmodell-max',
  },
  // Modellkette (Ersatzdenker, docs/current/PERSONA-ERSATZDENKER-9B.md#umschalten). Vorgabe nur Hausmodell: ohne Eintrag
  // ändert sich nichts. `provider_kette` ist die Reihenfolge der Versuche; `provider.<name>` beschreibt einen Provider
  // (baseUrl, apiKey oder apiKeyDatei, modelId, contextWindow, maxTokens, sperrtSpielmodus, gesundheitUrl).
  // Hausmodell kommt aus `model` und braucht keine Beschreibung; hier lassen sich nur ihre Grenzen überschreiben.
  provider_kette: ['hausmodell'],
  provider_sperre_s: 60,
  provider: {},
  workspaces: null,
  proactive: { enabled: true, pollSeconds: 20, batch: 20, agent: null, conversation: null },
  // Persona arbeitet im Leerlauf ihre fälligen Vorgänge ab (src/arbeitsschleife.js); Stufe `lesen` bis Besitzer `schreiben` sagt.
  arbeitsschleife: { ...ARBEIT_VORGABE },
  egress: { enabled: true, flushMs: 600, maxBuffer: 500 },
  // Offene Freigaben außerhalb der App melden (freigabe-meldung.js). Vorgabe aus; Kanäle: matrix, ntfy.
  freigabe_meldung: { kanaele: [] },
  // Ohne Token startet der Runner nicht: er führt Befehle aus. Kein Ursprung ist vorab erlaubt
  // (nur die eigene Seite); weitere Ursprünge ausdrücklich eintragen.
  security: { token: '', tokenDatei: '~/.fyos/runner/token', allowedOrigins: [] },
  limits: { maxBodyBytes: 2 * 1024 * 1024, maxEntries: 400, maxToolOutput: 24000 },
  prompts: {},
  // Ginnys Gedächtnis (Plan S5/S7, docs/current/PERSONA-GEDAECHTNIS.md). Aus, bis Besitzer es einschaltet.
  // Wahrheit sind Dateien unter `ordner`; Qdrant (`qdrant_url`, Sammlung `collection`) ist nur der Index.
  gedaechtnis: {
    an: false,
    ordner: '/var/lib/fyos-agent/gedaechtnis',
    qdrant_url: '',
    collection: 'persona_gedaechtnis',
    embed_url: '',
    anlegen: true,
    deckel: { fakten: 1000, text_zeichen: 600, treffer: 10, prompt_zeilen: 12, prompt_zeichen: 3000, pflege: 200 },
  },
  // Besitzer' Entscheidungsbuch als fester Abschnitt im Kopf (src/persona/entscheidungsbuch.js, Nr. 1463). Aus, bis die Umgebung es
  // einschaltet (FYOS_ENTSCHEIDUNGSBUCH=1, auf Hauptserver in fyos-pi-durable.service).
  entscheidungsbuch: { an: false, erneuern_ms: 6 * 3600 * 1000 },
  // Kontextbuch mit allen Sitzungen teilen (src/persona/kontext.js → wissen.arbeitsstand_schreiben, Nr. 1466). Aus, bis die
  // Umgebung es einschaltet (FYOS_ARBEITSSTAND=1). `ort`: wo dieser Runner läuft (hauptserver, mac …).
  arbeitsstand: { teilen: false, ort: 'hauptserver' },
  browser: {
    enabled: true,
    headless: true,
    channel: 'chrome',
    executablePath: '',
    userDataDir: '~/.fyos/runner/browser',
    screenshotDir: '~/.fyos/runner/bilder',
    timeoutMs: 45000,
    viewport: { width: 1440, height: 900 },
  },
  desktop: {
    enabled: true,
    url: '',
    tokenFile: '~/.fyos/runner/fyos-oeffnen-agent.token',
    token: '',
    ziel: 'agent',
    skala: 0.6,
    timeoutMs: 30000,
  },
};

/**
 * Vorgaben des lokalen Modus (`FYOS_RUNNER_LOKAL=1`), zwischen den allgemeinen Vorgaben und der Konfigurationsdatei:
 * kein Hub (nur mit ausdrücklich eingetragener Adresse), keine Knoten (ssh), kein Browser/Desktop, kein Eingang, keine Marken.
 */
const LOKAL_VORGABEN = {
  hub: '',
  hub_token_datei: '',
  hintergrund_tor: null,
  spielmodus: [],
  agent: 'agent',
};

const LOKAL_PD_VORGABEN = {
  device: { id: 'lokal', name: 'This computer', kind: 'mac' },
  nodes: [],
  proactive: { enabled: false },
  egress: { enabled: false },
  arbeitsschleife: { an: false },
  // Der Browser ist lokal an, sobald es einen gibt (src/browser.js sucht ihn; ohne Browser fehlt das Werkzeug). Kleineres
  // Fenster und früheres Schließen als im vollen Runner: er läuft auf dem Rechner des Menschen.
  browser: { enabled: true, viewport: { width: 1280, height: 800 }, leerlauf_min: 5 },
  desktop: { enabled: false },
  gedaechtnis: { an: false },
  // Stände vor jeder Dateiänderung und Zurückspulen (src/staende.js). `tage`: so lange bleiben die Stände eines Gesprächs
  // liegen, in dem nichts mehr geändert wird; 0 räumt nie ab.
  staende: { an: true, tage: 30 },
  // Bilder und Dateien an einer Nachricht (src/anhaenge.js). `bildKante`: längste Kante des Bildes, das ans Modell geht;
  // `tage` wie bei den Ständen. Ob das Modell Bilder sieht, sagt `model.bilder` (true, false) oder die Modellliste des Servers.
  anhaenge: { an: true, tage: 30, bildKante: 1568 },
  // Eine Nachricht mit Anhängen ist größer als Text: 28 MiB statt 2 MiB je Anfrage (der Runner hört lokal nur auf 127.0.0.1).
  limits: { maxBodyBytes: 28 * 1024 * 1024 },
  // Bremse gegen Werkzeug-Schleifen (src/schleifenwache.js). `gleich`: so oft darf derselbe Aufruf hintereinander laufen,
  // wenn seine Wiederholung nie etwas ändert (Datei schreiben, Job starten …); `abfrage`: dasselbe für bash, Abfragen und
  // fremde Werkzeuge; `abbruch`: nach so vielen Abweisungen hält der Runner den Zug an; `erholung`: so viele ausgeführte
  // Aufrufe ohne Abweisung, und die Abweisungen zählen wieder von vorn.
  schleifenwache: { an: true, gleich: 3, abfrage: 20, abbruch: 3, erholung: 20 },
};

/**
 * Was der Runner für die Oberfläche anbietet, je Fähigkeit schaltbar: `pi_durable.oberflaeche.<name>` (true oder false). Ohne
 * Angabe gilt, was vorher galt: an im lokalen Einstieg, aus im vollen Runner. So lässt sich am vollen Runner jede Fähigkeit
 * einzeln einschalten und wieder ausschalten, ohne dass er sonst zum lokalen wird (Besitzer 12.11.2026: die Teile sollen an
 * seinem Runner direkt funktionieren).
 *
 * Namen, die nichts am Modell ändern (nur Wege und Haken für die Oberfläche):
 *   dateien   Punkt-Dateien in `/api/ordner`, Suche `GET /api/gespraech/<id>/dateien`
 *   bilder    `GET /api/datei` mit `bild=1` und dem Ordner der Anhänge
 *   staende   Stände vor `write`/`edit`, `GET …/staende`, `GET …/staende/diff`, `POST …/zurueck`
 *   browser   `GET /api/browser`, `/api/browser/bild`, `POST /api/browser/aktion`
 * Namen, die dem Agenten etwas dazugeben (Werkzeugliste und Systemtext ändern sich, jeweils am Ende angehängt):
 *   aufgaben  Werkzeug `todo` und eine Zeile in den Werkzeugregeln; die Oberfläche zeigt die Liste als Tafel „Aufgaben“
 *   suche     Werkzeuge `grep`, `find`, `ls` (src/dateisuche.js) und eine Zeile in den Werkzeugregeln
 *   skills    Werkzeuge `skill_suchen`, `skill_lesen`, eine Zeile in den Werkzeugregeln und das Verzeichnis der Skills des
 *             Arbeitsordners als letzter Abschnitt des Systemtexts (src/skills.js)
 * Name, der ändert, wann der Runner einen Zug anhält:
 *   schleifenwache  die Bremse gegen Werkzeug-Schleifen als erster Haken (src/schleifenwache.js, Grenzen in
 *                   `pi_durable.schleifenwache`)
 *   modellsuche  `GET /api/modelle` nennt dazu jedes Modell, das eine Quelle gerade anbietet (src/modellquellen.js: die
 *             eingetragenen Provider, `pi_durable.modellquellen`, laufende Modellserver dieses Rechners); wählbar je Sitzung
 *   git       eigener Arbeitsbaum je Sitzung (`arbeitsbaum: true` beim Anlegen), `GET …/git`, `POST …/git/commit`, `POST …/git/pr`
 *             (src/arbeitsbaum.js)
 *   wissen    `GET /api/wissen?q=`, `GET /api/wissen/lesen?adresse=`: Suche und Lesen über `wissen.suchen`/`wissen.lesen` am Hub
 *             (src/wissen-weg.js), nur lesend; das Gedächtnis nur mit `gedaechtnis=1`
 *   konnektoren  `GET /api/konnektoren` (Konten über `konten.uebersicht` am Hub, Fähigkeiten dieses Runners), `GET …/pruefen?anbieter=`
 *             (`konten.pruefen`), src/konnektoren.js, nur lesend
 *   betrieb   `GET /api/betrieb`: Modell, Hub und die Knoten des Clusters über `cluster.knoten` (src/betrieb.js), nur lesend
 * Name, der dem Modell Bilder und Dateihinweise an der Nachricht des Menschen gibt:
 *   anhaenge  Feld `anhaenge` an `POST …/nachricht` (Körper bis 28 MB), Ablage neben der Datenbank, `GET /api/anhaenge`;
 *             ein Bild geht nur ans Modell, wenn es Bilder sieht (src/anhaenge.js `Bildsicht`)
 * Noch ohne Schalter, nur im lokalen Einstieg: Modus je Sitzung (planen, fragen, umgehen).
 */
export function kann(cfg, name) {
  const pd = cfg?.pi_durable ?? {};
  const wert = pd.oberflaeche?.[name];
  return typeof wert === 'boolean' ? wert : pd.lokal === true;
}

const tief = (a, b) => {
  if (Array.isArray(a) || Array.isArray(b)) return b === undefined ? a : b;
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = tief(a[k], v);
  return out;
};

const wahr = (v, vorgabe) => {
  if (v === undefined || v === null || v === '') return vorgabe;
  const s = String(v).trim().toLowerCase();
  return ['1', 'true', 'ja', 'an', 'on', 'yes'].includes(s);
};

const zahl = (v, vorgabe) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : vorgabe;
};

const text = (v, vorgabe = '') => (typeof v === 'string' && v.trim() ? v.trim() : vorgabe);

/** `~` und relative Pfade auflösen; relative Pfade gelten ab dem Paketverzeichnis. */
export function pfadAufloesen(p, basis = PAKET) {
  let s = String(p ?? '').trim();
  if (!s) return basis;
  if (s === '~') return homedir();
  if (s.startsWith('~/')) s = join(homedir(), s.slice(2));
  return isAbsolute(s) ? s : resolve(basis, s);
}

/** Arbeitsbereiche in die eine Form bringen: Name -> { pfad, titel }. */
export function bereicheNormalisieren(roh) {
  const out = {};
  for (const [name, wert] of Object.entries(roh ?? {})) {
    if (!/^[a-z0-9_-]{1,40}$/.test(name)) continue;
    if (typeof wert === 'string') {
      out[name] = { pfad: pfadAufloesen(wert), titel: name };
    } else if (wert && typeof wert === 'object' && typeof wert.pfad === 'string') {
      out[name] = {
        pfad: pfadAufloesen(wert.pfad),
        titel: text(wert.titel, name),
      };
    }
  }
  if (!out.standard) {
    out.standard = { pfad: process.cwd(), titel: 'Standard' };
  }
  return out;
}

const HAUSMODELL_FENSTER = 262144;
const HAUSMODELL_MAX_TOKENS = 16384;
const ERSATZ_FENSTER = 65536;
const ERSATZ_MAX_TOKENS = 4096;

const ganz = (v, vorgabe, min, max = Number.MAX_SAFE_INTEGER) => Math.min(max, Math.max(min, Math.round(zahl(v, vorgabe))));

/** Der API-Schlüssel eines Providers: Wert vor Datei vor Vorgabe. Er wird nie geloggt. */
function schluesselLesen(beschreibung, vorgabe) {
  const wert = text(beschreibung?.apiKey);
  if (wert) return wert;
  const datei = text(beschreibung?.apiKeyDatei);
  if (datei) {
    try {
      const inhalt = readFileSync(pfadAufloesen(datei), 'utf8').trim();
      if (inhalt) return inhalt;
    } catch {
      /* fehlt die Datei, gilt die Vorgabe — der Server lehnt einen falschen Schlüssel selbst ab */
    }
  }
  return vorgabe;
}

/**
 * Die Provider der Kette in eine Form bringen: Name -> { name, anzeige, baseUrl, apiKey, modelId, maxModelId,
 * contextWindow, maxTokens, sperrtSpielmodus, gesundheitUrl }. Hausmodell ist immer dabei (aus `model`); weitere Provider nur,
 * wenn sie beschrieben sind. Ein Name in `provider_kette` ohne Beschreibung ist ein Konfigurationsfehler.
 *
 * `dateiModell`: der Abschnitt `model` auf oberster Ebene der Konfigurationsdatei, nur im lokalen Einstieg. So schreibt FLE Link
 * das Fenster und die längste Antwort des geladenen Modells ({ "model": { "contextWindow", "maxTokens" } }), und so nennt es die
 * README von FLE Durable. Bis 30.11.2026 las das niemand: der Agent rechnete bei jedem Modell mit 262.144 und 16.384. Was
 * `pi_durable.provider.hausmodell` selbst nennt, geht vor.
 */
export function providerAufloesen(pd, modell, env = {}, dateiModell = null) {
  const roh = pd.provider && typeof pd.provider === 'object' && !Array.isArray(pd.provider) ? pd.provider : {};
  const map = {};
  const ausDatei = {};
  for (const feld of ['contextWindow', 'maxTokens']) {
    if (dateiModell && typeof dateiModell === 'object' && Number.isFinite(Number(dateiModell[feld])) && Number(dateiModell[feld]) > 0) ausDatei[feld] = dateiModell[feld];
  }
  const hausmodell = { ...ausDatei, ...(roh.hausmodell ?? {}) };
  map[modell.provider] = {
    name: modell.provider,
    anzeige: text(hausmodell.name, 'Hausmodell (Hauptserver)'),
    baseUrl: modell.baseUrl,
    apiKey: modell.apiKey,
    modelId: modell.default,
    maxModelId: modell.max,
    contextWindow: ganz(hausmodell.contextWindow, HAUSMODELL_FENSTER, 4096),
    maxTokens: ganz(hausmodell.maxTokens, HAUSMODELL_MAX_TOKENS, 256),
    sperrtSpielmodus: hausmodell.sperrtSpielmodus === undefined ? true : wahr(hausmodell.sperrtSpielmodus, true),
    gesundheitUrl: text(hausmodell.gesundheitUrl),
  };
  for (const [name, d0] of Object.entries(roh)) {
    if (name === modell.provider) continue;
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) throw new Error(`Providername unbrauchbar: ${name} (^[a-z0-9_-]{1,32}$)`);
    let d = d0 && typeof d0 === 'object' ? d0 : {};
    if (name === 'ersatzdenker') {
      d = { ...d };
      if (env.FYOS_ERSATZ_URL) d.baseUrl = env.FYOS_ERSATZ_URL;
      if (env.FYOS_ERSATZ_KEY) d.apiKey = env.FYOS_ERSATZ_KEY;
    }
    const baseUrl = text(d.baseUrl).replace(/\/+$/, '');
    if (!baseUrl) continue; // ohne Adresse nicht benutzbar; in der Kette gemeldet
    const fenster = ganz(d.contextWindow, ERSATZ_FENSTER, 4096);
    const modelId = text(d.modelId, name);
    map[name] = {
      name,
      anzeige: text(d.name, name === 'ersatzdenker' ? 'Ersatzdenker' : name),
      baseUrl,
      apiKey: schluesselLesen(d, 'lokal'),
      modelId,
      maxModelId: text(d.maxModelId, modelId),
      contextWindow: fenster,
      maxTokens: ganz(d.maxTokens, ERSATZ_MAX_TOKENS, 256, Math.floor(fenster / 2)),
      sperrtSpielmodus: wahr(d.sperrtSpielmodus, false),
      gesundheitUrl: text(d.gesundheitUrl),
    };
  }
  if (!roh.ersatzdenker && env.FYOS_ERSATZ_URL) {
    const baseUrl = text(env.FYOS_ERSATZ_URL).replace(/\/+$/, '');
    map.ersatzdenker = {
      name: 'ersatzdenker', anzeige: 'Ersatzdenker', baseUrl, apiKey: text(env.FYOS_ERSATZ_KEY, 'lokal'),
      modelId: 'ersatzdenker', maxModelId: 'ersatzdenker', contextWindow: ERSATZ_FENSTER, maxTokens: ERSATZ_MAX_TOKENS,
      sperrtSpielmodus: false, gesundheitUrl: '',
    };
  }
  map[modell.provider].maxTokens = Math.min(map[modell.provider].maxTokens, Math.floor(map[modell.provider].contextWindow / 2));
  return map;
}

/** Die Reihenfolge der Kette prüfen; Vorgabe nur Hausmodell. */
/**
 * Bahnen (ADR-209): je Klasse das Modell, auf das der Eingang ein Gespräch vor dem Zug stellt (`Runner.bahnEinstellen`).
 *
 * Was die Konfigurationsdatei nicht ausdrücklich nennt, folgt dem Modell: `max` zeigt auf `model.max`, `hintergrund` auf
 * `model.default`, beide beim Provider des Modells. Die festen Namen aus den Vorgaben (`hausmodell`, `hausmodell-max`) gelten damit nur,
 * solange das Modell auch so heißt. Vorher änderte `FYOS_MODELL_NAME` (lokaler Einstieg, FLE Durable, Installer) oder ein
 * eigenes `pi_durable.model` nur das Modell; die Bahnen zeigten weiter auf Namen, die niemand angemeldet hatte, und jeder Zug
 * aus dem Eingang endete still mit `no_model` (Befund 30.11.2026, test/bahnen-modellname.test.js).
 *
 * `eigene` ist `bahnen` aus der Datei: eine dort genannte Bahn bleibt, wie sie ist; `null` oder `false` schaltet alle Bahnen
 * oder eine einzelne ab wie bisher (dann wählt die Kette, test/provider-kette-runner.test.js). `rest` trägt weitere Schlüssel
 * aus den Vorgaben durch.
 */
export function bahnenAufloesen(eigene, modell, rest = {}) {
  const aus = (w) => w === null || w === false;
  if (aus(eigene)) return null;
  const bahn = (art, modelId) => {
    const e = eigene?.[art];
    if (aus(e)) return null;
    return { ...(e ?? {}), provider: text(e?.provider, modell.provider), modelId: text(e?.modelId, modelId) };
  };
  return { ...(rest ?? {}), max: bahn('max', modell.max), hintergrund: bahn('hintergrund', modell.default) };
}

export function ketteAufloesen(pd, map, modell, env = {}) {
  const ausEnv = text(env.FYOS_PROVIDER_KETTE);
  const roh = ausEnv ? ausEnv.split(',') : Array.isArray(pd.provider_kette) ? pd.provider_kette : [modell.provider];
  const namen = [...new Set(roh.map((n) => String(n).trim()).filter(Boolean))];
  if (!namen.length) return [modell.provider];
  for (const n of namen) {
    if (!map[n]) throw new Error(`provider_kette nennt „${n}“, aber der Provider ist nicht beschrieben (pi_durable.provider.${n}.baseUrl fehlt)`);
  }
  return namen;
}

/** Das Hub-Token der Rolle `runner`: Umgebung vor Datei; fehlt beides, gibt es keins (wie im RPC-Runner). */
function hubTokenLesen(datei, env) {
  if (env.FYOS_HUB_AGENT_TOKEN) return String(env.FYOS_HUB_AGENT_TOKEN).trim();
  if (!datei) return '';
  try {
    return readFileSync(pfadAufloesen(datei), 'utf8').trim();
  } catch {
    return '';
  }
}

function configPfad(argumente = process.argv.slice(2)) {
  const i = argumente.indexOf('--config');
  const ausArgument = i >= 0 ? argumente[i + 1] : undefined;
  return text(
    ausArgument || process.env.FYOS_RUNNER_CONFIG,
    join(REPO_RUNNER, 'agent-runner.json'),
  );
}

/**
 * Konfiguration laden. `quelle` ist ein Pfad oder ein bereits gelesenes Objekt (Tests).
 */
export function konfigurationLaden(quelle = configPfad(), env = process.env) {
  let datei = {};
  let herkunft = null;
  if (typeof quelle === 'string') {
    herkunft = pfadAufloesen(quelle);
    if (existsSync(herkunft)) {
      try {
        datei = JSON.parse(readFileSync(herkunft, 'utf8'));
      } catch (fehler) {
        throw new Error(`Konfiguration ${herkunft} ist kein gültiges JSON: ${fehler.message}`);
      }
      if (!datei || typeof datei !== 'object' || Array.isArray(datei)) {
        throw new Error(`Konfiguration ${herkunft} muss ein Objekt sein`);
      }
    }
  } else if (quelle && typeof quelle === 'object') {
    datei = quelle;
    herkunft = '(objekt)';
  }

  // Lokaler Modus (Vertrag des lokalen Runners der Hülle, docs/current/FYOS-AGENT-HUELLE.md#lokaler-runner): eigene Vorgaben
  // ohne Hauptserver, Hub, Knoten, Browser, Desktop, Eingang. Aus, solange `FYOS_RUNNER_LOKAL` nicht gesetzt ist: dann ändert sich nichts.
  const lokal = wahr(env.FYOS_RUNNER_LOKAL, datei.pi_durable?.lokal === true);
  const basis = tief(lokal ? tief(VORGABEN, LOKAL_VORGABEN) : VORGABEN, datei);
  const pd = tief(lokal ? tief(PD_VORGABEN, LOKAL_PD_VORGABEN) : PD_VORGABEN, datei.pi_durable ?? {});
  pd.lokal = lokal;

  // Umgebung überschreibt die Datei — nützlich für systemd und Tests.
  const e = env;
  if (e.FYOS_HUB_URL) basis.hub = e.FYOS_HUB_URL;
  // Der Steuerkanal liegt im RPC-Runner auf 18435. Im Schatten läuft jener weiter: eigener Port per Umgebung.
  if (e.FYOS_STEUER_PORT) basis.steuer = { ...(basis.steuer ?? {}), port: zahl(e.FYOS_STEUER_PORT, 18435) };
  if (e.FYOS_AGENT_ID) basis.agent = e.FYOS_AGENT_ID;

  // Language of the texts people and the model read (src/i18n.js): environment before file; default German, in local mode
  // English (the local mode is the public one). Persona sets nothing and stays German.
  pd.sprache = spracheNormalisieren(e.FYOS_RUNNER_SPRACHE) ?? spracheNormalisieren(pd.sprache) ?? (lokal ? 'en' : SPRACHE_VORGABE);
  pd.host = text(e.FYOS_RUNNER_HOST, pd.host);
  pd.port = zahl(e.FYOS_RUNNER_PORT, pd.port);
  pd.token = text(e.FYOS_RUNNER_TOKEN, pd.token);
  // Eigenes Token für den Chat in FLE Link (Nr. 881, src/fle-link.js). Aus der Umgebung, weil die Konfigurationsdatei für alle lesbar ist.
  if (String(e.FYOS_FLE_LINK_TOKEN ?? '').trim().length >= 32) pd.security = { ...(pd.security ?? {}), tokens: { ...(pd.security?.tokens ?? {}), 'fle-link': String(e.FYOS_FLE_LINK_TOKEN).trim() } };
  // Im Container (Bild fyos-agent/runner) ist die eigene Adresse vorher unbekannt: dort darf er auf alle Adressen binden,
  // aber nur mit Token (bindungPruefen). Außerhalb eines Containers bleibt die Wildcard verboten.
  pd.container = wahr(e.FYOS_RUNNER_CONTAINER, pd.container === true);
  pd.storage = text(e.FYOS_RUNNER_STORAGE, pd.storage);
  pd.systemPrompt = text(e.FYOS_RUNNER_SYSTEMPROMPT, pd.systemPrompt ?? '');
  pd.device = {
    id: text(e.FYOS_DEVICE_ID, pd.device?.id || 'macbook'),
    name: text(e.FYOS_DEVICE_NAME, pd.device?.name || 'MacBook'),
    kind: text(e.FYOS_DEVICE_KIND, pd.device?.kind || 'mac'),
  };
  if (e.FYOS_HAUSMODELL_URL) pd.model.baseUrl = e.FYOS_HAUSMODELL_URL;
  if (e.FYOS_HAUSMODELL_KEY) pd.model.apiKey = e.FYOS_HAUSMODELL_KEY;
  // Dieselben Namen wie im Installer (Release 0.2): jedes OpenAI-kompatible Modell.
  if (e.FYOS_MODELL_BASIS_URL) pd.model.baseUrl = e.FYOS_MODELL_BASIS_URL;
  if (e.FYOS_MODELL_SCHLUESSEL) pd.model.apiKey = e.FYOS_MODELL_SCHLUESSEL;
  if (e.FYOS_MODELL_NAME) pd.model = { ...pd.model, default: e.FYOS_MODELL_NAME, max: e.FYOS_MODELL_NAME };
  if (e.FYOS_RUNNER_WORKSPACE) {
    pd.workspaces = { standard: e.FYOS_RUNNER_WORKSPACE };
  }
  if (e.FYOS_RUNNER_PROAKTIV !== undefined) {
    pd.proactive.enabled = wahr(e.FYOS_RUNNER_PROAKTIV, pd.proactive.enabled);
  }

  const ged = { ...(pd.gedaechtnis ?? {}) }; // eine Kopie: sonst änderte die Umgebung die Vorgaben aller späteren Aufrufe
  if (e.FYOS_GEDAECHTNIS !== undefined) ged.an = wahr(e.FYOS_GEDAECHTNIS, ged.an === true);
  if (e.FYOS_GEDAECHTNIS_SCHATTEN !== undefined) ged.schatten = wahr(e.FYOS_GEDAECHTNIS_SCHATTEN, ged.schatten === true);
  if (e.FYOS_GEDAECHTNIS_DIR) ged.ordner = String(e.FYOS_GEDAECHTNIS_DIR).trim();
  if (e.QDRANT_URL) ged.qdrant_url = String(e.QDRANT_URL).trim();
  if (e.FYOS_GEDAECHTNIS_COLLECTION) ged.collection = String(e.FYOS_GEDAECHTNIS_COLLECTION).trim();
  if (e.EMBED_EG2_URL) ged.embed_url = String(e.EMBED_EG2_URL).trim();
  pd.gedaechtnis = {
    ...ged,
    an: ged.an === true,
    schatten: ged.schatten === true,
    ordner: pfadAufloesen(text(ged.ordner, '/var/lib/fyos-agent/gedaechtnis')),
    qdrant_url: text(ged.qdrant_url).replace(/\/+$/, ''),
    collection: text(ged.collection, 'persona_gedaechtnis'),
    embed_url: text(ged.embed_url).replace(/\/+$/, ''),
    anlegen: ged.anlegen !== false,
    deckel: {
      fakten: Math.max(10, zahl(ged.deckel?.fakten, 1000)),
      text_zeichen: Math.max(80, zahl(ged.deckel?.text_zeichen, 600)),
      treffer: Math.max(1, Math.min(30, zahl(ged.deckel?.treffer, 10))),
      prompt_zeilen: Math.max(0, Math.min(40, zahl(ged.deckel?.prompt_zeilen, 12))),
      prompt_zeichen: Math.max(200, zahl(ged.deckel?.prompt_zeichen, 3000)),
      pflege: Math.max(10, zahl(ged.deckel?.pflege, 200)),
    },
  };

  // Schalter für Betrieb und Tests; die Stufe lässt sich nur in der Datei ändern.
  if (e.FYOS_ARBEITSSCHLEIFE !== undefined) pd.arbeitsschleife = { ...pd.arbeitsschleife, an: wahr(e.FYOS_ARBEITSSCHLEIFE, true) };
  // Hauptschalter des Schatten-Rekorders (Testserver); welche Adapter laufen, steht nur in der Datei.
  if (e.FYOS_SCHATTEN !== undefined) pd.schatten = { ...(pd.schatten ?? {}), an: wahr(e.FYOS_SCHATTEN, false) };
  // Alarm-Ruhe: aus, schatten oder an (src/alarmruhe.js).
  if (e.FYOS_ALARMRUHE) pd.alarmruhe = { ...(pd.alarmruhe ?? {}), modus: String(e.FYOS_ALARMRUHE).trim() };
  // Werkzeug karte_vorlegen (src/tools.js): Entscheidungen als Karte, aus bis zur Prüfung an echten Zügen.
  if (e.FYOS_KARTEN !== undefined) pd.karten = { ...(pd.karten ?? {}), an: wahr(e.FYOS_KARTEN, false) };
  // Wissen-Vorabruf: aus, schatten oder an (src/wissenvorab.js).
  if (e.FYOS_WISSEN_VORAB) pd.wissenvorab = { ...(pd.wissenvorab ?? {}), modus: String(e.FYOS_WISSEN_VORAB).trim() };
  // Kontextbuch teilen (src/persona/kontext.js): 1 an, 0 aus.
  if (e.FYOS_ARBEITSSTAND !== undefined) {
    pd.arbeitsstand = { ...(pd.arbeitsstand ?? {}), teilen: wahr(e.FYOS_ARBEITSSTAND, pd.arbeitsstand?.teilen === true) };
  }
  // Entscheidungsbuch im Kopf (src/persona/entscheidungsbuch.js): 1 an, 0 aus.
  if (e.FYOS_ENTSCHEIDUNGSBUCH !== undefined) {
    pd.entscheidungsbuch = { ...(pd.entscheidungsbuch ?? {}), an: wahr(e.FYOS_ENTSCHEIDUNGSBUCH, pd.entscheidungsbuch?.an === true) };
  }
  // Brücke zum Hub: aus oder schatten (src/platform/bridge-fyos.js).
  if (e.FYOS_BRUECKE_FYOS) pd.bruecke_fyos = { ...(pd.bruecke_fyos ?? {}), modus: String(e.FYOS_BRUECKE_FYOS).trim() };
  // Modell-Wache: aus, schatten oder an (src/modellwache.js).
  if (e.FYOS_MODELLWACHE) pd.modellwache = { ...(pd.modellwache ?? {}), modus: String(e.FYOS_MODELLWACHE).trim() };
  // Name am Hub (Kopf X-Hub-Caller, src/models.js hubAufrufer): Vorgabe `<agent>-runner`, `aus` sendet keinen.
  if (e.FYOS_HUB_AUFRUFER !== undefined) pd.hub_aufrufer = String(e.FYOS_HUB_AUFRUFER).trim();
  // Soll-Liste prüfen (src/soll.js): nur in Ginnys Unit an; Abweichungen machen die Ampel gelb.
  if (e.FYOS_SOLL !== undefined) pd.soll = { ...(pd.soll ?? {}), an: wahr(e.FYOS_SOLL, false) };

  const brow = pd.browser ?? {};
  if (e.FYOS_BROWSER_ENABLED !== undefined) brow.enabled = wahr(e.FYOS_BROWSER_ENABLED, brow.enabled !== false);
  if (e.FYOS_BROWSER_HEADLESS !== undefined) brow.headless = wahr(e.FYOS_BROWSER_HEADLESS, brow.headless !== false);
  if (e.FYOS_BROWSER_PATH) brow.executablePath = String(e.FYOS_BROWSER_PATH).trim();
  if (e.FYOS_BROWSER_PROFILE) brow.userDataDir = String(e.FYOS_BROWSER_PROFILE).trim();
  if (e.FYOS_BROWSER_WAYLAND) brow.wayland = String(e.FYOS_BROWSER_WAYLAND).trim();
  pd.browser = brow;

  const dtp = pd.desktop ?? {};
  if (e.FYOS_DESKTOP_ENABLED !== undefined) dtp.enabled = wahr(e.FYOS_DESKTOP_ENABLED, dtp.enabled !== false);
  if (e.FYOS_DESKTOP_URL) dtp.url = String(e.FYOS_DESKTOP_URL).trim().replace(/\/+$/, '');
  if (e.FYOS_DESKTOP_TOKEN) dtp.token = String(e.FYOS_DESKTOP_TOKEN).trim();
  if (e.FYOS_DESKTOP_TOKEN_DATEI) dtp.tokenFile = String(e.FYOS_DESKTOP_TOKEN_DATEI).trim();
  if (e.FYOS_DESKTOP_ZIEL) dtp.ziel = String(e.FYOS_DESKTOP_ZIEL).trim();
  pd.desktop = dtp;

  const arbeitsbereiche = bereicheNormalisieren(pd.workspaces ?? basis.arbeitsbereiche);
  if (!/^[a-z0-9_-]{1,32}$/.test(pd.device.id)) {
    throw new Error(`Geräte-ID unbrauchbar: ${pd.device.id} (^[a-z0-9_-]{1,32}$)`);
  }
  const kinds = new Set(['mac', 'hauptserver', 'web', 'linux']);
  if (!kinds.has(pd.device.kind)) {
    throw new Error(`Geräteart unbrauchbar: ${pd.device.kind} (${[...kinds].join(', ')})`);
  }

  const modell = {
    ...pd.model,
    provider: text(pd.model?.provider, 'hausmodell'),
    baseUrl: text(pd.model?.baseUrl, 'http://127.0.0.1:18421/v1').replace(/\/+$/, ''),
    apiKey: text(pd.model?.apiKey, 'lokal'),
    // Zeitlimit einer Modellanfrage in Sekunden (30 bis 3600). Vorgabe wie bisher 180; im lokalen Einstieg 600, weil ein
    // Modellserver mit Warteschlange oder ein großes Prompt länger braucht, bis die Antwort beginnt (Befund F16).
    zeitlimitS: pd.model?.zeitlimitS === undefined || pd.model?.zeitlimitS === null ? (lokal ? 600 : 180) : ganz(pd.model.zeitlimitS, lokal ? 600 : 180, 30, 3600),
  };
  const providerMap = providerAufloesen(pd, modell, e, lokal ? datei.model : null);
  const providerKette = ketteAufloesen(pd, providerMap, modell, e);
  const bahnen = bahnenAufloesen(datei.bahnen, modell, basis.bahnen);
  // Browser-Profil und Screenshots liegen außerhalb des Repos; relative Pfade
  // gelten ab dem Runner-Paketverzeichnis.
  pd.browser.userDataDir = pfadAufloesen(pd.browser.userDataDir);
  pd.browser.screenshotDir = pfadAufloesen(pd.browser.screenshotDir);
  pd.desktop.tokenFile = pfadAufloesen(pd.desktop.tokenFile);

  return {
    ...basis,
    bahnen,
    arbeitsbereiche,
    hub: text(basis.hub, lokal ? '' : VORGABEN.hub).replace(/\/+$/, ''),
    agent: text(basis.agent, 'persona'),
    pi_durable: {
      ...pd,
      storage: pfadAufloesen(pd.storage),
      clientDir: pfadAufloesen(pd.clientDir, PAKET),
      model: modell,
      provider: providerMap,
      provider_kette: providerKette,
      provider_sperre_s: Math.max(1, zahl(pd.provider_sperre_s, 60)),
      workspaces: arbeitsbereiche,
      // „Ordner je Sitzung“: erlaubte Wurzeln nur aus der Umgebung (`:`-getrennt, absolut); leer = Funktion aus.
      ordnerErlaubt: wurzelnLesen(e.FYOS_RUNNER_ORDNER_ERLAUBT),
      // Sperrliste für `GET /api/datei` und `/api/ordner?dateien=1` (src/sperre.js); Standardliste, `+a,b` ergänzt sie.
      dateiSperre: sperreLesen(e.FYOS_RUNNER_DATEI_SPERRE),
      proactive: {
        ...pd.proactive,
        pollSeconds: Math.max(3, zahl(pd.proactive?.pollSeconds, 20)),
        batch: Math.max(1, Math.min(50, zahl(pd.proactive?.batch, 20))),
        agent: text(pd.proactive?.agent, basis.agent),
      },
      arbeitsschleife: arbeitKonfig(pd.arbeitsschleife),
      // Schatten-Rekorder (src/schatten.js): Standard AUS, je Adapter eigener Schalter.
      schatten: schattenKonfig(pd.schatten),
      egress: {
        ...pd.egress,
        flushMs: Math.max(100, zahl(pd.egress?.flushMs, 600)),
        maxBuffer: Math.max(10, zahl(pd.egress?.maxBuffer, 500)),
      },
      security: {
        ...pd.security,
        token: text(pd.security?.token, pd.token),
        tokenDatei: pfadAufloesen(text(pd.security?.tokenDatei, '~/.fyos/runner/token')),
        allowedOrigins: Array.isArray(pd.security?.allowedOrigins) ? pd.security.allowedOrigins : [],
      },
      limits: {
        ...pd.limits,
        maxBodyBytes: Math.max(64 * 1024, zahl(pd.limits?.maxBodyBytes, 2 * 1024 * 1024)),
        maxEntries: Math.max(50, zahl(pd.limits?.maxEntries, 400)),
        maxToolOutput: Math.max(2000, zahl(pd.limits?.maxToolOutput, 24000)),
      },
    },
    hub_agent_token: hubTokenLesen(basis.hub_token_datei, e),
    quelle: herkunft,
  };
}
/**
 * Darf der Runner so gebunden werden? Vorgabe ist Loopback (`FYOS_RUNNER_HOST=127.0.0.1`). Die LAN-Adresse des Geräts ist
 * erlaubt (Verwaltung aus dem Cluster, Besitzer 25.10.2026), aber nur mit einem Token von mindestens 32 Zeichen und nie als
 * Wildcard (0.0.0.0, ::): der Runner führt Befehle aus. Gibt `{art, fehler}`; `fehler` ist `null`, wenn es so geht.
 */
export function bindungPruefen(pd) {
  const host = String(pd?.host ?? '').trim();
  const lokal = ['127.0.0.1', '::1', 'localhost'].includes(host);
  // Lokaler Modus: nur Loopback und immer mit Token (der Vertrag verlangt 401 ohne Token), nie das Netz.
  if (pd?.lokal === true) {
    if (!lokal) return { art: 'netz', fehler: `FYOS_RUNNER_HOST=${host || '(leer)'}: der lokale Modus bindet nur an Loopback (127.0.0.1)` };
    if (String(pd?.security?.token ?? '').length < 32) return { art: 'loopback', fehler: 'der lokale Modus verlangt FYOS_RUNNER_TOKEN (mindestens 32 Zeichen)' };
    return { art: 'loopback', fehler: null };
  }
  if (lokal) return { art: 'loopback', fehler: null };
  const wildcard = !host || host === '0.0.0.0' || host === '::' || host === '[::]';
  if (wildcard && pd?.container === true) {
    if (String(pd?.security?.token ?? '').length < 32) {
      return { art: 'container', fehler: 'im Container nur mit einem Token von mindestens 32 Zeichen (FYOS_RUNNER_TOKEN)' };
    }
    return { art: 'container', fehler: null };
  }
  if (wildcard) {
    return { art: 'netz', fehler: `FYOS_RUNNER_HOST=${host || '(leer)'}: keine Wildcard-Bindung; die LAN-Adresse des Geräts angeben (z. B. 192.0.2.10)` };
  }
  const token = String(pd?.security?.token ?? '');
  if (token.length < 32) {
    return { art: 'netz', fehler: `FYOS_RUNNER_HOST=${host}: außerhalb von Loopback nur mit einem Token von mindestens 32 Zeichen` };
  }
  return { art: 'netz', fehler: null };
}

/** Eine kurze, geheimnisfreie Beschreibung für /api/health und Logs. */
export function oeffentlicheSicht(cfg) {
  const pd = cfg.pi_durable;
  return {
    agent: cfg.agent,
    hub: cfg.hub,
    sprache: pd.sprache ?? SPRACHE_VORGABE,
    device: pd.device,
    port: pd.port,
    storage: pd.storage,
    // Schatten = Eingang aus. Der Harness2-Starter verweigert sich einem Runner, der den Eingang liest.
    proaktiv: Boolean(pd.proactive?.enabled),
    browser: pd.browser
      ? { enabled: pd.browser.enabled, headless: pd.browser.headless, profil: pd.browser.userDataDir }
      : null,
    desktop: pd.desktop
      ? { enabled: pd.desktop.enabled, url: pd.desktop.url, ziel: pd.desktop.ziel, skala: pd.desktop.skala }
      : null,
    model: {
      provider: cfg.pi_durable.model.provider,
      baseUrl: cfg.pi_durable.model.baseUrl,
      default: cfg.pi_durable.model.default,
      max: cfg.pi_durable.model.max,
    },
    // Ohne Schlüssel: nur Name, Adresse, Modell und Grenzen der Kette.
    kette: (pd.provider_kette ?? []).map((n) => {
      const p = pd.provider?.[n];
      return p
        ? { name: p.name, baseUrl: p.baseUrl, modelId: p.modelId, contextWindow: p.contextWindow, maxTokens: p.maxTokens, sperrtSpielmodus: p.sperrtSpielmodus }
        : { name: n };
    }),
    arbeitsbereiche: Object.fromEntries(
      Object.entries(cfg.arbeitsbereiche).map(([name, wert]) => [name, wert.titel]),
    ),
    quelle: cfg.quelle,
  };
}

