/**
 * staende.js — Stände vor jeder Dateiänderung und Zurückspulen (Lücke L9, Paket A5 dritter Teil in
 * docs/current/FYOS-AGENT-LOKAL-PLAN.md). Nur im lokalen Einstieg.
 *
 * Vor jedem `write` und `edit` hält der Runner fest, wie die Datei aussah (Prüfsumme; den Inhalt einmal je Datei und
 * Nachricht des Menschen), danach die neue Prüfsumme und die Zahl der geänderten Zeilen. Ein „Stand“ ist der Zustand der
 * Dateien, bevor der Agent auf eine Nachricht des Menschen hin etwas änderte. Zurückspulen auf einen Stand stellt die
 * Dateien wieder her, die seitdem über `write` und `edit` geändert wurden. Was ein Befehl (bash) geändert hat, kennt der
 * Runner nicht und stellt es nicht wieder her.
 *
 * Ablage neben der Datenbank: `<Datenordner>/staende/<Gespräch>/aenderungen.jsonl` (eine Zeile je Ereignis) und
 * `…/bilder/<sha256>` (Inhalte). Nichts davon geht ans Modell. Vor jedem Zurücksetzen wird auch der Inhalt gesichert, der
 * dabei überschrieben oder gelöscht wird (`davor` in der Zeile `zurueck`): ein Zurückspulen lässt sich von Hand zurückholen.
 *
 * Das Gespräch selbst spult src/runner.js zurück (`zurueck`): im selben Gespräch, die späteren Einträge bleiben sichtbar und
 * zählen für das Modell nicht mehr (lauf/gespraech.js `ausKontextNehmen`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WERKZEUG_AUFRUF as ToolTask, gespraechOeffnen, haken as hook, neuesterEintragWo } from './lauf/index.js';
import { modusFuer } from './modus.js';

/** Größere Dateien sichert der Runner nicht (sie lassen sich dann nicht zurücksetzen; die Oberfläche sagt es). */
export const BILD_GRENZE = 20 * 1024 * 1024;
/** Längere Texte vergleicht er nicht Zeile für Zeile. */
export const DIFF_GRENZE = 1024 * 1024;
/** Ein längerer Patch hängt nicht am Werkzeugergebnis. */
export const PATCH_GRENZE = 120_000;
/** Stände eines Gesprächs, in dem so lange nichts mehr geändert wurde, räumt der Runner beim Start ab. */
export const STAENDE_TAGE = 30;
/** Kennung des Stands für Änderungen ohne Nachricht des Menschen davor (z. B. nach einem Ereignis in einem leeren Gespräch). */
export const STAND_ANFANG = 'anfang';

const DATEI_WERKZEUGE = new Set(['write', 'edit']);
const sha = (puffer) => createHash('sha256').update(puffer).digest('hex');
const standKenn = (wert) => (wert === null || wert === undefined || wert === '' ? STAND_ANFANG : String(wert));

/** Wo die Stände liegen: neben der Datenbank; ohne festen Ort (Tests ohne Datei, voller Runner) gibt es keine. */
export function staendeOrdner(cfg, speicherDatei = cfg?.pi_durable?.storage) {
  const speicher = String(speicherDatei ?? '');
  // im lokalen Einstieg oder wo `pi_durable.oberflaeche.staende` sie einschaltet (dasselbe wie `kann` in src/config.js)
  const pd = cfg?.pi_durable ?? {};
  const an = typeof pd.oberflaeche?.staende === 'boolean' ? pd.oberflaeche.staende : pd.lokal === true;
  return an && isAbsolute(speicher) ? join(dirname(speicher), 'staende') : null;
}

/** Der Pfad, an den `write` und `edit` schreiben: dieselbe Auflösung wie die Werkzeuge der Bibliothek (relativ zum Ordner der Sitzung). */
export function werkzeugPfad(cwd, pfad) {
  let p = String(pfad ?? '').replace(/[  -   　]/g, ' ');
  if (p.startsWith('@')) p = p.slice(1);
  if (p === '~') p = homedir();
  else if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) p = join(homedir(), p.slice(2));
  else if (p.startsWith('file://')) {
    try {
      p = fileURLToPath(p);
    } catch {
      /* bleibt ein gewöhnlicher Pfad, wie in der Bibliothek */
    }
  }
  return isAbsolute(p) ? resolve(p) : resolve(String(cwd ?? process.cwd()), p);
}

