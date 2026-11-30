/**
 * Bremse gegen Werkzeug-Schleifen im lokalen Einstieg (src/schleifenwache.js).
 *
 * Zuerst die Erkennung für sich, dann der echte Runner mit einem gestellten Modell, das nicht aufhört, denselben Aufruf zu
 * machen: der Aufruf wird abgewiesen, der Zug angehalten, der Mensch unterrichtet, und was hinter dem Zug eingereiht war,
 * kommt an. Der volle Runner kennt die Wache nicht.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as CTX } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { DURABLE_DEFAULT_SOURCES, durableKonfiguration } from '../src/durable.js';
import { Ingress } from '../src/ingress.js';
import { LIVE } from '../src/lauf/index.js';
import { ownerName } from '../src/ports/contracts.js';
import { loadPort } from '../src/ports/load.js';
import { builtinSources } from '../src/ports/sources.js';
import { Runner } from '../src/runner.js';
import { SCHLEIFE_VORGABEN, STRENG, Schleifenwache, istAnstoss, schleifeEinstellung, schleifeIn, signatur, wiederholungen } from '../src/schleifenwache.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'schleifenwache-')));
const projekt = join(tmp, 'projekt');
mkdirSync(projekt, { recursive: true });
after(() => rmSync(tmp, { recursive: true, force: true }));
const wach = setInterval(() => {}, 1000);
after(() => clearInterval(wach));

const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bis(fn, was, ms = 20000) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    const w = await fn();
    if (w) return w;
    await warte(20);
  }
  assert.fail(`nicht erreicht: ${was}`);
}

const textVon = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n'));
const modelle = (entries) => entries.flatMap((e) => e.model ?? []);
const aufruf = (name, args = {}) => ({ name, arguments: args });

// --- Erkennung ----------------------------------------------------------------------------------------------------------

test('Signatur: Name und Argumente, die Reihenfolge der Schlüssel zählt nicht, der Inhalt schon', () => {
  assert.equal(signatur(aufruf('write', { path: 'a', content: 'x' })), signatur(aufruf('write', { content: 'x', path: 'a' })));
  assert.notEqual(signatur(aufruf('write', { path: 'a', content: 'x' })), signatur(aufruf('write', { path: 'a', content: 'y' })));
  assert.notEqual(signatur(aufruf('read', { path: 'a' })), signatur(aufruf('ls', { path: 'a' })));
  assert.equal(signatur(aufruf('ls')), signatur(aufruf('ls', {})));
  // ein großer Inhalt bleibt nicht im Speicher
  assert.ok(signatur(aufruf('write', { path: 'a', content: 'x'.repeat(100_000) })).length < 40);
});

test('wiederholungen und schleifeIn: Folgen der Länge 1 bis 3, zwei Grenzen', () => {
  const A = signatur(aufruf('ls', { path: '.' }));
  const B = signatur(aufruf('read', { path: 'x' }));
  const C = signatur(aufruf('grep', { pattern: 'y' }));
  const P = signatur(aufruf('bash', { command: 'sleep 5' }));
  assert.equal(wiederholungen([A], 1), 1);
  assert.equal(wiederholungen([A, A, A, A], 1), 4);
  assert.equal(wiederholungen([B, A, A], 1), 2);
  assert.equal(wiederholungen([A, B, A, B, A, B, A, B], 2), 4);
  assert.equal(wiederholungen([A, B, A, B, A, B, A], 2), 3, 'die vierte Runde ist erst mit ihrem zweiten Aufruf voll');
  assert.equal(wiederholungen([A, B, C, A, B, C], 3), 2);
  assert.equal(wiederholungen([A, B, C, A, C, B], 3), 1);

  const g = { gleich: 3, abfrage: 20 };
  assert.deepEqual(schleifeIn([A, B, C], g), { wiederholt: false, schleife: null });
  assert.deepEqual(schleifeIn([A, A, A], g), { wiederholt: true, schleife: null }, 'dreimal ist erlaubt');
  assert.deepEqual(schleifeIn([A, A, A, A], g).schleife, { periode: 1, anzahl: 4, grenze: 3, namen: ['ls'] });
  assert.deepEqual(schleifeIn([A, B, A, B, A, B, A, B], g).schleife, { periode: 2, anzahl: 4, grenze: 3, namen: ['ls', 'read'] });
  assert.equal(schleifeIn([A, B, C, A, B, C, A, B, C, A, B, C], g).schleife.periode, 3);
  // bash und alles Unbekannte dürfen öfter: warten ist dort ein Grund
  assert.equal(schleifeIn(Array(20).fill(P), g).schleife, null);
  assert.deepEqual(schleifeIn(Array(21).fill(P), g).schleife, { periode: 1, anzahl: 21, grenze: 20, namen: ['bash'] });
  // eine Folge mit einem solchen Aufruf darin gilt als Abfrage (ls, warten, ls, warten …)
  assert.equal(schleifeIn([A, P, A, P, A, P, A, P], g).schleife, null);
  assert.ok(STRENG.has('hintergrund_starten') && STRENG.has('write') && !STRENG.has('bash') && !STRENG.has('hintergrund_ausgabe'));
});

test('Einstellung: Vorgaben, einzelne Werte, Unsinn fällt zurück', () => {
  assert.deepEqual(schleifeEinstellung(undefined), { ...SCHLEIFE_VORGABEN });
  assert.deepEqual(schleifeEinstellung({ gleich: 5, an: false }), { ...SCHLEIFE_VORGABEN, gleich: 5, an: false });
  assert.deepEqual(schleifeEinstellung({ gleich: 0, abfrage: 'viel', abbruch: -1 }), { ...SCHLEIFE_VORGABEN });
  // lokal ist sie an, im vollen Runner gibt es den Schlüssel nicht
  const lokal = durableKonfiguration({}, { pi_durable: { storage: join(tmp, 'e.sqlite'), security: { token: TOKEN } } });
  assert.deepEqual(lokal.pi_durable.schleifenwache, { an: true, gleich: 3, abfrage: 20, abbruch: 3, erholung: 20 });
  const voll = konfigurationLaden({ pi_durable: { storage: join(tmp, 'v.sqlite') } }, {});
  assert.equal(voll.pi_durable.schleifenwache, undefined);
});

test('Wache ohne Lauf: dreimal läuft derselbe Aufruf, der vierte nicht; andere Argumente zählen neu', async () => {
  const w = new Schleifenwache({});
  const a = aufruf('hintergrund_starten', { befehl: 'bereit' });
  for (let i = 0; i < 3; i += 1) assert.equal(await w.pruefe(1, a), undefined, `Aufruf ${i + 1}`);
  const vier = await w.pruefe(1, a);
  assert.match(vier.block, /^SCHLEIFENWACHE: Derselbe Aufruf \(hintergrund_starten\) mit denselben Argumenten lief schon 3-mal hintereinander/);
  assert.match(vier.block, /antworte dem Menschen mit Text/);
  assert.ok(!/hält der Runner/.test(vier.block), 'ohne Lauf kann sie keinen Zug anhalten und droht es nicht an');
  // weiter abgewiesen, auch beim zehnten Mal
  for (let i = 0; i < 6; i += 1) assert.ok((await w.pruefe(1, a)).block);
  assert.equal(w.stats.abgewiesen, 7);
  // ein anderer Befehl ist ein anderer Aufruf
  assert.equal(await w.pruefe(1, aufruf('hintergrund_starten', { befehl: 'npm test' })), undefined);
  // und danach ist auch der alte wieder der erste
  assert.equal(await w.pruefe(1, a), undefined);
  // ein anderes Gespräch zählt für sich
  assert.equal(await w.pruefe(2, a), undefined);
});

test('Wache ohne Lauf: bash und Abfragen bis zwanzigmal, eine Folge aus zwei Aufrufen, eigene Aufrufe eines Werkzeugs zählen nicht', async () => {
  const w = new Schleifenwache({});
  const p = aufruf('hintergrund_ausgabe', { id: 'j1' });
  for (let i = 0; i < 20; i += 1) assert.equal(await w.pruefe(1, p), undefined, `Abfrage ${i + 1}`);
  assert.match((await w.pruefe(1, p)).block, /lief schon 20-mal hintereinander/);

  const a = aufruf('ls', { path: '.' });
  const b = aufruf('read', { path: 'README.md' });
  const folge = [a, b, a, b, a, b, a];
  for (const c of folge) assert.equal(await w.pruefe(3, c), undefined);
  assert.match((await w.pruefe(3, b)).block, /^SCHLEIFENWACHE: Dieselbe Folge aus 2 Aufrufen \(ls, read\) lief schon 3-mal hintereinander/);

  // was ein laufendes Werkzeug selbst aufruft, ist kein Schritt des Modells
  for (let i = 0; i < 10; i += 1) assert.equal(await w.pruefe(4, { ...a, parent: { taskId: 1, callId: 'x' } }), undefined);

  const aus = new Schleifenwache({ einstellung: { an: false } });
  for (let i = 0; i < 10; i += 1) assert.equal(await aus.pruefe(1, a), undefined);
});

// --- Im Runner ----------------------------------------------------------------------------------------------------------

function lokalKonfig(name, extra = {}) {
  mkdirSync(join(tmp, name), { recursive: true });
  return durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp },
    {
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      jobs: { pruefen_s: 0.3 },
      ...extra,
      pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN }, ...(extra.pi_durable ?? {}) },
    },
  );
}

/** Der lokale Runner mit gestelltem Modell; `mitEreignissen` hängt die Warteschlange und die Quelle `jobs` an wie src/durable.js. */
async function mitRunner(name, geber, fn, { mitEreignissen = false, extra = {} } = {}) {
  const cfg = lokalKonfig(name, extra);
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  const anfragen = [];
  faux.setResponses(
    Array.from({ length: 200 }, () => async (context) => {
      anfragen.push(context);
      return geber(context, anfragen.length);
    }),
  );
  const runner = new Runner(cfg, { models });
  await runner.start();
  let ingress = null;
  let quellen = [];
  if (mitEreignissen) {
    ingress = new Ingress({ cfg, runner, hub: null, spielmodus: runner.spielmodusEinlass, tor: null, ruhe: runner.ruhe });
    quellen = await loadPort('sources', {
      cfg,
      ctx: { cfg, hub: null, harness: runner.harness, enqueue: (e) => ingress.einreihen(e), runner, owner: ownerName(cfg) },
      known: builtinSources,
      defaults: DURABLE_DEFAULT_SOURCES,
    });
    await ingress.start();
    for (const q of quellen) q.variant.start();
  }
  try {
    await fn({ runner, cfg, anfragen, ingress });
  } finally {
    await Promise.allSettled(quellen.map((q) => q.variant.stop()));
    await ingress?.stop().catch(() => {});
    await runner.close().catch(() => {});
  }
}

