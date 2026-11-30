/**
 * anhaenge.js — Bilder und Dateien an einer Nachricht (Lücke L8, Paket A7 in docs/current/FYOS-AGENT-LOKAL-PLAN.md).
 * Nur im lokalen Einstieg.
 *
 * Was der Mensch anhängt, kommt mit der Nachricht (`POST /api/gespraech/<id>/nachricht`, Feld `anhaenge`):
 *
 *   { art: 'bild',  name, daten }    Bild als Base64 (PNG, JPEG, GIF, WebP)
 *   { art: 'datei', name, text }     Textdatei, die zu groß ist, um sie in den Satz zu schreiben
 *   { art: 'datei', name, daten }    jede andere Datei als Base64
 *
 * Jeder Anhang wird im Datenordner abgelegt (`anhaenge/g-<Gespräch>/…`), nicht im Ordner des Projekts. Ein Bild geht
 * zusätzlich als Bild-Block ans Modell, verkleinert auf eine Kante von höchstens 1568 Bildpunkten, wenn das Modell Bilder
 * sieht (`Bildsicht`); sonst erfährt das Modell nur, wo die Datei liegt und dass es sie nicht ansehen kann. Eine Datei
 * steht nicht im Gespräch: das Modell bekommt Name, Größe, Ort und bei Text den Anfang, und liest den Rest mit `read`.
 * So füllt ein großer Anhang den Kontext nicht.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { bildVerarbeiterErzeugen } from './lauf/index.js';
import { tx } from './i18n.js';

const MIB = 1024 * 1024;
export const ANHANG_GRENZEN = Object.freeze({
  anzahl: 8,
  /** Rohgröße eines Bildes (vor dem Verkleinern). */
  bildBytes: 12 * MIB,
  /** Größe einer Datei. */
  dateiBytes: 8 * MIB,
  /** Alle Anhänge einer Nachricht zusammen. */
  gesamtBytes: 20 * MIB,
  /** Längste Kante des Bildes, das ans Modell geht. */
  bildKante: 1568,
  /** Base64-Länge des Bildes, das ans Modell geht. */
  bildBase64: 2 * MIB,
  /** Mehr Bildpunkte nimmt der Runner nicht zum Entpacken an (ein Foto hat 12 bis 50 Millionen). */
  bildPunkte: 80_000_000,
  vorschauKante: 256,
  vorschauBase64: 40 * 1024,
  /** So viel vom Anfang einer Textdatei steht in der Nachricht. */
  kopfZeilen: 40,
  kopfZeichen: 2000,
  /** Ansicht eines Bildes in der Oberfläche: bis zu dieser Größe unverändert, sonst verkleinert auf diese Kante. */
  ansichtDirektBytes: 3 * MIB,
  ansichtKante: 2048,
  ansichtBase64: 6 * MIB,
});
/** Anhänge eines Gesprächs, an dem so lange nichts mehr angehängt wurde, räumt der Runner beim Start ab. */
export const ANHAENGE_TAGE = 30;

const fehler = (text, status = 400) => Object.assign(new Error(text), { status });
const groesseText = (n) => (n < 1024 ? `${n} B` : n < MIB ? `${(n / 1024).toFixed(1).replace('.', ',')} KB` : `${(n / MIB).toFixed(1).replace('.', ',')} MB`);

/** Wo die Anhänge liegen: neben der Datenbank; ohne festen Ort gibt es keine, im vollen Runner nur mit `pi_durable.oberflaeche.anhaenge`. */
export function anhaengeOrdner(cfg, speicherDatei = cfg?.pi_durable?.storage) {
  const speicher = String(speicherDatei ?? '');
  // im lokalen Einstieg oder wo der Schalter sie einschaltet (dasselbe wie `kann` in src/config.js)
  const pd = cfg?.pi_durable ?? {};
  const an = typeof pd.oberflaeche?.anhaenge === 'boolean' ? pd.oberflaeche.anhaenge : pd.lokal === true;
  return an && isAbsolute(speicher) ? join(dirname(speicher), 'anhaenge') : null;
}