/** Der Pfad, wie ihn die Oberfläche zeigt: relativ zum Ordner der Sitzung, außerhalb davon ganz. */
export function relativZu(ordner, pfad) {
  if (!ordner) return pfad;
  const r = relative(ordner, pfad);
  return r && !r.startsWith('..') && !isAbsolute(r) ? r.split(sep).join('/') : pfad;
}

// --- Zeilenvergleich -----------------------------------------------------------------------------------------------

const zeilenVon = (text) => {
  const z = String(text ?? '').split('\n');
  if (z.length && z[z.length - 1] === '') z.pop(); // der Zeilenumbruch am Ende ist keine Zeile
  return z;
};

/** Kürzeste Folge von Schritten von `a` nach `b` (Myers), oder null, wenn die Texte zu verschieden sind (mehr als `maxD` Schritte). */
function myers(a, b, maxD) {
  const n = a.length;
  const m = b.length;
  if (!n) return b.map((z) => ['+', z]);
  if (!m) return a.map((z) => ['-', z]);
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const spur = []; // je Runde der Stand davor, nur der benutzte Ausschnitt
  for (let d = 0; d <= max; d++) {
    spur.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        const aus = [];
        let px = n;
        let py = m;
        for (let r = d; r > 0; r--) {
          const w = spur[r];
          const o = r + 1; // Stelle von k = 0 im Ausschnitt
          const kk = px - py;
          const vor = kk === -r || (kk !== r && w[o + kk - 1] < w[o + kk + 1]) ? kk + 1 : kk - 1;
          const vx = w[o + vor];
          const vy = vx - vor;
          while (px > vx && py > vy) {
            aus.push([' ', a[px - 1]]);
            px -= 1;
            py -= 1;
          }
          if (px === vx) {
            aus.push(['+', b[py - 1]]);
            py -= 1;
          } else {
            aus.push(['-', a[px - 1]]);
            px -= 1;
          }
        }
        while (px > 0 && py > 0) {
          aus.push([' ', a[px - 1]]);
          px -= 1;
          py -= 1;
        }
        return aus.reverse();
      }
    }
  }
  return null;
}

/**
 * Zeilen zweier Texte vergleichen. → Liste von [art, zeile] mit art ' ' (gleich), '-' (nur im alten), '+' (nur im neuen).
 * Gleicher Anfang und gleiches Ende werden vorab abgetrennt; sind die Mitten zu verschieden, gilt die alte ganz als entfernt.
 */
export function zeilenDiff(a, b, { maxD = 1500 } = {}) {
  const n = a.length;
  const m = b.length;
  let anfang = 0;
  while (anfang < n && anfang < m && a[anfang] === b[anfang]) anfang += 1;
  let ende = 0;
  while (ende < n - anfang && ende < m - anfang && a[n - 1 - ende] === b[m - 1 - ende]) ende += 1;
  const A = a.slice(anfang, n - ende);
  const B = b.slice(anfang, m - ende);
  const roh = myers(A, B, maxD) ?? [...A.map((z) => ['-', z]), ...B.map((z) => ['+', z])];
  // In einem zusammenhängenden Stück Änderungen erst alles Entfernte, dann alles Neue: so liest es sich, und so bleibt es gleich.
  const mitte = [];
  let weg = [];
  let dazu = [];
  const leeren = () => {
    mitte.push(...weg, ...dazu);
    weg = [];
    dazu = [];
  };
  for (const op of roh) {
    if (op[0] === '-') weg.push(op);
    else if (op[0] === '+') dazu.push(op);
    else {
      leeren();
      mitte.push(op);
    }
  }
  leeren();
  return [...a.slice(0, anfang).map((z) => [' ', z]), ...mitte, ...a.slice(n - ende).map((z) => [' ', z])];
}

/**
 * Unified-Patch zwischen zwei Texten, mit echten Zeilennummern (dieselbe Form wie `details.patch` von `edit`).
 * → { patch ('' wenn nichts anders ist), plus, minus }
 */
