/**
 * modellquellen.js — welche Modelle es gerade gibt, dynamisch erkannt: jedes Modell auf dem Server des Runners und auf den
 * Rechnern, die er kennt, auch ein eben gestartetes, soll sichtbar und je Sitzung wählbar sein (12.11.2026).
 *
 * Quellen, jede eine OpenAI-kompatible Schnittstelle, gefragt mit `GET <baseUrl>/models`:
 *   eingetragen  die Provider der Konfiguration (`pi_durable.model`, `pi_durable.provider_kette`), etwa ein Tor vor dem Modellserver
 *   genannt      `pi_durable.modellquellen`: weitere Adressen [{ baseUrl, titel?, apiKey? }] (in modell.json: `quellen`)
 *   gefunden     auf diesem Rechner: die üblichen Ports (llama-server 8080, Ollama 11434, LM Studio 1234) und jeder Port,
 *                auf dem ein llama-server lauscht (lsof). So erscheint ein Modell, das FLE Link eben gestartet hat.
 *
 * Gefragt wird höchstens alle `frischMs` (Vorgabe 15 s), jede Quelle mit kurzer Frist; eine stumme Quelle fällt weg. Was die
 * eingetragenen Provider schon anbieten, steht weiter in der festen Liste (models.js `modellListe`); hier kommt nur dazu, was
 * dort fehlt. Jedes gefundene Modell hat die Kennung `<modelId>@<provider>`, damit gleiche Namen auf zwei Servern nicht
 * verwechselt werden. Der Provider heißt `q-<host>-<port>`; models.js `quellProvider` meldet ihn zur Laufzeit an.
 *
 * Sicherheit: gefragt werden nur Adressen aus der Konfiguration und 127.0.0.1. Ein Schlüssel geht nur an die Adresse, für die
 * er eingetragen ist. Nichts wird gestartet oder geladen.
 */
import { execFile } from 'node:child_process';
import { kettenProvider } from './provider-kette.js';

export const LOKALE_PORTS = [8080, 11434, 1234];
/** Vorgabe-Adresse des Studios von FLE Link (`pi_durable.flelinkStudio` ersetzt sie). */
export const FLELINK_STUDIO = 'http://127.0.0.1:8642';
export const QUELL_PRAEFIX = 'q-';
const ID_TRENNER = '@';

const sauber = (s, n = 120) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);

