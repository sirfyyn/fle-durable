/**
 * kurzverdichtung.js — die Verdichtung des Gesprächs selbst anfordern: kurz, ohne Denken, mit fester Gliederung.
 *
 * Warum (Besitzer 11.11.2026, gemessen am Produktionsverkehr von 16:51 bis 18:09): Die Bibliothek fragt die Zusammenfassung mit
 * der Denkstufe des Gesprächs an und erlaubt `min(0,8 × Reserve, maxTokens)`. Katy schrieb dafür 13.577 bis 20.023 Tokens
 * in 100 bis 119 s, für Stücke von 27.000 bis 40.000 Tokens. Danach war das Gespräch wieder rund 70.000 Tokens groß und
 * stand nach 40.000 neuen Tokens erneut an der Schwelle: fünf Zyklen in 78 Minuten, rund 21 % der Zeit.
 *
 * Der Haken `beforeCompact` der Bibliothek darf die Zusammenfassung selbst liefern. Hier: ein eigener Modellaufruf ohne
 * Denken (`chat_template_kwargs.enable_thinking: false`), mit knapper Gliederung und harter Grenze (`maxTokens`). Liefert der Aufruf nichts Brauchbares (Fehler,
 * Abbruch, an der Grenze abgeschnitten, zu kurz), gibt der Haken nichts zurück und die Bibliothek verdichtet wie bisher.
 *
 * Fortsetzung (`fortsetzung: true`, Besitzer 26.11.2026 Nr. 1285): Der eigene Text mit eigenem Systemkopf teilt mit dem Prompt-Cache
 * nichts. Kate rechnete dafür je Verdichtung 21–37k Token neu, 11–20 s (24.–26.11.: 7 Verdichtungen, 117,7 s;
 * _dropzone/kate-tempo/ERGEBNIS-NEUPREFILL-20261126.md). Mit `fortsetzung` geht der Auftrag als letzte Nutzernachricht an das
 * laufende Gespräch, mit demselben Kopf, denselben Werkzeugen und demselben Slot. Dann rechnet Kate nur den Auftrag neu.
 * Das Denken schließt eine Assistenten-Vorgabe `## Auftrag` (dazu `tool_choice: "none"`, siehe `fortsetzungsKoerper`).
 * `enable_thinking: false` ginge hier nicht, weil Kates Vorlage damit schon den Systemkopf ändert (Zeile „Reasoning effort …“,
 * Abweichung ab Zeichen 19, gemessen mit /apply-template).
 * Scheitert die Fortsetzung, versucht der Haken den eigenen Text wie bisher, danach die Bibliothek.
 *
 * Einstellung `pi_durable.verdichtung.kurz`: `{ an, max_tokens, werkzeug_zeichen, min_zeichen, fortsetzung }`. Vorgabe aus.
 * Zähler für `/zustand` in `zaehler`.
 */
import { AGENT, VERDICHTUNG, haken } from './lauf/index.js';
import { modellRef } from './models.js';
import { bestimmeAufrufer, markiere } from './aufrufer.js';
import { AgentMeta } from './documents.js';
import { KONTEXT_ZUSCHLAG } from './provider-kette.js';

export const KURZ_VORGABE = { an: false, max_tokens: 4500, werkzeug_zeichen: 1500, min_zeichen: 400, fortsetzung: false };

/** Platz, der neben Gespräch und Antwort im Fenster frei bleiben muss, damit die Fortsetzung sicher passt (Token). */
export const FORTSETZUNG_PUFFER = 4096;

// Der erste Satz bleibt der der Bibliothek: daran erkennen Aufruferkopf und Tor den Zusammenfasser (aufrufer.js).
export const KURZ_SYSTEM =
  'You are a context summarization assistant. Du verdichtest ein Gespräch zwischen Besitzer, eingehenden Ereignissen und der Agentin ' +
  'Persona zu einem knappen Übergabestand. Setze das Gespräch nicht fort, beantworte keine Frage daraus, rufe kein Werkzeug auf. ' +
  'Gib nur den Übergabestand aus.';

const GLIEDERUNG = [
  'Genau diese Gliederung:',
  '## Auftrag',
  '(1 bis 3 Sätze: woran wird gearbeitet, für wen)',
  '## Erledigt',
  '(Stichpunkte, je eine Zeile)',
  '## Offen und nächster Schritt',
  '(nummeriert, höchstens 8; das Erste ist der nächste Handgriff)',
  '## Entscheidungen und Regeln von Besitzer',
  '(nur was in diesem Stück neu fiel, knapp, möglichst im Wortlaut)',
  '## Wichtige Bezüge',
  '(Pfade, Vorgänge, Dienste, Zahlen; höchstens 15 Zeilen)',
];