export function patchAus(name, alt, neu, { kontext = 3 } = {}) {
  const ops = zeilenDiff(zeilenVon(alt), zeilenVon(neu));
  let plus = 0;
  let minus = 0;
  const ort = []; // je Schritt: Zeilennummer im alten und im neuen Text davor
  let altNr = 1;
  let neuNr = 1;
  for (const [art] of ops) {
    ort.push([altNr, neuNr]);
    if (art === '+') plus += 1;
    else altNr += 1;
    if (art === '-') minus += 1;
    else neuNr += 1;
  }
  if (!plus && !minus) return { patch: '', plus: 0, minus: 0 };
  const bereiche = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === ' ') {
      k += 1;
      continue;
    }
    const start = Math.max(0, k - kontext);
    let letzte = k;
    let j = k + 1;
    while (j < ops.length) {
      if (ops[j][0] !== ' ') {
        letzte = j;
        j += 1;
        continue;
      }
      let weiter = j;
      while (weiter < ops.length && ops[weiter][0] === ' ') weiter += 1;
      if (weiter < ops.length && weiter - j <= 2 * kontext) j = weiter; // die nächste Änderung liegt nah: derselbe Bereich
      else break;
    }
    const stop = Math.min(ops.length, letzte + 1 + kontext);
    const teil = ops.slice(start, stop);
    const altZahl = teil.filter(([art]) => art !== '+').length;
    const neuZahl = teil.filter(([art]) => art !== '-').length;
    const [a0, b0] = ort[start];
    bereiche.push(`@@ -${altZahl ? a0 : a0 - 1},${altZahl} +${neuZahl ? b0 : b0 - 1},${neuZahl} @@\n${teil.map(([art, z]) => `${art}${z}`).join('\n')}`);
    k = stop;
  }
  return { patch: `--- ${name}\n+++ ${name}\n${bereiche.join('\n')}\n`, plus, minus };
}

/** Text einer Datei, wenn sie wie Text aussieht und nicht zu lang ist; sonst null. */
function alsText(puffer) {
  if (!puffer || puffer.length > DIFF_GRENZE) return null;
  if (puffer.subarray(0, 8192).includes(0)) return null;
  return puffer.toString('utf8');
}

/** Geänderte Zeilen aus einem Unified-Patch zählen (für `edit`, wenn der Text davor nicht mehr vorliegt). */
function zaehlePatch(patch) {
  let plus = 0;
  let minus = 0;
  for (const z of String(patch ?? '').split('\n')) {
    if (z.startsWith('+++') || z.startsWith('---')) continue;
    if (z.startsWith('+')) plus += 1;
    else if (z.startsWith('-')) minus += 1;
  }
  return { plus, minus };
}

// --- Ablage --------------------------------------------------------------------------------------------------------

/** Fehler mit HTTP-Status für die Wege der Oberfläche. */
const fehler = (text, status, mehr = {}) => Object.assign(new Error(text), { status, ...mehr });

export class Staende {
  /**
   * @param {object} o
   * @param {string|null} o.ordner  Ablageordner (`staendeOrdner(cfg)`); ohne ihn ist alles aus.
   * @param {() => number} [o.jetzt]
   * @param {number} [o.bildGrenze]  ab dieser Größe wird der Inhalt einer Datei nicht gesichert (Vorgabe `BILD_GRENZE`).
   */
  constructor({ ordner = null, jetzt = () => Date.now(), bildGrenze = BILD_GRENZE } = {}) {
    this.ordner = ordner;
    this.jetzt = jetzt;
    /** Größere Dateien werden nicht gesichert (nur in Tests kleiner als `BILD_GRENZE`). */
    this.bildGrenze = bildGrenze;
    /** Aufrufe zwischen „davor“ und „danach“: Schlüssel → { id, gespraech, pfad, vorher, vorText } */
    this.offen = new Map();
    /** Je Gespräch: für welche Paare aus Stand und Datei es schon eine aktive Änderung (mit gesichertem Inhalt) gibt. */
    this.gesichert = new Map();
  }

  get an() {
    return Boolean(this.ordner);
  }

