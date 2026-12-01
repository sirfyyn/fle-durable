/**
 * server.js — REST, SSE und die ausgelieferte Oberfläche.
 *
 * Der Server ist nur ein Fenster in die SQLite-Datei. Jede Aktion geht über den Runner und
 * damit über einen pi-durable-Commit; keine Route hält eigenen Zustand, der einen Neustart
 * nicht überlebt. SSE ist eine Projektion der Commits, kein zweiter Speicher.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { freemem, totalmem } from 'node:os';
import { basename, extname, join, resolve, sep } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Wartend } from './documents.js';
import { KONTEXT } from './lauf/index.js';
import { kann, oeffentlicheSicht } from './config.js';
import { EinmalCodes } from './einmalcode.js';
import { OrdnerFehler, ordnerAuflisten, ordnerNochGueltig, wurzelHinzufuegen } from './ordner.js';
import { dateiLesen, dateiRohLesen } from './datei.js';
import { ANHANG_GRENZEN } from './anhaenge.js';
import { Betriebslage, macVerfuegbar } from './betrieb.js';
import { WissenFehler, wissenLesen, wissenSuchen } from './wissen-weg.js';
import { KonnektorFehler, konnektorenLage, kontoPruefen } from './konnektoren.js';
import { RuheFehler } from './ruhe.js';
import { SucheFehler } from './suche.js';
import { VerwaltungsFehler } from './verwaltung.js';
import { fehlerText, sprache as aktuelleSprache, tx } from './i18n.js';
import { isPlatformPath, routePlatform } from './platform/http.js';
import { FLE_LINK_CALLER, fleLinkMay, healthView, isFleLinkRoute, queueView, routeFleLink } from './fle-link.js';

// Größte Nachricht mit Anhängen (wie `limits.maxBodyBytes` des lokalen Einstiegs): Bilder und Dateien kommen als base64 im Körper.
const ANHANG_KOERPER = 28 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

class HttpFehler extends Error {
  constructor(status, nachricht) {
    super(nachricht);
    this.status = status;
  }
}

function kopf(res, status, extra = {}) {
  res.writeHead(status, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  });
}

/** Das Anmelde-Cookie: HttpOnly, nur gleiche Seite, ein Jahr. Wert ist das vorgezeigte Token (nie das eines anderen Zugangs). */
function cookieSetzen(res, token) {
  res.setHeader('Set-Cookie', `fyos_runner=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Besitzer-Age=31536000`);
}

function json(res, status, daten) {
  // Error answers carry German messages from many modules; they are translated once here (src/i18n.js, only with `sprache: en`).
  if (daten && daten.ok === false && aktuelleSprache() !== 'de') {
    daten = { ...daten };
    if (typeof daten.fehler === 'string') daten.fehler = fehlerText(daten.fehler);
    if (typeof daten.meldung === 'string') daten.meldung = fehlerText(daten.meldung);
  }
  const text = JSON.stringify(daten);
  kopf(res, status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sseKopf(res) {
  kopf(res, 200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': fyos-agent\n\n');
}

function sse(res, event, daten) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(daten)}\n\n`);
  } catch {
    // Der Client ist weg; der Aufrufer räumt den Watcher über close ab.
  }
}

async function leseJson(req, grenze) {
  let groesse = 0;
  const stuecke = [];
  for await (const stueck of req) {
    groesse += stueck.length;
    if (groesse > grenze) throw new HttpFehler(413, `Anfrage größer als ${grenze} Bytes`);
    stuecke.push(stueck);
  }
  if (stuecke.length === 0) return {};
  const text = Buffer.concat(stuecke).toString('utf8');
  try {
    const wert = JSON.parse(text);
    return wert && typeof wert === 'object' ? wert : {};
  } catch {
    throw new HttpFehler(400, 'Ungültiges JSON');
  }
}

function tokenGleich(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Wer spricht? Der Name zum vorgezeigten Token: `app` für das Runner-Token, sonst der Name aus `security.tokens`
 * (z. B. `hub`), `lokal` ohne Token. Er kommt immer aus dem Token, nie vom Client (Ruhe-Schalter: `von`).
 */
export function tokenName(cfg, mitgebracht) {
  const token = cfg.pi_durable.security.token;
  if (!token) return 'lokal';
  if (tokenGleich(mitgebracht, token)) return 'app';
  for (const [name, geheim] of Object.entries(cfg.pi_durable.security.tokens ?? {})) {
    if (geheim && /^[a-z0-9_-]{1,20}$/.test(name) && tokenGleich(mitgebracht, geheim)) return name;
  }
  return null;
}

function cookieWert(req, name) {
  const roh = String(req.headers.cookie ?? '');
  for (const teil of roh.split(';')) {
    const i = teil.indexOf('=');
    if (i < 0) continue;
    if (teil.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(teil.slice(i + 1).trim());
    } catch {
      return teil.slice(i + 1).trim();
    }
  }
  return '';
}

function tokenAusAnfrage(req, url) {
  return (
    url.searchParams.get('token') ??
    req.headers.authorization?.replace(/^Bearer\s+/i, '') ??
    cookieWert(req, 'fyos_runner') ??
    ''
  );
}

function erlaubteHerkunft(cfg, origin) {
  const liste = cfg.pi_durable.security.allowedOrigins ?? ['*'];
  if (!origin) return null;
  if (liste.includes('*') || liste.includes(origin)) return origin;
  return null;
}

export function erstelleServer({ runner, cfg, verwaltung = null, sprache = null, ingress = null }) {
  const grenze = cfg.pi_durable.limits.maxBodyBytes;
  const token = cfg.pi_durable.security.token;
  const clientDir = resolve(cfg.pi_durable.clientDir);
  const codes = new EinmalCodes();

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const herkunft = erlaubteHerkunft(cfg, origin);
    if (herkunft) {
      res.setHeader('Access-Control-Allow-Origin', herkunft);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      kopf(res, herkunft ? 204 : 403, herkunft ? {} : { 'Content-Type': 'text/plain' });
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      json(res, 400, { ok: false, fehler: 'Ungültige Adresse' });
      return;
    }

    // Hinter dem FYOS-Proxy kann der Pfad `/agent/...` lauten; direkt ist er `/...`.
    let pfad = url.pathname;
    if (pfad === '/agent') pfad = '/';
    else if (pfad.startsWith('/agent/')) pfad = pfad.slice('/agent'.length);

    // Einmal-Code (Variante C): Seite mit `?code=…` öffnen -> Code einlösen, Cookie setzen, auf die Adresse OHNE Code weiterleiten.
    // Der Code gilt genau einmal und nur kurz; im Fensterverlauf steht danach nichts Brauchbares. Nur für Seiten, nie für die API.
    if (token && req.method === 'GET' && !pfad.startsWith('/api/') && url.searchParams.has('code')) {
      const geheim = codes.einloesen(url.searchParams.get('code') ?? '');
      if (!geheim) {
        json(res, 401, { ok: false, fehler: 'Code ungültig, abgelaufen oder schon benutzt' });
        return;
      }
      cookieSetzen(res, geheim);
      url.searchParams.delete('code');
      kopf(res, 302, { Location: `${url.pathname}${url.search}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const mitgebracht = tokenAusAnfrage(req, url);
    const wer = tokenName(cfg, mitgebracht);
    if (token && wer === null) {
      json(res, 401, { ok: false, fehler: 'Nicht erlaubt' });
      return;
    }
    if (wer === FLE_LINK_CALLER && !fleLinkMay(req.method, pfad)) {
      json(res, 403, { ok: false, fehler: 'FLE Link darf diesen Weg nicht benutzen' });
      return;
    }
    // Der Browser kann bei EventSource und statischen Dateien keinen Authorization-Kopf
    // setzen. Ein einmal gültig vorgezeigter Token wird deshalb als HttpOnly-Cookie
    // weitergetragen; der Token selbst bleibt aus dem sichtbaren Client-Code heraus.
    // Jedes gültige Token setzt sein EIGENES Cookie (Wert = das vorgezeigte Token, nie das Haupttoken): Ein benanntes Token
    // (`pi_durable.security.tokens`) bekam bis 28.10.2026 keins, und Stil und Skript lieferten dann 401 (Runner-Anmeldung,
    // Variante A in docs/current/RUNNER-ANMELDUNG-VORSCHLAG.md).
    if (token && wer !== null && wer !== 'lokal' && mitgebracht && !cookieWert(req, 'fyos_runner')) {
      cookieSetzen(res, mitgebracht);
    }

    try {
      if (pfad.startsWith('/api/')) {
        await routeApi({ req, res, url, pfad, runner, cfg, grenze, wer, verwaltung, sprache, codes, ingress });
        return;
      }
      await statisch(req, res, pfad, clientDir);
    } catch (fehler) {
      const status = fehler instanceof HttpFehler || fehler instanceof VerwaltungsFehler ? fehler.status : 500;
      // Eine bewusst gemeldete 5xx (HttpFehler: „startet noch“, „Modell antwortet nicht“) ist eine Zeile wert, keinen Stapel.
      if (status >= 500) console.error(`[fyos-runner] ${req.method} ${pfad}:`, fehler instanceof HttpFehler ? fehler.message : fehler);
      if (!res.headersSent) json(res, status, { ok: false, fehler: fehler.message || 'Fehler' });
      else res.end();
    }
  });

  return server;
}

