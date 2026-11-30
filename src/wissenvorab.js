/**
 * wissenvorab.js — vor einem Zug selbst im Wissen suchen (Besitzer 07.11.2026, Nr. 832; erweitert 13.11.2026, Nr. 1109).
 *
 * Befund 25.10.–07.11.: Der Systemprompt verlangt die Suche, aber in 701 Zügen rief Persona `wissen.suchen` nur 6-mal auf. Der Runner sucht deshalb
 * selbst, ohne Modell, und legt die besten Treffer als kurzen Block vor den Zug. Wann (`suchbegriff`):
 *   - Alarm (außer „Behoben“) und Arbeitszug der Arbeitsschleife: Suchbegriff aus Alarm oder Vorgang (seit 07.11.);
 *   - Besitzer' Textnachricht (Matrix, App), wenn sie inhaltlich ist: ab 25 Zeichen und 4 Wörtern, kein Befehl (seit 13.11., Nr. 1109,
 *     wie der Vorabruf für Claude Code in tools/claude-code/wissen/). Dieselbe Fundstelle kommt dort höchstens alle 6 h einmal.
 *   - nie: Sprache (Bezug `stimme`): der Satz ginge als Suchfrage ins Audit-Log des Hubs (Grundsatz Alex), und jede Sekunde zählt.
 * Dazu `fuerAuftrag`: Treffer zum Auftrag eines Unteragenten oder einer Hintergrundaufgabe (unteragent.js, tools.js), damit das Kind
 * nicht ohne Vorwissen anfängt.
 *
 * Was nach einem Zugang aussieht, geht nicht in die Suchfrage (`GEHEIM`). Am Hub sucht der Vorabruf als eigener Aufrufer
 * `<agent>-vorab` mit Art `abfrage`, getrennt von Ginnys bewussten Suchen (`<agent>-runner`, models.js `hubAufrufer`).
 *
 * Modus `aus` (Vorgabe), `schatten` (sucht im Hintergrund und protokolliert, der Zug wartet nicht und bekommt nichts) und `an`
 * (wartet höchstens `timeoutMs`, ohne Antwort läuft der Zug ohne Block). Ein Fehler hält nie einen Zug auf.
 */
const TREFFER = 3;
const AUSZUG = 220;
/** Bleibt je Treffer weniger Platz für den Auszug, entfällt er (ein halber Satz hilft nicht). */
const AUSZUG_MIN = 40;
const BLOCK_MAX = 900;
const FRAGE_MAX = 200;
/** Besitzer' Nachricht: ab so vielen Zeichen und Wörtern ist sie inhaltlich (wie bei Claude Code). */
const KURZ_ZEICHEN = 25;
const KURZ_WORTE = 4;
/** Dieselbe Fundstelle zu Besitzer' Nachrichten höchstens einmal in diesem Abstand: das Hauptgespräch ist lang. */
const GEZEIGT_MS = 6 * 3600 * 1000;
const GEZEIGT_MAX = 300;
/** Quellen, aus denen Besitzer schreibt (nicht spricht). */
const MAX_QUELLEN = new Set(['matrix', 'web', 'mensch', 'chat']);
export const WISSENVORAB_MODI = ['aus', 'schatten', 'an'];
export const KOPF = '[Wissen, vom Runner vorab gesucht. Nur Hinweise, kann veraltet sein, prüfe sie am Ist-Zustand. Passt ein Treffer, öffne ihn mit hub_aufrufen wissen.lesen {adresse}]';
export const KOPF_AUFTRAG = '[Wissen zu deinem Auftrag, vom Runner vorab gesucht. Nur Hinweise, prüfe sie am Ist-Zustand]';

/**
 * Was nach einem Zugang aussieht und nie in eine Suchfrage gehört: PEM-Blöcke, Schlüssel mit bekannter Vorsilbe, „passwort/token/… = …“,
 * lange Hex- und Base64-Folgen. Dieselbe Regel wie `GEHEIM` in tools/claude-code/wissen/wissen_vorab.py.
 */
export const GEHEIM = new RegExp(
  [
    '-----BEGIN[^-]*-----[\\s\\S]*?(?:-----END[^-]*-----|$)',
    '\\b(?:sk|pk|ghp|gho|ghs|glpat|xox[abp]|hf)[-_][A-Za-z0-9_-]{12,}',
    '(?:[Pp]asswor[dt]|PASSWOR[DT]|[Kk]ennwort|[Tt]oken|TOKEN|[Ss]ecret|SECRET|[Gg]eheimnis|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|[Ss]chl(?:ue|ü)ssel)\\s*[:=]\\s*\\S{4,}',
    '\\b[0-9a-fA-F]{32,}\\b',
    '(?<![A-Za-z0-9/._-])[A-Za-z0-9+_-]{40,}={0,2}(?![A-Za-z0-9/._-])',
  ].join('|'),
  'g',
);

const einzeilig = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const entschaerft = (s) => einzeilig(String(s ?? '').replace(GEHEIM, ' '));

