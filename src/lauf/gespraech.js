/**
 * lauf/gespraech.js — Handgriffe an einem Gespräch (Zug starten, abbrechen, leeren, verdichten, abzweigen, umstellen).
 *
 * Alle Funktionen nehmen einen Gesprächs-Griff (`gespraechOeffnen`) und tragen den Kontext selbst ein; kein Aufrufer
 * reicht `KONTEXT` weiter. Der Verlauf liegt in `verlauf.js`, die Ereignisse in `ereignisse.js`.
 */
import { KONTEXT } from './chord.js';
import { LIVE } from './pi-durable.js';

/** Wie sich ein neuer Zug verhält, wenn das Gespräch gerade arbeitet. */
const WENN_BESCHAEFTIGT = Object.freeze({
  folgen: 'followUp', // hinten anreihen, nach dem laufenden Zug
  steuern: 'steer', // in den laufenden Zug hinein
  abweisen: 'reject', // ablehnen
});

/** Das Gespräch mit dieser Kennung, oder `null`/`undefined`, wenn es keines gibt. */
export function gespraechOeffnen(lauf, id) {
  return lauf.conversation(id, KONTEXT);
}

/**
 * Ein neues Gespräch anlegen.
 * @param {object} lauf Harness-Griff.
 * @param {{agent:object, besitzer?:object}} o  `agent`: Modell, Ordner, Anweisungen (Form von pi-durable); ohne Besitzer: eigenständig.
 */
export function gespraechAnlegen(lauf, { agent }) {
  return lauf.createConversation({ ownership: { kind: 'ownerless' }, agent }, KONTEXT);
}

/**
 * Einen Zug starten: Text an das Modell, mit einem Verlaufseintrag eigener Art.
 *
 * @param {object} conv Gesprächs-Griff.
 * @param {object} z
 * @param {string} z.text                                       Inhalt für das Modell.
 * @param {'folgen'|'steuern'|'abweisen'} [z.wennBeschaeftigt]  Standard 'folgen'.
 * @param {string} [z.anfrageId]                                Dieselbe Kennung zweimal ergibt keinen zweiten Zug (Idempotenz).
 * @param {{art:string, daten:object}} [z.eintrag]              Eintrag, den der Verlauf zum Zug trägt (`kind` + `data` in pi-durable).
 * @param {Array<{daten:string, typ:string}>} [z.bilder]        Bilder hinter dem Text (Base64 und Medientyp): das Modell bekommt sie als Bild-Blöcke.
 * @returns {Promise<{id:*, wait:Function}>} die Einreichung; `.id` ist ihre Kennung.
 */
export function zugStarten(conv, { text, wennBeschaeftigt = 'folgen', anfrageId, eintrag, bilder }) {
  return conv.submit(
    {
      type: 'input',
      content: bilder?.length ? [{ type: 'text', text }, ...bilder.map((b) => ({ type: 'image', data: b.daten, mimeType: b.typ }))] : text,
      whenBusy: WENN_BESCHAEFTIGT[wennBeschaeftigt] ?? wennBeschaeftigt,
      requestId: anfrageId,
      ...(eintrag ? { entry: { kind: eintrag.art, data: eintrag.daten } } : {}),
    },
    KONTEXT,
  );
}

/**
 * Einen Eintrag in den Verlauf schreiben, ohne das Modell zu fragen (z. B. das Ergebnis eines Slash-Befehls).
 *
 * `zustellen`: Ruht das Gespräch und wartet noch Eingereichtes (nach `zugBeenden` bleibt es liegen), stellt pi-durable es mit
 * diesem Eintrag zu und beginnt den nächsten Zug. Dazu trägt der Eintrag leere `edits`: er gilt damit nicht als reine
 * Anzeige und läuft über die Grenze, an der Eingereichtes zugestellt wird. Am Kontext des Modells ändert er nichts.
 */
export function eintragSchreiben(conv, { anfrageId, eintrag, zustellen = false }) {
  return conv.submit(
    {
      type: 'write',
      ...(anfrageId ? { requestId: anfrageId } : {}),
      entry: { kind: eintrag.art, data: eintrag.daten, ...(zustellen ? { edits: [] } : {}) },
    },
    KONTEXT,
  );
}

