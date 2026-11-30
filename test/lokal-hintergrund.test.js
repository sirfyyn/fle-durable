/**
 * Hintergrundjobs und Unteragenten im lokalen Einstieg (Paket A3): die lokale Fassung der Werkzeuge aus jobs.js und
 * unteragent.js, die Zustellung der Fertigmeldung an das startende Gespräch (ingress.js) und die Wache für Zerstörendes.
 *
 * Alles ohne Modell: der echte Runner mit Faux-Modell, die Warteschlange und die Quelle `jobs` wie in src/durable.js.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as CTX } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { Browser } from '../src/browser.js';
import { konfigurationLaden } from '../src/config.js';
import { AgentMeta, LaufListe } from '../src/documents.js';
import { DURABLE_DEFAULT_SOURCES, durableKonfiguration } from '../src/durable.js';
import { Hub } from '../src/hub.js';
import { Ingress } from '../src/ingress.js';
import { Jobmeldungen, jobEreignis, jobWerkzeuge, jobsOrdner } from '../src/jobs.js';
import { ownerName } from '../src/ports/contracts.js';
import { loadPort } from '../src/ports/load.js';
import { builtinSources } from '../src/ports/sources.js';
import { baueRegistry } from '../src/registry.js';
import { Runner } from '../src/runner.js';
import { unteragentWerkzeuge } from '../src/unteragent.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lokal-hintergrund-')));
const projekt = join(tmp, 'projekt');
mkdirSync(projekt, { recursive: true });
after(() => rmSync(tmp, { recursive: true, force: true }));
// Die Werkzeuge warten mit unref-Timern; ohne diesen Griff leert ältere Node-Fassungen die Ereignisschleife mitten im Test.
const wach = setInterval(() => {}, 1000);
after(() => clearInterval(wach));

const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bis(fn, was, ms = 20000) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    const w = await fn();
    if (w) return w;
    await warte(25);
  }
  assert.fail(`nicht erreicht: ${was}`);
}

const textVon = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n'));
const modelle = (entries) => entries.flatMap((e) => e.model ?? []);
const ohneSperre = { an: () => false, grund: () => null };

function lokalKonfig(name, extra = {}) {
  mkdirSync(join(tmp, name), { recursive: true });
  return durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp },
    {
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      jobs: { pruefen_s: 0.5 },
      pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } },
      ...extra,
    },
  );
}

/** Der Runner wie in src/durable.js: Warteschlange ohne Hub, Quellen aus der Vorgabe (mit `jobs`). */
async function mitRunner(name, geber, fn) {
  const cfg = lokalKonfig(name);
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  const anfragen = [];
  faux.setResponses(
    Array.from({ length: 60 }, () => (context) => {
      anfragen.push(context);
      return geber(context);
    }),
  );
  const runner = new Runner(cfg, { models });
  await runner.start();
  const ingress = new Ingress({ cfg, runner, hub: null, spielmodus: runner.spielmodusEinlass, tor: null, ruhe: runner.ruhe });
  const quellen = await loadPort('sources', {
    cfg,
    ctx: { cfg, hub: null, harness: runner.harness, enqueue: (e) => ingress.einreihen(e), runner, owner: ownerName(cfg) },
    known: builtinSources,
    defaults: DURABLE_DEFAULT_SOURCES,
  });
  await ingress.start();
  for (const q of quellen) q.variant.start();
  try {
    await fn({ runner, cfg, ingress, anfragen, quellen });
  } finally {
    await Promise.allSettled(quellen.map((q) => q.variant.stop()));
    await ingress.stop().catch(() => {});
    await runner.close().catch(() => {});
  }
}