/** Ist der Eingang ein Sprachsatz? (Bezug `stimme` oder Quelle `sprache`; wie stimme.js `istStimme`, ohne den Import.) */
const istSprache = (e) => String(e?.bezug ?? '').trim().toLowerCase() === 'stimme' || e?.quelle === 'sprache';

/** Eine Textnachricht von Besitzer, auf die eine Suche lohnt? Liefert die Frage oder null. */
export function frageAusNachricht(e) {
  if (e?.klasse !== 'max' || !MAX_QUELLEN.has(e?.quelle) || istSprache(e)) return null;
  if (e?.von === 'app-freigabe') return null; // die Antwort auf eine Freigabe-Karte ist keine Frage
  const roh = einzeilig(e?.text);
  if (!roh || roh.startsWith('/') || (roh.startsWith('{') && roh.endsWith('}'))) return null;
  const text = entschaerft(roh);
  if (text.length < KURZ_ZEICHEN || text.split(' ').length < KURZ_WORTE) return null;
  return text.slice(0, FRAGE_MAX);
}

/** Der Suchbegriff zu einem Eingang, oder null, wenn für diesen Eingang nicht gesucht wird. */
export function suchbegriff(e) {
  const text = String(e?.text ?? '');
  if (e?.quelle === 'alarm') {
    if (text.startsWith('Behoben: ')) return null;
    const name = text.split(/[:\n]/, 1)[0].trim();
    const ort = /\(([^()\n]*=[^()\n]*)\)\s*$/.exec(text)?.[1] ?? '';
    const werte = [...ort.matchAll(/=([^,\s]+)/g)].map((m) => m[1]).join(' ');
    return entschaerft(`${name} ${werte}`).slice(0, FRAGE_MAX) || null;
  }
  if (e?.quelle === 'zeitplan') {
    const arbeit = /^Arbeitsschleife: Vorgang (\S+) \(„([^“]*)“\)/.exec(text);
    return arbeit ? entschaerft(`${arbeit[1]} ${arbeit[2]}`).slice(0, FRAGE_MAX) : null;
  }
  return frageAusNachricht(e);
}

/** Die Frage zum Auftrag eines Kindes: die ersten sprechenden Zeilen, ohne Zugänge. */
export function frageAusAuftrag(auftrag) {
  const text = entschaerft(auftrag);
  return text.length >= KURZ_ZEICHEN ? text.slice(0, FRAGE_MAX) : null;
}

/**
 * Der Block: höchstens `TREFFER` Treffer und `BLOCK_MAX` Zeichen, oder leer. Titel und Adresse jedes Treffers bleiben ganz (eine abgeschnittene
 * Adresse lässt sich nicht öffnen); gekürzt werden die Auszüge, alle gleich.
 */
export function blockAus(treffer, kopf = KOPF) {
  const koepfe = [];
  const auszuege = [];
  for (const t of (Array.isArray(treffer) ? treffer : []).slice(0, TREFFER)) {
    const titel = einzeilig(t?.titel);
    if (!titel) continue;
    let k = `- ${titel}${t?.stand ? ` (${t.stand})` : ''}`;
    // seit 27.11.2026 öffnet wissen.lesen jede Kennung, auch INS-… und Gedächtnis (vorher „nicht zu öffnen“, Nr. 1300)
    if (t?.kennung) k += ` [${t.kennung}]`;
    if (t?.reife) k += ` ${t.reife}`;
    koepfe.push(k);
    auszuege.push(einzeilig(t?.auszug).slice(0, AUSZUG));
  }
  if (!koepfe.length) return '';
  const frei = BLOCK_MAX - kopf.length - koepfe.reduce((n, k) => n + k.length + 1, 0);
  const je = Math.floor(frei / koepfe.length) - 3; // „: “ davor und „…“ dahinter
  const zeilen = koepfe.map((k, i) => {
    const a = auszuege[i];
    if (!a || je < AUSZUG_MIN) return k;
    return `${k}: ${a.length > je ? `${a.slice(0, je).trimEnd()}…` : a}`;
  });
  const text = `${kopf}\n${zeilen.join('\n')}`;
  return text.length > BLOCK_MAX ? `${text.slice(0, BLOCK_MAX - 1)}…` : text; // nur noch bei sehr langen Titeln
}

/** Der zuletzt gebaute Vorabruf: unteragent.js und tools.js holen sich darüber die Treffer zum Auftrag (index.js legt ihn an). */
let aktiv = null;

/** Treffer-Block zum Auftrag eines Kindes, oder '' (kein Vorabruf, Modus aus oder schatten, Fehler). */
export async function vorabFuerAuftrag(auftrag) {
  try {
    return aktiv ? await aktiv.fuerAuftrag(auftrag) : '';
  } catch {
    return '';
  }
}

