/**
 * models.js — Hausmodell (und optional der Ersatzdenker) über die OpenAI-kompatible Schnittstelle.
 *
 * Hausmodell läuft auf Hauptserver hinter `http://127.0.0.1:18421/v1` (Bahnen: `hausmodell`, `hausmodell-max`).
 * pi-ai bekommt dafür einen eigenen Provider je Eintrag der Kette (`pi_durable.provider_kette`); die Modelldaten stehen in
 * der Runner-Konfiguration und werden nicht aus einem fremden Katalog geraten. Fenster und Antwortgrenze kommen je
 * Provider aus der Konfiguration (Hausmodell 262144 / 16384, Ersatzdenker 65536 / 4096).
 */
import { modelleErzeugen as createModels, openaiStrom, providerErzeugen as createProvider } from './lauf/index.js';
import { denkBudgetAusKonfig, praefixHuelle } from './praefix.js';
import { fehlerArt, kettenProvider } from './provider-kette.js';

const KOSTEN = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Die Beschreibung des Hausmodell-Providers, wie sie vor der Kette fest im Code stand (für Aufrufer mit alter Konfiguration). */
function rheaBeschreibung(cfg) {
  const p = cfg.pi_durable.model;
  return {
    name: p.provider,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    contextWindow: 262144,
    maxTokens: 16384,
  };
}

/**
 * Eine Modelldefinition. `provider` ist die Beschreibung aus der Kette (Fenster, Adresse); ohne sie gilt Hausmodell mit
 * den bisherigen festen Grenzen.
 */
export function modellDefinition(cfg, id, name, provider = null) {
  const p = provider ?? kettenProvider(cfg)[0] ?? rheaBeschreibung(cfg);
  const aufrufer = lokalerAufrufer(cfg);
  return {
    id,
    name,
    api: 'openai-completions',
    provider: p.name ?? cfg.pi_durable.model.provider,
    baseUrl: p.baseUrl ?? cfg.pi_durable.model.baseUrl,
    input: ['text', 'image'],
    cost: KOSTEN,
    contextWindow: p.contextWindow ?? 262144,
    maxTokens: p.maxTokens ?? 16384,
    reasoning: false,
    ...(aufrufer ? { headers: { 'X-Aufrufer': aufrufer } } : {}),
  };
}

/**
 * Der Name, mit dem sich der lokale Einstieg dem Modellserver nennt (Kopf `X-Aufrufer`, den ein Tor wie hausmodell_tor.py zuerst
 * liest). Ohne ihn liefen seine Anfragen dort unter demselben Namen wie Ginnys Runner (dem User-Agent von pi-ai) und waren im
 * Mitschnitt nicht zu trennen (Mangel F8, 11.11.2026). Vorgabe `agent-lokal`, einstellbar mit `pi_durable.aufrufer`; bewusst
 * nicht der Rechnername, weil der Kopf an jeden eingetragenen Modellserver geht. Ginnys Runner (lokal aus) sendet ihn nicht.
 */
export function lokalerAufrufer(cfg) {
  if (cfg?.pi_durable?.lokal !== true) return null;
  const roh = typeof cfg.pi_durable.aufrufer === 'string' ? cfg.pi_durable.aufrufer : '';
  return roh.replace(/[^\x21-\x7e]/g, '').slice(0, 60) || 'agent-lokal';
}

/**
 * Der Name, mit dem sich der Runner am Hub nennt (Kopf `X-Hub-Caller`, nicht der Modellserver). Lokal wie `lokalerAufrufer`; sonst
 * `<agent>-runner` (13.11.2026, Nr. 1109). Vorher sandte Ginnys Runner keinen Kopf, seine Aufrufe standen im Audit-Log unter `rest:node`,
 * zusammen mit anderen Node-Diensten, und ließen sich nicht zählen. Der Hub nutzt den Namen außerdem für Ansichten, die Fläche im Livestrom
 * (`persona` statt `dienste`) und als Besitzer von Hub-Aufgaben: Aufgaben, die beim Wechsel noch laufen, meldet aufgaben.js einmal als verloren.
 * `pi_durable.hub_aufrufer` setzt einen eigenen Namen; `''` oder `aus` (Umgebung `FYOS_HUB_AUFRUFER=aus`) sendet wieder keinen Kopf.
 */