test('jobsOrdner: lokal neben der Speicherdatei, Umgebung und Konfiguration gehen vor; der volle Runner bleibt', () => {
  const cfg = lokalKonfig('ordner');
  assert.equal(jobsOrdner(cfg, {}), join(tmp, 'ordner', 'jobs'));
  assert.equal(jobsOrdner(cfg, { FYOS_HINTERGRUND_DIR: '/anderswo' }), '/anderswo');
  assert.equal(jobsOrdner({ ...cfg, jobs: { ordner: '/aus-der-datei' } }, {}), '/aus-der-datei');
  // ohne absoluten Speicherpfad wie bisher unter dem Home
  const relativ = { ...cfg, pi_durable: { ...cfg.pi_durable, storage: 'fyos.sqlite' }, jobs: {} };
  assert.equal(jobsOrdner(relativ, {}, 'darwin', () => '/heim'), '/heim/.fyos/runner/jobs');
  const voll = konfigurationLaden({ pi_durable: { storage: join(tmp, 'voll.sqlite') } }, {});
  assert.equal(jobsOrdner(voll, {}, 'linux'), '/var/lib/fyos-agent/jobs');
  // Die Quelle `jobs` gehört zur Vorgabe des lokalen Einstiegs und liest denselben Ordner.
  assert.ok(DURABLE_DEFAULT_SOURCES.includes('jobs'));
  const quelle = new Jobmeldungen({ cfg, einreihen: async () => true, env: {} });
  assert.equal(quelle.ordner, join(tmp, 'ordner', 'jobs'));
  assert.equal(quelle.pruefenS, 0.5);
});

test('Werkzeugliste lokal: Hintergrundjobs immer, Unteragent mit Harness; die Beschreibungen nennen nur, was es lokal gibt', () => {
  const cfg = lokalKonfig('liste');
  // ob auf diesem Rechner ein Browser installiert ist, entscheidet den Test nicht: hier gibt es keinen (test/browser-lokal.test.js)
  const browser = new Browser(cfg, { quelle: () => null });
  const ohne = baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), browser }).extension.tools.map((t) => t.name);
  for (const n of ['hintergrund_starten', 'hintergrund_liste', 'hintergrund_ausgabe', 'hintergrund_stoppen']) assert.ok(ohne.includes(n), `${n} fehlt`);
  assert.ok(!ohne.includes('unteragent'), 'ohne Harness kein Unteragent');
  const mit = baueRegistry(cfg, { hub: new Hub({ url: cfg.hub }), harness: () => null, browser }).extension.tools;
  assert.equal(mit.filter((t) => t.name === 'unteragent').length, 1);
  assert.ok(!mit.some((t) => /^(aufgabe_starten|aufgaben_liste|knoten|browser|desktop)/.test(t.name)), 'weiter keine Läufe, Knoten, Browser, Desktop');

  const starten = mit.find((t) => t.name === 'hintergrund_starten').description;
  assert.match(starten, /Ordner der Sitzung/);
  assert.match(starten, /Nachricht mit Exit-Code/);
  assert.ok(!/Spielmodus|ohne GPU|Cluster/.test(starten), starten);
  const unter = mit.find((t) => t.name === 'unteragent').description;
  assert.match(unter, /denselben Werkzeugen/);
  assert.ok(!/Desktop|Browser|aufgabe_starten/.test(unter), unter);

  // Ohne Ereignisse (FYOS_RUNNER_PROAKTIV=0) verspricht die Beschreibung keine Nachricht.
  const still = jobWerkzeuge({ cfg, lokal: true, meldet: false, env: {}, spielmodus: ohneSperre })[0].description;
  assert.match(still, /meldet sich nicht von selbst/);
  assert.ok(!/Nachricht mit Exit-Code/.test(still));
  // Der volle Runner behält seine Texte.
  const voll = jobWerkzeuge({ cfg, env: {}, spielmodus: ohneSperre })[0].description;
  assert.match(voll, /Im Spielmodus startet nichts/);
  assert.match(unteragentWerkzeuge({ cfg, harness: () => null })[0].description, /Desktop und Browser gibt es nur einmal/);
});