const eintraegeVon = async (runner, id) => (await runner.ansicht(id, { voll: true })).entries;
const ergebnisse = (eintraege) => modelle(eintraege).filter((m) => m.role === 'toolResult');
const letzteNachricht = (context) => context.messages.at(-1);
const ruht = async (runner, id) => !(await runner.harness.snapshot(LIVE, id, CTX))?.run;
/** Der Verlauf in einer Zeile, für die Meldung eines gescheiterten Tests. */
const kurzVerlauf = (eintraege) =>
  eintraege
    .map((e) => {
      const m = (e.model ?? [])[0];
      const zusatz = m?.role === 'toolResult' ? (m.isError ? `!${textVon(m).slice(0, 60)}` : 'ok') : m?.role === 'assistant' ? (m.stopReason ?? '') : '';
      return `${e.kind}${zusatz ? `(${zusatz})` : ''}`;
    })
    .join(' | ');
/** Wie `bis`, nennt beim Scheitern aber den Verlauf des Gesprächs. */
async function bisImVerlauf(runner, id, passt, was, ms = 20000) {
  const ende = Date.now() + ms;
  let e = [];
  while (Date.now() < ende) {
    e = await eintraegeVon(runner, id);
    if (passt(e)) return e;
    await warte(20);
  }
  assert.fail(`nicht erreicht: ${was}\nVerlauf: ${kurzVerlauf(e)}`);
}