export const KURZ_AUFTRAG = [
  'Schreibe den Übergabestand, mit dem Persona nahtlos weiterarbeiten kann. Höchstens 900 Wörter.',
  'Keine Werkzeugausgaben und keine längeren Texte wiederholen; nenne stattdessen Pfade, Vorgangsnummern, Befehle, Dienste und Zahlen exakt.',
  'Steht am Anfang schon ein früherer Stand, übernimm daraus nur, was noch gilt, und falte das Neue hinein.',
  '',
  ...GLIEDERUNG,
].join('\n');

/** Der Auftrag als letzte Nutzernachricht im laufenden Gespräch (Fortsetzung). Persona liest ihn selbst, daher „du“. */
export const FORTSETZUNG_AUFTRAG = [
  '<verdichtung>',
  'Kein Auftrag von Besitzer und kein Ereignis: Der Runner verdichtet jetzt deinen Verlauf. Setze die Arbeit nicht fort, beantworte',
  'keine Frage daraus und rufe kein Werkzeug auf. Antworte nur mit dem Übergabestand.',
  '',
  'Schreibe den Übergabestand des ganzen bisherigen Gesprächs, mit dem du nach der Verdichtung nahtlos weiterarbeitest. Die',
  'letzten Nachrichten bleiben danach wörtlich stehen; der Stand ersetzt alles davor. Höchstens 900 Wörter.',
  'Keine Werkzeugausgaben und keine längeren Texte wiederholen; nenne stattdessen Pfade, Vorgangsnummern, Befehle, Dienste und Zahlen exakt.',
  'Steht am Anfang schon ein früherer Stand, übernimm daraus nur, was noch gilt, und falte das Neue hinein.',
  '',
  ...GLIEDERUNG,
  '</verdichtung>',
].join('\n');

const text = (inhalt) =>
  typeof inhalt === 'string'
    ? inhalt
    : Array.isArray(inhalt)
      ? inhalt.flatMap((c) => (c?.type === 'text' && typeof c.text === 'string' ? [c.text] : [])).join('\n')
      : '';

