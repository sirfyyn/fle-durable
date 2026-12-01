/**
 * wissen-weg.js — Tafel „Wissen“ der Hülle (Paket B1, Prototyp `apps/fyos-agent/prototyp/ausbau.html`, Tafel „Gedächtnis und Wissen“).
 *
 * Nur lesend, über den Hub: `wissen.suchen` (Wissensbasis, Wiki, Doku, Fähigkeiten, Dokumente, Ablage; das Gedächtnis nur, wenn die Tafel
 * es ausdrücklich verlangt) und `wissen.lesen` (eine Adresse aus der Suche auflösen). Der Hub sieht die Aufrufe unter der Kennung des Runners.
 *
 *   GET /api/wissen?q=&limit=&gedaechtnis=1   → { treffer: [{ titel, quelle, adresse, reife, stand, auszug }], satz }
 *   GET /api/wissen/lesen?adresse=            → { adresse, titel, art, reife, text, aufloesbar }
 * Schalter `pi_durable.oberflaeche.wissen` (lokal an).
 */

const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

export class WissenFehler extends Error {
  constructor(status, meldung) {
    super(meldung);
    this.status = status;
  }
}

/** Gruppen ohne Angabe: die Vorgabe des Hubs; mit Gedächtnis: dieselben plus `gedaechtnis` (Erinnerungen nur auf Wunsch). */
const MIT_GEDAECHTNIS = ['wissen', 'wiki', 'extern', 'faehigkeiten', 'dokumente', 'ablage', 'entscheidungen', 'gedaechtnis'];

/** Antwort von `wissen.suchen` auf das, was die Tafel zeigt. */
export function trefferSicht(ergebnis) {
  const r = ergebnis && typeof ergebnis === 'object' ? ergebnis : {};
  // Ohne Titel und ohne Kennung ist es kein Treffer (etwa ein Platzhalter „… weitere“ einer gekürzten Liste): nicht zeigen.
  const echt = (Array.isArray(r.treffer) ? r.treffer : []).filter((t) => t && typeof t === 'object' && (t.titel || t.kennung || t.adresse));
  const treffer = echt.slice(0, 20).map((t) => ({
    titel: text(t?.titel, 300) || 'ohne Titel',
    quelle: text(t?.quelle, 80),
    adresse: text(t?.kennung ?? t?.adresse, 400),
    reife: text(t?.reife, 20),
    stand: text(t?.stand, 20),
    auszug: text(t?.auszug, 600),
  }));
  return { treffer, satz: text(r.satz, 300) };
}

function brauchtHub(hub) {
  if (!hub || hub.konfiguriert !== true) throw new WissenFehler(503, 'Ohne Hub gibt es hier kein Wissen.');
}

export async function wissenSuchen(hub, { q, limit = 10, gedaechtnis = false } = {}) {
  brauchtHub(hub);
  const frage = String(q ?? '').trim().slice(0, 300);
  if (!frage) throw new WissenFehler(400, 'Suchwörter fehlen.');
  const n = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 10)));
  // Ansicht `voll`: die Kurzansicht des Hubs kürzt Listen auf 8 Einträge, die Tafel zeigte dann 8 Treffer und eine leere Karte (27.11.2026).
  const r = await hub.aufrufen('wissen.suchen', { q: frage, limit: n, ...(gedaechtnis ? { gruppen: MIT_GEDAECHTNIS } : {}) }, { timeoutMs: 15000, ansicht: 'voll' });
  if (!r?.ok) throw new WissenFehler(502, text(r?.fehler, 200) || 'Der Hub hat nicht geantwortet.');
  return trefferSicht(r.result);
}

export async function wissenLesen(hub, adresse) {
  brauchtHub(hub);
  const a = String(adresse ?? '').trim();
  if (!a || a.length > 400 || /[\u0000-\u001f]/.test(a)) throw new WissenFehler(400, 'Adresse fehlt oder ist ungültig.');
  const r = await hub.aufrufen('wissen.lesen', { adresse: a, zeichen: 20000 }, { timeoutMs: 15000, ansicht: 'voll' });
  if (!r?.ok) throw new WissenFehler(502, text(r?.fehler, 200) || 'Der Hub hat nicht geantwortet.');
  const e = r.result && typeof r.result === 'object' ? r.result : {};
  return {
    adresse: text(e.adresse, 400) || a,
    titel: text(e.titel, 300),
    art: text(e.art, 40),
    reife: text(e.reife, 20),
    aufloesbar: e.aufloesbar !== false,
    text: text(e.text, 20000),
  };
}
