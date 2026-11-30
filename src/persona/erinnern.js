/**
 * Persona merkt sich, was sie erlebt (Besitzer 26.11.2026 „Ja, bauen“, Nr. 1294). Anlass: Die Abrufprobe (Stand-Tafel B3) fand nur 1 von 20
 * Vorgängen der letzten Woche wieder; im Gedächtnis standen 6 Fakten und knappe Tagesprotokolle.
 *
 * Zwei Wege, beide schreiben nur Episoden (`art: 'episode'`, Gedaechtnis.episodeSchreiben). Episoden stehen nie im Zugkopf: der
 * Systemkopf ändert sich dadurch nicht, Kates Präfix-Cache und der angeheftete Kontrollpunkt bleiben wirksam.
 *
 *  1. verdichtungMerken: jede Zusammenfassung einer Verdichtung (Haken kurzverdichtung.js), Abschnitt für Abschnitt („## …“),
 *     höchstens ABSCHNITT_MAX Zeichen je Episode; Kennungen von Vorgängen im Abschnitt werden Quellen.
 *  2. VorgangsErinnerung: alle 10 min Ginnys Ticket-Ereignisse über den Hub (`agenten.verlauf`, actor persona, die letzten 200);
 *     je Vorgang und Tag eine Episode mit Titel, angelegt/erledigt und ihren letzten Kommentaren. Der Stand liegt in
 *     `<ordner>/erinnert-vorgaenge.json`, damit ältere Ereignisse desselben Tags nicht verloren gehen, wenn sie aus dem Fenster fallen.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ZONE = 'Europe/Berlin';
const KENNUNG = /\b(?:INC|PRB|CHG|VOR)-\d+\b/g;
export const ABSCHNITT_MAX = 1400;
const KOMMENTARE_MAX = 3;
const STAND_TAGE = 14;

/** Kalendertag (JJJJ-MM-TT) und Uhrzeit (HHMM) in Berlin. */
export function tagUndZeit(ms) {
  const t = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  return { tag: `${t.year}-${t.month}-${t.day}`, zeit: `${t.hour}${t.minute}` };
}

const kurzname = (s) =>
  String(s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30) || 'abschnitt';