test('Schleife im Runner: abgewiesen, angehalten, der Mensch erfährt es, und seine eingereihte Nachricht kommt an', async () => {
  let halt;
  const tor = new Promise((r) => (halt = r));
  const geber = async (context, nr) => {
    const t = textVon(letzteNachricht(context));
    if (letzteNachricht(context).role === 'user' && /DANACH/.test(t)) return fauxAssistantMessage('Antwort auf danach.');
    // die zweite Anfrage wartet, bis der Test die nächste Nachricht eingereiht hat
    if (nr === 2) await tor;
    return fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
  };
  await mitRunner('schleife', geber, async ({ runner, anfragen }) => {
    const a = await runner.neuesGespraech({ titel: 'schleife', ordner: projekt });
    await runner.sende(a.id, 'Sieh dich um.', { klasse: 'max' });
    await bis(() => anfragen.length >= 2, 'zweite Anfrage ans Modell');
    const eingereiht = await runner.sende(a.id, 'DANACH bitte antworten', { klasse: 'max' });
    assert.ok(eingereiht.id, 'die Nachricht ist angenommen, während der Zug läuft');
    halt();

    const eintraege = await bisImVerlauf(runner, a.id, (e) => modelle(e).some((m) => m.role === 'assistant' && textVon(m) === 'Antwort auf danach.'), 'Antwort auf die eingereihte Nachricht');

    // drei Aufrufe liefen, zwei wurden abgewiesen; beim dritten Mal hält der Runner an, dieser Aufruf endet als abgebrochen
    const erg = ergebnisse(eintraege);
    const gelaufen = erg.filter((m) => !m.isError);
    const abgewiesen = erg.filter((m) => m.isError && /SCHLEIFENWACHE/.test(textVon(m)));
    assert.equal(erg.length, 6, kurzVerlauf(eintraege));
    assert.equal(gelaufen.length, 3, `ausgeführt: ${erg.map((m) => (m.isError ? 'x' : 'ok')).join(' ')}`);
    assert.equal(abgewiesen.length, 2);
    assert.match(textVon(abgewiesen[0]), /Tool call blocked: SCHLEIFENWACHE: Derselbe Aufruf \(ls\) mit denselben Argumenten lief schon 3-mal hintereinander/);
    assert.match(textVon(abgewiesen[0]), /Wiederholst du es noch 2-mal, hält der Runner den Zug an\./);
    assert.match(textVon(abgewiesen[1]), /noch 1-mal/);
    assert.equal(erg[5].isError, true);
    assert.match(textVon(erg[5]), /aborted/, textVon(erg[5]));

    // der Hinweis für den Menschen steht im Verlauf, vor seiner eingereihten Nachricht, und nur zur Anzeige
    const arten = eintraege.map((e) => e.kind);
    const hinweis = eintraege.find((e) => e.kind === 'fyos.hinweis');
    assert.ok(hinweis, `kein Hinweis: ${arten}`);
    assert.equal(hinweis.data.art, 'schleife');
    assert.equal(hinweis.data.werkzeug, 'ls');
    assert.equal(hinweis.data.anzahl, 3);
    assert.match(hinweis.data.text, /^Angehalten: der Agent wiederholte denselben Aufruf \(ls\) immer wieder/);
    assert.equal(hinweis.model, undefined, 'das Modell bekommt den Hinweis nicht als Nachricht');
    const menschen = eintraege.filter((e) => e.kind === 'fyos.mensch');
    assert.deepEqual(menschen.map((e) => e.data.text), ['Sieh dich um.', 'DANACH bitte antworten']);
    assert.ok(arten.indexOf('fyos.hinweis') < arten.lastIndexOf('fyos.mensch'), `Reihenfolge: ${arten}`);

    // das Gespräch ruht wieder, und die Wache hat gezählt
    await bis(() => ruht(runner, a.id), 'Gespräch ruht');
    assert.equal(anfragen.length, 7, 'sechs Anfragen in der Schleife, eine für die eingereihte Nachricht');
  });
});