const kuerzen = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[… ${s.length - n} Zeichen gekürzt]` : s);

/** Das zu verdichtende Stück als Text: Nutzer, Assistent (Text und Aufrufe), Werkzeugergebnisse gekürzt. Kein Denken. */
export function gespraechAlsText(messages, werkzeugZeichen = KURZ_VORGABE.werkzeug_zeichen) {
  const teile = [];
  for (const m of messages ?? []) {
    if (m?.role === 'user') {
      const t = text(m.content).trim();
      if (t) teile.push(`[Nutzer]: ${t}`);
    } else if (m?.role === 'assistant') {
      const inhalt = Array.isArray(m.content) ? m.content : [];
      const t = inhalt.flatMap((c) => (c?.type === 'text' && c.text ? [c.text] : [])).join('\n').trim();
      const rufe = inhalt.flatMap((c) =>
        c?.type === 'toolCall' ? [`${c.name}(${kuerzen(JSON.stringify(c.arguments ?? {}), 600)})`] : [],
      );
      if (t) teile.push(`[Persona]: ${t}`);
      if (rufe.length) teile.push(`[Persona ruft auf]: ${rufe.join('; ')}`);
    } else if (m?.role === 'toolResult') {
      const t = text(m.content).trim();
      if (t) teile.push(`[Ergebnis${m.isError ? ' (Fehler)' : ''}]: ${kuerzen(t, werkzeugZeichen)}`);
    }
  }
  return teile.join('\n\n');
}

/** Einstellung aus der Konfiguration, mit Vorgaben und Grenzen. */
export function kurzEinstellung(cfg) {
  const roh = cfg?.pi_durable?.verdichtung?.kurz;
  const k = roh && typeof roh === 'object' ? roh : roh === true ? { an: true } : {};
  const zahl = (v, vorgabe, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : vorgabe;
  };
  return {
    an: k.an === true,
    max_tokens: zahl(k.max_tokens, KURZ_VORGABE.max_tokens, 500, 16000),
    werkzeug_zeichen: zahl(k.werkzeug_zeichen, KURZ_VORGABE.werkzeug_zeichen, 200, 8000),
    min_zeichen: zahl(k.min_zeichen, KURZ_VORGABE.min_zeichen, 0, 4000),
    fortsetzung: k.fortsetzung === true,
  };
}

/**
 * Die Nachrichten der Fortsetzung: das laufende Gespräch, wie ein Zug es schickt, dahinter der Auftrag. Die Art des Aufrufers
 * kommt aus dem Gespräch ohne den Auftrag, damit die Anfrage auf denselben Slot geht wie die Züge (Tor: `persona-haupt`/`arbeit`
 * → Slot 0); als `zusammenfasser` landete sie auf einem anderen Slot und fände dort nichts.
 */
export function fortsetzungsNachrichten(gespraech, { meta = null, instructions = null, jetzt = Date.now() } = {}) {
  const schwerpunkt = instructions ? `\n\nZusätzlicher Schwerpunkt: ${instructions}` : '';
  const art = bestimmeAufrufer({ meta, messages: gespraech });
  const auftrag = { role: 'user', content: [{ type: 'text', text: `${FORTSETZUNG_AUFTRAG}${schwerpunkt}` }], timestamp: jetzt };
  return markiere([...gespraech, auftrag], art);
}

/** Zeichen je Token für die Schätzung ohne Serverzahl: vorsichtig (Kate, deutscher Text und JSON: gemessen ≈ 2,7). */
const ZEICHEN_JE_TOKEN = 2.5;
/** Token je Bild in der Schätzung ohne Serverzahl. */
const TOKEN_JE_BILD = 1600;

/** Der Text einer Nachricht, wie er in den Prompt geht (Text, Denken, Aufrufe), ohne Bilder und Metadaten; Bilder zählen extra. */
function nachrichtGroesse(m) {
  const inhalt = typeof m?.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m?.content) ? m.content : [];
  let zeichen = 0;
  let bilder = 0;
  for (const c of inhalt) {
    if (c?.type === 'text') zeichen += String(c.text ?? '').length;
    else if (c?.type === 'thinking') zeichen += String(c.thinking ?? '').length;
    else if (c?.type === 'toolCall') zeichen += String(c.name ?? '').length + JSON.stringify(c.arguments ?? {}).length;
    else if (c?.type === 'image') bilder += 1;
  }
  return { zeichen, bilder };
}

/**
 * Die Größe des laufenden Gesprächs in Token, für die Fensterprüfung der Fortsetzung. Maßgeblich ist die letzte Antwort mit
 * Verbrauch (`usage.totalTokens` = Prompt dieses Aufrufs plus Antwort, vom Server gezählt); nur was danach kam, wird nach Text
 * geschätzt. Ohne Serverzahl alles nach Text, dazu der Zuschlag für Kopf und Werkzeuge.
 * Warum nicht `schaetzeTokens` (JSON-Länge / 3,3): Am 26.11. 09:26 schätzte es ≈ 348.527 Token für ein Gespräch, dessen Prompt der
 * Server mit ≈ 111.000 zählte; die Fortsetzung fiel deshalb aus.
 */
export function kontextTokens(nachrichten) {
  const liste = Array.isArray(nachrichten) ? nachrichten : [];
  const schaetzen = (teil) => {
    let zeichen = 0;
    let bilder = 0;
    for (const m of teil) {
      const g = nachrichtGroesse(m);
      zeichen += g.zeichen;
      bilder += g.bilder;
    }
    return Math.ceil(zeichen / ZEICHEN_JE_TOKEN) + bilder * TOKEN_JE_BILD;
  };
  for (let i = liste.length - 1; i >= 0; i--) {
    const u = liste[i]?.role === 'assistant' ? liste[i].usage : null;
    const gezaehlt = Number(u?.totalTokens) || 0;
    if (gezaehlt > 0) return gezaehlt + schaetzen(liste.slice(i + 1));
  }
  return schaetzen(liste) + KONTEXT_ZUSCHLAG;
}

/** Der Anfang der Antwort, den die Fortsetzung vorgibt (Assistenten-Vorgabe, llama-server `continue_final_message`). */
export const FORTSETZUNG_VORGABE = '## Auftrag\n';

/**
 * Der Anfragekörper der Fortsetzung. Am 26.11. 08:50 antwortete Kate auf den Auftrag mit einem Werkzeugaufruf (sie steckte
 * mitten in einer Werkzeugkette). Zwei Sperren, die den Prompt bis zum Auftrag nicht ändern (gemessen mit /apply-template):
 *  - `tool_choice: "none"`: Die Werkzeugliste bleibt im Kopf, der Server erwartet aber keinen Aufruf.
 *  - Eine Assistenten-Vorgabe `## Auftrag`: Kates Vorlage rendert sie als `<think>\n\n</think>\n\n## Auftrag\n`. Das schließt das
 *    Denken (statt `thinking_budget_tokens`) und setzt die Antwort auf den Übergabestand.
 * Probe am Server: Antwort beginnt mit der Vorgabe, kein Denkteil, kein Aufruf, obwohl der Kopf Werkzeuge verlangt.
 */