/**
 * Sprachkanal (src/sprache.js, FYOS-CLIENT-PROTOKOLL.md#sprache). Fehler der Sprachsitzung tragen ihren HTTP-Status.
 * `GET /api/sprache` Zustand · `GET /api/sprache/ereignisse` SSE · alles andere POST.
 */
async function routeSprache({ req, res, url, pfad, sprache, grenze }) {
  const methode = req.method ?? 'GET';
  if (!sprache) throw new HttpFehler(503, 'Sprachkanal nicht eingerichtet');
  const name = pfad.slice('/api/sprache'.length).replace(/^\/+/, '');
  try {
    if (methode === 'GET' && name === '') {
      json(res, 200, { ok: true, sprache: sprache.zustand() });
      return;
    }
    if (methode === 'GET' && name === 'ereignisse') {
      stromSprache(req, res, url, sprache);
      return;
    }
    if (methode !== 'POST' && methode !== 'PUT') throw new HttpFehler(405, 'Methode nicht erlaubt');
    const body = await leseJson(req, grenze);
    const antworten = {
      ausgabe: () => sprache.ausgabeMelden(body),
      sitzung: () => sprache.sitzungSetzen(body),
      aeusserung: () => sprache.aeusserung(body),
      unterbrechen: () => sprache.unterbrechen(body),
      fortsetzen: () => sprache.fortsetzen(),
      stopp: () => sprache.stoppen(body),
      antwort: () => sprache.antwort(body),
      freigabe: () => sprache.freigabeVorlesen(body),
      entscheidung: () => sprache.entscheiden(body),
      proaktiv: () => sprache.melden(body),
    };
    const f = antworten[name];
    if (!f) throw new HttpFehler(404, `Unbekannte Route: ${methode} ${pfad}`);
    const r = await f();
    json(res, 200, { ok: true, ...(r && typeof r === 'object' && !Array.isArray(r) ? r : { ergebnis: r }) });
  } catch (fehler) {
    if (fehler instanceof HttpFehler) throw fehler;
    if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
    throw fehler;
  }
}

/** SSE der Sprachereignisse. `?client=iphone` filtert Ereignisse, die ein anderer Client abspielen soll; `Last-Event-ID` holt Verpasstes. */
function stromSprache(req, res, url, sprache) {
  const client = url.searchParams.get('client') || null;
  sseKopf(res);
  const schicke = (e) => {
    if (e.ziel && client && e.ziel !== client) return;
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`id: ${e.seq}\nevent: ${e.typ}\ndata: ${JSON.stringify(e)}\n\n`);
    } catch {
      /* Client weg */
    }
  };
  sse(res, 'hallo', { zustand: sprache.zustand() });
  const letzte = Number(req.headers['last-event-id'] ?? url.searchParams.get('seit') ?? 0) || 0;
  if (letzte > 0) for (const e of sprache.seit(letzte)) schicke(e);
  const ab = sprache.beiEreignis(schicke);
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(': wach\n\n');
  }, 20_000);
  timer.unref?.();
  res.on('close', () => {
    clearInterval(timer);
    ab();
  });
}

/**
 * Verwaltung (Hub-App `runner`): lesen mit jedem gültigen Zugang, Befehle nur mit dem Token im Kopf
 * `Authorization: Bearer …` — ein Cookie genügt hier nicht, damit eine fremde Seite im selben Browser nichts auslösen kann.
 */
async function routeVerwaltung({ req, res, pfad, methode, cfg, grenze, verwaltung }) {
  if (!verwaltung) throw new HttpFehler(503, 'Verwaltung nicht eingerichtet');
  if (methode === 'GET' && pfad === '/api/verwaltung') {
    json(res, 200, await verwaltung.sicht());
    return;
  }
  if (methode === 'POST' && (pfad === '/api/steuern/eingang' || pfad === '/api/steuern/neustart')) {
    const kopfToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
    const soll = cfg.pi_durable.security.token;
    if (!soll || !tokenGleich(kopfToken, soll)) {
      json(res, 401, { ok: false, fehler: 'Befehle verlangen das Token im Kopf Authorization: Bearer' });
      return;
    }
    const body = await leseJson(req, grenze);
    const von = typeof body.von === 'string' && body.von.trim() ? body.von.trim().slice(0, 64) : 'verwaltung';
    if (pfad === '/api/steuern/eingang') {
      json(res, 200, await verwaltung.eingang(body.an, von));
      return;
    }
    json(res, 200, await verwaltung.neustart({ frist_s: body.frist_s, abbrechen: body.abbrechen === true }, von));
    return;
  }
  throw new HttpFehler(404, `Unbekannte Route: ${methode} ${pfad}`);
}

/**
 * Sitzung (Variante C): `POST /api/sitzung/code` stellt einen Einmal-Code aus. Verlangt das Token im Kopf `Authorization: Bearer`
 * (ein Cookie genügt nicht) und den Kopf `X-FYOS-Agent: 1`, den eine fremde Seite nicht setzen kann.
 */