test('Nach dem Anhalten: derselbe Aufruf auf eine neue Nachricht des Menschen ist wieder der erste', async () => {
  const geber = async (context) => {
    const m = letzteNachricht(context);
    if (m.role === 'user' && /EINMAL/.test(textVon(m))) return fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
    if (m.role === 'toolResult' && context.messages.some((x) => x.role === 'user' && /EINMAL/.test(textVon(x)))) return fauxAssistantMessage('Einmal nachgesehen.');
    return fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
  };
  await mitRunner('danach', geber, async ({ runner }) => {
    const a = await runner.neuesGespraech({ titel: 'danach', ordner: projekt });
    await runner.sende(a.id, 'Sieh dich um.', { klasse: 'max' });
    await bisImVerlauf(runner, a.id, (e) => e.some((x) => x.kind === 'fyos.hinweis'), 'angehalten');
    await bis(() => ruht(runner, a.id), 'Gespräch ruht');
    const vorher = ergebnisse(await eintraegeVon(runner, a.id)).length;

    await runner.sende(a.id, 'Sieh EINMAL nach.', { klasse: 'max' });
    const eintraege = await bisImVerlauf(runner, a.id, (e) => modelle(e).some((m) => m.role === 'assistant' && textVon(m) === 'Einmal nachgesehen.'), 'Antwort nach der neuen Nachricht');
    const neu = ergebnisse(eintraege).slice(vorher);
    assert.equal(neu.length, 1);
    assert.equal(neu[0].isError, false, `der Aufruf lief: ${textVon(neu[0]).slice(0, 200)}`);
    assert.equal(eintraege.filter((e) => e.kind === 'fyos.hinweis').length, 1, 'kein zweites Anhalten');
  });
});