export const fortsetzungsKoerper = (koerper) => ({
  ...koerper,
  tool_choice: 'none',
  messages: [...(Array.isArray(koerper?.messages) ? koerper.messages : []), { role: 'assistant', content: FORTSETZUNG_VORGABE }],
});

/** Der Server liefert die Vorgabe meist mit; fehlt sie (etwa im Strom), steht sie wieder vorn. */
export const mitVorgabe = (summary) => (summary.startsWith(FORTSETZUNG_VORGABE.trim()) ? summary : `${FORTSETZUNG_VORGABE}${summary}`);

/** Zähler seit dem Start (für `/zustand` und Tests). */
export const zaehler = {
  versucht: 0,
  geliefert: 0,
  rueckfall: 0,
  fortsetzung: 0,
  fortsetzung_rueckfall: 0,
  letzter_grund: null,
  letzte_ms: 0,
  letzte_zeichen: 0,
  quelle_zeichen: 0,
};

/** Prüft eine Antwort; liefert den Text oder einen Grund (`{ grund }`). */
function pruefen(antwort, minZeichen, umformen = (s) => s) {
  if (antwort?.stopReason !== 'stop') return { grund: `Antwort endete mit ${antwort?.stopReason ?? 'nichts'}` };
  if ((antwort.content ?? []).some((c) => c?.type === 'toolCall')) return { grund: 'Antwort enthielt einen Werkzeugaufruf' };
  const roh = text(antwort.content).trim();
  const summary = roh ? umformen(roh) : roh;
  if (summary.length < minZeichen) return { grund: `Antwort zu kurz (${summary.length} Zeichen)` };
  if (!summary.includes('## ')) return { grund: 'Antwort ohne Gliederung' };
  return { summary };
}

/**
 * Der Haken. `jetzt` und `log` sind für Tests ersetzbar. Gibt `{ summary }` zurück oder nichts (dann verdichtet die Bibliothek).
 */
