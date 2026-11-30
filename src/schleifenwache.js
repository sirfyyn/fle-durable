/**
 * schleifenwache.js — Bremse gegen Werkzeug-Schleifen im lokalen Einstieg.
 *
 * Anlass (gemessen 11.11.2026, docs/current/FYOS-AGENT-LOKAL-PLAN.md, Befund F43): ein kleines Modell rief auf eine einzige
 * Nachricht 51-mal denselben Aufruf (`hintergrund_starten` mit demselben Befehl), antwortete nie mit Text, und vier weitere
 * Nachrichten des Menschen kamen nie an, weil sie hinter dem Zug eingereiht waren, der nicht endete.
 *
 * Was die Wache tut, in zwei Stufen:
 *   1. Abweisen. Steht derselbe Aufruf (Name und Argumente) oder dieselbe kurze Folge aus zwei oder drei Aufrufen öfter
 *      hintereinander, als die Grenze erlaubt, wird der nächste nicht ausgeführt; das Modell liest, warum, und kann anders
 *      weitermachen. Grenze `gleich` (Vorgabe 3) für Aufrufe, deren Wiederholung nie etwas ändert (STRENG), Grenze `abfrage`
 *      (Vorgabe 20) für alles andere: bash, Abfragen, Browser und fremde Werkzeuge können mit Grund wiederholt werden (warten).
 *   2. Anhalten. Nach `abbruch` Abweisungen (Vorgabe 3), zwischen denen weniger als `erholung` ausgeführte Aufrufe lagen,
 *      beendet die Wache den Zug, schreibt eine Zeile für den Menschen in den Verlauf (Eintrag `fyos.hinweis`, je Anstoß
 *      von außen eine) und stellt zu, was hinter dem Zug eingereiht war. Anders als „Stopp“ geht dabei keine eingereihte
 *      Nachricht verloren.
 *
 * Ungültige Aufrufe (falsche Argumente, unbekanntes Werkzeug) weist der Lauf ab, bevor ein Werkzeug-Haken sie sieht. Die
 * Wache hängt darum auch an der Modellerzeugung: sie merkt sich, welche Aufrufe eine Antwort enthält, und zählt nach der
 * Runde in dieselbe Folge, was den Haken nie erreichte (`nachAntwort`, `nachRunde`). Abzuweisen ist dort nichts; über der
 * Grenze zählt jeder weitere wie eine Abweisung, bis sie anhält.
 *
 * Ein neuer Anstoß von außen setzt die Zählung zurück: eine Nachricht des Menschen (auch seine Antwort auf einen Plan oder
 * eine Freigabe) oder ein Ereignis (Agenda, Webhook, Hub). Sagt der Mensch „noch einmal“, ist derselbe Aufruf wieder der
 * erste, und ein Agent, den die Agenda jede Stunde zum selben Handgriff weckt, wird nicht gebremst. Nur das Ende eines
 * Hintergrundjobs setzt nicht zurück (den hat der Agent selbst gestartet). Ob ein Anstoß kam, liest die Wache nur, wenn sich
 * ein Aufruf zum ersten Mal wiederholt und wenn sie abweisen würde; der gewöhnliche Aufruf kostet einen Vergleich im Speicher.
 *
 * Der Zustand liegt im Speicher (je Gespräch die letzten Signaturen): nach einem Neustart beginnt die Zählung neu. Nur der
 * lokale Einstieg hängt die Wache ein (src/extension.js); der volle Runner kennt sie nicht.
 */
import { createHash } from 'node:crypto';
import { ERZEUGUNG as GenerationTask, WERKZEUG_AUFRUF as ToolTask, eintragSchreiben, gespraechOeffnen, haken as hook, neuesterEintragWo, ruheAbwarten, zugBeenden } from './lauf/index.js';
import { tx } from './i18n.js';

/** Vorgaben; `pi_durable.schleifenwache` in der Konfiguration überschreibt sie einzeln. */
export const SCHLEIFE_VORGABEN = Object.freeze({ an: true, gleich: 3, abfrage: 20, abbruch: 3, erholung: 20 });

/** Aufrufe, deren unmittelbare Wiederholung mit denselben Argumenten nichts Neues bringt oder etwas doppelt anstößt. */
export const STRENG = new Set([
  'hintergrund_starten',
  'hintergrund_stoppen',
  'write',
  'edit',
  'read',
  'grep',
  'find',
  'ls',
  'unteragent',
  'plan_vorlegen',
  'freigabe_bitten',
  'todo',
  'skill_lesen',
  'web_suchen',
]);