function routeSitzung({ req, res, cfg, codes }) {
  if (req.method !== 'POST') throw new HttpFehler(405, 'Nur POST');
  if (req.headers['x-fyos-agent'] !== '1') throw new HttpFehler(400, 'Kopf X-FYOS-Agent: 1 fehlt');
  const kopfToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  const name = tokenName(cfg, kopfToken);
  if (name === null) {
    json(res, 401, { ok: false, fehler: 'Das Token im Kopf Authorization: Bearer fehlt oder gilt nicht' });
    return;
  }
  if (name === 'lokal') throw new HttpFehler(400, 'Kein Token eingerichtet: ein Code ist nicht nötig');
  const code = codes.ausstellen(kopfToken);
  if (!code) throw new HttpFehler(429, 'Zu viele offene Codes');
  json(res, 200, { ok: true, code, gueltig_s: codes.gueltig_s });
}

/**
 * Agenda, webhook and queue of FLE Durable (docs/current/FLE-DURABLE-ANSCHLUESSE.md). English, like the core in src/ports/.
 *   GET    /api/agenda               items, history, zone, whether it is on
 *   POST   /api/agenda               {kind, text, title?, at?|in_minutes?|time?, days?, every_min?, priority?}  (planned by the owner)
 *   DELETE /api/agenda/<id>
 *   POST   /api/agenda/<id>/pause    {paused}
 *   POST   /api/events               {text, id?, von?, bezug?}: a webhook event into the durable queue (always background class);
 *                                    `from` counts as `von` (FLE Link's Agent page shows the webhook with `from`)
 *   GET    /api/queue                what waits for the agent
 */
async function routeEreignisse({ req, res, pfad, methode, runner, grenze, ingress }) {
  const falsch = (fehler) => new HttpFehler(400, fehler?.message ?? String(fehler));
  if (pfad === '/api/events') {
    if (methode !== 'POST') throw new HttpFehler(405, 'POST only');
    if (!ingress?.konfiguriert) throw new HttpFehler(503, 'events are off (proactive.enabled)');
    const b = await leseJson(req, grenze);
    const text = String(b.text ?? '').trim();
    if (!text) throw new HttpFehler(400, 'text is required');
    const id = String(b.id ?? '').trim().slice(0, 120) || randomUUID();
    const neu = await ingress.einreihen({
      id: `webhook:${id}`,
      text: text.slice(0, 8000),
      quelle: 'webhook',
      von: String(b.von ?? b.from ?? 'webhook').trim().slice(0, 64) || 'webhook',
      bezug: b.bezug ? String(b.bezug).slice(0, 120) : null,
    });
    json(res, neu ? 202 : 200, { ok: true, id: `webhook:${id}`, queued: neu });
    return;
  }
  if (pfad === '/api/queue' && methode === 'GET') {
    const w = (await runner.harness.snapshot(Wartend, KONTEXT)) ?? { eintraege: [] };
    const eintraege = (w.eintraege ?? []).map((e) => ({
      id: e.stromId, quelle: e.quelle, von: e.von, klasse: e.klasse, bezug: e.bezug ?? null, angenommen: e.angenommen, text: String(e.text ?? '').slice(0, 280),
    }));
    // `modell`: letzter Stand des Modell-Tors ({offen, grund}) oder null (kein Tor oder noch nie gefragt)
    const modell = ingress?.modellTor?.stand ?? null;
    // dazu dieselbe Liste in den Feldnamen, die FLE Link liest (`entries`, `model`); Ginnys App liest die deutschen
    json(res, 200, { ok: true, eintraege, pausiert: Boolean(ingress?.haelt), an: Boolean(ingress?.konfiguriert), modell, ...queueView(eintraege, { modell }) });
    return;
  }
  const agenda = runner.agenda;
  if (!runner.agendaAn) throw new HttpFehler(503, 'the agenda is off (agenda.an)');
  if (pfad === '/api/agenda') {
    if (methode === 'GET') {
      json(res, 200, { ok: true, an: true, ...(await agenda.list()) });
      return;
    }
    if (methode === 'POST') {
      const b = await leseJson(req, grenze);
      let item;
      try {
        item = await agenda.add(b, 'owner');
      } catch (fehler) {
        throw falsch(fehler);
      }
      json(res, 201, { ok: true, item });
      return;
    }
    throw new HttpFehler(405, 'GET or POST');
  }
  const [, , , id, was] = pfad.split('/');
  if (!/^a[0-9a-z]{4,30}$/.test(id ?? '')) throw new HttpFehler(400, 'unknown agenda id');
  try {
    if (methode === 'DELETE' && !was) {
      json(res, 200, { ok: true, item: await agenda.remove(id, 'owner') });
      return;
    }
    if (methode === 'POST' && was === 'pause') {
      const b = await leseJson(req, grenze);
      json(res, 200, { ok: true, item: await agenda.pause(id, b.paused !== false) });
      return;
    }
  } catch (fehler) {
    throw falsch(fehler);
  }
  throw new HttpFehler(404, `Unbekannte Route: ${methode} ${pfad}`);
}

/** Je Runner eine Lage für die Tafel „Betrieb“ (hält ihr Ergebnis 15 s). */
const BETRIEBSLAGEN = new WeakMap();