  #dir(gespraech) {
    return join(this.ordner, `g-${String(gespraech).replace(/[^A-Za-z0-9_-]/g, '_')}`);
  }

  #logbuch(gespraech) {
    return join(this.#dir(gespraech), 'aenderungen.jsonl');
  }

  #schreibe(gespraech, zeile) {
    mkdirSync(this.#dir(gespraech), { recursive: true });
    appendFileSync(this.#logbuch(gespraech), `${JSON.stringify(zeile)}\n`);
  }

  #bildPfad(gespraech, kenn) {
    return join(this.#dir(gespraech), 'bilder', String(kenn));
  }

  #bildSichern(gespraech, puffer, kenn = sha(puffer)) {
    const ziel = this.#bildPfad(gespraech, kenn);
    if (!existsSync(ziel)) {
      mkdirSync(dirname(ziel), { recursive: true });
      writeFileSync(ziel, puffer);
    }
    return kenn;
  }

  /** Gesicherter Inhalt zu einer Prüfsumme, oder null. */
  #bild(gespraech, kenn) {
    if (!kenn) return null;
    try {
      return readFileSync(this.#bildPfad(gespraech, kenn));
    } catch {
      return null;
    }
  }

  /** Was gerade am Pfad liegt. → { da, datei (gewöhnliche Datei), groesse, puffer (bis zur Grenze), kenn } */
  #lies(pfad) {
    let st;
    try {
      st = statSync(pfad);
    } catch {
      return { da: false, datei: false, groesse: 0, puffer: null, kenn: null };
    }
    if (!st.isFile()) return { da: true, datei: false, groesse: 0, puffer: null, kenn: null };
    if (st.size > this.bildGrenze) return { da: true, datei: true, groesse: st.size, puffer: null, kenn: `gross:${st.size}:${Math.round(st.mtimeMs)}` };
    const puffer = readFileSync(pfad);
    return { da: true, datei: true, groesse: puffer.length, puffer, kenn: sha(puffer) };
  }

  /**
   * Alle festgehaltenen Änderungen eines Gesprächs in ihrer Reihenfolge, ohne die zurückgenommenen und ohne die, die nichts
   * bewirkt haben (abgewiesen, gescheitert). → { aenderungen, zurueck }
   */
  lesen(gespraech) {
    if (!this.an) return { aenderungen: [], zurueck: [] };
    let roh;
    try {
      roh = readFileSync(this.#logbuch(gespraech), 'utf8');
    } catch {
      return { aenderungen: [], zurueck: [] };
    }
    const nachId = new Map();
    const folge = [];
    const doppelt = new Map(); // derselbe Aufruf nach einem Neustart noch einmal festgehalten: zweite Kennung → erste
    const aufrufe = new Map();
    const weg = new Set();
    const zurueck = [];
    for (const text of roh.split('\n')) {
      if (!text) continue;
      let z;
      try {
        z = JSON.parse(text);
      } catch {
        continue; // eine abgerissene letzte Zeile
      }
      if (z.art === 'aenderung') {
        const schluessel = `${z.kind ?? ''}\n${z.aufruf}`;
        const erste = aufrufe.get(schluessel);
        if (erste !== undefined) {
          doppelt.set(z.id, erste);
          continue;
        }
        aufrufe.set(schluessel, z.id);
        nachId.set(z.id, { ...z, fertig: false, nachher: null, plus: null, minus: null });
        folge.push(z.id);
      } else if (z.art === 'ergebnis') {
        const a = nachId.get(doppelt.get(z.id) ?? z.id);
        if (a) Object.assign(a, { fertig: true, nachher: z.nachher ?? null, plus: z.plus ?? null, minus: z.minus ?? null, gescheitert: z.fehler === true });
      } else if (z.art === 'zurueck') {
        zurueck.push(z);
        for (const id of z.aenderungen ?? []) weg.add(id);
      }
    }
    const aenderungen = folge.map((id) => nachId.get(id)).filter((a) => !weg.has(a.id) && !(a.fertig && (a.nachher ?? null) === (a.vorher ?? null)));
    return { aenderungen, zurueck };
  }

  #gesichertFuer(gespraech) {
    let menge = this.gesichert.get(gespraech);
    if (!menge) {
      menge = new Set(this.lesen(gespraech).aenderungen.map((a) => `${standKenn(a.stand)}\n${a.pfad}`));
      this.gesichert.set(gespraech, menge);
    }
    return menge;
  }

  /**
   * Vor dem Aufruf: den Stand der Datei festhalten. Den Inhalt sichert der Runner bei der ersten Änderung einer Datei je Stand
   * (nur dorthin spult man zurück); von den weiteren genügt die Prüfsumme.
   * @param {object} o
   * @param {*} o.gespraech       Gespräch, dem die Änderung zählt (bei einem Unteragenten das des Auftraggebers).
   * @param {*} [o.kind]          Gespräch des Unteragenten, sonst null.
   * @param {string} o.schluessel Schlüssel des Aufrufs für `nachher`.
   * @param {string} o.aufruf     Kennung des Werkzeugaufrufs.
   * @param {string} o.werkzeug   write | edit
   * @param {string} o.pfad       aufgelöster Pfad (`werkzeugPfad`).
   * @param {*} o.stand           Kennung der Nachricht des Menschen, auf die hin der Agent gerade arbeitet (oder null).
   */
  vorher({ gespraech, kind = null, schluessel, aufruf, werkzeug, pfad, stand = null }) {
    if (!this.an) return null;
    const jetzt = this.#lies(pfad);
    if (jetzt.da && !jetzt.datei) return null; // ein Ordner: das Werkzeug scheitert ohnehin
    const menge = this.#gesichertFuer(gespraech);
    const paar = `${standKenn(stand)}\n${pfad}`;
    let bild = false;
    if (jetzt.da && jetzt.puffer) {
      if (!menge.has(paar) || existsSync(this.#bildPfad(gespraech, jetzt.kenn))) {
        this.#bildSichern(gespraech, jetzt.puffer, jetzt.kenn);
        bild = true;
      }
    }
    const satz = {
      art: 'aenderung',
      id: randomUUID().slice(0, 13),
      zeit: this.jetzt(),
      aufruf: String(aufruf),
      werkzeug,
      pfad,
      gabEs: jetzt.da,
      vorher: jetzt.kenn,
      groesse: jetzt.groesse,
      stand: stand === undefined ? null : stand,
      ...(kind !== null && kind !== undefined ? { kind: String(kind) } : {}),
      ...(jetzt.da ? { bild } : {}),
      ...(jetzt.da && !jetzt.puffer ? { zuGross: true } : {}),
    };
    this.#schreibe(gespraech, satz);
    menge.add(paar);
    this.offen.set(schluessel, { id: satz.id, gespraech, pfad, gabEs: jetzt.da, vorher: jetzt.kenn, vorText: jetzt.da ? alsText(jetzt.puffer) : '' });
    return satz;
  }

  /**
   * Nach dem Aufruf: neue Prüfsumme und geänderte Zeilen festhalten. → { plus, minus, patch (Text vorher gegen nachher, wenn
   * beide Text sind), neu (die Datei gab es vorher nicht), unveraendert } oder null, wenn zu dem Aufruf nichts festgehalten wurde.
   */
  nachher({ schluessel, gescheitert = false, patchVomWerkzeug = null, name = null }) {
    const o = this.offen.get(schluessel);
    if (!o) return null;
    this.offen.delete(schluessel);
    const jetzt = this.#lies(o.pfad);
    let plus = null;
    let minus = null;
    let patch = null;
    const nachText = jetzt.da ? alsText(jetzt.puffer) : '';
    if ((jetzt.kenn ?? null) === (o.vorher ?? null)) {
      plus = 0;
      minus = 0;
    } else if (o.vorText !== null && nachText !== null) {
      const p = patchAus(name ?? o.pfad, o.vorText, nachText);
      plus = p.plus;
      minus = p.minus;
      patch = p.patch.length <= PATCH_GRENZE ? p.patch : null;
    } else if (patchVomWerkzeug) {
      ({ plus, minus } = zaehlePatch(patchVomWerkzeug));
    }
    this.#schreibe(o.gespraech, { art: 'ergebnis', id: o.id, zeit: this.jetzt(), nachher: jetzt.kenn, plus, minus, ...(gescheitert ? { fehler: true } : {}) });
    return { plus, minus, patch, neu: !o.gabEs, unveraendert: (jetzt.kenn ?? null) === (o.vorher ?? null) };
  }

  /**
   * Was die Oberfläche zeigt: die Dateien, die unterm Strich anders sind als vor der Arbeit des Agenten, und die Stände.
   * @param {*} gespraech
   * @param {object} o
   * @param {string|null} o.ordner     Ordner der Sitzung (für die Anzeige der Pfade).
   * @param {Array} [o.eintraege]      sichtbarer Verlauf (für Zeit und Anfang der Nachricht je Stand und für die Frage, ob das Gespräch mit zurück kann).
   */
  uebersicht(gespraech, { ordner = null, eintraege = [] } = {}) {
    const { aenderungen } = this.lesen(gespraech);
    const jeDatei = new Map();
    for (const a of aenderungen) {
      const d = jeDatei.get(a.pfad) ?? { erste: a, letzte: a, anzahl: 0 };
      d.letzte = a;
      d.anzahl += 1;
      jeDatei.set(a.pfad, d);
    }
    const dateien = [];
    let plusGesamt = 0;
    let minusGesamt = 0;
    for (const [pfad, d] of jeDatei) {
      const jetzt = this.#lies(pfad);
      if ((jetzt.kenn ?? null) === (d.erste.vorher ?? null)) continue; // unterm Strich wie vorher
      const basis = d.erste.gabEs ? this.#bild(gespraech, d.erste.vorher) : Buffer.alloc(0);
      const basisText = basis === null ? null : alsText(basis);
      const jetztText = jetzt.da ? alsText(jetzt.puffer) : '';
      let plus = null;
      let minus = null;
      if (basisText !== null && jetztText !== null) {
        ({ plus, minus } = patchAus(pfad, basisText, jetztText));
        plusGesamt += plus;
        minusGesamt += minus;
      }
      dateien.push({
        pfad,
        relativ: relativZu(ordner, pfad),
        zustand: !d.erste.gabEs ? 'neu' : !jetzt.da ? 'geloescht' : 'geaendert',
        plus,
        minus,
        aenderungen: d.anzahl,
        // seit der letzten Änderung des Agenten von jemand anderem geändert (Befehl, Editor)
        fremd: d.letzte.fertig ? (jetzt.kenn ?? null) !== (d.letzte.nachher ?? null) : false,
        // lässt sich der Stand vor der Arbeit wiederherstellen?
        gesichert: !d.erste.gabEs || basis !== null,
      });
    }
    const mensch = new Map();
    let kopf = -1; // Stelle des letzten Neuanfangs des Kontexts (leeren, verdichten)
    eintraege.forEach((e, i) => {
      if (e?.kind === 'fyos.mensch' && e.data?.von !== 'runner') mensch.set(String(e.id), { zeit: e.data?.zeit ?? null, text: String(e.data?.text ?? ''), stelle: i });
      else if (e?.kind === 'pi.reset' || e?.kind === 'pi.compaction') kopf = i;
    });
    const gruppen = new Map();
    for (const a of aenderungen) {
      const id = standKenn(a.stand);
      const g = gruppen.get(id) ?? { id, zeit: a.zeit, aenderungen: 0, pfade: new Set() };
      g.aenderungen += 1;
      g.pfade.add(a.pfad);
      gruppen.set(id, g);
    }
    const staende = [...gruppen.values()].map((g) => {
      const m = mensch.get(g.id);
      const zeit = m?.zeit ?? g.zeit;
      return {
        id: g.id,
        zeit: typeof zeit === 'number' ? zeit : Date.parse(zeit) || g.zeit,
        titel: m ? m.text.replace(/\s+/g, ' ').trim().slice(0, 120) : null,
        aenderungen: g.aenderungen,
        dateien: g.pfade.size,
        // Das Gespräch kann mit zurück, wenn die Nachricht noch im Kontext des Modells liegt (nicht vor einem Leeren oder Verdichten).
        gespraech: Boolean(m) && m.stelle > kopf,
      };
    });
    return { dateien, staende, gesamt: { dateien: dateien.length, plus: plusGesamt, minus: minusGesamt } };
  }

  /** Der Unterschied einer Datei zwischen dem Stand vor der Arbeit des Agenten und jetzt, als Unified-Patch. */
  diff(gespraech, pfad, { ordner = null } = {}) {
    const erste = this.lesen(gespraech).aenderungen.find((a) => a.pfad === pfad);
    if (!erste) throw fehler('Zu dieser Datei ist in dieser Sitzung keine Änderung festgehalten', 404);
    const jetzt = this.#lies(pfad);
    const basis = erste.gabEs ? this.#bild(gespraech, erste.vorher) : Buffer.alloc(0);
    const basisText = basis === null ? null : alsText(basis);
    const jetztText = jetzt.da ? alsText(jetzt.puffer) : '';
    const name = relativZu(ordner, pfad);
    if (basisText === null || jetztText === null) return { pfad, relativ: name, patch: null, plus: null, minus: null, grund: basis === null ? 'nicht_gesichert' : 'kein_text' };
    const p = patchAus(name, basisText, jetztText, { kontext: 3 });
    const zuLang = p.patch.length > 4 * PATCH_GRENZE;
    return { pfad, relativ: name, patch: zuLang ? null : p.patch, plus: p.plus, minus: p.minus, ...(zuLang ? { grund: 'zu_lang' } : {}) };
  }

  /** Welche Änderungen ein Zurücksetzen träfe: ab einem Stand alle späteren, oder alle einer Datei. */
  #betroffen(aenderungen, { stand, datei }) {
    if (datei !== undefined && datei !== null) return aenderungen.filter((a) => a.pfad === datei);
    const ab = aenderungen.findIndex((a) => standKenn(a.stand) === standKenn(stand));
    return ab < 0 ? [] : aenderungen.slice(ab);
  }

  /**
   * Was ein Zurücksetzen täte, ohne etwas zu ändern. → { aenderungen (Kennungen), dateien: [{ pfad, relativ, aktion, fremd }] }
   * aktion: wiederherstellen | loeschen | unveraendert | nicht_gesichert
   */
  pruefen(gespraech, { stand, datei, ordner = null } = {}) {
    const { aenderungen } = this.lesen(gespraech);
    const ziel = this.#betroffen(aenderungen, { stand, datei });
    const erste = new Map();
    for (const a of ziel) if (!erste.has(a.pfad)) erste.set(a.pfad, a);
    const letzte = new Map();
    for (const a of aenderungen) letzte.set(a.pfad, a);
    const dateien = [];
    for (const [pfad, e] of erste) {
      const jetzt = this.#lies(pfad);
      const l = letzte.get(pfad);
      const gleich = (jetzt.kenn ?? null) === (e.vorher ?? null);
      const aktion = gleich ? 'unveraendert' : !e.gabEs ? 'loeschen' : this.#bild(gespraech, e.vorher) === null ? 'nicht_gesichert' : 'wiederherstellen';
      dateien.push({
        pfad,
        relativ: relativZu(ordner, pfad),
        aktion,
        fremd: !gleich && l?.fertig === true && (jetzt.kenn ?? null) !== (l.nachher ?? null),
      });
    }
    return { aenderungen: ziel.map((a) => a.id), dateien };
  }

  /**
   * Dateien zurücksetzen: auf einen Stand (`stand`, alle Änderungen ab dort) oder eine Datei auf ihren Zustand vor der Arbeit
   * des Agenten (`datei`). Wurde eine Datei seit der letzten Änderung des Agenten von jemand anderem geändert, geschieht
   * nichts und der Fehler nennt sie (Status 409), außer mit `trotzdem`. Was überschrieben oder gelöscht wird, ist vorher gesichert.
   * → { dateien: [{ pfad, relativ, aktion: wiederhergestellt | geloescht | unveraendert | nicht_gesichert }] }
   */
  zurueck(gespraech, { stand, datei, trotzdem = false, ordner = null } = {}) {
    if (!this.an) throw fehler('Stände gibt es hier nicht', 404);
    const plan = this.pruefen(gespraech, { stand, datei, ordner });
    const konflikte = plan.dateien.filter((d) => d.fremd && d.aktion !== 'unveraendert');
    if (konflikte.length && !trotzdem) {
      throw fehler(
        `Seit der letzten Änderung des Agenten wurde anderes geändert: ${konflikte.map((d) => d.relativ).join(', ')}. Nichts wurde zurückgesetzt.`,
        409,
        { konflikte: konflikte.map((d) => ({ pfad: d.pfad, relativ: d.relativ })) },
      );
    }
    const { aenderungen } = this.lesen(gespraech);
    const erste = new Map();
    for (const a of this.#betroffen(aenderungen, { stand, datei })) if (!erste.has(a.pfad)) erste.set(a.pfad, a);
    const getan = [];
    for (const d of plan.dateien) {
      const e = erste.get(d.pfad);
      if (d.aktion === 'unveraendert' || d.aktion === 'nicht_gesichert') {
        getan.push({ pfad: d.pfad, relativ: d.relativ, aktion: d.aktion });
        continue;
      }
      const jetzt = this.#lies(d.pfad);
      const davor = jetzt.da && jetzt.puffer ? this.#bildSichern(gespraech, jetzt.puffer, jetzt.kenn) : null;
      if (d.aktion === 'loeschen') {
        if (jetzt.da) unlinkSync(d.pfad);
        getan.push({ pfad: d.pfad, relativ: d.relativ, aktion: 'geloescht', ...(davor ? { davor } : {}) });
      } else {
        mkdirSync(dirname(d.pfad), { recursive: true });
        writeFileSync(d.pfad, this.#bild(gespraech, e.vorher));
        getan.push({ pfad: d.pfad, relativ: d.relativ, aktion: 'wiederhergestellt', ...(davor ? { davor } : {}) });
      }
    }
    // Was sich nicht wiederherstellen ließ (kein gesicherter Inhalt), bleibt als Änderung stehen: die Datei ist ja noch anders.
    const offenGeblieben = new Set(getan.filter((d) => d.aktion === 'nicht_gesichert').map((d) => d.pfad));
    const zurueckgenommen = this.#betroffen(aenderungen, { stand, datei }).filter((a) => !offenGeblieben.has(a.pfad)).map((a) => a.id);
    this.#schreibe(gespraech, {
      art: 'zurueck',
      id: randomUUID().slice(0, 13),
      zeit: this.jetzt(),
      ...(datei !== undefined && datei !== null ? { datei } : { stand: standKenn(stand) }),
      aenderungen: zurueckgenommen,
      dateien: getan.map(({ pfad, aktion, davor }) => ({ pfad, aktion, ...(davor ? { davor } : {}) })),
    });
    this.gesichert.delete(gespraech);
    return { dateien: getan.map(({ pfad, relativ, aktion }) => ({ pfad, relativ, aktion })) };
  }

  /** Stände von Gesprächen abräumen, in denen seit `tage` Tagen nichts mehr festgehalten wurde. → Zahl der entfernten Ordner */
  aufraeumen({ tage = STAENDE_TAGE } = {}) {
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
        if (statSync(join(dir, 'aenderungen.jsonl')).mtimeMs < grenze) {
          rmSync(dir, { recursive: true, force: true });
          entfernt += 1;
        }
      } catch {
        /* ohne Logbuch bleibt der Ordner, wie er ist */
      }
    }
    return entfernt;
  }
}