test('Der gemessene Fall: dieselbe Jobstartschleife endet nach drei Jobs, auch wenn deren Enden den Agenten wecken', async () => {
  const geber = async (context) => {
    const m = letzteNachricht(context);
    if (m.role === 'user' && /DANACH/.test(textVon(m))) return fauxAssistantMessage('Antwort auf danach.');
    return fauxAssistantMessage([fauxToolCall('hintergrund_starten', { befehl: 'echo bereit' })], { stopReason: 'toolUse' });
  };
  await mitRunner(
    'jobs',
    geber,
    async ({ runner, anfragen }) => {
      const a = await runner.neuesGespraech({ titel: 'jobs', ordner: projekt });
      await runner.sende(a.id, 'Antworte nur mit dem einen Wort: bereit', { klasse: 'max' });
      await bisImVerlauf(runner, a.id, (e) => e.some((x) => x.kind === 'fyos.hinweis'), 'angehalten');
      // die Enden der drei Jobs kommen als Ereignisse und wecken den Agenten; er versucht es wieder und wird wieder angehalten
      await bisImVerlauf(runner, a.id, (e) => e.filter((x) => x.kind === 'fyos.eingang').length === 3, 'drei Fertigmeldungen im Gespräch');
      await bis(() => ruht(runner, a.id), 'Gespräch ruht');
      await warte(900); // länger als der Takt der Jobmeldungen: es kommt nichts mehr nach
      assert.equal(await ruht(runner, a.id), true, kurzVerlauf(await eintraegeVon(runner, a.id)));
      const ablage = join(tmp, 'jobs', 'jobs');
      const jobs = existsSync(ablage) ? readdirSync(ablage).filter((n) => /^j[0-9a-z]{4,20}$/.test(n)) : [];
      assert.equal(jobs.length, 3, `gestartete Jobs: ${jobs}`);
      const still = anfragen.length;
      assert.ok(still <= 6 + 3 * 3, `Anfragen ans Modell: ${still}`);
      // der Mensch bekommt eine Zeile, nicht eine je Wecken: weitere Halte stehen ohne Satz im Verlauf (die Oberfläche zeigt sie nicht)
      const hinweise = (await eintraegeVon(runner, a.id)).filter((e) => e.kind === 'fyos.hinweis');
      assert.equal(hinweise.filter((e) => e.data.text).length, 1, JSON.stringify(hinweise.map((e) => e.data)));
      assert.match(hinweise.find((e) => e.data.text).data.text, /denselben Aufruf \(hintergrund_starten\)/);

      // und der Mensch kommt danach sofort durch
      await runner.sende(a.id, 'DANACH bitte antworten', { klasse: 'max' });
      await bis(async () => modelle(await eintraegeVon(runner, a.id)).some((m) => m.role === 'assistant' && textVon(m) === 'Antwort auf danach.'), 'Antwort');
      assert.equal(anfragen.length, still + 1);
    },
    { mitEreignissen: true, extra: { pi_durable: { proactive: { enabled: true } } } },
  );
});

