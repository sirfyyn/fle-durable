/**
 * browser.js — Ginnys eigener Browser.
 *
 * Kein „Web lesen“ mit einem anderen Namen: hier läuft ein echter Chromium/Chrome mit
 * einem eigenen, dauerhaften Profil. Cookies, Anmeldungen und Downloads bleiben über
 * Läufe und Abstürze hinweg erhalten. Der Agent kann öffnen, klicken, tippen, Tasten
 * drücken, scrollen, JavaScript ausführen und sich den Bildschirm ansehen.
 *
 * Auf dem Mac wird das installierte Google Chrome benutzt. Auf Hauptserver/Cluster wird ein
 * Chromium-Pfad gesetzt (siehe Dockerfile/Deployment). `playwright-core` bringt keinen
 * eigenen Browser mit — das ist Absicht: kein zweiter, versteckter Browser.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, webkit } from 'playwright-core';
import { Schema as Type, werkzeug as defineTool } from './lauf/index.js';
import { tx } from './i18n.js';

const KURZ = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
];

function browserWeg(b) {
  if (b.executablePath) return String(b.executablePath);
  for (const p of CHROME) {
    if (existsSync(p)) return p;
  }
  return null;
}

// --- Lokaler Einstieg: woher der Browser kommt ---------------------------------------------------------------------

/** Weitere Chromium-Browser, die der lokale Einstieg nimmt, wenn sie installiert sind. */
const CHROME_LOKAL = [
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/brave-browser',
];

/** Wo Playwright seine Browser ablegt (`npx playwright install …`), je Betriebssystem. */
function playwrightOrdner(env, heim, plattform) {
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') return String(env.PLAYWRIGHT_BROWSERS_PATH);
  if (plattform === 'darwin') return join(heim, 'Library', 'Caches', 'ms-playwright');
  if (plattform === 'win32') return join(env.LOCALAPPDATA || join(heim, 'AppData', 'Local'), 'ms-playwright');
  return join(env.XDG_CACHE_HOME || join(heim, '.cache'), 'ms-playwright');
}

/**
 * Woher der Browser im lokalen Einstieg kommt. → { art: 'chromium' | 'webkit', weg: Pfad oder null, herkunft } oder null
 * (keiner da). Reihenfolge: eingestellter Pfad; ein installierter Chromium-Browser (Chrome, Chromium, Edge, Brave, auch
 * unter ~/Applications); eine Maschine aus dem Ablageordner von Playwright (Chromium oder dessen Headless-Shell, sonst
 * WebKit). `engine: 'chromium' | 'webkit'` in der Konfiguration legt die Art fest. Der Runner lädt nie selbst etwas herunter.
 *
 * `programm(art)`: der Pfad, unter dem Playwright seine Maschine in genau der Fassung erwartet, die zu dieser Bibliothek gehört.
 * Ist er bekannt, zählt nur er: eine ältere Fassung im Ablageordner (nach einem Update des Runners) gilt dann nicht als Browser.
 * Die Headless-Shell von Chromium hat keinen solchen Pfad; sie wird am Ordnernamen erkannt.
 */
export function browserQuelle(b = {}, { gibtEs = existsSync, liste = (ordner) => readdirSync(ordner), heim = homedir(), plattform = process.platform, env = process.env, programm = null } = {}) {
  const wunsch = b.engine === 'chromium' || b.engine === 'webkit' ? b.engine : 'auto';
  if (b.executablePath) return { art: wunsch === 'webkit' ? 'webkit' : 'chromium', weg: String(b.executablePath), herkunft: 'einstellung' };
  if (wunsch !== 'webkit') {
    const alle = [...CHROME, ...CHROME_LOKAL];
    const orte = [...alle, ...alle.filter((p) => p.startsWith('/Applications/')).map((p) => join(heim, p))];
    for (const p of orte) if (gibtEs(p)) return { art: 'chromium', weg: p, herkunft: 'installiert' };
  }
  let namen = [];
  try {
    namen = liste(playwrightOrdner(env, heim, plattform)).map(String);
  } catch {
    namen = [];
  }
  const hat = (anfang) => namen.some((n) => n.startsWith(anfang));
  // true oder false, wenn Playwright den Pfad seiner Maschine nennt; null, wenn nicht (dann entscheidet der Ordnername)
  const genau = (art) => {
    try {
      const pfad = programm?.(art);
      return pfad ? gibtEs(String(pfad)) : null;
    } catch {
      return null;
    }
  };
  if (wunsch !== 'webkit' && ((genau('chromium') ?? hat('chromium-')) || hat('chromium_headless_shell-'))) return { art: 'chromium', weg: null, herkunft: 'playwright' };
  if (wunsch !== 'chromium' && (genau('webkit') ?? hat('webkit-'))) return { art: 'webkit', weg: null, herkunft: 'playwright' };
  return null;
}

