/**
 * betrieb.js — Lage für die Tafel „Betrieb“ der Hülle (Paket B1, Prototyp `apps/fyos-agent/prototyp/ausbau.html`).
 *
 * Nur lesend: Modell des Runners (antwortet es?), Hub (erreichbar?) und die Knoten des Clusters über das Hub-Werkzeug
 * `cluster.knoten` (CPU, Speicher, GPUs mit Auslastung und VRAM), 15 s gehalten, damit eine offene Tafel den Hub nicht bei
 * jedem Blick fragt. Dazu FLE Link auf diesem Rechner, wenn es läuft (Studio-API `/api/engine` und `/api/live`, wie im Studio
 * selbst: Modell, tok/s, Prefill, Annahme der Entwürfe, Slots, RAM und GPUs), 3 s gehalten, und „Dieser Rechner“ (RAM und GPUs
 * aus FLE Link, sonst der Speicher aus dem System). Ohne Hub fehlt `cluster`, ohne FLE Link `flelink`; der Rest steht trotzdem da.
 *
 *   GET /api/betrieb  (Schalter `pi_durable.oberflaeche.betrieb`, lokal an)
 */

import { execFile } from 'node:child_process';

const zahl = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');

/** Antwort von `cluster.knoten` auf das, was die Tafel zeigt; Unbekanntes fällt weg. */
export function knotenSicht(ergebnis) {
  const r = ergebnis && typeof ergebnis === 'object' ? ergebnis : {};
  const knoten = (Array.isArray(r.knoten) ? r.knoten : []).slice(0, 32).map((k) => {
    const a = k?.auslastung ?? {};
    const kap = k?.kapazitaet ?? {};
    return {
      name: text(k?.name, 80),
      bereit: k?.bereit === true,
      abgesperrt: k?.abgesperrt === true,
      probleme: Array.isArray(k?.probleme) ? k.probleme.length : 0,
      aufgaben: (Array.isArray(k?.aufgaben) ? k.aufgaben : []).filter((x) => typeof x === 'string').slice(0, 6).map((x) => x.slice(0, 40)),
      cpuProzent: zahl(a.cpu_prozent),
      ramGib: zahl(a.ram_gib),
      ramGesamtGib: zahl(kap.ram_gib),
      gpus: (Array.isArray(a.gpus) ? a.gpus : []).slice(0, 8).map((g) => {
        const belegt = zahl(g?.vram_mib);
        const frei = zahl(g?.vram_frei_mib);
        return {
          nr: text(String(g?.nr ?? ''), 8),
          modell: text(g?.modell, 80),
          auslastungProzent: zahl(g?.auslastung_prozent),
          vramMib: belegt,
          vramGesamtMib: belegt !== null && frei !== null ? belegt + frei : null,
          temperaturC: zahl(g?.temperatur_c),
        };
      }),
    };
  });
  return { satz: text(r.satz, 300), knoten, stand: text(r.ts, 40) || null };
}

/** Antwort von FLE Link (`GET /api/engine`, letzter Eintrag aus `GET /api/live`) auf das, was die Tafel zeigt. */
export function flelinkSicht(engine, live) {
  const e = engine && typeof engine === 'object' ? engine : {};
  const verlauf = Array.isArray(live?.history) ? live.history : [];
  const s = verlauf.length ? verlauf[verlauf.length - 1] ?? {} : {};
  const letzte = live?.last_response && typeof live.last_response === 'object' ? live.last_response : {};
  // ohne frische Probe (FLE Link misst nur, solange jemand hinsieht) die Zeiten der letzten Antwort
  const tokS = zahl(s.decode) ?? zahl(letzte.predicted_per_second);
  return {
    zustand: text(e.state, 40) || null,
    modell: text(e.model?.name, 200) || null,
    kontext: zahl(e.n_ctx),
    slots: zahl(s.slots) ?? zahl(e.slots),
    slotsBelegt: zahl(s.slots_busy),
    beschaeftigt: typeof s.busy === 'boolean' ? s.busy : null,
    wartend: zahl(s.deferred),
    tokS,
    prefillTokS: zahl(s.prefill) ?? zahl(letzte.prompt_per_second),
    annahme: zahl(s.accept),
    ausLetzterAntwort: zahl(s.decode) === null && tokS !== null,
    ramBelegt: zahl(s.ram_used),
    ramGesamt: zahl(s.ram_total),
    gpus: (Array.isArray(s.gpus) ? s.gpus : []).slice(0, 8).map((g) => ({
      nr: text(String(g?.index ?? ''), 8),
      modell: text(g?.name, 80),
      auslastungProzent: zahl(g?.utilization),
      vramMib: zahl(g?.memory_used) === null ? null : g.memory_used / 1048576,
      vramGesamtMib: zahl(g?.memory_total) === null ? null : g.memory_total / 1048576,
      temperaturC: zahl(g?.temperature_c),
    })),
  };
}