/** Die Zusammenfassung in Abschnitte („## Kopf“); lange Abschnitte an Zeilengrenzen in Stücke ≤ ABSCHNITT_MAX. */
export function abschnitte(summary) {
  const roh = [];
  let kopf = 'Zusammenfassung';
  let zeilen = [];
  const schliessen = () => {
    const text = zeilen.join('\n').trim();
    if (text) roh.push({ kopf, text });
  };
  for (const z of String(summary ?? '').split('\n')) {
    const m = z.match(/^##\s+(.+?)\s*$/);
    if (m) {
      schliessen();
      kopf = m[1];
      zeilen = [];
    } else zeilen.push(z);
  }
  schliessen();
  const teile = [];
  for (const a of roh) {
    let stueck = [];
    let laenge = 0;
    let nr = 1;
    for (const z of a.text.split('\n').map((x) => x.slice(0, ABSCHNITT_MAX))) {
      if (stueck.length && laenge + z.length + 1 > ABSCHNITT_MAX) {
        teile.push({ kopf: a.kopf, text: stueck.join('\n').trim(), nr: nr++ });
        stueck = [];
        laenge = 0;
      }
      stueck.push(z);
      laenge += z.length + 1;
    }
    if (stueck.join('').trim()) teile.push({ kopf: a.kopf, text: stueck.join('\n').trim(), nr });
  }
  return teile;
}

/** Eine Verdichtungs-Zusammenfassung als Episoden ablegen. Wirft nicht; gibt die Zahl der geschriebenen Episoden zurück. */
export async function verdichtungMerken(g, summary, { jetzt = Date.now(), gespraech = null } = {}) {
  if (!g?.an) return 0;
  const { tag, zeit } = tagUndZeit(jetzt);
  let n = 0;
  for (const a of abschnitte(summary)) {
    try {
      const name = `verdichtung-${zeit}-${kurzname(a.kopf)}${a.nr > 1 ? `-${a.nr}` : ''}`;
      const text = `Verdichtung ${tag} ${zeit.slice(0, 2)}:${zeit.slice(2)}${gespraech ? ` (Gespräch ${gespraech})` : ''}, ${a.kopf}:\n${a.text}`;
      if (await g.episodeSchreiben({ tag, gespraech: name, text, quellen: [...new Set(a.text.match(KENNUNG) ?? [])] })) n += 1;
    } catch {
      /* eine Episode weniger, die Verdichtung selbst hängt nie daran */
    }
  }
  return n;
}

/**
 * Ereignisse (agenten.verlauf) in den Stand je Vorgang und Tag einarbeiten. Reine Funktion: gibt den neuen Stand und die Schlüssel
 * zurück, die sich geändert haben. Ein Kommentar zählt einmal (Zeitpunkt), höchstens KOMMENTARE_MAX bleiben (die neuesten).
 */
export function vorgaengeEinarbeiten(stand, ereignisse, { akteur = 'persona' } = {}) {
  const neu = { ...stand };
  const geaendert = new Set();
  for (const e of ereignisse ?? []) {
    if (String(e?.actor ?? '').toLowerCase() !== akteur || !e?.ticket || !Number.isFinite(e?.ts_ms)) continue;
    const { tag } = tagUndZeit(e.ts_ms);
    const schl = `${e.ticket}|${tag}`;
    const alt = neu[schl] ?? { ticket: e.ticket, tag, angelegt: false, erledigt: false, kommentare: [], letzte: 0 };
    const v = { ...alt, kommentare: [...alt.kommentare] };
    if (e.event === 'created') v.angelegt = true;
    else if (e.event === 'updated' && /→\s*(resolved|closed)\b/.test(e.detail ?? '')) v.erledigt = true;
    else if (e.event === 'comment' && e.detail && !v.kommentare.some((k) => k.ts === e.ts_ms)) v.kommentare.push({ ts: e.ts_ms, text: String(e.detail) });
    else if (!(e.event === 'updated')) continue;
    v.kommentare = v.kommentare.sort((a, b) => b.ts - a.ts).slice(0, KOMMENTARE_MAX);
    v.letzte = Math.max(v.letzte, e.ts_ms);
    if (JSON.stringify(v) !== JSON.stringify(alt)) {
      neu[schl] = v;
      geaendert.add(schl);
    }
  }
  return { stand: neu, geaendert };
}

/** Text der Episode eines Vorgangs an einem Tag. */
export function vorgangsText(v, titel) {
  const tun = [v.angelegt && 'angelegt', v.erledigt && 'erledigt', v.kommentare.length && `kommentiert (${v.kommentare.length}×)`].filter(Boolean);
  const kopf = `Vorgang ${v.ticket}${titel ? ` „${titel}“` : ''}, ${v.tag}: von Persona ${tun.length ? tun.join(', ') : 'bearbeitet'}.`;
  const komm = v.kommentare.map((k) => `- ${k.text}`).join('\n');
  return komm ? `${kopf}\n${komm}` : kopf;
}

export class VorgangsErinnerung {
  /** @param {{ gedaechtnis: object, hub: object, takt_s?: number, log?: Function, jetzt?: () => number }} o */
  constructor({ gedaechtnis, hub, takt_s = 600, log = (z) => console.log(z), jetzt = () => Date.now() } = {}) {
    this.g = gedaechtnis;
    this.hub = hub;
    this.takt_s = takt_s;
    this.log = log;
    this.jetzt = jetzt;
    this._titel = new Map();
    this._timer = null;
    this._laeuft = false;
    this.zaehler = { laeufe: 0, geschrieben: 0, letzter: null, fehler: null };
  }

  #datei() {
    return join(this.g.ordner, 'erinnert-vorgaenge.json');
  }

  #standLesen() {
    try {
      return JSON.parse(readFileSync(this.#datei(), 'utf8'));
    } catch {
      return {};
    }
  }

  #standSchreiben(stand) {
    const grenze = tagUndZeit(this.jetzt() - STAND_TAGE * 86_400_000).tag;
    const behalten = Object.fromEntries(Object.entries(stand).filter(([, v]) => v.tag >= grenze));
    const tmp = `${this.#datei()}.tmp`;
    writeFileSync(tmp, JSON.stringify(behalten));
    renameSync(tmp, this.#datei());
  }

  async #titel(id) {
    if (this._titel.has(id)) return this._titel.get(id);
    let t = null;
    try {
      const r = await this.hub.aufrufen('itsm.vorgang', { id }, { ansicht: 'voll', timeoutMs: 15000 });
      t = r?.ok && r.result?.titel ? String(r.result.titel).slice(0, 200) : null;
    } catch {
      t = null;
    }
    this._titel.set(id, t);
    if (this._titel.size > 2000) this._titel.delete(this._titel.keys().next().value);
    return t;
  }

  /** Ein Durchgang: Ereignisse holen, Stand fortschreiben, geänderte Vorgänge als Episoden schreiben. */
  async lauf() {
    if (!this.g?.an || !this.hub || this._laeuft) return { geschrieben: 0 };
    this._laeuft = true;
    try {
      // `ansicht: 'voll'`: ohne sie kürzt der Hub die Liste auf 8 Einträge plus „… +N weitere“ (erster Lauf 26.11.: 5 statt ~125 Vorgänge)
      const r = await this.hub.aufrufen('agenten.verlauf', { actor: 'persona', n: 200 }, { ansicht: 'voll', timeoutMs: 30000 });
      if (!r?.ok) throw new Error(String(r?.fehler ?? 'Hub antwortet nicht').slice(0, 160));
      const { stand, geaendert } = vorgaengeEinarbeiten(this.#standLesen(), r.result?.ereignisse ?? []);
      let n = 0;
      for (const schl of geaendert) {
        const v = stand[schl];
        if (await this.g.episodeSchreiben({ tag: v.tag, gespraech: v.ticket, text: vorgangsText(v, await this.#titel(v.ticket)), quellen: [v.ticket] })) n += 1;
      }
      this.#standSchreiben(stand);
      this.zaehler = { laeufe: this.zaehler.laeufe + 1, geschrieben: this.zaehler.geschrieben + n, letzter: new Date(this.jetzt()).toISOString(), fehler: null };
      if (n) this.log(`[fyos-erinnern] ${n} Vorgangs-Episode(n) geschrieben`);
      return { geschrieben: n };
    } catch (fehler) {
      this.zaehler.fehler = String(fehler?.message ?? fehler).slice(0, 200);
      this.log(`[fyos-erinnern] Vorgänge nicht gemerkt: ${this.zaehler.fehler}`);
      return { geschrieben: 0, fehler: this.zaehler.fehler };
    } finally {
      this._laeuft = false;
    }
  }

  start() {
    if (!this.g?.an || !this.hub || this._timer) return;
    const lauf = () => void this.lauf();
    const erster = setTimeout(lauf, 30_000);
    erster.unref?.();
    this._timer = setInterval(lauf, this.takt_s * 1000);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}