/** Was der Mensch liest, wenn kein Browser da ist. */
export const keinBrowserText = () =>
  tx(
    'Kein Browser gefunden. Der Agent nimmt einen installierten Chromium-Browser (Chrome, Chromium, Edge, Brave) oder eine mit Playwright abgelegte Maschine (npx playwright install webkit oder chromium-headless-shell). Danach den Runner neu starten.',
    'No browser found. The agent uses an installed Chromium browser (Chrome, Chromium, Edge, Brave) or an engine installed with Playwright (npx playwright install webkit or chromium-headless-shell). Restart the runner afterwards.',
  );

/**
 * Adresse für den lokalen Einstieg: wie `zielUrl`, dazu `localhost:3000` ohne Schema und Dateien im Ordner der Sitzung oder in
 * den freigegebenen Wurzeln (als Pfad, relativ zum Ordner oder als file:-Adresse). So sieht sich der Agent an, was er gebaut hat.
 */
export function zielLokal(url, { ordner = null, wurzeln = [], gibtEs = existsSync, echt = realpathSync } = {}) {
  const roh = String(url ?? '').trim();
  if (!roh) throw new Error(tx('url fehlt', 'url is missing'));
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|\?|#|$)/i.test(roh)) return `http://${roh}`;
  let pfad = null;
  if (/^file:/i.test(roh)) pfad = fileURLToPath(roh);
  else if (isAbsolute(roh) && gibtEs(roh)) pfad = roh;
  else if (ordner && !/^[a-z][a-z0-9+.-]*:/i.test(roh) && gibtEs(resolve(ordner, roh))) pfad = resolve(ordner, roh);
  if (pfad === null) return zielUrl(roh);
  let wirklich;
  try {
    wirklich = echt(pfad);
  } catch {
    throw new Error(tx(`Datei nicht gefunden: ${pfad}`, `File not found: ${pfad}`));
  }
  const erlaubt = [ordner, ...wurzeln].filter(Boolean).flatMap((w) => {
    try {
      return [echt(w)];
    } catch {
      return [];
    }
  });
  if (!erlaubt.some((w) => wirklich === w || wirklich.startsWith(w.endsWith(sep) ? w : w + sep))) {
    throw new Error(tx('Dateien öffnet der Browser nur im Ordner der Sitzung und in den freigegebenen Ordnern.', 'The browser opens files only in the session folder and in the allowed folders.'));
  }
  return pathToFileURL(wirklich).href;
}

/** Bildart an den ersten Bytes (JPEG oder PNG). */
const bildArt = (buf) => (buf?.[0] === 0x89 && buf?.[1] === 0x50 ? 'image/png' : 'image/jpeg');
/** Tasten, die der Mensch aus der Oberfläche an die Seite schicken darf (Playwright-Namen, mit Zusatztasten). */
const TASTE_FORM = /^(?:(?:Control|Meta|Alt|Shift)\+){0,3}(?:[A-Za-z0-9]|F\d{1,2}|Enter|Tab|Escape|Backspace|Delete|Space|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right))$/;

export function zielUrl(url) {
  const roh = String(url ?? '').trim();
  if (!roh) throw new Error('url fehlt');
  let u;
  try {
    u = new URL(roh);
  } catch {
    // Eine nackte Adresse wie „example.com“ ist im Browser eine Suche, keine URL.
    if (/^[\w.-]+\.[a-z]{2,}(\/|:|$)/i.test(roh)) {
      return `https://${roh}`;
    }
    throw new Error('Keine gültige URL (http/https/about erwartet)');
  }
  // „example.com:8080/x“ liest URL als Schema „example.com:“.
  if (/^[\w.-]+\.[a-z]{2,}:$/i.test(u.protocol)) return `https://${roh}`;
  // Kein file: Eine fremde Seite könnte den Browser sonst an Dateien des Runners führen; lesen geht über die Datei-Werkzeuge.
  if (!['http:', 'https:', 'about:'].includes(u.protocol)) {
    throw new Error(`Nur http, https und about sind erlaubt (nicht ${u.protocol})`);
  }
  return u.href;
}

/** Die Umgebung für das Browser-Programm, bei jedem Start: Es führt fremde Seiten aus und braucht keine Token des Runners. */
export function browserUmgebung(umgebung) {
  const env = {};
  for (const [k, v] of Object.entries(umgebung)) if (v !== undefined && !/TOKEN|SECRET|KEY|PASSWORD|PASSWD|HEADERS/i.test(k)) env[k] = v;
  return env;
}