async function routeApi({ req, res, url, pfad, runner, cfg, grenze, wer, verwaltung, sprache, codes, ingress }) {
  const methode = req.method ?? 'GET';
  const teile = pfad.split('/').filter(Boolean);

  if (pfad === '/api/sitzung/code') {
    routeSitzung({ req, res, cfg, codes });
    return;
  }

  if (pfad === '/api/sprache' || pfad.startsWith('/api/sprache/')) {
    await routeSprache({ req, res, url, pfad, sprache, grenze });
    return;
  }

  if (pfad === '/api/verwaltung' || pfad.startsWith('/api/steuern/')) {
    await routeVerwaltung({ req, res, pfad, methode, cfg, grenze, verwaltung });
    return;
  }

  // Der Ruhe-Schalter (docs/current/RUNNER-RUHE.md). `von` kommt aus dem Token, nie aus dem Rumpf.
  if (pfad === '/api/ruhe' && methode === 'GET') {
    json(res, 200, { ok: true, ...runner.ruheZustand() });
    return;
  }
  if (pfad === '/api/ruhe' && methode === 'POST') {
    const body = await leseJson(req, grenze);
    try {
      json(res, 200, { ok: true, ...(await runner.ruheSetzen(body, wer)) });
    } catch (fehler) {
      if (fehler instanceof RuheFehler) throw new HttpFehler(fehler.status, fehler.message);
      throw fehler;
    }
    return;
  }

  if (pfad === '/api/agenda' || pfad.startsWith('/api/agenda/') || pfad === '/api/events' || pfad === '/api/queue') {
    await routeEreignisse({ req, res, pfad, methode, runner, grenze, ingress });
    return;
  }

  if (isFleLinkRoute(pfad)) {
    await routeFleLink({
      req,
      res,
      path: pfad,
      method: methode,
      runner,
      readJson: (r) => leseJson(r, grenze),
      json,
      stream: (r, lauf, id) => stromGespräch(r, lauf, id, { ereignisName: 'events' }),
      error: (status, text) => new HttpFehler(status, text),
      modellTor: ingress?.modellTor ?? null,
      ingress,
    });
    return;
  }

  if (isPlatformPath(pfad)) {
    try {
      await routePlatform({ req, res, url, pfad, methode, platform: runner.platform, wer, json, readJson: (r) => leseJson(r, grenze), sseHead: sseKopf, sseSend: sse });
    } catch (fehler) {
      if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
      if (fehler?.status === 503) throw new HttpFehler(503, fehler.message);
      throw fehler;
    }
    return;
  }

  if (methode === 'GET' && pfad === '/api/health') {
    const h = await runner.health();
    // FLE Durable (lokaler Modus): dieselben Angaben zusätzlich in englischen Feldnamen
    let englisch = {};
    if (cfg.pi_durable.lokal === true) {
      const w = (await runner.harness.snapshot(Wartend, KONTEXT)) ?? { eintraege: [] };
      englisch = healthView(h, {
        cfg,
        waiting: (w.eintraege ?? []).length,
        paused: Boolean(ingress?.haelt),
        sources: ingress?.quellenNamen ?? [],
        model: ingress?.modellTor?.stand ?? null,
      });
    }
    // Voller Runner: darf der Agent gerade von selbst arbeiten? Der Stand des Hintergrund-Tors ({offen, warum, geprueft}); zu ist es
    // auch, wenn das Modell oder sein Tor nicht antwortet. Die Oberfläche zeigt es neben dem Zustand der Sitzung. Nur lesend.
    const tor = typeof ingress?.tor?.zustand === 'function' ? ingress.tor.zustand() : null;
    const arbeit = tor && typeof tor.offen === 'boolean' ? { arbeit: { offen: tor.offen, warum: String(tor.warum ?? '').slice(0, 200), geprueft: tor.geprueft ?? null } } : {};
    json(res, 200, { ok: true, ...h, ...englisch, ...arbeit, konfiguration: oeffentlicheSicht(cfg) });
    return;
  }

  // Tafel „Konnektoren“ (src/konnektoren.js): Konten über den Hub, Prüfung auf Klick, Fähigkeiten dieses Runners; nur lesend
  if (kann(cfg, 'konnektoren') && methode === 'GET' && (pfad === '/api/konnektoren' || pfad === '/api/konnektoren/pruefen')) {
    try {
      const daten = pfad === '/api/konnektoren' ? await konnektorenLage(runner.hub, cfg) : await kontoPruefen(runner.hub, url.searchParams.get('anbieter'));
      json(res, 200, { ok: true, ...daten });
    } catch (fehler) {
      if (fehler instanceof KonnektorFehler) throw new HttpFehler(fehler.status, fehler.message);
      throw new HttpFehler(502, `Hub: ${String(fehler?.message ?? fehler).slice(0, 200)}`);
    }
    return;
  }

  // Tafel „Wissen“ (src/wissen-weg.js): Suche und Lesen über den Hub; nur lesend
  if (kann(cfg, 'wissen') && methode === 'GET' && (pfad === '/api/wissen' || pfad === '/api/wissen/lesen')) {
    try {
      const daten =
        pfad === '/api/wissen'
          ? await wissenSuchen(runner.hub, { q: url.searchParams.get('q'), limit: url.searchParams.get('limit'), gedaechtnis: url.searchParams.get('gedaechtnis') === '1' })
          : await wissenLesen(runner.hub, url.searchParams.get('adresse'));
      json(res, 200, { ok: true, ...daten });
    } catch (fehler) {
      if (fehler instanceof WissenFehler) throw new HttpFehler(fehler.status, fehler.message);
      throw new HttpFehler(502, `Hub: ${String(fehler?.message ?? fehler).slice(0, 200)}`);
    }
    return;
  }

  // Tafel „Betrieb“ (src/betrieb.js): Modell, Hub, Knoten des Clusters; nur lesend, 15 s gehalten
  if (kann(cfg, 'betrieb') && methode === 'GET' && pfad === '/api/betrieb') {
    let lage = BETRIEBSLAGEN.get(runner);
    if (!lage) {
      lage = new Betriebslage({
        hub: runner.hub,
        // FLE Link auf diesem Rechner (Tempo des Modells, RAM, GPUs): lokal auf seiner Vorgabe-Adresse, sonst nur, wenn eingetragen
        flelink: cfg.pi_durable?.flelinkStudio ?? (cfg.pi_durable?.lokal === true ? 'http://127.0.0.1:8642' : null),
        system: { totalmem, freemem, verfuegbar: process.platform === 'darwin' ? macVerfuegbar : null },
        modell: () => {
          const stand = ingress?.modellTor?.stand ?? null;
          return { name: cfg.pi_durable?.model?.default ?? null, antwortet: stand && typeof stand.offen === 'boolean' ? stand.offen : null };
        },
      });
      BETRIEBSLAGEN.set(runner, lage);
    }
    json(res, 200, { ok: true, ...(await lage.lage()) });
    return;
  }

  if (methode === 'GET' && pfad === '/api/konfiguration') {
    json(res, 200, {
      ok: true,
      ...oeffentlicheSicht(cfg),
      modelle: await runner.modelle(),
      arbeitsbereiche: Object.fromEntries(
        Object.entries(cfg.arbeitsbereiche).map(([name, b]) => [name, { titel: b.titel, pfad: b.pfad }]),
      ),
      tokenGesetzt: !!cfg.pi_durable.security.token,
      piDurable: true,
      version: 1,
    });
    return;
  }

  // `?archiv=0` (Standard: ohne Archivierte), `1` (nur Archivierte), `alle`; jedes Gespräch trägt `archiviert`.
  if (methode === 'GET' && pfad === '/api/gespraeche') {
    try {
      json(res, 200, { ok: true, gespraeche: await runner.gespraeche({ archiv: url.searchParams.get('archiv') ?? undefined }) });
    } catch (fehler) {
      if (fehler instanceof SucheFehler) throw new HttpFehler(fehler.status, fehler.message);
      throw fehler;
    }
    return;
  }

  // Suche über Titel und sichtbaren Verlauf aller Sitzungen (src/suche.js). Nur lesend; das Token ist oben schon geprüft.
  if (methode === 'GET' && pfad === '/api/suche') {
    try {
      json(res, 200, await runner.suche({
        q: url.searchParams.get('q') ?? undefined,
        limit: url.searchParams.get('limit') ?? undefined,
        archiv: url.searchParams.get('archiv') ?? undefined,
      }));
    } catch (fehler) {
      if (fehler instanceof SucheFehler) throw new HttpFehler(fehler.status, fehler.message);
      throw fehler;
    }
    return;
  }

  // Ordner je Sitzung: Wurzeln und Unterordner zum Auswählen (src/ordner.js). Das Token ist oben schon geprüft.
  if (methode === 'GET' && pfad === '/api/ordner') {
    const wurzeln = cfg.pi_durable.ordnerErlaubt ?? [];
    try {
      const dateien = ['1', 'true'].includes(url.searchParams.get('dateien') ?? '');
      // Nur im lokalen Einstieg (Tafel „Dateien“ der Oberfläche): mit `versteckt=1` stehen auch Punkt-Dateien in der Liste.
      const versteckt = kann(cfg, 'dateien') && ['1', 'true'].includes(url.searchParams.get('versteckt') ?? '');
      json(res, 200, { ok: true, ...(await ordnerAuflisten(wurzeln, url.searchParams.get('pfad'), { dateien, versteckt, sperre: cfg.pi_durable.dateiSperre ?? [] })) });
    } catch (fehler) {
      if (!(fehler instanceof OrdnerFehler)) throw fehler;
      json(res, fehler.status, { ok: false, fehler: fehler.code, meldung: fehler.message, wurzeln, erlaubt: wurzeln.length > 0 });
    }
    return;
  }

  // Eine Textdatei lesen (src/datei.js): nur innerhalb des Ordners der Sitzung (`gespraech`, nur wenn sie einen eigenen
  // Ordner hat) oder einer erlaubten Wurzel. Nur lesend; das Token ist oben schon geprüft.
  // Nur im lokalen Einstieg (für die Fläche „Diff und Datei“ der Oberfläche): mit `gespraech` sind auch die Anhänge dieses
  // Gesprächs lesbar (sie liegen im Datenordner, außerhalb der Wurzeln), und `bild=1` gibt eine Bilddatei als Bild heraus
  // (Base64, große Bilder verkleinert). Der volle Runner kennt beides nicht.
  if (methode === 'GET' && pfad === '/api/datei') {
    const wurzeln = cfg.pi_durable.ordnerErlaubt ?? [];
    const lokal = kann(cfg, 'bilder');
    try {
      let basis = null;
      let basen = wurzeln;
      const gespraechId = url.searchParams.get('gespraech');
      if (gespraechId) {
        let g = null;
        // Gesprächs-IDs sind in pi-durable Zahlen (wie bei /api/gespraech/:id).
        const id = /^\d+$/.test(gespraechId) ? Number(gespraechId) : gespraechId;
        try {
          g = await runner.gespraech(id);
        } catch {
          g = null;
        }
        if (!g) throw new OrdnerFehler(404, 'gespraech_nicht_gefunden', 'Gespräch nicht gefunden');
        basis = ordnerNochGueltig(wurzeln, g.meta?.ordner);
        const anhaenge = lokal ? runner.anhaenge?.ordnerFuer(id) : null;
        if (anhaenge) basen = [...wurzeln, anhaenge];
      }
      const frage = { wurzeln: basen, basis, sperre: cfg.pi_durable.dateiSperre ?? [], pfad: url.searchParams.get('pfad') };
      if (lokal && ['1', 'true'].includes(url.searchParams.get('bild') ?? '')) {
        const roh = await dateiRohLesen({ ...frage, maxBytes: ANHANG_GRENZEN.bildBytes });
        let bild;
        try {
          bild = await runner.anhaenge.ansicht(roh.daten, basename(roh.pfad));
        } catch (fehler) {
          if (fehler?.status === 415) throw new OrdnerFehler(415, 'kein_bild', fehler.message);
          if (fehler?.status === 413) throw new OrdnerFehler(413, 'zu_gross', fehler.message);
          throw fehler;
        }
        json(res, 200, { ok: true, pfad: roh.pfad, groesse: roh.groesse, geaendert: roh.geaendert, ...bild });
        return;
      }
      const d = await dateiLesen({ ...frage, max: url.searchParams.get('max') ?? undefined });
      json(res, 200, { ok: true, ...d });
    } catch (fehler) {
      if (!(fehler instanceof OrdnerFehler)) throw fehler;
      json(res, fehler.status, { ok: false, fehler: fehler.code, meldung: fehler.message });
    }
    return;
  }

  // Nur im lokalen Modus (FYOS_RUNNER_LOKAL=1, Vertrag des lokalen Runners der Hülle): die Hülle meldet einen im Systemdialog
  // gewählten Ordner als weitere Wurzel; sie gilt bis zum Prozessende. Sonst gibt es den Weg nicht (404 wie jede unbekannte Route).
  if (methode === 'POST' && pfad === '/api/ordner/erlauben' && cfg.pi_durable.lokal === true) {
    const body = await leseJson(req, grenze);
    const wurzeln = (cfg.pi_durable.ordnerErlaubt ??= []);
    try {
      await wurzelHinzufuegen(wurzeln, body?.pfad);
      json(res, 200, { ok: true, wurzeln });
    } catch (fehler) {
      if (!(fehler instanceof OrdnerFehler)) throw fehler;
      json(res, fehler.status, { ok: false, fehler: fehler.code, meldung: fehler.message, wurzeln });
    }
    return;
  }

  if (methode === 'POST' && pfad === '/api/gespraeche') {
    const body = await leseJson(req, grenze);
    if (body.ordner !== undefined && body.ordner !== null && typeof body.ordner !== 'string') {
      throw new HttpFehler(400, 'ordner muss ein absoluter Pfad (Text) sein');
    }
    try {
      const g = await runner.neuesGespraech(body);
      json(res, 201, { ok: true, gespraech: g });
    } catch (fehler) {
      // Jeder Ordnerfehler (nicht freigegeben, außerhalb, fehlt, kein Ordner) ist für den Aufrufer ein 400 mit klarer Meldung.
      if (fehler instanceof OrdnerFehler) throw new HttpFehler(400, `Ordner abgelehnt (${fehler.code}): ${fehler.message}`);
      // z. B. ein unbekannter Modus (src/modus.js): die Eingabe ist falsch, nicht der Runner
      if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
      throw fehler;
    }
    return;
  }

  // /api/gespraech/:id...
  if (teile[1] === 'gespraech' && teile[2]) {
    // Gesprächs-IDs sind in pi-durable Zahlen; aus der Adresse kommt ein Text.
    const rohId = decodeURIComponent(teile[2]);
    const id = /^\d+$/.test(rohId) ? Number(rohId) : rohId;
    const rest = teile.slice(3).join('/');

    if (methode === 'GET' && !rest) {
      const g = await runner.gespraech(id);
      if (!g) throw new HttpFehler(404, 'Gespräch nicht gefunden');
      json(res, 200, { ok: true, ...g });
      return;
    }

    if (methode === 'PATCH' && !rest) {
      const body = await leseJson(req, grenze);
      let g;
      try {
        g = await runner.aendereGespraech(id, body);
      } catch (fehler) {
        // z. B. ein unbekannter Modus (src/modus.js): die Eingabe ist falsch, nicht der Runner
        if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
      json(res, 200, { ok: true, gespraech: g });
      return;
    }

    // Git je Sitzung (src/arbeitsbaum.js): Stand, Commit, PR. Fehler von git kommen als 400/404/409 mit der Meldung zurück.
    if (rest === 'git' || rest === 'git/commit' || rest === 'git/pr') {
      try {
        if (methode === 'GET' && rest === 'git') json(res, 200, { ok: true, ...(await runner.gitStand(id)) });
        else if (methode === 'POST' && rest === 'git/commit') json(res, 200, { ok: true, ...(await runner.gitCommit(id, (await leseJson(req, grenze)).nachricht)) });
        else if (methode === 'POST' && rest === 'git/pr') {
          const b = await leseJson(req, grenze);
          json(res, 200, { ok: true, ...(await runner.gitPr(id, { titel: b.titel, text: b.text })) });
        } else throw new HttpFehler(405, 'Methode nicht erlaubt');
      } catch (fehler) {
        if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
      return;
    }

    if (methode === 'GET' && rest === 'ansicht') {
      // `?voll=1`: auch den Verlauf vor Reset und Verdichtung (sonst nur das aktive Fenster).
      const a = await runner.ansicht(id, { voll: url.searchParams.get('voll') === '1' });
      if (!a) throw new HttpFehler(404, 'Gespräch nicht gefunden');
      json(res, 200, { ok: true, ...a });
      return;
    }

    // Die Aufgabenliste, die der Agent mit `todo` führt (aufgabenliste.js). Steht auch in der Ansicht; hier für die Leiste allein.
    if (methode === 'GET' && rest === 'aufgaben') {
      if (!(await runner.gespraech(id))) throw new HttpFehler(404, 'Gespräch nicht gefunden');
      json(res, 200, { ok: true, ...(await runner.aufgaben(id)) });
      return;
    }

    if (methode === 'GET' && rest === 'ereignisse') {
      await stromGespräch(res, runner, id, { voll: url.searchParams.get('voll') === '1' });
      return;
    }

    if (methode === 'POST' && rest === 'nachricht') {
      // Nur die tiefe Ruhe hält auch Besitzer an (Standard lässt seine Nachrichten durch).
      if (runner.ruhe?.sperrtMax()) throw new HttpFehler(423, 'Ruhe (tief): Nachrichten werden nicht bearbeitet, bis die Ruhe aufgehoben ist');
      // Mit Anhängen (`pi_durable.oberflaeche.anhaenge`, im lokalen Einstieg ohnehin) darf die Nachricht so groß sein wie die Anhänge zusammen.
      const body = await leseJson(req, kann(cfg, 'anhaenge') ? Math.max(grenze, ANHANG_KOERPER) : grenze);
      if (body.kanal === 'sprache') {
        // Der Nachrichtenweg mit Kanal Sprache ist derselbe wie POST /api/sprache/aeusserung, nur mit festem Gespräch.
        if (!sprache) throw new HttpFehler(503, 'Sprachkanal nicht eingerichtet');
        try {
          json(res, 200, { ok: true, ...(await sprache.aeusserung({ text: body.text, client: body.client, requestId: body.requestId, gespraech: id })) });
        } catch (fehler) {
          if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
          throw fehler;
        }
        return;
      }
      // Ohne Modell bekäme die Nachricht drei Fehlversuche und wäre verbraucht (Mangel F9, 11.11.2026): lieber gleich sagen, dass
      // keines antwortet. Das Tor gibt es nur im lokalen Einstieg (durable.js); Ginnys Runner hat die Provider-Kette. Befehle
      // (`/hilfe`, `/modell` …) brauchen kein Modell und gehen immer durch.
      // das Tor des Modells, das diese Sitzung benutzt (ein gefundenes Modell hat sein eigenes, src/modellquellen.js)
      const modellTor = typeof runner.modellTorFuer === 'function' ? await runner.modellTorFuer(id, ingress?.modellTor ?? null) : ingress?.modellTor ?? null;
      const istBefehl = String(body.text ?? '').trimStart().startsWith('/');
      if (modellTor && !istBefehl && !(await modellTor.offen())) {
        const grund = modellTor.stand?.grund ? ` (${modellTor.stand.grund})` : '';
        // Halten statt ablehnen (Offene Punkte: „Ereignis halten, bis das Modell antwortet“): die Nachricht geht dauerhaft in die
        // Warteschlange des Eingangs, die erst ausliefert, wenn das Tor wieder offen ist, und kommt dann wortgetreu in diesem
        // Gespräch an. Ohne Eingang (oder mit Anhängen, die die Warteschlange nicht trägt) bleibt es bei der klaren Absage.
        // Nur mit laufendem Ausgeber (`ingress.aktiv`, proactive.enabled): sonst bliebe die Nachricht für immer liegen.
        if (ingress?.aktiv === true && typeof ingress.einreihen === 'function' && !(Array.isArray(body.anhaenge) && body.anhaenge.length)) {
          const anfrage = String(body.requestId ?? '').trim() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          await ingress.einreihen({
            id: `gehalten:${id}:${anfrage}`, text: body.text, quelle: wer === 'app' || wer === 'lokal' ? 'app' : 'api', von: wer ?? 'api',
            klasse: wer === 'app' || wer === 'lokal' ? 'max' : 'hintergrund', gespraech: id, wortlaut: true,
          });
          json(res, 202, {
            ok: true, gehalten: true,
            hinweis: tx(`Das Modell antwortet gerade nicht${grund}; die Nachricht ist gespeichert und geht los, sobald es wieder antwortet`,
              `The model does not answer right now${grund}; the message is saved and will be sent as soon as it answers again`),
          });
          return;
        }
        throw new HttpFehler(503, tx(`Das Modell antwortet nicht${grund}; die Nachricht wurde nicht angenommen`, `The model does not answer${grund}; the message was not accepted`));
      }
      // Vorfahrt nur für Besitzer' eigenes Token (App) bzw. ohne Token; benannte Tokens anderer Rufer laufen im Hintergrund.
      const klasse = wer === 'app' || wer === 'lokal' ? 'max' : 'hintergrund';
      // `anhaenge` (Bilder, Dateien an der Nachricht, src/anhaenge.js) gibt es im lokalen Einstieg und am vollen Runner mit
      // `pi_durable.oberflaeche.anhaenge`; sonst liest er das Feld wie bisher nicht. Was an einem Anhang nicht stimmt (zu groß,
      // kein Bild), ist ein Fehler der Anfrage.
      const anhaenge = kann(cfg, 'anhaenge') && Array.isArray(body.anhaenge) && body.anhaenge.length ? body.anhaenge : null;
      let r;
      try {
        r = await runner.sende(id, body.text, { art: body.art, requestId: body.requestId, klasse, ...(anhaenge ? { anhaenge } : {}) });
      } catch (fehler) {
        if (anhaenge && Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
      json(res, 200, { ok: true, ...r });
      return;
    }

    if (methode === 'POST' && rest === 'abbrechen') {
      await runner.abbrechen(id);
      json(res, 200, { ok: true });
      return;
    }

    if (methode === 'POST' && rest === 'leeren') {
      const body = await leseJson(req, grenze);
      await runner.leeren(id, body.uebergabe);
      json(res, 200, { ok: true });
      return;
    }

    if (methode === 'POST' && rest === 'verdichten') {
      const body = await leseJson(req, grenze);
      const taskId = await runner.verdichten(id, body.hinweis);
      json(res, 200, { ok: true, taskId });
      return;
    }

    if (methode === 'POST' && rest === 'zweig') {
      const body = await leseJson(req, grenze);
      json(res, 201, { ok: true, gespraech: await runner.zweig(id, body.entryId, body.titel) });
      return;
    }

    if (methode === 'POST' && rest === 'laeufe') {
      const body = await leseJson(req, grenze);
      json(res, 201, { ok: true, lauf: await runner.neuerLauf(id, body) });
      return;
    }

    // Dateisuche im Ordner der Sitzung (nur lokaler Einstieg, Tafel „Dateien“ der Oberfläche): Dateien, deren Pfad den
    // getippten Text enthält, auf demselben Weg gefunden wie beim Werkzeug `find` (beachtet .gitignore, ohne Gesperrtes).
    if (kann(cfg, 'dateien') && methode === 'GET' && rest === 'dateien') {
      try {
        const limit = url.searchParams.get('limit');
        json(res, 200, { ok: true, ...(await runner.dateienSuche(id, url.searchParams.get('q') ?? '', limit === null ? undefined : Number(limit))) });
      } catch (fehler) {
        if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
      return;
    }

    // Stände und Zurückspulen (nur lokaler Einstieg, Paket A5 dritter Teil, src/staende.js): die geänderten Dateien und die
    // Stände eines Gesprächs, der Unterschied einer Datei gegen den Stand vor der Arbeit des Agenten, und zurück auf einen
    // Stand oder eine Datei zurück. Ein Konflikt (die Datei wurde seitdem von jemand anderem geändert) ist 409 mit der Liste.
    if (kann(cfg, 'staende') && (rest === 'staende' || rest === 'staende/diff' || rest === 'zurueck')) {
      try {
        if (methode === 'GET' && rest === 'staende') {
          json(res, 200, { ok: true, ...(await runner.staendeVon(id)) });
          return;
        }
        if (methode === 'GET' && rest === 'staende/diff') {
          json(res, 200, { ok: true, ...(await runner.staendeDiff(id, url.searchParams.get('pfad') ?? '')) });
          return;
        }
        if (methode === 'POST' && rest === 'zurueck') {
          const body = await leseJson(req, grenze);
          const r = await runner.zurueck(id, {
            stand: body.stand ?? null,
            datei: body.datei ?? null,
            dateien: body.dateien !== false,
            gespraech: body.gespraech !== false,
            trotzdem: body.trotzdem === true,
            probe: body.probe === true,
          });
          json(res, 200, { ok: true, ...r });
          return;
        }
      } catch (fehler) {
        if (fehler?.status === 409 && Array.isArray(fehler.konflikte)) {
          json(res, 409, { ok: false, fehler: fehler.message, konflikte: fehler.konflikte.map((k) => ({ relativ: k.relativ })) });
          return;
        }
        if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
    }
  }

  if (methode === 'GET' && pfad === '/api/dokumente') {
    await stromDokumente(res, runner);
    return;
  }

  if (methode === 'GET' && pfad === '/api/freigaben') {
    json(res, 200, { ok: true, freigaben: await runner.freigaben() });
    return;
  }

  if (methode === 'POST' && teile[1] === 'freigaben' && teile[2]) {
    const body = await leseJson(req, grenze);
    const freigaben = await runner.entscheideFreigabe(decodeURIComponent(teile[2]), {
      entscheidung: body.entscheidung,
      notiz: body.notiz,
      von: body.von,
      // nur bei Rückfragen bzw. Plänen des lokalen Einstiegs wirksam (src/rueckfrage.js, src/modus.js)
      sitzung: body.sitzung === true,
      modus: typeof body.modus === 'string' ? body.modus : null,
    });
    json(res, 200, { ok: true, freigaben });
    return;
  }

  if (methode === 'GET' && pfad === '/api/laeufe') {
    json(res, 200, { ok: true, laeufe: await runner.laeufe() });
    return;
  }

  if (methode === 'GET' && teile[1] === 'laeufe' && teile[2]) {
    const l = await runner.lauf(decodeURIComponent(teile[2]));
    if (!l) throw new HttpFehler(404, 'Lauf nicht gefunden');
    json(res, 200, { ok: true, lauf: l });
    return;
  }

  if (methode === 'POST' && teile[1] === 'laeufe' && teile[3] === 'abbrechen') {
    const r = await runner.laufAbbrechen(decodeURIComponent(teile[2]));
    json(res, 200, { ok: true, ergebnis: r });
    return;
  }

  // Hintergrundjobs (jobs.js, nur lesen): die Liste für die Leiste und die Ausgabe eines Jobs. Gestartet und gestoppt wird
  // über die Werkzeuge des Agenten (hintergrund_*).
  if (methode === 'GET' && pfad === '/api/jobs') {
    json(res, 200, { ok: true, jobs: runner.jobs() });
    return;
  }

  if (methode === 'GET' && teile[1] === 'jobs' && teile[2] && !teile[3]) {
    const j = runner.jobAusgabe(decodeURIComponent(teile[2]), url.searchParams.get('zeilen') ?? undefined);
    if (!j) throw new HttpFehler(404, 'Job nicht gefunden');
    json(res, 200, { ok: true, job: j });
    return;
  }

  // Browser des Agenten für die Fläche in der Oberfläche (nur lokaler Einstieg, Paket A6): Stand, Bild der Seite und die
  // Bedienung durch den Menschen (Adresse, zurück, vor, neu laden, Klick, Rad, Text, Taste, beenden). Sonst 404.
  if (kann(cfg, 'browser') && teile[1] === 'browser') {
    const weiter = async (fn) => {
      try {
        return await fn();
      } catch (fehler) {
        if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
        throw fehler;
      }
    };
    if (methode === 'GET' && pfad === '/api/browser') {
      json(res, 200, { ok: true, browser: await weiter(() => runner.browserStand()) });
      return;
    }
    if (methode === 'GET' && pfad === '/api/browser/bild') {
      json(res, 200, { ok: true, browser: await weiter(() => runner.browserBild(String(url.searchParams.get('kenn') ?? '').slice(0, 40))) });
      return;
    }
    if (methode === 'POST' && pfad === '/api/browser/aktion') {
      const body = await leseJson(req, grenze);
      const aktion = String(body?.aktion ?? '');
      if (!aktion) throw new HttpFehler(400, tx('aktion fehlt', 'aktion is missing'));
      json(res, 200, { ok: true, browser: await weiter(() => runner.browserAktion({ ...body, aktion })) });
      return;
    }
  }

  // Was der Runner an einer Nachricht annimmt (nur lokaler Einstieg, Paket A7, src/anhaenge.js): ob das Modell Bilder sieht und
  // die Grenzen. Die Oberfläche richtet ihre Büroklammer danach; ohne diesen Weg bleibt sie beim eingebetteten Text.
  if (kann(cfg, 'anhaenge') && methode === 'GET' && pfad === '/api/anhaenge') {
    try {
      json(res, 200, { ok: true, ...(await runner.anhaengeStand()) });
    } catch (fehler) {
      if (Number.isInteger(fehler?.status) && fehler.status < 500) throw new HttpFehler(fehler.status, fehler.message);
      throw fehler;
    }
    return;
  }

  // Harness2-Pilot (Schatten): Messlauf Propose, Probe, Compose; Ergebnis nur als Vorschlag im Ausgabeordner.
  if (methode === 'POST' && pfad === '/api/harness2') {
    const body = await leseJson(req, grenze);
    try {
      json(res, 201, { ok: true, lauf: await runner.neuerHarness2Pilot(body) });
    } catch (fehler) {
      throw new HttpFehler(400, fehler.message);
    }
    return;
  }

  if (methode === 'GET' && teile[1] === 'harness2' && teile[2]) {
    const stand = await runner.harness2Stand(decodeURIComponent(teile[2]));
    if (!stand) throw new HttpFehler(404, 'Pilot nicht gefunden');
    json(res, 200, { ok: true, lauf: stand });
    return;
  }

  // Nachtwerkstatt (Dreaming, Skillsmith, Nodesmith): Zustand, Start von Hand, Vorschläge schließen.
  if (methode === 'GET' && pfad === '/api/nachtwerkstatt') {
    json(res, 200, { ok: true, nachtwerkstatt: await runner.nachtwerkstattZustand() });
    return;
  }
  if (methode === 'POST' && pfad === '/api/nachtwerkstatt/start') {
    const body = await leseJson(req, grenze);
    try {
      json(res, 201, { ok: true, ...(await runner.nachtwerkstattStarten({ ...body, quelle: 'mensch' })) });
    } catch (fehler) {
      throw new HttpFehler(400, fehler.message);
    }
    return;
  }
  if (methode === 'GET' && teile[1] === 'nachtwerkstatt' && teile[2] === 'naechte' && teile[3]) {
    const stand = await runner.nachtwerkstattStand(decodeURIComponent(teile[3]));
    if (!stand) throw new HttpFehler(404, 'Nacht nicht gefunden');
    json(res, 200, { ok: true, nacht: stand });
    return;
  }
  if (methode === 'POST' && teile[1] === 'nachtwerkstatt' && teile[2] === 'vorschlaege' && teile[3]) {
    const body = await leseJson(req, grenze);
    try {
      json(res, 200, { ok: true, nachtwerkstatt: await runner.vorschlagSchliessen(decodeURIComponent(teile[3]), body.status) });
    } catch (fehler) {
      throw new HttpFehler(400, fehler.message);
    }
    return;
  }

  if (methode === 'GET' && pfad === '/api/strom') {
    await stromWirken(res, runner);
    return;
  }

  if (methode === 'GET' && pfad === '/api/zustand') {
    json(res, 200, { ok: true, zustand: await runner.zustand(), ...runner.ruheZustand() });
    return;
  }

  if ((methode === 'PUT' || methode === 'POST') && teile[1] === 'zustand' && teile[2]) {
    const body = await leseJson(req, grenze);
    const r = await runner.zustandSetzen(decodeURIComponent(teile[2]), body.wert ?? null);
    json(res, 200, { ok: true, ...r });
    return;
  }

  if (methode === 'DELETE' && teile[1] === 'zustand' && teile[2]) {
    const r = await runner.zustandSetzen(decodeURIComponent(teile[2]), null);
    json(res, 200, { ok: true, ...r });
    return;
  }

  if (methode === 'GET' && pfad === '/api/werkzeuge') {
    json(res, 200, { ok: true, werkzeuge: await runner.werkzeuge(url.searchParams.get('q') ?? '') });
    return;
  }

  if (methode === 'GET' && teile[1] === 'werkzeuge' && teile[2]) {
    const werkzeug = await runner.werkzeugSchema(decodeURIComponent(teile.slice(2).join('/')));
    if (werkzeug === null) throw new HttpFehler(404, tx('Kein Hub eingerichtet: es gibt keine Hub-Werkzeuge', 'No hub configured: there are no hub tools'));
    json(res, 200, { ok: true, werkzeug });
    return;
  }

  if (methode === 'GET' && pfad === '/api/modelle') {
    json(res, 200, { ok: true, modelle: await runner.modelle() });
    return;
  }

  if (methode === 'GET' && pfad === '/api/befehle') {
    const roh = url.searchParams.get('gespraech');
    const id = roh && /^\d+$/.test(roh) ? Number(roh) : null;
    if (roh && id === null) throw new HttpFehler(400, 'gespraech muss eine Nummer sein');
    if (id !== null && !(await runner.gespraech(id))) throw new HttpFehler(404, 'Gespräch nicht gefunden');
    const befehle = await runner.befehle.liste(id);
    json(res, 200, { ok: true, befehle, anzahl: befehle.length });
    return;
  }

  if (methode === 'GET' && pfad === '/api/knoten') {
    const knoten = runner.knotenListe();
    if (url.searchParams.get('pruefen') === '1') {
      const status = await runner.knotenPruefen();
      const nach = new Map(status.map((s) => [s.id, s]));
      for (const k of knoten) Object.assign(k, nach.get(k.id) ?? { ok: false });
    }
    json(res, 200, { ok: true, knoten });
    return;
  }

  throw new HttpFehler(404, `Unbekannte Route: ${methode} ${pfad}`);
}

async function stromGespräch(res, runner, id, { voll = false, ereignisName = 'ereignisse' } = {}) {
  sseKopf(res);
  const strom = await runner.watchConversation(id, { voll });
  sse(res, 'snapshot', strom.snapshot);
  strom.start(async (ereignisse) => {
    sse(res, ereignisName, ereignisse);
  });
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(': wach\n\n');
  }, 20_000);
  timer.unref?.();
  res.on('close', () => {
    clearInterval(timer);
    void strom.stop();
  });
}

/**
 * Der Strom der autonomen Arbeit (siehe wirken.js): kurze Zeilen über alle Gespräche und Läufe.
 * Standard für jeden Client; ausblenden ist Sache des Clients (`/live`), nicht des Servers.
 */
async function stromWirken(res, runner) {
  sseKopf(res);
  const strom = await runner.oeffneWirkenStrom();
  sse(res, 'hallo', { ...strom.werte(), ...runner.ruheZustand() });
  strom.start(async (zeile) => sse(res, 'zeile', zeile));
  const ruheAb = ruheAnhaengen(res, runner);
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(': wach\n\n');
  }, 20_000);
  timer.unref?.();
  res.on('close', () => {
    clearInterval(timer);
    ruheAb();
    void strom.stop();
  });
}

/** Jede Änderung des Ruhe-Schalters sofort als `event: ruhe` (Zustand wie `GET /api/ruhe`). Gibt die Abmeldung zurück. */
function ruheAnhaengen(res, runner) {
  return runner.ruhe.beiAenderung((z) => {
    const { art, ...ruhe } = z;
    sse(res, 'ruhe', { art, ruhe, pausiert: ruhe.pausiert, spielmodus: ruhe.spielmodus });
  });
}

async function stromDokumente(res, runner) {
  sseKopf(res);
  const docs = await runner.oeffneDokumenteStrom();
  const aufgaben = await runner.oeffneAufgabenStrom();
  sse(res, 'dokumente', { dokumente: docs.werte, aufgaben: aufgaben.wert });
  docs.start((name, wert) => sse(res, 'dokument', { name, wert }));
  aufgaben.start((wert) => sse(res, 'aufgaben', wert));
  const ruheAb = ruheAnhaengen(res, runner);
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(': wach\n\n');
  }, 20_000);
  timer.unref?.();
  res.on('close', () => {
    clearInterval(timer);
    ruheAb();
    void docs.stop();
    void aufgaben.stop();
  });
}