export function kurzverdichtungHaken({ cfg, log = (z) => console.log(z), jetzt = () => Date.now(), merken = null } = {}) {
  const e = kurzEinstellung(cfg);
  if (!e.an) return null;
  // `merken(summary, {jetzt, gespraech})`: die gelieferte Zusammenfassung zusätzlich ins Gedächtnis (persona/erinnern.js, Nr. 1294).
  // Läuft im Hintergrund; ein Fehler dort hält die Verdichtung nie auf.
  const ablegen = (summary, gespraech) => {
    if (typeof merken !== 'function') return;
    Promise.resolve()
      .then(() => merken(summary, { jetzt: jetzt(), gespraech }))
      .then((n) => log(`[fyos-kurzverdichtung] ${n ?? 0} Abschnitt(e) ins Gedächtnis`))
      .catch((f) => log(`[fyos-kurzverdichtung] Gedächtnis: ${String(f?.message ?? f).slice(0, 120)}`));
  };
  const rueckfall = (grund) => {
    zaehler.rueckfall += 1;
    zaehler.letzter_grund = grund;
    log(`[fyos-kurzverdichtung] Rückfall auf die Bibliothek: ${grund}`);
    return undefined;
  };
  const geliefert = (summary, quelleZeichen, t0, weg, grund, gespraech = null) => {
    zaehler.geliefert += 1;
    zaehler.letzter_grund = null;
    zaehler.letzte_ms = jetzt() - t0;
    zaehler.letzte_zeichen = summary.length;
    zaehler.quelle_zeichen = quelleZeichen;
    log(`[fyos-kurzverdichtung] geliefert${weg}: ${summary.length} Zeichen aus ${quelleZeichen} in ${zaehler.letzte_ms} ms (${grund ?? 'ohne Grund'})`);
    ablegen(summary, gespraech);
    return { summary };
  };

  /** Die Fortsetzung; liefert `{ summary, quelle }` oder `{ grund }`. Wirft nicht. */
  const fortsetzen = async (verdichtung, api, context, modell, t0) => {
    if (verdichtung.reason === 'overflow') return { grund: 'Überlauf: das Gespräch passt schon nicht mehr' };
    let gespraech;
    try {
      gespraech = (await api.context(api.conversationId, context))?.messages ?? [];
    } catch (fehler) {
      return { grund: `Gespräch nicht lesbar: ${String(fehler?.message ?? fehler).slice(0, 120)}` };
    }
    if (!gespraech.length) return { grund: 'leeres Gespräch' };
    const geschaetzt = kontextTokens(gespraech);
    const fenster = Number(modell.contextWindow) || 0;
    if (fenster > 0 && geschaetzt + e.max_tokens + FORTSETZUNG_PUFFER > fenster) {
      return { grund: `passt nicht ins Fenster (≈ ${geschaetzt} von ${fenster} Token)` };
    }
    let meta = null;
    try {
      meta = (await api.snapshot(AgentMeta, api.conversationId, context)) ?? null;
    } catch {
      meta = null;
    }
    const messages = fortsetzungsNachrichten(gespraech, { meta, instructions: verdichtung.instructions, jetzt: t0 });
    let antwort;
    try {
      antwort = await api.models.completeSimple(modell, { messages }, {
        maxTokens: e.max_tokens,
        onPayload: fortsetzungsKoerper,
        ...(api.signal ? { signal: api.signal } : {}),
      });
    } catch (fehler) {
      return { grund: `Fehler: ${String(fehler?.message ?? fehler).slice(0, 160)}` };
    }
    const p = pruefen(antwort, e.min_zeichen, mitVorgabe);
    return p.grund ? p : { summary: p.summary, quelle: geschaetzt };
  };

  return haken(VERDICHTUNG, {
    beforeCompact: async (verdichtung, api, context) => {
      zaehler.versucht += 1;
      const t0 = jetzt();
      try {
        let ref = null;
        try {
          ref = (await api.snapshot(AGENT, api.conversationId, context))?.model ?? null;
        } catch {
          ref = null;
        }
        ref = ref ?? modellRef(cfg);
        const modell = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
        if (!modell) return rueckfall('kein Modell');
        if (e.fortsetzung) {
          const f = await fortsetzen(verdichtung, api, context, modell, t0);
          if (f.summary) {
            zaehler.fortsetzung += 1;
            return geliefert(f.summary, f.quelle, t0, ' (Fortsetzung, Quelle in Token)', verdichtung.reason, api.conversationId ?? null);
          }
          zaehler.fortsetzung_rueckfall += 1;
          log(`[fyos-kurzverdichtung] Fortsetzung nicht genommen: ${f.grund}; eigener Text`);
        }
        const quelle = gespraechAlsText(verdichtung.messages, e.werkzeug_zeichen);
        if (!quelle) return rueckfall('nichts zu verdichten');
        const schwerpunkt = verdichtung.instructions ? `\n\nZusätzlicher Schwerpunkt: ${verdichtung.instructions}` : '';
        const messages = [
          { role: 'system', content: KURZ_SYSTEM, timestamp: t0 },
          { role: 'user', content: [{ type: 'text', text: `<gespraech>\n${quelle}\n</gespraech>\n\n${KURZ_AUFTRAG}${schwerpunkt}` }], timestamp: t0 },
        ];
        // Ohne Denken: Katys Vorlage denkt von selbst, das Modell ist dem Runner als `reasoning: false` bekannt und die
        // Bibliothek schickt deshalb keinen Schalter. `onPayload` setzt ihn im Anfragekörper (llama-server: chat_template_kwargs).
        const antwort = await api.models.completeSimple(modell, { messages }, {
          cacheRetention: 'none',
          maxTokens: e.max_tokens,
          onPayload: (koerper) => ({ ...koerper, chat_template_kwargs: { ...(koerper?.chat_template_kwargs ?? {}), enable_thinking: false } }),
        });
        const p = pruefen(antwort, e.min_zeichen);
        if (p.grund) return rueckfall(p.grund);
        return geliefert(p.summary, quelle.length, t0, '', verdichtung.reason, api.conversationId ?? null);
      } catch (fehler) {
        return rueckfall(`Fehler: ${String(fehler?.message ?? fehler).slice(0, 160)}`);
      }
    },
  });
}