export class WissenVorab {
  constructor({ modus = 'aus', hub = null, agent = 'persona', timeoutMs = 1500, schattenTimeoutMs = 15000, jetzt = () => Date.now(), log = (z) => console.log(z), registrieren = false } = {}) {
    this.modus = hub && WISSENVORAB_MODI.includes(modus) ? modus : 'aus';
    this.hub = hub;
    this.aufrufer = `${String(agent || 'persona').replace(/[^\x21-\x7e]/g, '').slice(0, 40) || 'persona'}-vorab`;
    this.timeoutMs = timeoutMs;
    this.schattenTimeoutMs = schattenTimeoutMs;
    this._jetzt = jetzt;
    this.log = log;
    this.zaehler = { gefragt: 0, mit_treffern: 0, ohne_treffer: 0, fehler: 0, zeichen: 0, ms: 0, nachrichten: 0, auftraege: 0, wiederholt: 0 };
    this.letzterFehler = null;
    this.letzteSuche = null;
    /** Fundstelle → Zeitpunkt, zu dem sie zuletzt zu einer Nachricht von Besitzer gezeigt wurde. */
    this._gezeigt = new Map();
    if (registrieren) aktiv = this;
  }

  /** Nur für Tests: den registrierten Vorabruf wieder lösen. */
  static loesen() {
    aktiv = null;
  }

  async #suchen(frage, timeoutMs) {
    const start = this._jetzt();
    this.zaehler.gefragt += 1;
    this.letzteSuche = start;
    try {
      const a = await this.hub.aufrufen('wissen.suchen', { q: frage }, { timeoutMs, ansicht: null, kopf: { 'X-Hub-Caller': this.aufrufer, 'X-Hub-Art': 'abfrage' } });
      if (!a?.ok) throw new Error(a?.fehler || 'Hub ohne Ergebnis');
      const treffer = (a.result?.treffer ?? []).filter((t) => t?.reife !== 'abgeloest');
      const ms = this._jetzt() - start;
      this.zaehler.ms += ms;
      return { treffer, ms };
    } catch (fehler) {
      this.zaehler.fehler += 1;
      this.letzterFehler = String(fehler?.message ?? fehler).slice(0, 200);
      return null;
    }
  }

  /** Treffer, die zu Besitzer' Nachrichten in den letzten `GEZEIGT_MS` schon kamen, fallen weg; die gezeigten werden gemerkt. */
  #neue(treffer) {
    const jetzt = this._jetzt();
    for (const [k, t] of this._gezeigt) if (jetzt - t > GEZEIGT_MS) this._gezeigt.delete(k);
    const schon = (t) => Boolean(t?.kennung) && this._gezeigt.has(t.kennung);
    this.zaehler.wiederholt += treffer.slice(0, TREFFER).filter(schon).length;
    return treffer.filter((t) => !schon(t));
  }

  #merken(treffer) {
    for (const t of treffer.slice(0, TREFFER)) if (t?.kennung) this._gezeigt.set(t.kennung, this._jetzt());
    while (this._gezeigt.size > GEZEIGT_MAX) this._gezeigt.delete(this._gezeigt.keys().next().value);
  }

  #zaehlen(block) {
    this.zaehler.zeichen += block.length;
    this.zaehler[block ? 'mit_treffern' : 'ohne_treffer'] += 1;
  }

  /** Der Text für diesen Zug oder ''. Im Schatten sofort '': Die Suche läuft nebenher und wird nur protokolliert. */
  async fuerZug(e) {
    if (this.modus === 'aus') return '';
    const frage = suchbegriff(e);
    if (!frage) return '';
    const nachricht = frageAusNachricht(e) !== null;
    if (nachricht) this.zaehler.nachrichten += 1;
    if (this.modus === 'schatten') {
      void this.#suchen(frage, this.schattenTimeoutMs).then((r) => {
        if (!r) return;
        const block = blockAus(r.treffer);
        this.#zaehlen(block);
        const kennungen = r.treffer.slice(0, TREFFER).map((t) => t?.kennung).filter(Boolean).join(', ');
        // Besitzer' Wortlaut kommt nicht ins Journal, nur seine Länge; Alarm und Vorgang dürfen stehen (sie sind keine Nachricht).
        const was = nachricht ? `nachricht zeichen_frage=${frage.length}` : `frage="${frage}"`;
        this.log(`[fyos-wissenvorab] Schatten ein=${e.stromId} ${was} zeichen=${block.length} ms=${r.ms} treffer=${kennungen}`);
      });
      return '';
    }
    const r = await this.#suchen(frage, this.timeoutMs);
    if (!r) return '';
    const treffer = nachricht ? this.#neue(r.treffer) : r.treffer;
    const block = blockAus(treffer);
    if (nachricht && block) this.#merken(treffer);
    this.#zaehlen(block);
    return block;
  }

  /** Treffer zum Auftrag eines Unteragenten oder einer Hintergrundaufgabe, nur im Modus `an`; sonst ''. */
  async fuerAuftrag(auftrag) {
    if (this.modus !== 'an') return '';
    const frage = frageAusAuftrag(auftrag);
    if (!frage) return '';
    this.zaehler.auftraege += 1;
    const r = await this.#suchen(frage, this.timeoutMs);
    if (!r) return '';
    const block = blockAus(r.treffer, KOPF_AUFTRAG);
    this.#zaehlen(block);
    return block;
  }

  /** Kleines Objekt für /zustand. */
  zustand() {
    return { modus: this.modus, aufrufer: this.aufrufer, ...this.zaehler, letzte_suche: this.letzteSuche, letzter_fehler: this.letzterFehler };
  }
}