const GIB = 1024 ** 3;

/**
 * Verfügbarer Speicher auf macOS aus `vm_stat` (frei, inaktiv, spekulativ, löschbar), wie ihn die Aktivitätsanzeige als „nicht belegt“ zählt.
 * `os.freemem()` nennt dort nur die freien Seiten und läßt einen Mac mit 8 GB fast immer voll aussehen. Ohne `vm_stat`: null.
 */
export function vmStatVerfuegbar(ausgabe) {
  const t = String(ausgabe ?? '');
  const seite = Number(/page size of (\d+) bytes/.exec(t)?.[1]);
  if (!Number.isFinite(seite) || seite <= 0) return null;
  const seiten = (name) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(t)?.[1] ?? 0);
  const n = seiten('free') + seiten('inactive') + seiten('speculative') + seiten('purgeable');
  return n > 0 ? n * seite : null;
}

export function macVerfuegbar() {
  return new Promise((ok) => {
    execFile('vm_stat', [], { timeout: 1500 }, (fehler, aus) => ok(fehler ? null : vmStatVerfuegbar(aus)));
  });
}

export class Betriebslage {
  /**
   * @param {{ hub: { konfiguriert: boolean, gesundheit: Function, aufrufen: Function }, modell: () => ({ name: string|null, antwortet: boolean|null }),
   *           flelink?: string|null, holen?: typeof fetch, system?: { totalmem: () => number, freemem: () => number, hostname?: () => string },
   *           jetzt?: () => number, haltenMs?: number, flelinkHaltenMs?: number }} o
   * `flelink`: Adresse des Studios von FLE Link (lokal `http://127.0.0.1:8642`); dort liegen Tempo des Modells, RAM und GPUs dieses Rechners.
   */
  constructor({ hub, modell, flelink = null, holen = fetch, system = null, jetzt = Date.now, haltenMs = 15_000, flelinkHaltenMs = 3_000 }) {
    this.hub = hub;
    this.modell = modell;
    this.flelinkUrl = flelink ? String(flelink).replace(/\/+$/, '') : null;
    this.holen = holen;
    this.system = system;
    this.jetzt = jetzt;
    this.teile = {
      hub: { halten: haltenMs, wert: null, zeit: 0, laeuft: null },
      flelink: { halten: flelinkHaltenMs, wert: null, zeit: 0, laeuft: null },
      // was FLE Link über den Rechner weiß (`/api/system`) und der Speicher laut System ändern sich langsamer: 30 s
      rechner: { halten: 30_000, wert: null, zeit: 0, laeuft: null },
    };
  }