// --- Haken ---------------------------------------------------------------------------------------------------------

/** Die Nachricht des Menschen, auf die hin der Agent gerade arbeitet: Kennung des Eintrags oder null. */
async function standVon(harness, gespraech) {
  const lauf = harness?.();
  if (!lauf) return null;
  const conv = await gespraechOeffnen(lauf, gespraech);
  if (!conv) return null;
  const e = await neuesterEintragWo(conv, (x) => x.kind === 'fyos.mensch' && x.data?.von !== 'runner');
  return e ? e.id : null;
}

/**
 * Der Haken um `write` und `edit`: hält den Stand davor und das Ergebnis fest. Er steht als letzter in der Reihe (nach Modus
 * und Wachen): so läuft er erst, wenn der Aufruf wirklich ausgeführt wird. Er weist nie ab; lässt sich ein Stand nicht
 * sichern, läuft der Aufruf trotzdem. `write` bekommt den Patch gegen den Stand davor ans Ergebnis (`details.patch`), wie
 * `edit` ihn schon trägt: die Oberfläche zeigt damit auch dort, was sich wirklich geändert hat.
 * @param {object} o
 * @param {Staende} o.staende
 * @param {() => object} o.harness   der offene Lauf
 * @param {(gespraech) => Promise<string|null>} o.cwdFuer
 */