test('Ungültige Aufrufe erreichen den Haken nie: die Wache zählt sie nach der Runde', async () => {
  const w = new Schleifenwache({});
  const antwort = (id, name, args) => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] });
  // derselbe ungültige Aufruf: dreimal zählt er nur, ab dem vierten steht er über der Grenze
  for (let i = 1; i <= 5; i += 1) {
    w.nachAntwort(1, antwort(`c${i}`, 'hintergrund_stoppen', { befehl: 'x' }));
    await w.nachRunde(1);
    assert.equal(w.stats.ungueltig, Math.max(0, i - 3), `Runde ${i}`);
  }
  // ein Aufruf, der den Haken erreicht, zählt dort und nicht noch einmal nach der Runde
  w.nachAntwort(2, antwort('g1', 'ls', { path: '.' }));
  assert.equal(await w.pruefe(2, { id: 'g1', name: 'ls', arguments: { path: '.' } }), undefined);
  await w.nachRunde(2);
  for (let i = 2; i <= 3; i += 1) {
    w.nachAntwort(2, antwort(`g${i}`, 'ls', { path: '.' }));
    assert.equal(await w.pruefe(2, { id: `g${i}`, name: 'ls', arguments: { path: '.' } }), undefined, `Aufruf ${i} läuft`);
    await w.nachRunde(2);
  }
  // auch ein Aufruf, der sonst zwanzigmal dürfte, zählt ungültig eng
  for (let i = 1; i <= 4; i += 1) {
    w.nachAntwort(3, antwort(`b${i}`, 'bash', { befehl: 'falscher Name des Feldes' }));
    await w.nachRunde(3);
  }
  assert.equal(w.stats.ungueltig, 3);
  // eine Antwort ohne Aufrufe und eine neue Antwort räumen ab
  w.nachAntwort(4, antwort('x1', 'gibt_es_nicht', {}));
  w.nachAntwort(4, { role: 'assistant', content: [{ type: 'text', text: 'fertig' }] });
  await w.nachRunde(4);
  assert.equal(w.stats.ungueltig, 3);
});

test('Schleife aus ungültigen Aufrufen im Runner: nach sechs Runden angehalten, die eingereihte Nachricht kommt an', async () => {
  let halt;
  const tor = new Promise((r) => (halt = r));
  const geber = async (context, nr) => {
    // wie ein echtes Modell braucht dieses einen Augenblick: die Wache beendet den Zug hier von außen, über einen Zeitgeber
    await warte(15);
    const m = letzteNachricht(context);
    if (m.role === 'user' && /DANACH/.test(textVon(m))) return fauxAssistantMessage('Antwort auf danach.');
    if (nr === 2) await tor;
    return fauxAssistantMessage([fauxToolCall('hintergrund_stoppen', { befehl: 'bieten' })], { stopReason: 'toolUse' });
  };
  await mitRunner('ungueltig', geber, async ({ runner, anfragen }) => {
    const a = await runner.neuesGespraech({ titel: 'ungueltig', ordner: projekt });
    await runner.sende(a.id, 'Halte den Job an.', { klasse: 'max' });
    await bis(() => anfragen.length >= 2, 'zweite Anfrage ans Modell');
    await runner.sende(a.id, 'DANACH bitte antworten', { klasse: 'max' });
    halt();
    const eintraege = await bisImVerlauf(runner, a.id, (e) => modelle(e).some((m) => m.role === 'assistant' && textVon(m) === 'Antwort auf danach.'), 'Antwort auf die eingereihte Nachricht');
    const erg = ergebnisse(eintraege);
    assert.equal(erg.length, 6, kurzVerlauf(eintraege));
    assert.ok(erg.every((m) => m.isError && /Validation failed for tool "hintergrund_stoppen"/.test(textVon(m))), kurzVerlauf(eintraege));
    const hinweis = eintraege.find((e) => e.kind === 'fyos.hinweis');
    assert.match(hinweis.data.text, /^Angehalten: der Agent wiederholte denselben Aufruf \(hintergrund_stoppen\) immer wieder, zuletzt 3-mal hintereinander/);
    const arten = eintraege.map((e) => e.kind);
    assert.ok(arten.indexOf('fyos.hinweis') < arten.lastIndexOf('fyos.mensch'), `Reihenfolge: ${arten}`);
    await bis(() => ruht(runner, a.id), 'Gespräch ruht');
    // sechs Runden, höchstens eine angefangene siebte (sie wird abgebrochen), dann die Antwort auf die eingereihte Nachricht
    assert.ok(anfragen.length <= 8, `Anfragen ans Modell: ${anfragen.length}`);
  });
});