  /** Ein Teil, gehalten für seine Frist; gleichzeitige Blicke (zwei Fenster) teilen sich eine Abfrage. */
  async #teil(name, lesen) {
    const t = this.teile[name];
    if (t.wert && this.jetzt() - t.zeit < t.halten) return t.wert;
    if (!t.laeuft) {
      t.laeuft = lesen()
        .then((w) => {
          t.wert = w;
          t.zeit = this.jetzt();
          return w;
        })
        .finally(() => {
          t.laeuft = null;
        });
    }
    return t.laeuft;
  }

  async lage() {
    const m = this.modell() ?? {};
    const modell = { name: m.name ?? null, antwortet: typeof m.antwortet === 'boolean' ? m.antwortet : null };
    const [{ hub, cluster }, flelink] = await Promise.all([this.#teil('hub', () => this.#hubLesen()), this.flelinkUrl ? this.#teil('flelink', () => this.#flelinkLesen()) : null]);
    return { modell, hub, cluster, flelink, rechner: await this.#rechner(flelink), zeit: this.jetzt() };
  }

  async #hubLesen() {
    let hub = { konfiguriert: this.hub?.konfiguriert === true, erreichbar: null };
    let cluster = null;
    if (hub.konfiguriert) {
      const g = await this.hub.gesundheit().catch((f) => ({ ok: false, fehler: f?.message }));
      hub = { konfiguriert: true, erreichbar: g?.ok === true, ...(g?.ok ? {} : { fehler: text(g?.fehler, 200) || 'nicht erreichbar' }) };
      if (hub.erreichbar) {
        try {
          const r = await this.hub.aufrufen('cluster.knoten', {}, { ansicht: 'voll', timeoutMs: 8000 });
          cluster = r?.ok ? knotenSicht(r.result) : { fehler: text(r?.fehler, 200) || 'cluster.knoten ohne Antwort' };
        } catch (f) {
          cluster = { fehler: text(f?.message, 200) || 'cluster.knoten fehlgeschlagen' };
        }
      }
    }
    return { hub, cluster };
  }

  async #json(pfad) {
    const r = await this.holen(this.flelinkUrl + pfad, { signal: AbortSignal.timeout(1500), headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error(`FLE Link antwortet ${r.status}`);
    return r.json();
  }

  /** FLE Link läuft nicht: `{ erreichbar: false }`, kein Fehler (die Tafel zeigt dann, was der Runner selbst weiß). */
  async #flelinkLesen() {
    try {
      const seit = Math.floor(this.jetzt() / 1000) - 30;
      const [engine, live] = await Promise.all([this.#json('/api/engine'), this.#json(`/api/live?since=${seit}`).catch(() => null)]);
      return { erreichbar: true, ...flelinkSicht(engine, live) };
    } catch {
      return { erreichbar: false };
    }
  }

  /** Speicher und GPUs ohne frische Probe: aus `/api/system` von FLE Link, sonst aus dem System (macOS über `vm_stat`). */
  async #rechnerGrund(flelinkDa) {
    if (flelinkDa) {
      const s = await this.#json('/api/system').catch(() => null);
      const gesamt = zahl(s?.memory?.total);
      const frei = zahl(s?.memory?.available);
      if (gesamt) {
        // eine GPU mit gemeinsamem Speicher (Apple) hat keinen eigenen VRAM: sie steht im RAM schon drin
        const gpus = (Array.isArray(s.gpus) ? s.gpus : []).filter((g) => g && g.unified !== true).slice(0, 8).map((g) => ({
          nr: text(String(g.index ?? ''), 8), modell: text(g.name, 80), auslastungProzent: null, vramMib: null,
          vramGesamtMib: zahl(g.memory_total) === null ? null : g.memory_total / 1048576, temperaturC: null,
        }));
        return { quelle: 'flelink', ramGib: frei === null ? null : (gesamt - frei) / GIB, ramGesamtGib: gesamt / GIB, gpus };
      }
    }
    if (!this.system) return null;
    const gesamt = zahl(this.system.totalmem());
    if (!gesamt) return null;
    const verfuegbar = typeof this.system.verfuegbar === 'function' ? zahl(await this.system.verfuegbar().catch(() => null)) : null;
    const frei = verfuegbar ?? zahl(this.system.freemem?.());
    return { quelle: 'system', ramGib: frei === null ? null : Math.max(0, gesamt - frei) / GIB, ramGesamtGib: gesamt / GIB, gpus: [] };
  }

  /** Dieser Rechner: RAM und GPUs aus der letzten Probe von FLE Link, wenn es eben gemessen hat; sonst #rechnerGrund (30 s gehalten). */
  async #rechner(fl) {
    if (fl?.erreichbar && fl.ramGesamt) {
      return { quelle: 'flelink', ramGib: fl.ramBelegt === null ? null : fl.ramBelegt / GIB, ramGesamtGib: fl.ramGesamt / GIB, gpus: fl.gpus };
    }
    return this.#teil('rechner', () => this.#rechnerGrund(fl?.erreichbar === true));
  }
}