/** `http://host:port/v1` in eine Form, an der sich zwei Einträge derselben Quelle erkennen lassen. */
export function quellSchluessel(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const host = u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]' ? '127.0.0.1' : u.hostname;
    return `${u.protocol}//${host}:${u.port || (u.protocol === 'https:' ? '443' : '80')}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** Der Provider-Name einer Quelle: `q-<host>-<port>` (nur Zeichen, die pi-ai und die Oberfläche ohne Umweg nehmen). */
export function quellName(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const host = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname;
    return `${QUELL_PRAEFIX}${host.replace(/[^a-zA-Z0-9]+/g, '-')}-${u.port || (u.protocol === 'https:' ? '443' : '80')}`.slice(0, 80);
  } catch {
    return null;
  }
}

/** `<modelId>@<provider>` zerlegen; ohne Trenner oder mit fremdem Provider kommt null. */
export function quellKennung(wert) {
  const s = String(wert ?? '');
  const i = s.lastIndexOf(ID_TRENNER);
  if (i <= 0) return null;
  const provider = s.slice(i + 1);
  if (!provider.startsWith(QUELL_PRAEFIX)) return null;
  return { modelId: s.slice(0, i), provider };
}

export const quellId = (modelId, provider) => `${modelId}${ID_TRENNER}${provider}`;

/** Die Modelle aus einer Antwort von `GET /models` (OpenAI, llama.cpp, Ollama): [{ modelId, contextWindow }]. */
export function modelleAusAntwort(d) {
  const roh = Array.isArray(d?.data) ? d.data : Array.isArray(d?.models) ? d.models : [];
  const aus = [];
  for (const m of roh) {
    const id = sauber(m?.id ?? m?.model ?? m?.name, 200);
    if (!id || aus.some((x) => x.modelId === id)) continue;
    const n = Number(m?.meta?.n_ctx ?? m?.context_length ?? m?.max_context_length ?? m?.contextWindow);
    aus.push({ modelId: id, contextWindow: Number.isFinite(n) && n >= 1024 ? Math.trunc(n) : null });
  }
  return aus.slice(0, 50);
}

/** Ports, auf denen auf diesem Rechner ein llama-server lauscht (lsof, macOS und Linux). Ohne lsof oder bei Fehler: []. */
export function llamaLauscher({ fristMs = 1500 } = {}) {
  return new Promise((ok) => {
    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-c', 'llama-server', '-Fn'], { timeout: fristMs }, (fehler, aus) => {
      const ports = new Set();
      for (const z of String(aus ?? '').split('\n')) {
        const m = /^n(?:\*|127\.0\.0\.1|\[::1\]|localhost|0\.0\.0\.0|\[::\]):(\d+)$/.exec(z.trim());
        if (m) ports.add(Number(m[1]));
      }
      ok([...ports]);
    });
  });
}

export class Modellquellen {
  /**
   * @param {object} o
   * @param {object} o.cfg
   * @param {Function} [o.holen]     fetch (Tests)
   * @param {Function} [o.lauscher]  () => Promise<number[]>: Ports von llama-server (Tests); null schaltet die Suche danach ab
   * @param {boolean} [o.lokalSuchen] Ports dieses Rechners fragen (Vorgabe: im lokalen Einstieg ja)
   */
  constructor({ cfg, holen = globalThis.fetch, lauscher = llamaLauscher, jetzt = () => Date.now(), frischMs = 15_000, fristMs = 1500, lokalSuchen } = {}) {
    this.cfg = cfg;
    this.holen = holen;
    this.lauscher = lauscher;
    this.jetzt = jetzt;
    this.frischMs = frischMs;
    this.fristMs = fristMs;
    this.lokalSuchen = typeof lokalSuchen === 'boolean' ? lokalSuchen : cfg?.pi_durable?.lokal === true;
    this._stand = null;
    this._laeuft = null;
    /** Zuletzt gesehene Modelle je Provider-Name, damit ein gewähltes Modell sich wieder anmelden lässt. */
    this.bekannt = new Map();
  }

  /** Die Quellen, die gefragt werden: [{ baseUrl, titel, apiKey, art, provider }]. Doppelte Adressen nur einmal. */
  async quellen() {
    const pd = this.cfg?.pi_durable ?? {};
    const liste = [];
    const dazu = (q) => {
      const schluessel = quellSchluessel(q.baseUrl);
      if (!schluessel || liste.some((x) => x.schluessel === schluessel)) return;
      liste.push({ ...q, schluessel });
    };
    for (const p of kettenProvider(this.cfg)) dazu({ baseUrl: p.baseUrl, titel: p.anzeige || p.name, apiKey: p.apiKey, art: 'eingetragen', eingetragen: p });
    if (!kettenProvider(this.cfg).length && pd.model?.baseUrl) dazu({ baseUrl: pd.model.baseUrl, titel: pd.model.provider, apiKey: pd.model.apiKey, art: 'eingetragen' });
    for (const q of Array.isArray(pd.modellquellen) ? pd.modellquellen : []) {
      if (q && typeof q.baseUrl === 'string') dazu({ baseUrl: q.baseUrl, titel: sauber(q.titel) || null, apiKey: typeof q.apiKey === 'string' ? q.apiKey : undefined, art: 'genannt' });
    }
    if (this.lokalSuchen) {
      // FLE Link zuerst (L17): sein Studio reicht `/v1` an die Engine durch, die es gerade geladen hat. Eine Sitzung auf dieser Quelle folgt
      // so einem Modellwechsel in FLE Link, auch wenn die Engine danach auf einem anderen Port lauscht.
      const studio = typeof pd.flelinkStudio === 'string' && pd.flelinkStudio ? pd.flelinkStudio : FLELINK_STUDIO;
      dazu({ baseUrl: `${studio.replace(/\/+$/, '')}/v1`, titel: 'FLE Link', apiKey: undefined, art: 'gefunden' });
      const ports = new Set(LOKALE_PORTS);
      if (this.lauscher) for (const p of await this.lauscher().catch(() => [])) ports.add(p);
      const eigener = Number(pd.port);
      for (const p of [...ports].sort((a, b) => a - b)) {
        if (p === eigener) continue; // der Runner selbst
        dazu({ baseUrl: `http://127.0.0.1:${p}/v1`, titel: null, apiKey: undefined, art: 'gefunden' });
      }
    }
    return liste.map((q) => ({ ...q, provider: quellName(q.baseUrl), titel: q.titel || titelFuer(q.baseUrl) }));
  }

  /** Alle erreichbaren Modelle: [{ provider, modelId, contextWindow, baseUrl, titel, art, eingetragen }]. Höchstens alle frischMs gefragt. */
  async liste({ frisch = false } = {}) {
    if (!frisch && this._stand && this.jetzt() - this._stand.t < this.frischMs) return this._stand.modelle;
    if (this._laeuft) return this._laeuft;
    this._laeuft = this.#fragen().finally(() => {
      this._laeuft = null;
    });
    return this._laeuft;
  }

  async #fragen() {
    const quellen = await this.quellen();
    const antworten = await Promise.all(quellen.map((q) => this.#modelleVon(q)));
    const modelle = [];
    const gefunden = new Set();
    quellen.forEach((q, i) => {
      for (const m of antworten[i]) {
        // dasselbe Modell auf diesem Rechner nur einmal: über FLE Link (zuerst gefragt) und nicht noch einmal am Port seiner Engine
        if (q.art === 'gefunden') {
          if (gefunden.has(m.modelId)) continue;
          gefunden.add(m.modelId);
        }
        const eintrag = { provider: q.provider, modelId: m.modelId, contextWindow: m.contextWindow, baseUrl: q.baseUrl, titel: q.titel, art: q.art, apiKey: q.apiKey, eingetragen: q.eingetragen ?? null };
        modelle.push(eintrag);
        this.bekannt.set(`${q.provider}|${m.modelId}`, eintrag);
      }
    });
    this._stand = { t: this.jetzt(), modelle };
    return modelle;
  }

  async #modelleVon(q) {
    const ab = new AbortController();
    const uhr = setTimeout(() => ab.abort(), this.fristMs);
    try {
      const r = await this.holen(`${String(q.baseUrl).replace(/\/+$/, '')}/models`, { signal: ab.signal, headers: q.apiKey ? { Authorization: `Bearer ${q.apiKey}` } : {} });
      if (!r.ok) return [];
      return modelleAusAntwort(await r.json());
    } catch {
      return [];
    } finally {
      clearTimeout(uhr);
    }
  }

  /** Ein zuletzt gesehenes Modell (für die Anmeldung beim Wählen), sonst null. */
  gesehen(provider, modelId) {
    return this.bekannt.get(`${provider}|${modelId}`) ?? null;
  }
}

/** Ein lesbarer Name für eine Quelle ohne eigenen Titel: „dieser Rechner :8080“ oder „Rechner 192.0.2.10:18421“. */
export function titelFuer(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    const lokal = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
    return lokal ? `dieser Rechner :${u.port || '80'}` : `${u.hostname}:${u.port || '80'}`;
  } catch {
    return 'Quelle';
  }
}
