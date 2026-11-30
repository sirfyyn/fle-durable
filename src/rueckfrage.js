/**
 * rueckfrage.js — der Runner fragt den Menschen selbst, und der Werkzeugaufruf wartet auf die Antwort (lokaler Einstieg,
 * Paket A4 in docs/current/FYOS-AGENT-LOKAL-PLAN.md).
 *
 * Bisher sperrte die Wache einen zerstörenden Aufruf, das Modell musste mit `freigabe_bitten` fragen und seinen Zug
 * beenden, die Entscheidung weckte es, und es wiederholte den Aufruf: drei Modellanfragen mehr je Freigabe. Die Rückfrage
 * legt die Freigabe selbst an (sichtbar wie jede andere: Karte im Verlauf, Zahl im Kopf), wartet im Haken und lässt den
 * Aufruf nach „Erlauben“ einfach laufen. Lehnt der Mensch ab, bekommt das Modell die Ablehnung als Ergebnis.
 *
 * Ein Haken darf nicht schreiben (HookApi hat kein `commit`); die Freigabe schreibt darum der Lauf (`harness().commit`).
 * Die Kennung liegt in einer Notiz des Aufrufs (`api.memo`): nach einem Neustart findet der wiederholte Haken dieselbe
 * Freigabe und wartet weiter oder nimmt die Entscheidung, die inzwischen fiel.
 */
import { randomUUID } from 'node:crypto';
import { KONTEXT } from './lauf/index.js';
import { AgentMeta, Freigaben, neueFreigabe } from './documents.js';
import { tx } from './i18n.js';

const MEMO_ID = 'rueckfrage_id';
const MEMO_OK = 'rueckfrage_ok';
/** Länger wartet kein Aufruf: danach gilt die Rückfrage als nicht beantwortet (der Aufruf wird abgewiesen). */
export const RUECKFRAGE_FRIST_MS = 12 * 60 * 60 * 1000;

const schlafen = (ms, signal) =>
  new Promise((fertig) => {
    const ende = () => {
      clearTimeout(t);
      signal?.removeEventListener?.('abort', ende);
      fertig();
    };
    const t = setTimeout(ende, ms);
    t.unref?.();
    signal?.addEventListener?.('abort', ende, { once: true });
  });

/** Hat der Mensch diesem Aufruf schon zugestimmt (ein früherer Haken hat gefragt)? Dann fragt kein zweiter. */
export async function schonErlaubt(api, context) {
  try {
    return (await api.memo(MEMO_OK, context)) === true;
  } catch {
    return false;
  }
}

/** Gilt für diese Sitzung schon eine Zustimmung „für die Sitzung“ zu diesem Schlüssel (AgentMeta.erlaubnisse)? */
export function sitzungErlaubt(meta, schluessel) {
  return Boolean(schluessel) && Array.isArray(meta?.erlaubnisse) && meta.erlaubnisse.includes(String(schluessel));
}

/**
 * Fragt den Menschen und wartet. → { status: 'erteilt' | 'abgelehnt' | 'abgebrochen' | 'frist', notiz, id }
 *
 * @param harness  () => der offene Lauf
 * @param api, context  wie im Haken
 * @param frage  { aktion, kontext, risiko, werkzeug, befehl, zerstoererisch, regel, sitzungMoeglich }
 */
export async function rueckfragen({ harness, api, context, frage, schrittMs = 300, fristMs = RUECKFRAGE_FRIST_MS, jetzt = () => Date.now() }) {
  const h = harness?.();
  if (!h) throw new Error('rueckfragen: kein Lauf');
  const id = await api.memo(MEMO_ID, `fr-${randomUUID().slice(0, 12)}`, context);
  const conversationId = api.conversationId;
  await h.commit(async (t) => {
    const doc = await t.doc(Freigaben);
    if (doc.eintraege[id]) return;
    doc.eintraege[id] = neueFreigabe({
      id,
      conversationId,
      taskId: api.taskId,
      aktion: frage.aktion,
      risiko: frage.risiko ?? 'medium',
      kontext: frage.kontext,
      kontextHerkunft: 'rueckfall',
      zerstoererisch: !!frage.zerstoererisch,
      werkzeug: frage.werkzeug,
      befehl: frage.befehl,
      wartet: true,
      regel: frage.regel,
      sitzungMoeglich: !!frage.sitzungMoeglich,
    });
    await t.appendEntry(conversationId, {
      kind: 'fyos.freigabe',
      data: {
        id,
        aktion: doc.eintraege[id].aktion,
        risiko: doc.eintraege[id].risiko,
        kontext: doc.eintraege[id].kontext,
        werkzeug: frage.werkzeug ?? null,
        // Der Befehl steht am Eintrag selbst: die Karte zeigt ihn ganz, auch beim späteren Wiedergeben des Verlaufs.
        ...(doc.eintraege[id].befehl ? { befehl: doc.eintraege[id].befehl } : {}),
        status: 'offen',
        wartet: true,
        ...(frage.sitzungMoeglich ? { sitzungMoeglich: true } : {}),
      },
    });
  }, KONTEXT);

  const bis = jetzt() + fristMs;
  const signal = context?.signal;
  for (;;) {
    if (signal?.aborted) return { status: 'abgebrochen', notiz: null, id };
    const doc = await h.snapshot(Freigaben, KONTEXT);
    const f = doc?.eintraege?.[id];
    if (f && f.status !== 'offen') {
      if (f.status === 'erteilt') {
        await Promise.resolve(api.memo(MEMO_OK, true, context)).catch(() => {});
        return { status: 'erteilt', notiz: f.notiz ?? null, id };
      }
      return { status: 'abgelehnt', notiz: f.notiz ?? null, id };
    }
    if (jetzt() >= bis) return { status: 'frist', notiz: null, id };
    await schlafen(schrittMs, signal);
  }
}

/** Der Text, den das Modell statt eines Ergebnisses bekommt, wenn der Mensch nicht zugestimmt hat. */
export function ablehnungText(r, was) {
  if (r.status === 'abgebrochen') return tx(`${was}: abgebrochen, bevor der Mensch entschieden hat.`, `${was}: aborted before the person decided.`);
  if (r.status === 'frist') {
    return tx(
      `${was}: der Mensch hat nicht geantwortet. Nicht ausgeführt; frage ihn im Gespräch, bevor du es noch einmal versuchst.`,
      `${was}: the person did not answer. Not executed; ask in the conversation before you try again.`,
    );
  }
  return tx(
    `${was}: vom Menschen abgelehnt.${r.notiz ? ` Begründung: ${r.notiz}` : ''} Nicht ausgeführt. Versuche es nicht auf einem anderen Weg; schlage eine Alternative vor oder frage nach.`,
    `${was}: declined by the person.${r.notiz ? ` Reason: ${r.notiz}` : ''} Not executed. Do not try another way round; propose an alternative or ask.`,
  );
}

/** `AgentMeta` eines Gesprächs für Haken (null bei Fehler). */
export async function metaVon(api, context) {
  try {
    return (await api.snapshot(AgentMeta, api.conversationId, context)) ?? null;
  } catch {
    return null;
  }
}