export function hubAufrufer(cfg) {
  const lokal = lokalerAufrufer(cfg);
  if (lokal) return lokal;
  const roh = cfg?.pi_durable?.hub_aufrufer;
  if (roh === '' || roh === 'aus') return '';
  const name = typeof roh === 'string' && roh ? roh : `${cfg?.agent || 'persona'}-runner`;
  return name.replace(/[^\x21-\x7e]/g, '').slice(0, 60);
}

/**
 * Hüllt `stream`/`streamSimple` eines Providers so, dass ein Ausfall der Kette gemeldet wird. Der Strom selbst bleibt
 * unberührt: gelesen wird nur das Endergebnis. Verbindungsfehler, Zeitüberschreitung und HTTP 5xx sperren den Provider
 * (`kette.ausfall`); andere Fehler (400, Kontextüberlauf, Abbruch) tun es nicht.
 */
export function kettenHuelle({ stream: s, streamSimple: ss }, kette, name) {
  const melden = (text) => {
    const art = fehlerArt(text);
    if (art) kette.ausfall(name, art, text);
  };
  const beobachten = (fn) => (model, context, options) => {
    let strom;
    try {
      strom = fn(model, context, options);
    } catch (fehler) {
      melden(fehler?.message ?? fehler);
      throw fehler;
    }
    Promise.resolve(strom?.result?.())
      .then((nachricht) => {
        if (nachricht?.stopReason === 'error') melden(nachricht.errorMessage);
      })
      .catch((fehler) => melden(fehler?.message ?? fehler));
    return strom;
  };
  return { stream: beobachten(s), streamSimple: beobachten(ss) };
}

/**
 * Ein `Models`-Bestand mit allen Providern der Kette. Der API-Schlüssel ist bei Hausmodell absichtlich beliebig:
 * Hausmodell prüft ihn nicht, er muss nur vorhanden sein, damit pi-ai die Anfrage stellt.
 *
 * `kette` (optional) bekommt die Ausfälle gemeldet; `basis` ersetzt die echten Stromfunktionen (Tests).
 */
export function rheaModelle(cfg, { kette = null, basis = openaiStrom } = {}) {
  const models = createModels();
  const provider = kettenProvider(cfg);
  const liste = provider.length ? provider : [{ ...rheaBeschreibung(cfg), modelId: cfg.pi_durable.model.default, maxModelId: cfg.pi_durable.model.max, anzeige: 'Hausmodell (Hauptserver)' }];
  const mitKette = Boolean(kette?.aktiv);
  for (const p of liste) {
    const istRhea = p.name === cfg.pi_durable.model.provider;
    const marke = istRhea ? 'Hausmodell' : (p.anzeige || p.name);
    const roh = mitKette ? kettenHuelle(basis, kette, p.name) : basis;
    models.setProvider(
      createProvider({
        id: p.name,
        name: istRhea ? 'Hausmodell (Hauptserver)' : marke,
        baseUrl: p.baseUrl,
        auth: {
          apiKey: {
            name: istRhea ? 'Hausmodell (lokal)' : `${marke} (lokal)`,
            async resolve() {
              return { auth: { apiKey: p.apiKey }, source: 'konfiguration' };
            },
          },
        },
        models: [
          modellDefinition(cfg, p.modelId, istRhea ? `Hausmodell (${p.modelId})` : `${marke} (${p.modelId})`, p),
          ...(p.maxModelId && p.maxModelId !== p.modelId
            ? [modellDefinition(cfg, p.maxModelId, istRhea ? `Hausmodell (${p.maxModelId}, Vorfahrt)` : `${marke} (${p.maxModelId}, Vorfahrt)`, p)]
            : []),
        ].filter((m, i, alle) => alle.findIndex((x) => x.id === m.id) === i),
        api: {
          // Fester Systemkopf: Abschnittsänderungen gehen an ihre Stelle im Gespräch statt an den Anfang (praefix.js).
          // Denkbudget je Aufrufer: `sprache.agent.denken: false` lässt das Sprachgespräch ohne Denken antworten.
          'openai-completions': praefixHuelle(roh, { denkBudget: denkBudgetAusKonfig(cfg) }),
        },
      }),
    );
  }
  return models;
}