test('Ereignisse von außen sind keine Schleife: derselbe Handgriff auf jedes Ereignis läuft jedes Mal', async () => {
  assert.equal(istAnstoss({ kind: 'fyos.mensch', data: { von: 'runner' } }), true);
  assert.equal(istAnstoss({ kind: 'fyos.eingang', data: { quelle: 'agenda' } }), true);
  assert.equal(istAnstoss({ kind: 'fyos.eingang', data: { quelle: 'job' } }), false);
  assert.equal(istAnstoss({ kind: 'fyos.hinweis', data: {} }), false);
  const geber = async (context) => {
    const m = letzteNachricht(context);
    if (m.role === 'toolResult') return fauxAssistantMessage('Nachgesehen.');
    return fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
  };
  await mitRunner(
    'ereignisse',
    geber,
    async ({ runner, ingress }) => {
      const a = await runner.neuesGespraech({ titel: 'ereignisse', ordner: projekt });
      for (let i = 1; i <= 6; i += 1) {
        await ingress.einreihen({ id: `agenda:tick${i}`, text: `Stunde ${i}: sieh im Ordner nach.`, quelle: 'agenda', gespraech: a.id });
        await bisImVerlauf(runner, a.id, (e) => modelle(e).filter((m) => m.role === 'assistant' && textVon(m) === 'Nachgesehen.').length === i, `Antwort auf Ereignis ${i}`);
      }
      const eintraege = await eintraegeVon(runner, a.id);
      const erg = ergebnisse(eintraege);
      assert.equal(erg.length, 6);
      assert.ok(erg.every((m) => !m.isError), kurzVerlauf(eintraege));
      assert.ok(!eintraege.some((e) => e.kind === 'fyos.hinweis'));
    },
    { mitEreignissen: true, extra: { pi_durable: { proactive: { enabled: true } } } },
  );
});

test('Ein Unteragent in der Schleife wird angehalten, und sein Auftraggeber bekommt ein Ergebnis', async () => {
  const geber = async (context) => {
    const m = letzteNachricht(context);
    const erste = textVon(context.messages.find((x) => x.role === 'user'));
    if (/Du bist ein Unteragent/.test(erste)) return fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
    if (m.role === 'toolResult') return fauxAssistantMessage(`Der Unteragent meldet: ${textVon(m).slice(0, 300)}`);
    return fauxAssistantMessage([fauxToolCall('unteragent', { aufgabe: 'Sieh dich im Ordner um.' })], { stopReason: 'toolUse' });
  };
  await mitRunner('unter', geber, async ({ runner, anfragen }) => {
    const a = await runner.neuesGespraech({ titel: 'fragt', ordner: projekt });
    await runner.sende(a.id, 'Frag einen Unteragenten.', { klasse: 'max' });
    const eintraege = await bisImVerlauf(runner, a.id, (e) => modelle(e).some((m) => m.role === 'assistant' && textVon(m).startsWith('Der Unteragent meldet')), 'Antwort des Auftraggebers');
    const ergebnis = ergebnisse(eintraege)[0];
    assert.match(textVon(ergebnis), /^Unteragent \(lesen, \d+ s\) fehlgeschlagen/, textVon(ergebnis));
    assert.ok(!eintraege.some((e) => e.kind === 'fyos.hinweis'), 'der Hinweis steht im Gespräch des Unteragenten, nicht beim Auftraggeber');
    // eine Anfrage des Auftraggebers, sechs des Unteragenten, eine Antwort des Auftraggebers
    assert.ok(anfragen.length <= 9, `Anfragen ans Modell: ${anfragen.length}`);
    await bis(() => ruht(runner, a.id), 'Auftraggeber ruht');
  });
});

test('Ausgeschaltet läuft die Schleife weiter, bis jemand Stopp drückt (Gegenprobe)', async () => {
  const geber = async () => fauxAssistantMessage([fauxToolCall('ls', { path: '.' })], { stopReason: 'toolUse' });
  await mitRunner(
    'aus',
    geber,
    async ({ runner, anfragen }) => {
      const a = await runner.neuesGespraech({ titel: 'aus', ordner: projekt });
      await runner.sende(a.id, 'Sieh dich um.', { klasse: 'max' });
      await bis(() => anfragen.length >= 12, 'zwölf Runden ohne Bremse');
      await runner.abbrechen(a.id);
      const e = await eintraegeVon(runner, a.id);
      assert.ok(!e.some((x) => x.kind === 'fyos.hinweis'));
      assert.ok(ergebnisse(e).every((m) => !/SCHLEIFENWACHE/.test(textVon(m))));
    },
    { extra: { pi_durable: { schleifenwache: { an: false } } } },
  );
});