/** Medientyp eines Bildes nach seinen ersten Bytes (nicht nach dem Namen), oder null. */
export function bildArt(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/**
 * Breite und Höhe eines Bildes aus seinem Kopf, ohne es zu entpacken: → { breite, hoehe } oder null (Kopf nicht lesbar).
 * Damit lässt sich ein Bild abweisen, das entpackt den Speicher sprengte, bevor der Verarbeiter es anfasst.
 */
export function bildMasse(b, typ = bildArt(b)) {
  try {
    if (typ === 'image/png' && b.length >= 24) return { breite: b.readUInt32BE(16), hoehe: b.readUInt32BE(20) };
    if (typ === 'image/gif' && b.length >= 10) return { breite: b.readUInt16LE(6), hoehe: b.readUInt16LE(8) };
    if (typ === 'image/webp' && b.length >= 30) {
      const art = b.toString('latin1', 12, 16);
      if (art === 'VP8 ') return { breite: b.readUInt16LE(26) & 0x3fff, hoehe: b.readUInt16LE(28) & 0x3fff };
      if (art === 'VP8L') {
        const n = b.readUInt32LE(21);
        return { breite: (n & 0x3fff) + 1, hoehe: ((n >>> 14) & 0x3fff) + 1 };
      }
      if (art === 'VP8X') return { breite: b.readUIntLE(24, 3) + 1, hoehe: b.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (typ === 'image/jpeg') {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const marke = b[i + 1];
        if (marke === 0xff) {
          i += 1; // Füllbyte
          continue;
        }
        // SOF0 bis SOF15 tragen die Maße, außer DHT (C4), JPG (C8) und DAC (CC)
        if (marke >= 0xc0 && marke <= 0xcf && marke !== 0xc4 && marke !== 0xc8 && marke !== 0xcc) return { breite: b.readUInt16BE(i + 7), hoehe: b.readUInt16BE(i + 5) };
        if (marke === 0xd8 || (marke >= 0xd0 && marke <= 0xd7) || marke === 0x01) {
          i += 2; // Marken ohne Länge
          continue;
        }
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch {
    /* abgeschnittene Datei */
  }
  return null;
}

/** Ein Dateiname ohne Ordner, Steuerzeichen und führende Punkte, höchstens 100 Zeichen. */
export function sichererName(name, vorgabe = 'anhang') {
  const letzter = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const sauber = letzter.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100).trim();
  return sauber || vorgabe;
}

function base64Lesen(daten, name) {
  const s = String(daten ?? '').replace(/^data:[^;,]*;base64,/, '');
  if (!s || !/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(s)) throw fehler(tx(`Anhang ${name}: kein gültiges Base64.`, `Attachment ${name}: not valid base64.`));
  return Buffer.from(s, 'base64');
}

/** Sieht wie Text aus: kein Nullbyte am Anfang und gültiges UTF-8. */
function istText(puffer) {
  if (puffer.subarray(0, 8192).includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(puffer);
    return true;
  } catch {
    return false;
  }
}

/** Der längste Zaun aus Rückstrichen im Text plus eins (mindestens drei), damit der Block nicht vorzeitig endet. */
function zaun(text) {
  let max = 2;
  for (const m of String(text).matchAll(/`+/g)) max = Math.max(max, m[0].length);
  return '`'.repeat(max + 1);
}

export class Anhaenge {
  /**
   * @param {object} o
   * @param {string|null} o.ordner              Ablageordner (`anhaengeOrdner(cfg)`); ohne ihn nimmt der Runner keine Anhänge an.
   * @param {() => Promise<object>} [o.bilder]  liefert den Bildverarbeiter (Vorgabe: der der Bibliothek, beim ersten Bild geladen).
   * @param {number} [o.bildKante]              längste Kante des Bildes fürs Modell.
   * @param {() => number} [o.jetzt]
   */
  constructor({ ordner = null, bilder = bildVerarbeiterErzeugen, bildKante = ANHANG_GRENZEN.bildKante, jetzt = () => Date.now() } = {}) {
    this.ordner = ordner;
    this.bilderErzeugen = bilder;
    this.bildKante = Math.max(256, Math.min(4000, Math.round(Number(bildKante) || ANHANG_GRENZEN.bildKante)));
    this.jetzt = jetzt;
    this._bilder = null;
    this._nr = 0;
  }

  get an() {
    return Boolean(this.ordner);
  }

  #dir(gespraech) {
    return join(this.ordner, `g-${String(gespraech).replace(/[^A-Za-z0-9_-]/g, '_')}`);
  }

  #verarbeiter() {
    if (!this._bilder) this._bilder = Promise.resolve(this.bilderErzeugen());
    return this._bilder;
  }

  /** Prüfen, ohne etwas zu schreiben: Form, Zahl, Größen. → Liste { art, name, puffer, text? } */
  #pruefen(roh) {
    if (!Array.isArray(roh)) throw fehler(tx('anhaenge muss eine Liste sein.', 'anhaenge must be a list.'));
    if (roh.length > ANHANG_GRENZEN.anzahl) throw fehler(tx(`Höchstens ${ANHANG_GRENZEN.anzahl} Anhänge je Nachricht.`, `At most ${ANHANG_GRENZEN.anzahl} attachments per message.`));
    const liste = [];
    let gesamt = 0;
    for (const a of roh) {
      if (!a || typeof a !== 'object') throw fehler(tx('Ein Anhang ist kein Objekt.', 'An attachment is not an object.'));
      const name = sichererName(a.name, a.art === 'bild' ? 'bild' : 'datei');
      let puffer;
      if (a.art === 'bild') {
        puffer = base64Lesen(a.daten, name);
        if (puffer.length > ANHANG_GRENZEN.bildBytes) throw fehler(tx(`Bild ${name} ist zu groß (${groesseText(puffer.length)}, höchstens ${groesseText(ANHANG_GRENZEN.bildBytes)}).`, `Image ${name} is too large (${groesseText(puffer.length)}, at most ${groesseText(ANHANG_GRENZEN.bildBytes)}).`), 413);
        const typ = bildArt(puffer);
        if (!typ) throw fehler(tx(`${name} ist kein Bild, das der Runner annimmt (PNG, JPEG, GIF, WebP).`, `${name} is not an image the runner takes (PNG, JPEG, GIF, WebP).`), 415);
        const masse = bildMasse(puffer, typ);
        if (masse && (masse.breite < 1 || masse.hoehe < 1 || masse.breite * masse.hoehe > ANHANG_GRENZEN.bildPunkte)) {
          throw fehler(tx(`Bild ${name} hat zu viele Bildpunkte (${masse.breite} × ${masse.hoehe}).`, `Image ${name} has too many pixels (${masse.breite} × ${masse.hoehe}).`), 413);
        }
        liste.push({ art: 'bild', name, puffer, typ, masse });
      } else if (a.art === 'datei') {
        puffer = typeof a.text === 'string' ? Buffer.from(a.text.charCodeAt(0) === 0xfeff ? a.text.slice(1) : a.text, 'utf8') : base64Lesen(a.daten, name);
        if (puffer.length > ANHANG_GRENZEN.dateiBytes) throw fehler(tx(`Datei ${name} ist zu groß (${groesseText(puffer.length)}, höchstens ${groesseText(ANHANG_GRENZEN.dateiBytes)}).`, `File ${name} is too large (${groesseText(puffer.length)}, at most ${groesseText(ANHANG_GRENZEN.dateiBytes)}).`), 413);
        liste.push({ art: 'datei', name, puffer, text: istText(puffer) });
      } else throw fehler(tx('Ein Anhang ist „bild“ oder „datei“.', 'An attachment is “bild” (image) or “datei” (file).'));
      gesamt += puffer.length;
    }
    if (gesamt > ANHANG_GRENZEN.gesamtBytes) throw fehler(tx(`Die Anhänge sind zusammen zu groß (${groesseText(gesamt)}, höchstens ${groesseText(ANHANG_GRENZEN.gesamtBytes)}).`, `The attachments are too large together (${groesseText(gesamt)}, at most ${groesseText(ANHANG_GRENZEN.gesamtBytes)}).`), 413);
    return liste;
  }

  /**
   * Anhänge einer Nachricht annehmen: prüfen, ablegen, Bilder fürs Modell vorbereiten.
   * @param {*} gespraech
   * @param {Array} roh                          wie im Kopf dieser Datei.
   * @param {object} o
   * @param {boolean} o.bilderAnsModell          sieht das Modell Bilder?
   * @returns {Promise<{ text: string, bilder: Array<{daten:string, typ:string}>, eintraege: Array }>}
   *   `text`: was das Modell zur Nachricht dazu liest; `bilder`: Bild-Blöcke; `eintraege`: was im Verlauf steht
   *   ({ art, name, typ, groesse, pfad, breite?, hoehe?, vorschau?, ansModell }).
   */
  async annehmen(gespraech, roh, { bilderAnsModell = false } = {}) {
    if (!this.an) throw fehler(tx('Dieser Runner nimmt keine Anhänge an.', 'This runner takes no attachments.'), 404);
    const liste = this.#pruefen(roh);
    if (!liste.length) return { text: '', bilder: [], eintraege: [] };
    const dir = this.#dir(gespraech);
    mkdirSync(dir, { recursive: true });
    const stempel = this.jetzt().toString(36);
    const zeilen = [];
    const bilder = [];
    const eintraege = [];
    const abgelegt = [];
    try {
      await this.#ablegen(liste, { dir, stempel, bilderAnsModell, zeilen, bilder, eintraege, abgelegt });
    } catch (grund) {
      // Scheitert ein Anhang, bleibt von dieser Nachricht nichts liegen
      for (const p of abgelegt) rmSync(p, { force: true });
      throw grund;
    }
    return { text: zeilen.join('\n\n'), bilder, eintraege };
  }

  async #ablegen(liste, { dir, stempel, bilderAnsModell, zeilen, bilder, eintraege, abgelegt }) {
    for (const a of liste) {
      this._nr += 1;
      const pfad = join(dir, `${stempel}-${this._nr}-${a.name}`);
      writeFileSync(pfad, a.puffer);
      abgelegt.push(pfad);
      if (a.art === 'bild') {
        const verarbeiter = await this.#verarbeiter();
        const quelle = new Uint8Array(a.puffer);
        const gross = await Promise.resolve(verarbeiter.prepare(quelle, a.typ, { maxWidth: this.bildKante, maxHeight: this.bildKante, maxBytes: ANHANG_GRENZEN.bildBase64 })).catch(() => undefined);
        if (!gross) throw fehler(tx(`Bild ${a.name} lässt sich nicht lesen.`, `Image ${a.name} cannot be read.`), 415);
        const klein = await Promise.resolve(verarbeiter.prepare(quelle, a.typ, { maxWidth: ANHANG_GRENZEN.vorschauKante, maxHeight: ANHANG_GRENZEN.vorschauKante, maxBytes: ANHANG_GRENZEN.vorschauBase64 })).catch(() => undefined);
        // Maße des Originals: aus dem Kopf der Datei, sonst vom Verarbeiter (er nennt sie nur, wenn er verkleinert hat)
        const von = a.masse ? { width: a.masse.breite, height: a.masse.hoehe } : (klein?.resized?.from ?? gross.resized?.from ?? null);
        const masse = von ? `, ${von.width} × ${von.height}` : '';
        if (bilderAnsModell) {
          bilder.push({ daten: gross.data, typ: gross.mimeType });
          zeilen.push(tx(`Angehängtes Bild: ${a.name} (${groesseText(a.puffer.length)}${masse}). Es folgt als Bild; die Datei liegt unter ${pfad}.`, `Attached image: ${a.name} (${groesseText(a.puffer.length)}${masse}). It follows as an image; the file is at ${pfad}.`));
        } else {
          zeilen.push(
            tx(
              `Angehängtes Bild: ${a.name} (${groesseText(a.puffer.length)}${masse}), gespeichert unter ${pfad}. Dein Modell sieht keine Bilder: du kannst es nicht ansehen, nur als Datei verwenden. Sag das, statt den Inhalt zu raten.`,
              `Attached image: ${a.name} (${groesseText(a.puffer.length)}${masse}), saved at ${pfad}. Your model does not see images: you cannot look at it, only use it as a file. Say so instead of guessing its content.`,
            ),
          );
        }
        eintraege.push({
          art: 'bild',
          name: a.name,
          typ: a.typ,
          groesse: a.puffer.length,
          pfad,
          ...(von ? { breite: von.width, hoehe: von.height } : {}),
          ...(klein ? { vorschau: `data:${klein.mimeType};base64,${klein.data}` } : {}),
          ansModell: bilderAnsModell === true,
        });
      } else {
        if (a.text) {
          const text = a.puffer.toString('utf8');
          const alle = text.replace(/\n$/, '').split('\n');
          const kopf = alle.slice(0, ANHANG_GRENZEN.kopfZeilen).join('\n').slice(0, ANHANG_GRENZEN.kopfZeichen);
          const ganz = alle.length <= ANHANG_GRENZEN.kopfZeilen && text.length <= ANHANG_GRENZEN.kopfZeichen;
          const z = zaun(kopf);
          zeilen.push(
            tx(
              `Angehängte Datei: ${a.name} (${groesseText(a.puffer.length)}, ${alle.length} Zeilen), gespeichert unter ${pfad}. ${ganz ? 'Ihr ganzer Inhalt:' : 'Sie steht nicht ganz im Gespräch: lies mit read, was du brauchst (offset und limit). Ihr Anfang:'}\n${z}\n${kopf.replace(/\n+$/, '')}\n${z}`,
              `Attached file: ${a.name} (${groesseText(a.puffer.length)}, ${alle.length} lines), saved at ${pfad}. ${ganz ? 'Its whole content:' : 'It is not fully in the conversation: read what you need with read (offset and limit). Its beginning:'}\n${z}\n${kopf.replace(/\n+$/, '')}\n${z}`,
            ),
          );
        } else {
          zeilen.push(tx(`Angehängte Datei: ${a.name} (${groesseText(a.puffer.length)}, kein Text), gespeichert unter ${pfad}.`, `Attached file: ${a.name} (${groesseText(a.puffer.length)}, not text), saved at ${pfad}.`));
        }
        eintraege.push({ art: 'datei', name: a.name, typ: a.text ? 'text' : 'binaer', groesse: a.puffer.length, pfad });
      }
    }
  }

  /** Der Ordner mit den Anhängen eines Gesprächs (ob es ihn schon gibt oder nicht); ohne Ablage null. */
  ordnerFuer(gespraech) {
    return this.an ? this.#dir(gespraech) : null;
  }

  /**
   * Ein Bild für die Ansicht in der Oberfläche (ein Anhang oder eine Bilddatei im Ordner der Sitzung): bis
   * `ansichtDirektBytes` unverändert, sonst verkleinert auf höchstens `ansichtKante` Bildpunkte Kante.
   * → { typ, bild (Base64), breite?, hoehe?, verkleinert }. Fehler: 415 kein Bild oder nicht lesbar, 413 zu viele Bildpunkte.
   */
  async ansicht(puffer, name = 'Datei') {
    const typ = bildArt(puffer);
    if (!typ) throw fehler(tx(`${name} ist kein Bild, das der Runner zeigen kann (PNG, JPEG, GIF, WebP).`, `${name} is not an image the runner can show (PNG, JPEG, GIF, WebP).`), 415);
    const masse = bildMasse(puffer, typ);
    if (masse && (masse.breite < 1 || masse.hoehe < 1 || masse.breite * masse.hoehe > ANHANG_GRENZEN.bildPunkte)) {
      throw fehler(tx(`Bild ${name} hat zu viele Bildpunkte (${masse.breite} × ${masse.hoehe}).`, `Image ${name} has too many pixels (${masse.breite} × ${masse.hoehe}).`), 413);
    }
    const mass = masse ? { breite: masse.breite, hoehe: masse.hoehe } : {};
    if (puffer.length <= ANHANG_GRENZEN.ansichtDirektBytes) return { typ, bild: Buffer.from(puffer).toString('base64'), ...mass, verkleinert: false };
    const verarbeiter = await this.#verarbeiter();
    const klein = await Promise.resolve(verarbeiter.prepare(new Uint8Array(puffer), typ, { maxWidth: ANHANG_GRENZEN.ansichtKante, maxHeight: ANHANG_GRENZEN.ansichtKante, maxBytes: ANHANG_GRENZEN.ansichtBase64 })).catch(() => undefined);
    if (!klein) throw fehler(tx(`Bild ${name} lässt sich nicht lesen.`, `Image ${name} cannot be read.`), 415);
    // Passt das Bild schon in Kante und Größe, gibt der Verarbeiter es unverändert zurück
    return { typ: klein.mimeType, bild: klein.data, ...mass, verkleinert: Buffer.byteLength(klein.data, 'base64') !== puffer.length };
  }

  /** Anhänge von Gesprächen abräumen, an denen seit `tage` Tagen nichts mehr angehängt wurde. → Zahl der entfernten Ordner */
  aufraeumen({ tage = ANHAENGE_TAGE } = {}) {
    if (!this.an) return 0;
    let namen;
    try {
      namen = readdirSync(this.ordner);
    } catch {
      return 0;
    }
    const grenze = this.jetzt() - tage * 86_400_000;
    let entfernt = 0;
    for (const name of namen) {
      if (!name.startsWith('g-')) continue;
      const dir = join(this.ordner, name);
      try {
        if (statSync(dir).mtimeMs < grenze) {
          rmSync(dir, { recursive: true, force: true });
          entfernt += 1;
        }
      } catch {
        /* bleibt liegen */
      }
    }
    return entfernt;
  }
}

/**
 * Ein Verlaufseintrag für die Oberfläche: Bilder in einer Nachricht des Menschen ohne ihre Daten (dafür `bytes`). Die
 * Oberfläche zeigt die kleine Vorschau am Eintrag (`data.anhaenge[].vorschau`); das volle Bild braucht nur das Modell, und
 * es ginge sonst bei jedem Öffnen der Sitzung und jedem Neuverbinden noch einmal über die Leitung.
 */
export function ohneBilddaten(eintrag) {
  if (!eintrag || eintrag.kind !== 'fyos.mensch' || !Array.isArray(eintrag.model)) return eintrag;
  const model = eintrag.model.map(nachrichtOhneBilddaten);
  return model.some((m, i) => m !== eintrag.model[i]) ? { ...eintrag, model } : eintrag;
}

/** Dasselbe für eine einzelne Nachricht des Menschen (so kommt sie im Ereignis `message_start`). */
export function nachrichtOhneBilddaten(m) {
  if (m?.role !== 'user' || !Array.isArray(m.content) || !m.content.some((b) => b?.type === 'image' && b.data)) return m;
  const bytes = (d) => Math.floor((d.length * 3) / 4) - (d.endsWith('==') ? 2 : d.endsWith('=') ? 1 : 0);
  return { ...m, content: m.content.map((b) => (b?.type === 'image' && b.data ? { type: 'image', mimeType: b.mimeType, data: '', bytes: bytes(b.data) } : b)) };
}

/**
 * Was die Modellliste eines OpenAI-kompatiblen Servers über Bilder sagt: true, false oder null (sie sagt nichts dazu).
 * llama-server nennt je Modell `capabilities` (mit `multimodal`, wenn ein Bildteil geladen ist); andere Server nennen
 * `modalities` oder `architecture.input_modalities`. Passt kein Eintrag zum Namen des Modells (ein Tor davor nennt Bahnen,
 * der Server sein geladenes Modell), gelten alle Einträge.
 */
export function bildfaehigLaut(antwort, ids = []) {
  const liste = [...(Array.isArray(antwort?.models) ? antwort.models : []), ...(Array.isArray(antwort?.data) ? antwort.data : [])].filter((m) => m && typeof m === 'object');
  const angaben = (m) => [m.capabilities, m.modalities, m.input_modalities, m.architecture?.input_modalities].filter(Array.isArray).flat().map((x) => String(x).toLowerCase());
  const passend = liste.filter((m) => ids.some((id) => id && [m.id, m.name, m.model].includes(id)));
  const kandidaten = (passend.some((m) => angaben(m).length) ? passend : liste).filter((m) => angaben(m).length);
  if (!kandidaten.length) return null;
  return kandidaten.some((m) => angaben(m).some((x) => x === 'multimodal' || x === 'vision' || x === 'image'));
}

/**
 * Sieht das Modell Bilder? Zuerst die Einstellung (`pi_durable.model.bilder`: true oder false; in der Hülle `bilder` in
 * `modell.json`), sonst die Modellliste des Servers (`GET <baseUrl>/models`, höchstens alle `frischMs`). Sagt beides
 * nichts, gilt nein: ein Modell ohne Bildteil scheitert an einem Bild, und das Bild bliebe im Verlauf stehen.
 */
export class Bildsicht {
  constructor({ cfg, fetchImpl = globalThis.fetch, jetzt = () => Date.now(), frischMs = 60_000, timeoutMs = 3000 } = {}) {
    const m = cfg?.pi_durable?.model ?? {};
    this.einstellung = typeof m.bilder === 'boolean' ? m.bilder : null;
    this.url = `${String(m.baseUrl ?? '').replace(/\/+$/, '')}/models`;
    this.apiKey = m.apiKey || '';
    this.ids = [m.default, m.max].filter(Boolean);
    this.fetch = fetchImpl;
    this.jetzt = jetzt;
    this.frischMs = frischMs;
    this.timeoutMs = timeoutMs;
    this._stand = null;
  }

  /** → { bilder: boolean, quelle: 'einstellung' | 'modellserver' | 'unbekannt' } */
  async sieht() {
    if (this.einstellung !== null) return { bilder: this.einstellung, quelle: 'einstellung' };
    const jetzt = this.jetzt();
    if (this._stand && jetzt - this._stand.zeit < this.frischMs) return this._stand.wert;
    let laut = null;
    const steuerung = new AbortController();
    const timer = setTimeout(() => steuerung.abort(), this.timeoutMs);
    try {
      const antwort = await this.fetch(this.url, { headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}, signal: steuerung.signal });
      if (antwort.status === 200) laut = bildfaehigLaut(JSON.parse((await antwort.text()).slice(0, 2_000_000)), this.ids);
      else await antwort.body?.cancel?.().catch(() => {});
    } catch {
      /* nicht erreichbar oder keine Liste: unbekannt */
    } finally {
      clearTimeout(timer);
    }
    const wert = laut === null ? { bilder: false, quelle: 'unbekannt' } : { bilder: laut, quelle: 'modellserver' };
    // Ein „unbekannt“ wird kürzer gemerkt: der Server kann gerade erst starten.
    this._stand = { zeit: laut === null ? jetzt - this.frischMs + 5000 : jetzt, wert };
    return wert;
  }
}