test('Ein Job ohne verzeichnis läuft im Ordner der Sitzung, merkt sich das Gespräch, erbt die GPU, aber kein Geheimnis', async () => {
  const cfg = lokalKonfig('direkt');
  const env = { PATH: process.env.PATH, MEIN_TOKEN: 'geheim', CUDA_VISIBLE_DEVICES: '0' };
  const [starten, , ausgabe] = jobWerkzeuge({ cfg, lokal: true, env, spielmodus: ohneSperre, cwdFuer: async (id) => (id === 7 ? projekt : null) });
  const api = { conversationId: 7, memo: async (_k, v) => v };
  const r = await starten.execute({ befehl: 'pwd; echo "gpu=$CUDA_VISIBLE_DEVICES token=${MEIN_TOKEN:-leer}"', name: 'wo bin ich' }, api, {});
  const id = r.details.id;
  assert.equal(r.details.verzeichnis, projekt);
  assert.match(r.output[0].text, /Das Ende kommt als Nachricht in dieses Gespräch\./);
  const a = await ausgabe.execute({ id, warten_sekunden: 10 }, api, {});
  const text = a.output[0].text;
  assert.ok(text.includes(projekt), text);
  assert.ok(text.includes('gpu=0 token=leer'), text);
  assert.equal(a.details.exit, 0);

  const ablage = join(tmp, 'direkt', 'jobs');
  assert.equal(JSON.parse(readFileSync(join(ablage, id, 'status.json'), 'utf8')).gespraech, 7);
  const meldung = JSON.parse(readFileSync(join(ablage, 'fertig', `${id}.json`), 'utf8'));
  assert.equal(meldung.gespraech, 7);
  const e = jobEreignis(meldung, 'x');
  assert.equal(e.gespraech, 7);
  assert.equal(e.quelle, 'job');
  // Ein ausdrückliches Verzeichnis gewinnt; ohne Gespräch gilt der Standard-Arbeitsbereich.
  const r2 = await starten.execute({ befehl: 'pwd', verzeichnis: tmp }, api, {});
  assert.equal(r2.details.verzeichnis, tmp);
  const r3 = await starten.execute({ befehl: 'pwd' }, { conversationId: 8, memo: async (_k, v) => v }, {});
  assert.equal(r3.details.verzeichnis, tmp);
  await ausgabe.execute({ id: r2.details.id, warten_sekunden: 10 }, api, {});
  await ausgabe.execute({ id: r3.details.id, warten_sekunden: 10 }, api, {});
  // Eine Meldung ohne Gespräch (älterer Job) trägt das Feld nicht.
  assert.equal('gespraech' in jobEreignis({ id: 'jalt1', name: 'alt', exit: 0, grund: '' }, 'x'), false);
});