/**
 * Ein Provider für eine dynamisch gefundene Quelle (src/modellquellen.js), zur Laufzeit mit `models.setProvider` angemeldet.
 * `modelle`: [{ modelId, contextWindow }]. Antwortgrenze je Modell: ein Viertel des Fensters, höchstens 8192.
 */
export function quellProvider(cfg, { name, titel, baseUrl, apiKey, modelle }, { basis = openaiStrom } = {}) {
  const defs = modelle.map((m) => {
    const fenster = Number.isFinite(m.contextWindow) && m.contextWindow > 0 ? m.contextWindow : 32768;
    return modellDefinition(cfg, m.modelId, `${m.modelId} · ${titel}`, { name, baseUrl, contextWindow: fenster, maxTokens: Math.min(8192, Math.max(512, Math.floor(fenster / 4))) });
  });
  return createProvider({
    id: name,
    name: titel,
    baseUrl,
    auth: {
      apiKey: {
        name: `${titel} (gefunden)`,
        async resolve() {
          // llama-server und Ollama prüfen keinen Schlüssel; pi-ai braucht trotzdem einen
          return { auth: { apiKey: apiKey || 'lokal' }, source: 'konfiguration' };
        },
      },
    },
    models: defs,
    api: { 'openai-completions': praefixHuelle(basis) },
  });
}

/** Der pi-durable ModelRef für eine Bahn. */
export function modellRef(cfg, art = 'hintergrund') {
  const bahn = cfg.bahnen?.[art] ?? cfg.bahnen?.hintergrund ?? {};
  return {
    provider: bahn.provider || cfg.pi_durable.model.provider,
    modelId: bahn.modelId || (art === 'max' ? cfg.pi_durable.model.max : cfg.pi_durable.model.default),
  };
}

/**
 * Die im Client anwählbaren Modelle (Name + Kennung). Rheas Zeilen sind unverändert; jeder weitere Provider der Kette
 * (Ersatzdenker) bringt eine eigene Zeile.
 */
export function modellListe(cfg) {
  const p = cfg.pi_durable.model;
  const ids = [...new Set([p.default, p.max])];
  // Lokaler Modus: das Modell des Nutzers, nicht Hausmodell.
  const marke = cfg.pi_durable.lokal === true ? 'Lokales Modell' : 'Hausmodell';
  const rheaFenster = fensterFuerModell(cfg, { provider: p.provider });
  const hausmodell = ids.map((id) => ({
    id,
    provider: p.provider,
    name: id === p.max ? `${marke} (${id}, Vorfahrt)` : `${marke} (${id})`,
    max: id === p.max,
    contextWindow: rheaFenster,
  }));
  const weitere = kettenProvider(cfg)
    .filter((q) => q.name !== p.provider)
    .map((q) => ({
      id: q.modelId,
      provider: q.name,
      name: `${q.anzeige || q.name} (${q.modelId})`,
      max: false,
      contextWindow: fensterFuerModell(cfg, { provider: q.name }),
    }));
  return [...hausmodell, ...weitere.filter((w) => !hausmodell.some((r) => r.id === w.id))];
}

/**
 * Das Kontextfenster (Token) eines Modells der Kette: zuerst nach Provider, dann nach Modellname; ohne Angabe oder ohne Treffer das
 * des ersten Providers (Hausmodell). Dieselbe Zahl, die modellDefinition() dem Modell gibt (Hausmodell 262144, Ersatzdenker 65536).
 */
export function fensterFuerModell(cfg, ref) {
  const liste = kettenProvider(cfg);
  const p =
    liste.find((q) => ref?.provider && q.name === ref.provider) ??
    liste.find((q) => ref?.modelId && (q.modelId === ref.modelId || q.maxModelId === ref.modelId)) ??
    liste[0];
  const fenster = Number(p?.contextWindow);
  return Number.isFinite(fenster) && fenster > 0 ? fenster : rheaBeschreibung(cfg).contextWindow;
}
