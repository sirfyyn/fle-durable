/**
 * aufgabenliste.js — die Aufgabenliste, die der Agent bei mehrschrittiger Arbeit selbst führt (Lücke L5, Paket A2 in
 * docs/current/FYOS-AGENT-LOKAL-PLAN.md; Vorlage: das pi-Beispiel `todo.ts`).
 *
 *   todo {eintraege: [{text, zustand}]}   setzt die ganze Liste neu; zustand: offen | laeuft | fertig; leere Liste räumt ab
 *
 * Die Liste liegt je Gespräch im Dokument `Aufgabenliste` (documents.js). Die Oberfläche liest sie über
 * `GET /api/gespraech/<id>/aufgaben` und mit der Ansicht; im Systemtext steht sie nicht (er bliebe sonst nach jeder
 * Änderung nicht im Prompt-Cache). Das Modell sieht den Stand im Ergebnis seines Aufrufs.
 */
import { Schema as Type, werkzeug as defineTool } from './lauf/index.js';
import { Aufgabenliste } from './documents.js';
import { tx } from './i18n.js';

export const EINTRAEGE_MAX = 40;
export const TEXT_MAX = 240;
const textErgebnis = (text, details) => ({ output: [{ type: 'text', text: String(text ?? '') }], ...(details ? { details } : {}) });

/** Was Modelle für die drei Zustände schreiben; alles andere gilt als offen und wird gemeldet. */
const ZUSTAND = new Map([
  ['offen', 'offen'], ['pending', 'offen'], ['todo', 'offen'], ['open', 'offen'], ['not_started', 'offen'], ['', 'offen'],
  ['laeuft', 'laeuft'], ['läuft', 'laeuft'], ['in_progress', 'laeuft'], ['in arbeit', 'laeuft'], ['doing', 'laeuft'], ['running', 'laeuft'], ['aktiv', 'laeuft'],
  ['fertig', 'fertig'], ['completed', 'fertig'], ['done', 'fertig'], ['erledigt', 'fertig'], ['complete', 'fertig'],
]);

/**
 * Rohe Einträge des Modells in die gespeicherte Form bringen.
 * @returns {{eintraege: Array<{text: string, zustand: 'offen'|'laeuft'|'fertig'}>, hinweise: string[]}}
 */
export function normalisieren(roh) {
  const hinweise = [];
  if (!Array.isArray(roh)) return { eintraege: [], hinweise: [tx('eintraege muss eine Liste sein; die Liste ist jetzt leer.', 'eintraege must be a list; the list is empty now.')] };
  const eintraege = [];
  let unbekannt = 0;
  let leer = 0;
  for (const e of roh.slice(0, EINTRAEGE_MAX)) {
    const text = String((typeof e === 'string' ? e : e?.text) ?? '').replace(/\s+/g, ' ').trim();
    if (!text) {
      leer++;
      continue;
    }
    const z = String((typeof e === 'string' ? '' : e?.zustand ?? e?.status ?? e?.state) ?? '').trim().toLowerCase();
    if (!ZUSTAND.has(z)) unbekannt++;
    eintraege.push({ text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text, zustand: ZUSTAND.get(z) ?? 'offen' });
  }
  if (roh.length > EINTRAEGE_MAX) hinweise.push(tx(`Nur die ersten ${EINTRAEGE_MAX} Einträge zählen.`, `Only the first ${EINTRAEGE_MAX} entries count.`));
  if (leer) hinweise.push(tx(`${leer} Einträge ohne Text ausgelassen.`, `${leer} entries without text left out.`));
  if (unbekannt) hinweise.push(tx(`${unbekannt} Einträge mit unbekanntem Zustand gelten als offen (erlaubt: offen, laeuft, fertig).`, `${unbekannt} entries with an unknown state count as offen (allowed: offen, laeuft, fertig).`));
  if (eintraege.filter((e) => e.zustand === 'laeuft').length > 1) hinweise.push(tx('Mehr als ein Eintrag läuft; üblich ist genau einer.', 'More than one entry is running; usually exactly one is.'));
  return { eintraege, hinweise };
}

export function zaehlen(eintraege) {
  const z = { fertig: 0, laeuft: 0, offen: 0 };
  for (const e of eintraege) z[e.zustand] += 1;
  return z;
}

/** Die Liste als Text, wie das Modell sie im Ergebnis sieht. */
export function darstellen(eintraege) {
  const zeichen = { fertig: '[x]', laeuft: '[>]', offen: '[ ]' };
  return eintraege.map((e) => `${zeichen[e.zustand]} ${e.text}`).join('\n');
}

export function todoWerkzeuge() {
  const todo = defineTool({
    name: 'todo',
    description: tx(
      'Führt deine Aufgabenliste für dieses Gespräch; der Mensch sieht sie. Setzt die GANZE Liste neu: jeden Eintrag mit text und zustand ' +
        '(offen, laeuft, fertig). Hat die Arbeit mehr als zwei Schritte, lege zuerst alle Schritte an, genau einer „laeuft“. ' +
        'Rufe das Werkzeug nach jedem erledigten Schritt wieder auf. Eine leere Liste räumt ab.',
      'Keeps your task list for this conversation; the person sees it. Sets the WHOLE list anew: every entry with text and zustand (state: ' +
        'offen = open, laeuft = running, fertig = done). If the work has more than two steps, first create all steps, exactly one "laeuft". ' +
        'Call the tool again after every finished step. An empty list clears it.',
    ),
    parameters: Type.Object({
      eintraege: Type.Array(
        Type.Object({
          text: Type.String({ maxLength: 400, description: tx('Der Schritt, kurz und als Tätigkeit', 'The step, short, as an activity') }),
          zustand: Type.Optional(Type.String({ description: 'offen | laeuft | fertig' })),
        }),
        { maxItems: 200 },
      ),
    }),
    replay: 'safe',
    execute: async (p, api, context) => {
      const { eintraege, hinweise } = normalisieren(p?.eintraege);
      await api.commit(async (t) => {
        const doc = await t.doc(Aufgabenliste, api.conversationId);
        doc.eintraege = eintraege;
        doc.geaendert = Date.now();
      }, context);
      const z = zaehlen(eintraege);
      const kopf = eintraege.length
        ? tx(`Aufgabenliste: ${eintraege.length} Einträge (${z.fertig} fertig, ${z.laeuft} läuft, ${z.offen} offen).`, `Task list: ${eintraege.length} entries (${z.fertig} done, ${z.laeuft} running, ${z.offen} open).`)
        : tx('Aufgabenliste ist leer.', 'Task list is empty.');
      return textErgebnis([kopf, darstellen(eintraege), ...hinweise].filter(Boolean).join('\n'), { eintraege, ...z });
    },
  });
  return [todo];
}