export function staendeHaken({ staende, harness, cwdFuer }) {
  const schluesselVon = (api, call) => `${api.conversationId}\n${call.id}`;
  return hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      if (!staende?.an || !DATEI_WERKZEUGE.has(call.name)) return undefined;
      try {
        const roh = call.arguments?.path;
        if (typeof roh !== 'string' || !roh) return undefined;
        const { auftraggeber } = await modusFuer(api, context);
        const gespraech = auftraggeber ?? api.conversationId;
        const cwd = (await cwdFuer?.(api.conversationId).catch(() => null)) ?? process.cwd();
        staende.vorher({
          gespraech,
          kind: auftraggeber !== undefined && auftraggeber !== null ? api.conversationId : null,
          schluessel: schluesselVon(api, call),
          aufruf: call.id,
          werkzeug: call.name,
          pfad: werkzeugPfad(cwd, roh),
          stand: await standVon(harness, gespraech),
        });
      } catch (grund) {
        console.error(`[fyos-runner] Stand vor ${call.name} nicht gesichert: ${String(grund?.message ?? grund).split('\n')[0]}`);
      }
      return undefined;
    },
    afterTool: async (call, result, api) => {
      if (!staende?.an || !DATEI_WERKZEUGE.has(call.name)) return result;
      try {
        const mehr = staende.nachher({
          schluessel: schluesselVon(api, call),
          gescheitert: result?.isError === true,
          patchVomWerkzeug: typeof result?.details?.patch === 'string' ? result.details.patch : null,
          name: String(call.arguments?.path ?? ''),
        });
        // Nur beim Überschreiben: eine neue Datei zeigt die Oberfläche schon aus dem Aufruf (lauter neue Zeilen, gekürzt).
        if (mehr?.patch && !mehr.neu && call.name === 'write' && result?.isError !== true) return { ...result, details: { ...(result.details ?? {}), patch: mehr.patch } };
      } catch (grund) {
        console.error(`[fyos-runner] Stand nach ${call.name} nicht festgehalten: ${String(grund?.message ?? grund).split('\n')[0]}`);
      }
      return result;
    },
  });
}