async function statisch(req, res, pfad, clientDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpFehler(405, 'Methode nicht erlaubt');
  }
  let relativ;
  try {
    relativ = decodeURIComponent(pfad);
  } catch {
    throw new HttpFehler(400, 'Ungültiger Pfad');
  }
  if (relativ.includes('\0') || relativ.split('/').includes('..')) throw new HttpFehler(400, 'Ungültiger Pfad');
  if (relativ.endsWith('/')) relativ += 'index.html';
  const datei = resolve(join(clientDir, relativ));
  if (!datei.startsWith(clientDir + sep) && datei !== join(clientDir, 'index.html')) {
    throw new HttpFehler(403, 'Pfad außerhalb des Clients');
  }
  if (!existsSync(datei) || !statSync(datei).isFile()) {
    throw new HttpFehler(404, 'Nicht gefunden');
  }
  const endung = extname(datei).toLowerCase();
  const typ = MIME[endung] ?? 'application/octet-stream';
  const istHtml = endung === '.html';
  kopf(res, 200, {
    'Content-Type': typ,
    'Cache-Control': istHtml ? 'no-store' : 'no-cache',
    ...(endung === '.js' ? { 'Service-Worker-Allowed': '/' } : {}),
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  // The page learns its language from `<html lang>` before the first paint (public/i18n.js); the file itself says `de`.
  if (istHtml && aktuelleSprache() !== 'de') {
    const html = readFileSync(datei, 'utf8').replace(/<html lang="de"/, `<html lang="${aktuelleSprache()}"`);
    res.end(html);
    return;
  }
  createReadStream(datei).pipe(res);
}