/** Längste Folge, die als Schleife erkannt wird (A, A, … bis A, B, C, A, B, C, …). */
const PERIODE_MAX = 3;
/** So viele Gespräche behält die Wache höchstens im Speicher. */
const GESPRAECHE_MAX = 200;

const zahl = (wert, vorgabe, min) => {
  const n = Number(wert);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : vorgabe;
};

/** Die Einstellung mit Vorgaben; Unsinniges fällt auf die Vorgabe zurück. */
export function schleifeEinstellung(roh) {
  const e = roh && typeof roh === 'object' ? roh : {};
  return {
    an: e.an === undefined ? SCHLEIFE_VORGABEN.an : e.an === true,
    gleich: zahl(e.gleich, SCHLEIFE_VORGABEN.gleich, 1),
    abfrage: zahl(e.abfrage, SCHLEIFE_VORGABEN.abfrage, 1),
    abbruch: zahl(e.abbruch, SCHLEIFE_VORGABEN.abbruch, 1),
    erholung: zahl(e.erholung, SCHLEIFE_VORGABEN.erholung, 1),
  };
}

/** JSON mit sortierten Schlüsseln: dieselben Argumente in anderer Reihenfolge sind derselbe Aufruf. */
function stabil(wert) {
  if (Array.isArray(wert)) return `[${wert.map(stabil).join(',')}]`;
  if (wert && typeof wert === 'object') {
    return `{${Object.keys(wert)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stabil(wert[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(wert === undefined ? null : wert);
}

/** Signatur eines Aufrufs: Name und ein kurzer Abdruck der Argumente (eine Datei im Argument bleibt nicht im Speicher). */
export function signatur(call) {
  const name = String(call?.name ?? '');
  return `${name}\n${createHash('sha1').update(stabil(call?.arguments ?? {})).digest('hex').slice(0, 20)}`;
}

const nameVon = (sig) => sig.slice(0, sig.indexOf('\n'));

/** Ein Eintrag, der dem Agenten etwas Neues von außen bringt (siehe `#mensch`). */
export const istAnstoss = (e) => e?.kind === 'fyos.mensch' || (e?.kind === 'fyos.eingang' && e.data?.quelle !== 'job');

/**
 * Wie oft der Block aus den letzten `p` Signaturen am Ende der Folge unmittelbar hintereinander steht (mindestens 1).
 * `folge`: Signaturen, die neueste zuletzt.
 */
export function wiederholungen(folge, p) {
  let treffer = 0;
  for (let i = folge.length - 1; i - p >= 0 && folge[i] === folge[i - p]; i -= 1) treffer += 1;
  return Math.floor(treffer / p) + 1;
}

/**
 * Was der neue Aufruf am Ende von `folge` bedeutet. Geprüft werden Folgen der Länge 1 bis 3.
 * @returns {{wiederholt:boolean, schleife:{periode:number, anzahl:number, grenze:number, namen:string[]}|null}}
 *   `wiederholt`: irgendeine Folge steht mindestens zum zweiten Mal da; `schleife`: die Folge, die ihre Grenze am weitesten
 *   überschreitet (`anzahl` zählt den neuen Aufruf mit), oder null.
 */
export function schleifeIn(folge, { gleich, abfrage }) {
  let schleife = null;
  let wiederholt = false;
  for (let p = 1; p <= PERIODE_MAX && p <= folge.length; p += 1) {
    const anzahl = wiederholungen(folge, p);
    if (anzahl < 2) continue;
    wiederholt = true;
    const namen = folge.slice(-p).map(nameVon);
    const grenze = namen.every((n) => STRENG.has(n)) ? gleich : abfrage;
    if (anzahl > grenze && (!schleife || anzahl - grenze > schleife.anzahl - schleife.grenze)) schleife = { periode: p, anzahl, grenze, namen };
  }
  return { wiederholt, schleife };
}

export class Schleifenwache {
  /**
   * @param {object} o
   * @param {object} [o.einstellung]  `pi_durable.schleifenwache`
   * @param {() => object} [o.harness]  der offene Lauf; ohne ihn weist die Wache nur ab (sie kann keinen Zug beenden)
   * @param {() => string} [o.jetzt]
   */
  constructor({ einstellung, harness = null, jetzt = () => new Date().toISOString() } = {}) {
    this.e = schleifeEinstellung(einstellung);
    this.harness = harness;
    this.jetzt = jetzt;
    /** Gespräch → { folge: string[], wiederholt, geblockt, seitBlock, mensch, nachHalt, gemeldet } */
    this.zustaende = new Map();
    // Platz für die längste Folge an ihrer höchsten Grenze, plus den neuen Aufruf
    this.fenster = PERIODE_MAX * (Math.max(this.e.gleich, this.e.abfrage) + 1) + 1;
    /** Zahlen für Tests: wie oft abgewiesen, wie oft ein ungültiger Aufruf über der Grenze stand, wie oft angehalten. */
    this.stats = { abgewiesen: 0, ungueltig: 0, angehalten: 0 };
  }

  get an() {
    return this.e.an === true;
  }

  #zustand(gespraech) {
    const k = String(gespraech);
    let st = this.zustaende.get(k);
    if (!st) {
      if (this.zustaende.size >= GESPRAECHE_MAX) this.zustaende.delete(this.zustaende.keys().next().value);
      // `mensch`: der Anstoß, der beim letzten Nachsehen der neueste war; `nachHalt`: nach einem Anhalten läuft noch das
      // Abwarten und Melden; `gemeldet`: bei welchem Anstoß der Mensch zuletzt eine Zeile bekam (je Anstoß nur eine)
      // `ausstehend`: Aufrufe der letzten Antwort des Modells, die den Haken noch nicht erreicht haben (Kennung → Signatur)
      st = { folge: [], wiederholt: false, geblockt: 0, seitBlock: 0, mensch: undefined, nachHalt: false, gemeldet: undefined, ausstehend: new Map() };
      this.zustaende.set(k, st);
    }
    return st;
  }

  /**
   * Kennung des neuesten Anstoßes von außen in diesem Gespräch, sonst null: eine Nachricht des Menschen (auch seine Antwort
   * über den Runner) oder ein Ereignis (Agenda, Webhook, Hub). Das Ende eines Hintergrundjobs zählt nicht: den hat der Agent
   * selbst gestartet, und „Job starten, Ende lesen, denselben Job starten“ ist genau die Schleife, die hier enden soll.
   */
  async #mensch(gespraech) {
    try {
      const lauf = this.harness?.();
      const conv = lauf ? await gespraechOeffnen(lauf, gespraech) : null;
      if (!conv) return null;
      const e = await neuesterEintragWo(conv, istAnstoss);
      return e ? String(e.id) : null;
    } catch {
      return null;
    }
  }

  /**
   * Vor einem Aufruf des Modells: `undefined` (ausführen) oder `{ block }` (nicht ausführen, das Modell liest den Text).
   * @param {*} gespraech  Kennung des Gesprächs
   * @param {{name:string, arguments?:object, parent?:object}} call
   */
  async pruefe(gespraech, call) {
    // Ein Aufruf, den ein laufendes Werkzeug selbst macht, ist kein Schritt des Modells.
    if (!this.an || call?.parent) return undefined;
    const st = this.#zustand(gespraech);
    // Dieser Aufruf hat den Haken erreicht (siehe `nachRunde`).
    if (call?.id !== undefined) st.ausstehend.delete(String(call.id));
    const treffer = await this.#zaehle(gespraech, st, signatur(call), false);
    if (!treffer) return undefined;
    const { fund, mal } = treffer;
    this.stats.abgewiesen += 1;
    const was =
      fund.periode === 1
        ? tx(`Derselbe Aufruf (${fund.namen[0]}) mit denselben Argumenten`, `The same call (${fund.namen[0]}) with the same arguments`)
        : tx(`Dieselbe Folge aus ${fund.periode} Aufrufen (${fund.namen.join(', ')})`, `The same sequence of ${fund.periode} calls (${fund.namen.join(', ')})`);
    if (st.geblockt >= this.e.abbruch && this.harness) {
      await this.#anhalten(gespraech, { ...fund, mal });
      return {
        block: tx(
          `SCHLEIFENWACHE: ${was} wurde trotz Abweisung wiederholt. Der Runner hält diesen Zug an. Rufe kein Werkzeug mehr auf.`,
          `LOOP GUARD: ${was} was repeated despite being refused. The runner is stopping this turn. Do not call any more tools.`,
        ),
      };
    }
    const rest = this.e.abbruch - st.geblockt;
    return {
      block:
        tx(
          `SCHLEIFENWACHE: ${was} lief schon ${mal}-mal hintereinander und wird nicht noch einmal ausgeführt; ein weiteres Mal ändert nichts. Arbeite mit dem Ergebnis, das du hast, nimm einen anderen Schritt oder antworte dem Menschen mit Text.`,
          `LOOP GUARD: ${was} already ran ${mal} times in a row and will not run again; one more time changes nothing. Work with the result you have, take a different step, or answer the person in text.`,
        ) +
        (this.harness && rest > 0
          ? tx(` Wiederholst du es noch ${rest}-mal, hält der Runner den Zug an.`, ` If you repeat it ${rest} more time${rest === 1 ? '' : 's'}, the runner stops the turn.`)
          : ''),
    };
  }

  /**
   * Einen Aufruf in die Folge des Gesprächs zählen. → null (er steht in der Folge) oder `{ fund, mal }`: er schließt eine
   * Schleife über der Grenze, steht nicht in der Folge und zählt als Abweisung. `ungueltig`: der Aufruf kam nie zur
   * Ausführung (siehe `nachRunde`); für ihn gilt immer die enge Grenze, denn ein ungültiger Aufruf wird durch Wiederholen
   * nicht gültig.
   */
  async #zaehle(gespraech, st, sig, ungueltig) {
    const folge = [...st.folge, sig];
    const { wiederholt, schleife: fund } = schleifeIn(folge, ungueltig ? { gleich: this.e.gleich, abfrage: this.e.gleich } : this.e);
    // Beginnt eine Wiederholung, merkt sich die Wache, welcher Anstoß von außen gerade der neueste ist.
    if (wiederholt && !st.wiederholt && !fund) st.mensch = await this.#mensch(gespraech);
    if (fund) {
      const mensch = await this.#mensch(gespraech);
      if (mensch !== st.mensch && st.mensch !== undefined) {
        // Seither kam ein Anstoß von außen: die Zählung beginnt mit diesem Aufruf neu.
        st.mensch = mensch;
        st.folge = [sig];
        st.wiederholt = false;
        st.geblockt = 0;
        st.seitBlock = 0;
        return null;
      }
      st.mensch = mensch;
      st.geblockt += 1;
      st.seitBlock = 0;
      return { fund, mal: fund.anzahl - 1 };
    }
    st.folge = folge.length > this.fenster ? folge.slice(-this.fenster) : folge;
    st.wiederholt = wiederholt;
    st.seitBlock += 1;
    if (st.geblockt > 0 && st.seitBlock >= this.e.erholung) st.geblockt = 0;
    return null;
  }

  /** Nach jeder Antwort des Modells: welche Aufrufe sie enthält. `nachRunde` sieht daran, welche den Haken nie erreichten. */
  nachAntwort(gespraech, nachricht) {
    if (!this.an) return;
    const st = this.#zustand(gespraech);
    st.ausstehend.clear();
    for (const b of Array.isArray(nachricht?.content) ? nachricht.content : []) {
      if (b?.type === 'toolCall' && b.id !== undefined) st.ausstehend.set(String(b.id), signatur({ name: b.name, arguments: b.arguments }));
    }
  }

  /**
   * Nach der Runde: Aufrufe, die den Haken nie erreichten, weil der Lauf sie vorher abwies (ungültige Argumente, unbekanntes
   * Werkzeug). Das Modell liest dazu schon den Fehler des Laufs; abzuweisen ist nichts mehr. Sie zählen aber in die Folge,
   * und wiederholt das Modell denselben ungültigen Aufruf über die Grenze hinaus, hält die Wache den Zug an. Aus diesem
   * Haken heraus kann der Zug nicht auf sein eigenes Ende warten: beendet wird er von außen, sobald der Haken zurück ist.
   */
  async nachRunde(gespraech) {
    if (!this.an) return;
    const st = this.#zustand(gespraech);
    const rest = [...st.ausstehend.values()];
    st.ausstehend.clear();
    for (const sig of rest) {
      const treffer = await this.#zaehle(gespraech, st, sig, true);
      if (!treffer) continue;
      this.stats.ungueltig += 1;
      if (st.geblockt >= this.e.abbruch && this.harness) {
        setTimeout(() => void this.#anhalten(gespraech, { ...treffer.fund, mal: treffer.mal }), 0);
        return;
      }
    }
  }

  /**
   * Den Zug beenden. Die Marke setzt die Wache noch im Haken (danach kann der Zug in keine weitere Runde gehen; ein später
   * Zeitgeber käme nie dran, solange das Modell ohne Pause antwortet). Warten, bis er ruht, den Menschen unterrichten und
   * zustellen, was hinter dem Zug wartet, geschieht danach, ohne den Haken aufzuhalten: der Zug endet erst, wenn dieser
   * Aufruf abgewiesen ist. Läuft das Abwarten schon (ein Ereignis hat inzwischen einen neuen Zug begonnen, der wieder in
   * die Schleife ging), wird nur der neue Zug beendet.
   */
  async #anhalten(gespraech, fund) {
    const st = this.#zustand(gespraech);
    let conv = null;
    try {
      const lauf = this.harness?.();
      conv = lauf ? await gespraechOeffnen(lauf, gespraech) : null;
      if (conv) await zugBeenden(lauf, conv, { abwarten: false });
    } catch (grund) {
      console.error(`[fyos-runner] Schleifenwache: Zug nicht angehalten: ${String(grund?.message ?? grund).split('\n')[0]}`);
      return;
    }
    if (!conv || st.nachHalt) return;
    st.nachHalt = true;
    void this.#nachHalt(gespraech, conv, fund);
  }

  async #nachHalt(gespraech, conv, fund) {
    const st = this.#zustand(gespraech);
    try {
      await ruheAbwarten(conv);
      this.stats.angehalten += 1;
      const werkzeug = fund.namen.join(', ');
      // Je Anstoß von außen eine Zeile für den Menschen. Weckt das Ende eines Jobs den Agenten und er geht wieder in dieselbe
      // Schleife, wird er wieder angehalten, aber nicht noch einmal gemeldet; der Eintrag ohne Satz stellt nur zu, was wartet.
      const sichtbar = st.gemeldet === undefined || st.gemeldet !== st.mensch;
      if (sichtbar) st.gemeldet = st.mensch;
      const satz =
        fund.periode === 1
          ? tx(
              `Angehalten: der Agent wiederholte denselben Aufruf (${werkzeug}) immer wieder, zuletzt ${fund.mal}-mal hintereinander. Schreib ihm, wie es weitergehen soll.`,
              `Stopped: the agent kept repeating the same call (${werkzeug}), ${fund.mal} times in a row at last. Tell it how to go on.`,
            )
          : tx(
              `Angehalten: der Agent wiederholte dieselbe Folge von Aufrufen (${werkzeug}) immer wieder, zuletzt ${fund.mal}-mal hintereinander. Schreib ihm, wie es weitergehen soll.`,
              `Stopped: the agent kept repeating the same sequence of calls (${werkzeug}), ${fund.mal} times in a row at last. Tell it how to go on.`,
            );
      await eintragSchreiben(conv, {
        zustellen: true,
        eintrag: { art: 'fyos.hinweis', daten: { art: 'schleife', werkzeug, folge: fund.periode, anzahl: fund.mal, zeit: this.jetzt(), ...(sichtbar ? { text: satz } : {}) } },
      });
    } catch (grund) {
      console.error(`[fyos-runner] Schleifenwache: Hinweis nach dem Anhalten nicht geschrieben: ${String(grund?.message ?? grund).split('\n')[0]}`);
    } finally {
      st.nachHalt = false;
      st.geblockt = 0;
      st.seitBlock = 0;
    }
  }
}

/**
 * Die Haken der Wache: vor jedem Werkzeugaufruf (als erster in der Reihe, damit sie auch zählt, was ein späterer Haken
 * abweist) und an der Modellerzeugung (welche Aufrufe eine Antwort enthält, und nach der Runde, welche nie zur Prüfung kamen).
 */
export function schleifenHaken(wache) {
  return [
    hook(ToolTask, {
      beforeTool: async (call, api) => wache.pruefe(api.conversationId, call),
    }),
    hook(GenerationTask, {
      afterResponse: (nachricht, api) => wache.nachAntwort(api.conversationId, nachricht),
      afterTools: (_antwort, _ergebnisse, api) => wache.nachRunde(api.conversationId),
    }),
  ];
}