test('Der ganze Weg: der Agent startet einen Job, arbeitet weiter, und das Ende weckt genau sein Gespräch', async () => {
  const geber = (context) => {
    const m = context.messages.at(-1);
    const t = textVon(m);
    if (m.role === 'toolResult') return fauxAssistantMessage('Der Job läuft, ich arbeite weiter.');
    if (/STARTE/.test(t)) return fauxAssistantMessage([fauxToolCall('hintergrund_starten', { befehl: 'echo Bau-Ergebnis-4711', name: 'bau' })], { stopReason: 'toolUse' });
    if (/Hintergrundjob „bau“/.test(t)) return fauxAssistantMessage('Der Bau ist durch: Bau-Ergebnis-4711.');
    return fauxAssistantMessage('ok');
  };
  await mitRunner('weg', geber, async ({ runner, anfragen }) => {
    const a = await runner.neuesGespraech({ titel: 'baut', ordner: projekt });
    const b = await runner.neuesGespraech({ titel: 'anderes', ordner: projekt });
    await runner.sende(a.id, 'STARTE den Bau im Hintergrund', { klasse: 'max' });
    const modellVorher = (await runner.gespraech(a.id)).agent.model;

    // Die Fertigmeldung kommt als Eingang in Gespräch a und löst dort einen Zug aus.
    const eintraege = await bis(async () => {
      const e = (await runner.ansicht(a.id, { voll: true })).entries;
      return modelle(e).some((m) => m.role === 'assistant' && textVon(m).includes('Der Bau ist durch')) ? e : null;
    }, 'Antwort auf die Fertigmeldung');
    const eingang = eintraege.find((e) => e.kind === 'fyos.eingang');
    assert.ok(eingang, `kein Eingang im Gespräch: ${eintraege.map((e) => e.kind)}`);
    assert.equal(eingang.data.quelle, 'job');
    assert.match(eingang.data.text, /Hintergrundjob „bau“ \(j[0-9a-z]+\) fertig\./);
    assert.match(eingang.data.text, /Exit 0/);
    assert.match(eingang.data.text, /Bau-Ergebnis-4711/);
    // Reihenfolge im Gespräch: Auftrag, Werkzeug, Zwischenantwort, dann erst die Fertigmeldung und ihre Antwort.
    const texte = modelle(eintraege).filter((m) => m.role === 'assistant').map(textVon).filter(Boolean);
    assert.deepEqual(texte, ['Der Job läuft, ich arbeite weiter.', 'Der Bau ist durch: Bau-Ergebnis-4711.']);
    // Das Gespräch behält sein Modell (kein Bahnwechsel durch das Ereignis), und der Job lief im Ordner der Sitzung.
    assert.deepEqual((await runner.gespraech(a.id)).agent.model, modellVorher);
    const start = modelle(eintraege).find((m) => m.role === 'toolResult');
    assert.equal(start.details.verzeichnis, projekt);

    // Weder das andere Gespräch noch das Hauptgespräch haben etwas bekommen.
    for (const id of [b.id, runner.root.id]) {
      const e = (await runner.ansicht(id, { voll: true })).entries;
      assert.ok(!e.some((x) => x.kind === 'fyos.eingang'), `Eingang im falschen Gespräch ${id}`);
    }
    // Das Modell sah die Fertigmeldung als Daten mit Kopf, genau einmal.
    const mitMeldung = anfragen.filter((c) => /Hintergrundjob „bau“/.test(textVon(c.messages.at(-1))));
    assert.equal(mitMeldung.length, 1);
    assert.match(textVon(mitMeldung[0].messages.at(-1)), /^Eingang von job/);
    // Die Meldung ist abgeholt, nichts wartet mehr.
    const fertig = join(tmp, 'weg', 'jobs', 'fertig');
    await bis(() => existsSync(join(fertig, 'abgeholt')), 'Meldung abgeholt');

    // Für die Oberfläche: Liste und Ausgabe, mit dem Gespräch des Jobs.
    const jobs = runner.jobs();
    assert.equal(jobs.length, 1);
    assert.deepEqual(
      { name: jobs[0].name, laeuft: jobs[0].laeuft, exit: jobs[0].exit, grund: jobs[0].grund, gespraech: jobs[0].gespraech },
      { name: 'bau', laeuft: false, exit: 0, grund: '', gespraech: a.id },
    );
    const aus = runner.jobAusgabe(jobs[0].id);
    assert.equal(aus.befehl, 'echo Bau-Ergebnis-4711');
    assert.equal(aus.text, 'Bau-Ergebnis-4711');
    assert.equal(aus.gekuerzt, false);
    assert.equal(runner.jobAusgabe('jgibtsnicht'), null);
    assert.equal(runner.jobAusgabe('../../etc/passwd'), null, 'nur Kennungen, keine Pfade');
  });
});