function textAusErgebnis(wert) {
  if (typeof wert === 'string') return wert;
  try {
    return JSON.stringify(wert, null, 2);
  } catch {
    return String(wert);
  }
}

export class Browser {
  /** `starter` und `quelle` nur für Tests und die Vorschau: die Maschinen von Playwright und die Suche nach einem Browser. */
  constructor(cfg, { starter = { chromium, webkit }, quelle = browserQuelle } = {}) {
    const b = cfg.pi_durable.browser ?? {};
    this.cfg = cfg;
    // Lokaler Einstieg (Rechner des Menschen): eigene Suche nach dem Browser, Sandbox an, Bild für die Oberfläche (unten).
    this.lokal = cfg.pi_durable.lokal === true;
    this.starter = starter;
    this.quelleFinden = quelle;
    this.zusatzArgs = Array.isArray(b.args) ? b.args.map(String) : [];
    /** Bekommt das Modell Bildschirmfotos als Bild (nur sinnvoll, wenn es Bilder sieht)? Lokal aus, bis es eingeschaltet wird. */
    this.bildAnsModell = b.bildAnsModell === true;
    /** Fehler aus der Konsole der Seite seit dem letzten Laden (lokal): so prüft der Agent eine Seite auch ohne Bild. */
    this.konsole = [];
    this._reihe = Promise.resolve();
    this._quelle = undefined;
    this.enabled = b.enabled !== false;
    this.headless = b.headless !== false;
    this.channel = b.channel ?? 'chrome';
    this.executablePath = b.executablePath ?? '';
    this.userDataDir = b.userDataDir;
    this.screenshotDir = b.screenshotDir;
    this.timeoutMs = Math.max(5000, Number(b.timeoutMs) || 45_000);
    this.viewport = {
      width: Math.max(320, Number(b.viewport?.width) || 1440),
      height: Math.max(240, Number(b.viewport?.height) || 900),
    };
    this.maxText = Math.max(2000, Number(cfg.pi_durable.limits?.maxToolOutput) || 24_000);
    /** Wayland-Socket des eigenen Desktops (absoluter Pfad): dort erscheint der Browser sichtbar. Fehlt der Socket, läuft er kopflos weiter. */
    this.wayland = b.wayland ? String(b.wayland) : '';
    /** Unbenutzt so lange offen, dann schließt er sich (das Profil bleibt); 0 = nie. Ein sichtbarer Browser soll nicht tagelang Speicher halten. */
    this.leerlaufMs = Math.max(0, Number(b.leerlauf_min ?? 15)) * 60_000;
    this._leerlauf = null;
    this.kontext = null;
    this.seite = null;
    this._start = null;
  }