/**
 * Frühere Einträge aus dem Kontext des Modells nehmen (pi-durable: `edits` mit `omit`). Im sichtbaren Verlauf bleiben sie
 * stehen; das Modell sieht sie ab dem nächsten Zug nicht mehr. `eintrag` hält fest, was geschah (Art und Daten wie bei
 * `eintragSchreiben`), `ziele` sind die Kennungen der Einträge. Kehrt zurück, wenn der Eintrag im Verlauf steht; arbeitet
 * das Gespräch gerade, ist das erst an der nächsten Grenze (src/staende.js: Zurückspulen im selben Gespräch).
 */
export async function ausKontextNehmen(conv, { eintrag, ziele, anfrageId }) {
  const s = await conv.submit(
    {
      type: 'write',
      ...(anfrageId ? { requestId: anfrageId } : {}),
      entry: { kind: eintrag.art, data: eintrag.daten, ...(ziele?.length ? { edits: ziele.map((target) => ({ target, action: 'omit' })) } : {}) },
    },
    KONTEXT,
  );
  return s.wait(KONTEXT);
}

/** Den laufenden Zug abbrechen. Was dahinter eingereiht war, zieht pi-durable dabei zurück (so will es, wer „Stopp“ drückt). */
export function abbrechen(conv) {
  return conv.abort(KONTEXT);
}

/**
 * Den laufenden Zug beenden und behalten, was dahinter eingereiht ist. Anders als `abbrechen` bricht hier nur die Aufgabe des
 * Zugs ab (pi-durable: `abortTask` auf die laufende Erzeugung aus `pi.live`); die Warteschlange bleibt. Zugestellt wird sie
 * erst, wenn wieder etwas eingereicht wird: `eintragSchreiben` mit `zustellen`.
 *
 * `abwarten` (Vorgabe): kehrt zurück, wenn das Gespräch ruht. Aus einem Haken oder Werkzeug desselben Zugs heraus mit
 * `abwarten: false` aufrufen und erst danach `ruheAbwarten`: der Zug endet erst, wenn dessen eigener Aufruf fertig ist.
 * Die Marke sitzt dann schon, bevor der Aufruf zurückkehrt; der Zug kann nicht mehr in die nächste Runde gehen.
 * @returns {Promise<boolean>} ob ein Zug lief
 */
export async function zugBeenden(lauf, conv, { abwarten = true } = {}) {
  let lief = false;
  // Ein Zug besteht aus einer Kette von Erzeugungen; zwischen dem Lesen und dem Abbrechen kann er an die nächste übergegangen
  // sein (dann ist die gelesene schon zu Ende, `terminal`). Dann die neue lesen, höchstens ein paar Mal.
  for (let versuch = 0; versuch < 6; versuch += 1) {
    const live = await lauf.snapshot(LIVE, conv.id, KONTEXT);
    const aufgabe = live?.run?.taskId;
    if (aufgabe === undefined || aufgabe === null) break;
    lief = true;
    if ((await lauf.abortTask(aufgabe, KONTEXT)) !== 'terminal') break;
  }
  if (lief && abwarten) await conv.waitForIdle(KONTEXT);
  return lief;
}

/** Warten, bis im Gespräch nichts mehr läuft (Hintergrundarbeit zählt nicht). */
export function ruheAbwarten(conv) {
  return conv.waitForIdle(KONTEXT);
}

/** Einen neuen Kontext beginnen (`pi.reset`); der frühere Verlauf bleibt sichtbar (`verlauf.js`). */
export function leeren(conv, uebergabe) {
  return conv.reset(uebergabe, KONTEXT);
}

/** Den Verlauf verdichten (Zusammenfassung, `pi.compaction`). Liefert die Aufgabe; `aufgabeAbwarten` wartet darauf. */
export function verdichten(conv, hinweis) {
  return conv.compact(hinweis, KONTEXT);
}

/** Auf das Ende einer Aufgabe (z. B. Verdichten) warten. */
export function aufgabeAbwarten(lauf, aufgabe) {
  return lauf.waitForTask(aufgabe, KONTEXT);
}

/** Ein Gespräch ab einem Eintrag abzweigen. */
export function abzweigen(conv, eintragId, { agent }) {
  return conv.fork(eintragId, { ownership: { kind: 'ownerless' }, agent }, KONTEXT);
}

/** Die Einstellung des Gesprächs: `{ model, cwd, tools, … }` (Form von pi-durable). */
export function agentVon(conv) {
  return conv.agent(KONTEXT);
}

/** Modell, Ordner oder Anweisungen eines Gesprächs ändern. */
export function umstellen(conv, einstellung) {
  return conv.configure(einstellung, KONTEXT);
}