test('Ein Ereignis für ein Gespräch, das es nicht mehr gibt, geht ans Hauptgespräch', async () => {
  const geber = () => fauxAssistantMessage('gesehen');
  await mitRunner('verwaist', geber, async ({ runner, ingress }) => {
    await ingress.einreihen({ id: 'job:jweg01', text: 'Hintergrundjob „weg“ (jweg01) fertig.', quelle: 'job', gespraech: 987654 });
    await bis(async () => (await runner.ansicht(runner.root.id, { voll: true })).entries.some((e) => e.kind === 'fyos.eingang' && e.data.stromId === 'job:jweg01'), 'Eingang im Hauptgespräch');
    await bis(async () => modelle((await runner.ansicht(runner.root.id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'gesehen'), 'Antwort im Hauptgespräch');
  });
});

test('Der volle Runner stellt weiter alles dem Hauptgespräch zu, auch wenn ein Ereignis ein Gespräch nennt', async () => {
  mkdirSync(join(tmp, 'voll'), { recursive: true });
  const cfg = konfigurationLaden(
    {
      hub: 'http://hub.test',
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      pi_durable: {
        storage: join(tmp, 'voll', 'fyos.sqlite'),
        security: { token: TOKEN },
        proactive: { enabled: true },
        egress: { enabled: false },
        browser: { enabled: false },
        desktop: { enabled: false },
      },
    },
    {},
  );
  assert.equal(cfg.pi_durable.lokal, false);
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: 'hausmodell' }, { id: 'hausmodell-max' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage('gesehen')));
  const hub = { konfiguriert: true, aufrufen: async () => ({ ok: true, result: {} }), melden: async () => ({ ok: true }), bereicheMelden: async () => ({ ok: true }), gesundheit: async () => ({ ok: true }), suchen: async () => [], schema: async () => ({}) };
  const runner = new Runner(cfg, { models, hub });
  await runner.start();
  const ingress = new Ingress({ cfg, runner, hub: null, spielmodus: ohneSperre, tor: null, ruhe: null });
  await ingress.start();
  try {
    const a = await runner.neuesGespraech({ titel: 'mensch' });
    await ingress.einreihen({ id: 'job:jvoll1', text: 'Hintergrundjob „voll“ (jvoll1) fertig.', quelle: 'job', gespraech: a.id });
    await bis(async () => (await runner.ansicht(runner.root.id, { voll: true })).entries.some((e) => e.kind === 'fyos.eingang' && e.data.stromId === 'job:jvoll1'), 'Eingang im Hauptgespräch');
    assert.ok(!(await runner.ansicht(a.id, { voll: true })).entries.some((e) => e.kind === 'fyos.eingang'), 'das genannte Gespräch bleibt unberührt');
    await bis(async () => modelle((await runner.ansicht(runner.root.id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'gesehen'), 'Antwort im Hauptgespräch');
  } finally {
    await ingress.stop().catch(() => {});
    await runner.close().catch(() => {});
  }
});

test('Wache: Zerstörendes im Hintergrund hält lokal an und fragt den Menschen wie in bash; ein Unteragent fragt nicht', async () => {
  // Beide Befehle treffen eine Regel der Wachen und wären auch ausgeführt harmlos: die Variable ist nicht gesetzt (rm ohne Ziel),
  // und der Ordner des Tests ist kein Git-Arbeitsbaum.
  const BEFEHLE = { rechner: 'rm -rf $FYOS_TEST_NICHT_GESETZT', regel: 'git branch -D gibt-es-nicht' };
  let schritt = 0;
  const geber = (context) => {
    const m = context.messages.at(-1);
    if (m.role === 'toolResult') return fauxAssistantMessage(`Ergebnis: ${textVon(m).slice(0, 400)}`);
    schritt += 1;
    return fauxAssistantMessage([fauxToolCall('hintergrund_starten', { befehl: /REGEL/.test(textVon(m)) ? BEFEHLE.regel : BEFEHLE.rechner })], { stopReason: 'toolUse' });
  };
  await mitRunner('wache', geber, async ({ runner }) => {
    const ablage = join(tmp, 'wache', 'jobs');
    const jobs = () => (existsSync(ablage) ? readdirSync(ablage).filter((n) => /^j[0-9a-z]{4,20}$/.test(n)) : []);
    const offene = async () => (await runner.freigaben()).filter((f) => f.status === 'offen');
    const antwort = async (id, n) => {
      const x = (await runner.ansicht(id, { voll: true })).entries;
      return modelle(x).filter((m) => m.role === 'assistant' && textVon(m).startsWith('Ergebnis:')).length >= n ? x : null;
    };

    // 1) Was den Rechner träfe (waechter.js): der Aufruf wartet, die Freigabe liegt offen; abgelehnt läuft nichts.
    const a = await runner.neuesGespraech({ titel: 'wache', ordner: projekt });
    await runner.sende(a.id, 'Räum bitte auf');
    const [f1] = await bis(async () => ((await offene()).length ? offene() : null), 'Rückfrage der Wache');
    assert.deepEqual([f1.wartet, f1.regel, f1.sitzungMoeglich ?? false, f1.befehl, String(f1.conversationId)], [true, 'wache:rechner', false, BEFEHLE.rechner, String(a.id)]);
    assert.equal(await antwort(a.id, 1), null, 'der Zug wartet, es gibt noch kein Ergebnis');
    assert.deepEqual(jobs(), [], 'vor der Entscheidung startet nichts');
    await runner.entscheideFreigabe(f1.id, { entscheidung: 'abgelehnt', notiz: 'lieber nicht' });
    const e1 = await bis(() => antwort(a.id, 1), 'Antwort nach der Ablehnung');
    const ergebnis = modelle(e1).find((m) => m.role === 'toolResult');
    assert.match(textVon(ergebnis), /BEFEHLSWÄCHTER/);
    assert.match(textVon(ergebnis), /vom Menschen abgelehnt\. Begründung: lieber nicht/);
    assert.equal(ergebnis.isError, true, 'die Ablehnung ist ein Fehler des Werkzeugs, kein gestarteter Job');
    assert.deepEqual(jobs(), []);
    assert.equal(e1.filter((e) => e.kind === 'fyos.mensch').length, 1, 'niemand wurde geweckt: der Zug lief einfach weiter');

    // 2) Eine Regel der zweiten Wache (Branch löschen) gilt lokal auch für den Hintergrund; erlaubt startet der Job.
    await runner.sende(a.id, 'REGEL bitte');
    const [f2] = await bis(async () => ((await offene()).length ? offene() : null), 'Rückfrage zur Regel');
    assert.deepEqual([f2.wartet, f2.regel, f2.sitzungMoeglich], [true, 'regel:branch-loeschen', true]);
    await runner.entscheideFreigabe(f2.id, { entscheidung: 'erteilt' });
    const e2 = await bis(() => antwort(a.id, 2), 'Antwort nach der Zustimmung');
    assert.match(textVon(modelle(e2).filter((m) => m.role === 'toolResult').at(-1)), /Gestartet als j/);
    assert.equal(jobs().length, 1);
    assert.equal(schritt, 2);

    // 3) Im Kindgespräch eines Unteragenten: keine Rückfrage, der Hinweis schickt ihn zum Auftraggeber.
    const kind = await runner.neuesGespraech({ titel: 'kind', ordner: projekt });
    await runner.harness.commit(async (tx) => {
      const meta = await tx.doc(AgentMeta, kind.id);
      meta.aufrufer = 'persona-kind:lauf';
    }, CTX);
    await runner.sende(kind.id, 'Räum bitte auf');
    const k = await bis(() => antwort(kind.id, 1), 'Antwort des Kindes');
    const kindText = textVon(modelle(k).find((m) => m.role === 'toolResult'));
    assert.match(kindText, /BEFEHLSWÄCHTER/);
    assert.match(kindText, /Als Unteragent führst du nichts Zerstörendes aus/);
    assert.deepEqual(await offene(), [], 'für den Unteragenten liegt keine Freigabe offen');
  });
});

test('Unteragent lokal: das Kind bekommt Modell und Ordner des Auftraggebers und die lokalen Werkzeuge; sein Job meldet sich beim Auftraggeber', async () => {
  const geber = (context) => {
    const m = context.messages.at(-1);
    const t = textVon(m);
    const erste = textVon(context.messages.find((x) => x.role === 'user'));
    if (/Du bist ein Unteragent/.test(erste)) return fauxAssistantMessage('Befund: drei Dateien, keine Auffälligkeit.');
    if (m.role === 'toolResult') return fauxAssistantMessage(`Der Unteragent meldet: ${t.slice(0, 200)}`);
    if (/FRAG/.test(t)) return fauxAssistantMessage([fauxToolCall('unteragent', { aufgabe: 'Zähle die Dateien im Ordner und nenne Auffälligkeiten.' })], { stopReason: 'toolUse' });
    if (/Hintergrundjob/.test(t)) return fauxAssistantMessage('Job des Unteragenten gesehen.');
    return fauxAssistantMessage('ok');
  };
  await mitRunner('unter', geber, async ({ runner, ingress, anfragen }) => {
    const a = await runner.neuesGespraech({ titel: 'fragt', ordner: projekt });
    await runner.sende(a.id, 'FRAG einen Unteragenten', { klasse: 'max' });
    const eltern = (await runner.gespraech(a.id)).agent;
    await bis(async () => modelle((await runner.ansicht(a.id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m).startsWith('Der Unteragent meldet')), 'Antwort mit dem Befund');

    const [lauf] = Object.values((await runner.harness.snapshot(LaufListe, CTX)).eintraege);
    assert.equal(lauf.quelle, 'unteragent');
    assert.equal(lauf.status, 'abgeschlossen');
    assert.equal(lauf.antwort, 'Befund: drei Dateien, keine Auffälligkeit.');
    assert.equal(String(lauf.eltern), String(a.id), 'der Eintrag nennt den Auftraggeber');
    assert.match(lauf.auftrag, /Zerstörendes führst du nicht aus/);

    const kind = await runner.gespraech(lauf.kindId);
    // Der Auftraggeber läuft auf der Vorfahrt-Bahn; ohne die lokale Regel bekäme das Kind das Standardmodell.
    assert.equal(eltern.model.modelId, runner.cfg.pi_durable.model.max);
    assert.notEqual(runner.cfg.pi_durable.model.max, runner.cfg.pi_durable.model.default);
    assert.deepEqual(kind.agent.model, eltern.model, 'das Kind fragt dasselbe Modell wie der Auftraggeber');
    assert.equal(kind.agent.cwd, projekt);
    for (const n of ['read', 'bash', 'grep', 'todo', 'hintergrund_starten', 'skill_lesen']) assert.ok(kind.agent.tools.includes(n), `dem Kind fehlt ${n}: ${kind.agent.tools}`);
    // Das Kind steht nicht in der Seitenleiste.
    assert.ok(!(await runner.gespraeche()).some((g) => String(g.id) === String(lauf.kindId)));
    // Der Auftraggeber sah das Ergebnis im Werkzeugergebnis.
    const ergebnis = modelle((await runner.ansicht(a.id, { voll: true })).entries).find((m) => m.role === 'toolResult');
    assert.match(textVon(ergebnis), /^Unteragent \(lesen, \d+ s\):\nBefund: drei Dateien/);

    // Ein Job, den das Kind gestartet hat, meldet sich beim Auftraggeber, nicht im fertigen Kindgespräch.
    const vorher = anfragen.length;
    await ingress.einreihen({ id: 'job:jkind1', text: 'Hintergrundjob „vom kind“ (jkind1) fertig.', quelle: 'job', gespraech: lauf.kindId });
    await bis(async () => (await runner.ansicht(a.id, { voll: true })).entries.some((e) => e.kind === 'fyos.eingang' && e.data.stromId === 'job:jkind1'), 'Eingang beim Auftraggeber');
    await bis(() => anfragen.length > vorher, 'der Auftraggeber bekam einen Zug');
    assert.ok(!(await runner.ansicht(lauf.kindId, { voll: true })).entries.some((e) => e.kind === 'fyos.eingang'), 'das Kindgespräch bleibt, wie es war');

    // Ein Unteragent startet keinen weiteren.
    const [wz] = unteragentWerkzeuge({ cfg: runner.cfg, harness: () => runner.harness, Lauf: runner.Lauf, laufAnlegen: runner.laufAnlegen, lokal: true, schrittMs: 10 });
    const verschachtelt = await wz.execute({ aufgabe: 'Noch eine Ebene tiefer bitte' }, { conversationId: lauf.kindId, memo: async (_k, v) => v, commit: (fn) => runner.root.commit(fn, CTX) }, {});
    assert.match(verschachtelt.output[0].text, /startet keine weiteren Unteragenten/);
  });
});
