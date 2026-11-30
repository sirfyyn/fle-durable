/**
 * konnektoren.js — Tafel „Konnektoren“ der Hülle (Paket B1, Prototyp `apps/fyos-agent/prototyp/ausbau.html`, „Konnektoren und Plugins“).
 *
 * Nur lesend: die Konten bei anderen Diensten über das Hub-Werkzeug `konten.uebersicht` (ob verbunden, mit welchem Konto, welche Rechte,
 * der Weg zum Verwalten; Tokens kommen nie mit), auf Klick `konten.pruefen` (fragt den Anbieter mit dem gespeicherten Zugang), und die
 * Fähigkeiten dieses Runners: welche Schalter `pi_durable.oberflaeche.<name>` an sind (`kann`), damit sichtbar ist, was am vollen Runner fehlt.
 *
 *   GET /api/konnektoren                     → { konten: [...], satz, verwalten, faehigkeiten: [{ name, titel, an }], hub: { konfiguriert } }
 *   GET /api/konnektoren/pruefen?anbieter=   → { anbieter, geprueft, traegt, konto, satz }
 * Schalter `pi_durable.oberflaeche.konnektoren` (lokal an).
 */
import { kann } from './config.js';

const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

/** Die Schalter der Oberfläche mit lesbarem Namen, in der Reihenfolge der Tafel. */
export const FAEHIGKEITEN = Object.freeze([
  ['dateien', 'Dateien im Ordner der Sitzung'],
  ['bilder', 'Bilder ansehen'],
  ['anhaenge', 'Bilder und Dateien an der Nachricht'],
  ['staende', 'Stände und Zurückspulen'],
  ['git', 'Git je Sitzung'],
  ['browser', 'Browser des Agenten'],
  ['aufgaben', 'Aufgabenliste'],
  ['suche', 'Suchwerkzeuge grep, find, ls'],
  ['skills', 'Skills im Systemtext'],
  ['schleifenwache', 'Bremse gegen Schleifen'],
  ['modellsuche', 'Alle erreichbaren Modelle'],
  ['betrieb', 'Tafel Betrieb'],
  ['wissen', 'Tafel Wissen'],
  ['konnektoren', 'Tafel Konnektoren'],
]);

export function faehigkeiten(cfg) {
  return FAEHIGKEITEN.map(([name, titel]) => ({ name, titel, an: kann(cfg, name) }));
}

export class KonnektorFehler extends Error {
  constructor(status, meldung) {
    super(meldung);
    this.status = status;
  }
}

/** Nur https-Wege kommen mit (der Hub nennt den Weg zum Verbinden oder Verwalten). */
const httpsWeg = (v) => {
  const s = text(v, 600);
  try {
    return new URL(s).protocol === 'https:' ? s : '';
  } catch {
    return '';
  }
};

/** Antwort von `konten.uebersicht` (ansicht voll) auf das, was die Tafel zeigt. */
export function kontenSicht(ergebnis) {
  const r = ergebnis && typeof ergebnis === 'object' ? ergebnis : {};
  const konten = (Array.isArray(r.konten) ? r.konten : []).filter((k) => k && typeof k.id === 'string').slice(0, 60).map((k) => ({
    id: text(k.id, 40),
    name: text(k.name, 80) || text(k.id, 40),
    art: text(k.art, 40),
    verbunden: k.verbunden !== false,
    konto: text(k.konto, 120),
    rechte: (Array.isArray(k.rechte) ? k.rechte : []).filter((x) => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, 80)),
    pruefbar: k.pruefbar === true,
    verbinden: httpsWeg(k.verbinden),
  }));
  return { konten, satz: text(r.satz, 300), verwalten: httpsWeg(r.verwalten) };
}

export async function konnektorenLage(hub, cfg) {
  const basis = { faehigkeiten: faehigkeiten(cfg), hub: { konfiguriert: hub?.konfiguriert === true } };
  if (!basis.hub.konfiguriert) return { ...basis, konten: [], satz: 'Ohne Hub keine Konten.', verwalten: '' };
  let r;
  try {
    r = await hub.aufrufen('konten.uebersicht', {}, { ansicht: 'voll', timeoutMs: 10000 });
  } catch (f) {
    return { ...basis, konten: [], satz: '', verwalten: '', fehler: text(f?.message, 200) || 'Hub nicht erreichbar' };
  }
  if (!r?.ok) return { ...basis, konten: [], satz: '', verwalten: '', fehler: text(r?.fehler, 200) || 'konten.uebersicht ohne Antwort' };
  return { ...basis, ...kontenSicht(r.result) };
}

export async function kontoPruefen(hub, anbieter) {
  if (!hub || hub.konfiguriert !== true) throw new KonnektorFehler(503, 'Ohne Hub kann nichts geprüft werden.');
  const a = String(anbieter ?? '').trim();
  if (!/^[a-z0-9-]{2,40}$/.test(a)) throw new KonnektorFehler(400, 'Anbieter fehlt oder ist ungültig.');
  const r = await hub.aufrufen('konten.pruefen', { anbieter: a }, { timeoutMs: 15000 });
  if (!r?.ok) return { anbieter: a, geprueft: false, traegt: null, konto: '', satz: text(r?.fehler, 200) || 'Prüfung fehlgeschlagen' };
  // Antwort des Hubs: { geprueft, traegt, konto } oder { geprueft: false, hinweis }
  const e = r.result && typeof r.result === 'object' ? r.result : {};
  const geprueft = e.geprueft === true;
  const traegt = geprueft ? e.traegt === true : null;
  const satz = text(e.hinweis, 300) || (traegt === true ? 'Die Verbindung trägt.' : traegt === false ? 'Die Verbindung trägt nicht.' : '');
  return { anbieter: a, geprueft, traegt, konto: text(e.konto, 120), satz };
}