  /**
   * Die Startoptionen (rein, für Tests): Pfad und Kanal, sichtbar auf dem eigenen Desktop oder kopflos. Sichtbar kommt die Wayland-Umgebung dazu.
   */
  startOptionen({ gibtEs = existsSync, umgebung = process.env, art = 'chromium' } = {}) {
    if (this.lokal) {
      // Rechner des Menschen: die Sandbox des Browsers bleibt an, die Sprache folgt der Oberfläche, die Zeitzone dem System,
      // Downloads nimmt er nicht an.
      const optionen = {
        headless: this.headless,
        viewport: this.viewport,
        acceptDownloads: false,
        locale: this.cfg.pi_durable.sprache === 'de' ? 'de-DE' : 'en-US',
        env: browserUmgebung(umgebung),
      };
      if (art !== 'webkit') optionen.args = ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', ...this.zusatzArgs];
      return optionen;
    }
    const sichtbar = !this.headless && (!this.wayland || gibtEs(this.wayland));
    const optionen = {
      headless: !sichtbar,
      viewport: this.viewport,
      acceptDownloads: true,
      locale: 'de-DE',
      timezoneId: 'Europe/Berlin',
      env: browserUmgebung(umgebung),
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
      ],
    };
    if (sichtbar && this.wayland) {
      optionen.args.push('--ozone-platform=wayland', `--window-size=${this.viewport.width},${this.viewport.height + 120}`);
      optionen.env.XDG_RUNTIME_DIR = dirname(this.wayland);
      optionen.env.WAYLAND_DISPLAY = basename(this.wayland);
      delete optionen.env.DISPLAY;
    }
    return optionen;
  }

  /** Nach jeder Benutzung neu: läuft die Frist ab, schließt sich der Browser, das nächste `start()` öffnet ihn wieder. */
  #leerlaufNeu() {
    clearTimeout(this._leerlauf);
    if (!this.leerlaufMs) return;
    this._leerlauf = setTimeout(() => void this.schliessen(), this.leerlaufMs);
    this._leerlauf.unref?.();
  }

  sicht() {
    return {
      enabled: this.enabled,
      headless: this.headless,
      profile: this.userDataDir,
      screenshotDir: this.screenshotDir,
    };
  }

  // --- Lokaler Einstieg: Quelle, Stand und Bild für die Oberfläche, Bedienung durch den Menschen ---------------------

  /** Woher der Browser kommt (einmal gesucht; ein später installierter Browser gilt nach dem Neustart des Runners). */
  quelle() {
    if (this._quelle === undefined) {
      // Playwright nennt, wo es seine Maschine in der passenden Fassung erwartet; eine gestellte Maschine (Tests) nennt nichts
      const programm = (art) => this.starter?.[art]?.executablePath?.() ?? null;
      this._quelle = this.enabled ? this.quelleFinden(this.cfg.pi_durable.browser ?? {}, { programm }) : null;
    }
    return this._quelle;
  }

  /** Gibt es einen Browser, den der Agent benutzen kann? Startet nichts. */
  verfuegbar() {
    return this.enabled && this.quelle() !== null;
  }

  laeuft() {
    return Boolean(this.kontext && this.seite && !this.seite.isClosed());
  }

  /** Fehler der Seite sammeln (Konsole und unbehandelte Ausnahmen), höchstens 30; ein neues Laden beginnt von vorn. */
  #konsoleMerken(seite) {
    const merke = (text) => {
      this.konsole.push(KURZ(String(text ?? ''), 300));
      if (this.konsole.length > 30) this.konsole.shift();
    };
    seite.on('console', (m) => {
      if (m.type?.() === 'error') merke(m.text?.());
    });
    seite.on('pageerror', (f) => merke(f?.message ?? f));
    seite.on('framenavigated', (rahmen) => {
      if (rahmen === seite.mainFrame?.()) this.konsole = [];
    });
  }

  /** Stand für die Oberfläche: ohne den Browser zu starten. */
  async stand() {
    const q = this.quelle();
    const laeuft = this.laeuft();
    return {
      an: this.enabled,
      verfuegbar: this.verfuegbar(),
      art: q?.art ?? null,
      herkunft: q?.herkunft ?? null,
      grund: this.verfuegbar() ? null : this.enabled ? keinBrowserText() : tx('Der Browser ist in der Konfiguration abgeschaltet.', 'The browser is switched off in the configuration.'),
      laeuft,
      url: laeuft ? this.seite.url() : null,
      titel: laeuft ? await this.seite.title().catch(() => '') : null,
      breite: this.viewport.width,
      hoehe: this.viewport.height,
    };
  }

  /**
   * Das Bild der Seite für die Oberfläche: ohne Datei, mit einer Kennung, an der die Oberfläche ein unverändertes Bild erkennt.
   * → null, wenn der Browser nicht läuft (er wird dafür nicht gestartet).
   */
  async bildRoh() {
    if (!this.laeuft()) return null;
    const buf = await this.seite.screenshot({ type: 'jpeg', quality: 60, fullPage: false });
    return { base64: Buffer.from(buf).toString('base64'), typ: bildArt(buf), kenn: createHash('sha1').update(buf).digest('hex').slice(0, 16) };
  }

  /**
   * Der Mensch bedient den Browser aus der Oberfläche (Adresse, zurück, vor, neu laden, Klick, Rad, Text, Taste, beenden).
   * Aktionen laufen nacheinander. `ordner`: Arbeitsordner der Sitzung, für Dateien und relative Pfade.
   */
  mensch(a = {}, { ordner = null } = {}) {
    const lauf = this._reihe.then(() => this.#mensch(a, ordner));
    this._reihe = lauf.catch(() => {});
    return lauf;
  }

  async #mensch(a, ordner) {
    const art = String(a?.aktion ?? '');
    if (art === 'schliessen') return this.schliessen();
    const zahl = (v, min, max) => Math.max(min, Math.min(max, Math.round(Number(v) || 0)));
    const seite = await this.seiteOderFehler();
    const frist = Math.min(this.timeoutMs, 30_000);
    switch (art) {
      case 'oeffnen':
        await seite.goto(zielLokal(a.url, { ordner, wurzeln: this.cfg.pi_durable.ordnerErlaubt ?? [] }), { waitUntil: 'domcontentloaded', timeout: frist });
        await seite.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
        return undefined;
      case 'zurueck':
        await seite.goBack({ waitUntil: 'domcontentloaded', timeout: frist }).catch(() => null);
        return undefined;
      case 'vor':
        await seite.goForward({ waitUntil: 'domcontentloaded', timeout: frist }).catch(() => null);
        return undefined;
      case 'neu':
        await seite.reload({ waitUntil: 'domcontentloaded', timeout: frist });
        return undefined;
      case 'klick':
        await seite.mouse.click(zahl(a.x, 0, this.viewport.width), zahl(a.y, 0, this.viewport.height));
        await seite.waitForTimeout(250);
        return undefined;
      case 'scroll':
        await seite.mouse.wheel(zahl(a.dx, -5000, 5000), zahl(a.dy, -5000, 5000));
        await seite.waitForTimeout(120);
        return undefined;
      case 'tippen':
        await seite.keyboard.type(String(a.text ?? '').slice(0, 2000));
        return undefined;
      case 'taste':
        if (!TASTE_FORM.test(String(a.taste ?? ''))) throw new Error(tx('Diese Taste kennt die Oberfläche nicht.', 'The surface does not know this key.'));
        await seite.keyboard.press(String(a.taste));
        await seite.waitForTimeout(150);
        return undefined;
      default:
        throw new Error(tx(`Unbekannte Aktion: ${art}`, `Unknown action: ${art}`));
    }
  }

  async start() {
    if (!this.enabled) throw new Error('Der Browser ist in der Konfiguration abgeschaltet (pi_durable.browser.enabled=false).');
    this.#leerlaufNeu();
    if (this.kontext) {
      if (!this.seite || this.seite.isClosed()) {
        const seiten = this.kontext.pages();
        this.seite = seiten[0] ?? (await this.kontext.newPage());
      }
      return this.seite;
    }
    if (this._start) return this._start;
    this._start = (async () => {
      mkdirSync(this.userDataDir, { recursive: true });
      mkdirSync(this.screenshotDir, { recursive: true });
      let maschine = this.starter.chromium;
      let optionen;
      if (this.lokal) {
        const q = this.quelle();
        if (!q) throw new Error(keinBrowserText());
        if (q.weg && !existsSync(q.weg)) throw new Error(tx(`Browser nicht gefunden: ${q.weg}`, `Browser not found: ${q.weg}`));
        maschine = q.art === 'webkit' ? this.starter.webkit : this.starter.chromium;
        optionen = this.startOptionen({ art: q.art });
        if (q.weg) optionen.executablePath = q.weg;
      } else {
        const weg = browserWeg(this.cfg.pi_durable.browser ?? {});
        optionen = this.startOptionen();
        if (weg && !existsSync(weg)) throw new Error(`Browser nicht gefunden: ${weg} (pi_durable.browser.executablePath, FYOS_BROWSER_PATH).`);
        if (weg) optionen.executablePath = weg;
        else if (this.channel) optionen.channel = this.channel;
        else throw new Error('Kein Chrome/Chromium gefunden. Setze pi_durable.browser.executablePath.');
      }
      this.kontext = await maschine.launchPersistentContext(this.userDataDir, optionen);
      this.kontext.setDefaultTimeout(this.timeoutMs);
      this.kontext.on('close', () => {
        this.kontext = null;
        this.seite = null;
        this._start = null;
      });
      this.kontext.on('page', (seite) => {
        if (!this.seite || this.seite.isClosed()) this.seite = seite;
      });
      const seiten = this.kontext.pages();
      this.seite = seiten[0] ?? (await this.kontext.newPage());
      this.seite.on('dialog', (dialog) => void dialog.dismiss().catch(() => {}));
      if (this.lokal) this.#konsoleMerken(this.seite);
      return this.seite;
    })().catch((fehler) => {
      this._start = null;
      throw fehler;
    });
    return this._start;
  }

  async seiteOderFehler() {
    const seite = await this.start();
    if (seite.isClosed()) return this.start();
    return seite;
  }

  async info() {
    const seite = await this.seiteOderFehler();
    const titel = await seite.title().catch(() => '');
    const text = await seite.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const links = await seite
      .evaluate(() => {
        const sichtbar = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        return [...document.querySelectorAll('a[href]')]
          .filter(sichtbar)
          .slice(0, 80)
          .map((a) => ({
            text: String(a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 140),
            href: a.href,
          }))
          .filter((l) => l.text);
      })
      .catch(() => []);
    const felder = await seite
      .evaluate(() => {
        const css = (s) => (window.CSS?.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));
        const sichtbar = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        return [...document.querySelectorAll('input,textarea,select,button')]
          .filter(sichtbar)
          .slice(0, 60)
          .map((el) => {
            const tag = el.tagName.toLowerCase();
            let selector = '';
            if (el.id) selector = `#${css(el.id)}`;
            else if (el.getAttribute('name')) selector = `${tag}[name="${css(el.getAttribute('name'))}"]`;
            else if (el.getAttribute('placeholder')) selector = `${tag}[placeholder="${css(el.getAttribute('placeholder'))}"]`;
            return {
              tag,
              selector,
              typ: el.getAttribute('type') || (tag === 'button' ? 'button' : undefined),
              name: el.getAttribute('name') || undefined,
              text: String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 100) || undefined,
              placeholder: el.getAttribute('placeholder') || undefined,
            };
          });
      })
      .catch(() => []);
    return {
      url: seite.url(),
      titel,
      text: KURZ(text, this.maxText),
      links,
      felder,
      // Lokal: Fehler aus der Konsole der Seite seit dem Laden (so prüft der Agent eine Seite, auch ohne ein Bild zu sehen)
      ...(this.lokal && this.konsole.length ? { konsolenfehler: this.konsole.slice(-10) } : {}),
    };
  }

  async bild() {
    const seite = await this.seiteOderFehler();
    const buf = await seite.screenshot({ type: 'jpeg', quality: 72, fullPage: false });
    const datei = join(this.screenshotDir, `browser-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(datei, buf, { mode: 0o600 });
    return { base64: buf.toString('base64'), mimeType: 'image/jpeg', pfad: datei };
  }

  async schliessen() {
    clearTimeout(this._leerlauf);
    const k = this.kontext;
    this.kontext = null;
    this.seite = null;
    this._start = null;
    if (k) await k.close().catch(() => {});
  }
}

/**
 * Ein Werkzeug statt zehn: der Agent wählt die Aktion. Das hält den Prompt klein und
 * lässt trotzdem jeden Browser-Schritt zu, den ein Mensch mit einer Maus tun kann.
 */
export function browserWerkzeuge({ cfg, browser = new Browser(cfg), lokal = false, cwdFuer = null }) {
  // Lokaler Einstieg: der Mensch sieht den Browser in der Oberfläche mit; Dateien im Ordner der Sitzung lassen sich öffnen.
  const beschreibungLokal = () =>
    tx(
      'Bedient deinen eigenen Browser mit eigenem, dauerhaftem Profil; der Mensch sieht ihn in der Oberfläche mit. ' +
        'Aktionen: oeffnen (url: http/https, localhost:PORT oder eine Datei im Ordner der Sitzung, auch als relativer Pfad), ' +
        'text (lesbarer Seiteninhalt, Links, Formularfelder und Fehler aus der Konsole), klicken (selector oder text), ' +
        'tippen (selector + eingabe, optional abschicken), taste (z. B. Enter, Tab), scrollen (richtung/pixel), js (code), ' +
        'zurueck, sehen (Bildschirmfoto für den Menschen), schliessen. ' +
        'Nimm ihn, um anzusehen und zu prüfen, was du gebaut hast, und für Seiten, die Bedienung brauchen; für reines Lesen web_holen.',
      'Drives your own browser with its own durable profile; the person watches it in the interface. ' +
        'Actions: oeffnen (open url: http/https, localhost:PORT or a file in the session folder, also as a relative path), ' +
        'text (readable page content, links, form fields and console errors), klicken (click selector or text), ' +
        'tippen (type: selector + eingabe, optionally abschicken = submit), taste (key, e.g. Enter, Tab), scrollen (scroll richtung/pixel), js (code), ' +
        'zurueck (back), sehen (screenshot for the person), schliessen (close). ' +
        'Use it to look at and check what you built, and for pages that need interaction; for plain reading use web_holen.',
    );
  const werkzeug = defineTool({
    name: 'browser',
    description: lokal ? beschreibungLokal() : tx(
      'Bedient einen echten Chromium/Chrome mit eigenem, dauerhaftem Profil (Anmeldungen bleiben erhalten). ' +
        'Aktionen: oeffnen (url), klicken (selector oder text), tippen (selector + eingabe, optional abschicken), ' +
        'taste (z. B. Enter, Tab, ctrl+l), scrollen (richtung/pixel), js (code), zurueck, sehen (Bildschirmfoto), ' +
        'text (lesbarer Seiteninhalt + Links + Formularfelder), schliessen. ' +
        'Nach dem Öffnen steht der Seiteninhalt als Text bereit; mit sehen bekommst du zusätzlich ein Bild. ' +
        'Für FYOS-Wissen zuerst hub_suchen, für reines Lesen ohne Interaktion web_holen.',
      'Drives a real Chromium/Chrome with its own durable profile (sign-ins persist). ' +
        'Actions: oeffnen (open url), klicken (click selector or text), tippen (type: selector + eingabe, optionally abschicken = submit), ' +
        'taste (key, e.g. Enter, Tab, ctrl+l), scrollen (scroll richtung/pixel), js (code), zurueck (back), sehen (screenshot), ' +
        'text (readable page content + links + form fields), schliessen (close). ' +
        'After opening, the page content is available as text; sehen adds an image. ' +
        'For FYOS knowledge use hub_suchen first, for plain reading without interaction web_holen.',
    ),
    parameters: Type.Object({
      aktion: Type.Union([
        Type.Literal('oeffnen'),
        Type.Literal('klicken'),
        Type.Literal('tippen'),
        Type.Literal('taste'),
        Type.Literal('scrollen'),
        Type.Literal('js'),
        Type.Literal('zurueck'),
        Type.Literal('sehen'),
        Type.Literal('text'),
        Type.Literal('schliessen'),
      ], { description: tx('Was der Browser tun soll', 'What the browser should do') }),
      url: Type.Optional(Type.String({ description: tx('Bei oeffnen: http/https/file/about-Adresse oder nackte Domain', 'For oeffnen: http/https/file/about address or bare domain') })),
      selector: Type.Optional(Type.String({ description: tx('CSS-Selektor, z. B. #suche, input[name="q"], button[type="submit"]', 'CSS selector, e.g. #search, input[name="q"], button[type="submit"]') })),
      text: Type.Optional(Type.String({ description: tx('Bei klicken: sichtbarer Link-/Knopftext (alternativ zu selector)', 'For klicken: visible link/button text (instead of selector)') })),
      eingabe: Type.Optional(Type.String({ description: tx('Bei tippen: Text zum Ausfüllen', 'For tippen: text to fill in') })),
      abschicken: Type.Optional(Type.Boolean({ description: tx('Bei tippen: danach Enter drücken (Vorgabe: false)', 'For tippen: press Enter afterwards (default: false)') })),
      taste: Type.Optional(Type.String({ description: tx('Bei taste: Playwright-Taste, z. B. Enter, Tab, Escape, ctrl+l', 'For taste: Playwright key, e.g. Enter, Tab, Escape, ctrl+l') })),
      richtung: Type.Optional(Type.Union([Type.Literal('oben'), Type.Literal('unten'), Type.Literal('links'), Type.Literal('rechts')])),
      pixel: Type.Optional(Type.Number({ description: tx('Bei scrollen: Pixel (Vorgabe 600)', 'For scrollen: pixels (default 600)') })),
      code: Type.Optional(Type.String({ description: tx('Bei js: JavaScript-Ausdruck oder async-Funktionskörper; Rückgabe wird JSON', 'For js: JavaScript expression or async function body; the result becomes JSON') })),
      index: Type.Optional(Type.Number({ minimum: 0, description: tx('Bei mehreren Treffern: der wievielte (0-basiert)', 'With several matches: which one (0-based)') })),
      bild: Type.Optional(Type.Boolean({ description: tx('Nach der Aktion ein Bildschirmfoto als Bild mitliefern', 'Include a screenshot as an image after the action') })),
    }),
    replay: 'unsafe',
    execute: async (p, api, context) => {
      const aktion = p.aktion;
      const signal = context.signal;
      const seite = await browser.seiteOderFehler();
      const index = Math.max(0, Number(p.index) || 0);
      let text = '';
      // Lokal sieht der Mensch das Bild in der Oberfläche; das Modell bekommt es nur, wenn es eingeschaltet ist (bildAnsModell).
      const ohneBild = lokal && !browser.bildAnsModell;

      switch (aktion) {
        case 'oeffnen': {
          const url = lokal
            ? zielLokal(p.url, { ordner: await Promise.resolve(cwdFuer?.(api?.conversationId)).catch(() => null), wurzeln: cfg.pi_durable.ordnerErlaubt ?? [] })
            : zielUrl(p.url);
          await seite.goto(url, { waitUntil: 'domcontentloaded', timeout: browser.timeoutMs });
          await seite.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
          const i = await browser.info();
          text = JSON.stringify({ aktion, ...i }, null, 2);
          break;
        }
        case 'klicken': {
          let ziel;
          if (p.selector) ziel = seite.locator(p.selector).nth(index);
          else if (p.text) ziel = seite.getByText(p.text, { exact: false }).nth(index);
          else throw new Error('klicken braucht selector oder text');
          await ziel.click({ timeout: browser.timeoutMs });
          await seite.waitForTimeout(400);
          const i = await browser.info();
          text = JSON.stringify({ aktion, geklickt: p.selector || p.text, ...i }, null, 2);
          break;
        }
        case 'tippen': {
          if (p.eingabe === undefined) throw new Error('tippen braucht eingabe');
          if (p.selector) await seite.locator(p.selector).nth(index).fill(String(p.eingabe), { timeout: browser.timeoutMs });
          else await seite.keyboard.type(String(p.eingabe));
          if (p.abschicken) await seite.keyboard.press('Enter');
          await seite.waitForTimeout(300);
          text = `Getippt${p.selector ? ` in ${p.selector}` : ' in das aktive Feld'}${p.abschicken ? ' und Enter gedrückt' : ''}.`;
          break;
        }
        case 'taste': {
          if (!p.taste) throw new Error('taste fehlt');
          await seite.keyboard.press(String(p.taste));
          await seite.waitForTimeout(300);
          text = `${p.taste} gedrückt.`;
          break;
        }
        case 'scrollen': {
          const pixel = Math.max(1, Math.min(10000, Number(p.pixel) || 600));
          const richtung = p.richtung || 'unten';
          const dx = richtung === 'links' ? -pixel : richtung === 'rechts' ? pixel : 0;
          const dy = richtung === 'oben' ? -pixel : richtung === 'unten' ? pixel : 0;
          await seite.mouse.wheel(dx, dy);
          await seite.waitForTimeout(250);
          text = `Gescrollt (${richtung}, ${pixel} px).`;
          break;
        }
        case 'js': {
          if (!p.code) throw new Error('code fehlt');
          const quelle = /\breturn\b/.test(p.code)
            ? `(async () => { ${p.code} })()`
            : `(async () => (${p.code}))()`;
          const wert = await seite.evaluate(quelle);
          text = KURZ(textAusErgebnis(wert), browser.maxText);
          break;
        }
        case 'zurueck': {
          await seite.goBack({ waitUntil: 'domcontentloaded', timeout: browser.timeoutMs }).catch(() => null);
          const i = await browser.info();
          text = JSON.stringify({ aktion, ...i }, null, 2);
          break;
        }
        case 'sehen': {
          const b = await browser.bild();
          if (ohneBild) {
            const stand = { url: seite.url(), titel: await seite.title().catch(() => ''), ...(browser.konsole.length ? { konsolenfehler: browser.konsole.slice(-10) } : {}) };
            return {
              output: [
                {
                  type: 'text',
                  text: tx(
                    `Bildschirmfoto: ${b.pfad}\nDer Mensch sieht die Seite in der Oberfläche. Du bekommst hier kein Bild: prüfe die Seite mit text (Inhalt, Felder, Fehler der Konsole) oder js.\n${JSON.stringify(stand, null, 2)}`,
                    `Screenshot: ${b.pfad}\nThe person sees the page in the interface. You get no image here: check the page with text (content, fields, console errors) or js.\n${JSON.stringify(stand, null, 2)}`,
                  ),
                },
              ],
              details: { aktion, pfad: b.pfad, url: seite.url() },
            };
          }
          return {
            output: [
              { type: 'text', text: `Bildschirmfoto: ${b.pfad}\n${JSON.stringify({ url: seite.url(), titel: await seite.title().catch(() => '') }, null, 2)}` },
              { type: 'image', data: b.base64, mimeType: b.mimeType },
            ],
            details: { aktion, pfad: b.pfad, url: seite.url() },
          };
        }
        case 'text': {
          const i = await browser.info();
          text = JSON.stringify({ aktion, ...i }, null, 2);
          break;
        }
        case 'schliessen': {
          await browser.schliessen();
          return { output: [{ type: 'text', text: 'Browser geschlossen. Das Profil bleibt erhalten.' }], details: { aktion } };
        }
        default:
          throw new Error(`Unbekannte Browser-Aktion: ${aktion}`);
      }

      if (signal?.aborted) throw new Error('Abgebrochen');
      const ausgabe = [{ type: 'text', text }];
      let details = { aktion, url: seite.url() };
      if (p.bild) {
        const b = await browser.bild();
        if (!ohneBild) ausgabe.push({ type: 'image', data: b.base64, mimeType: b.mimeType });
        details = { ...details, pfad: b.pfad };
      }
      return { output: ausgabe, details };
    },
  });

  return [werkzeug];
}
