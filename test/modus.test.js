/**
 * Der Modus einer Sitzung im lokalen Einstieg (src/modus.js) und die Rückfrage (src/rueckfrage.js): planen, fragen, frei, umgehen;
 * Plan vorlegen und entscheiden; Zustimmung für die Sitzung; die Notiz ans Modell.
 *
 * Erst die reinen Funktionen, dann ganze Züge am echten Runner mit Faux-Modell. Befehle, die eine Wache treffen, sind so
 * gewählt, dass sie auch ausgeführt nichts anrichten (kein Git-Arbeitsbaum im Testordner, nicht gesetzte Variable).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as CTX } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { AgentMeta, neueFreigabe } from '../src/documents.js';
import { durableKonfiguration } from '../src/durable.js';
import { STANDARD_REGELN, begruendung, grundFuer, hinweisText } from '../src/persona/wache.js';
import { MODI, MODUS_VORGABE, einordnen, modusFuer, modusGueltig, modusNotiz, modusVon, nurLesend, planAntwort, planTitel, programmVon } from '../src/modus.js';
import { ablehnungText, sitzungErlaubt } from '../src/rueckfrage.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'modus-')));
after(() => rmSync(tmp, { recursive: true, force: true }));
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

// --- reine Funktionen ---
test('nurLesend: Lesen, Suchen und Nachsehen ja; alles, was schreibt, startet oder unklar ist, nein', () => {
  const ja = [
    '', 'ls -la', 'cat datei.txt | head -5', 'grep -rn "muster" src | sort | uniq -c', 'git status', 'git log --oneline -5', 'git diff HEAD~1 -- src',
    'git -C /tmp/x status', 'git --no-pager show HEAD', 'git branch', 'git branch -a', 'git branch --list "feat/*"', 'git remote -v', 'git config --get user.name',
    'git tag', 'git tag -l "v*"', 'git stash list', 'git worktree list', 'find . -name "*.js" -type f', 'rg TODO --glob "*.md"', 'wc -l src/*.js',
    'node --version', 'python3 -V', 'npm ls --depth 0', 'npm view react version', 'npm audit', 'cargo tree', 'kubectl get pods -A', 'docker ps',
    'cd src && ls', 'FOO=1 printenv FOO', 'echo "a > b"', "echo 'x; rm -rf y'", 'ls 2>/dev/null', 'cat a.txt 2>&1 | less', 'sed -n 1,5p datei', 'awk \'{print $1}\' datei',
    'curl https://example.org/x', 'curl -s -X GET https://example.org', 'wget -qO- https://example.org', 'du -sh . ; df -h', 'test -f x && echo da', 'sort datei | uniq',
    'env', 'command -v node', 'jq .name package.json', 'pip list', 'brew list',
  ];
  const nein = [
    'rm datei', 'mkdir neu', 'touch x', 'mv a b', 'cp a b', 'echo hi > datei.txt', 'echo hi >> datei.txt', 'cat a > b', 'ls | tee liste.txt', 'npm install',
    'npm run build', 'npm test', 'npm audit fix', 'node skript.js', 'python3 skript.py', 'make', 'git add .', 'git commit -m x', 'git push', 'git checkout main',
    'git branch neu', 'git branch -D alt', 'git tag v1', 'git tag -d v1', 'git stash', 'git stash pop', 'git reset --hard', 'git -c alias.x=!sh x', 'git config user.name x',
    'git remote add o url', 'find . -name "*.tmp" -delete', 'find . -exec rm {} ;', 'sort -o aus ein', 'sed -i s/a/b/ datei', 'sed s/a/b/ datei', 'awk \'{print > "aus"}\' ein',
    'awk \'BEGIN{system("x")}\'', 'curl -o datei https://example.org', 'curl -X POST https://example.org', 'curl -d a=b https://example.org', 'wget https://example.org/x',
    'echo $(rm x)', 'echo `rm x`', 'cat <(rm x)', 'echo "$(rm x)"', 'sudo ls', 'bash -c "ls"', 'sh skript.sh', 'xargs rm', 'ls | xargs rm', 'env X=1 node x.js',
    'kubectl delete pod x', 'kubectl apply -f x.yaml', 'docker run x', 'brew install x', 'pip install x', 'kill 1', 'ls; rm x', 'ls && touch y', 'echo "offen',
    'export A=1; ./skript', 'tee datei',
  ];
  for (const b of ja) assert.equal(nurLesend(b), true, `sollte nur lesen: ${b}`);
  for (const b of nein) assert.equal(nurLesend(b), false, `sollte nicht als lesend gelten: ${b}`);
  assert.equal(programmVon('FOO=1 /usr/local/bin/npm run build'), 'npm');
  assert.equal(programmVon('cd x && make'), 'cd');
  assert.equal(programmVon(''), '');
});

test('einordnen: was ändert, was nicht, und wofür eine Zustimmung „für die Sitzung“ gilt', async () => {
  const e = (name, args, o) => einordnen({ name, arguments: args }, o);
  for (const n of ['read', 'grep', 'find', 'ls', 'skill_lesen', 'web_holen', 'todo', 'plan_vorlegen', 'freigabe_bitten', 'hintergrund_ausgabe', 'hintergrund_stoppen', 'ticket_create', 'agenda_plan']) {
    assert.deepEqual(await e(n, {}), { aendert: false }, n);
  }
  const w = await e('write', { path: 'src/a.js', content: 'x' });
  assert.deepEqual([w.aendert, w.art, w.schluessel, w.aktion], [true, 'datei', 'datei', 'Datei schreiben: src/a.js']);
  assert.equal((await e('edit', { path: 'b.md' })).aktion, 'Datei ändern: b.md');
  assert.deepEqual(await e('bash', { command: 'git status' }), { aendert: false });
  const b = await e('bash', { command: 'npm   run build' });
  assert.deepEqual([b.aendert, b.art, b.schluessel, b.befehl, b.aktion], [true, 'befehl', 'befehl:npm', 'npm   run build', 'Befehl ausführen: npm run build']);
  // die Überschrift der Karte nennt den Befehl nicht noch einmal: er steht daneben, ganz
  assert.equal(b.titel, 'Befehl ausführen');
  const h = await e('hintergrund_starten', { befehl: 'make test' });
  assert.deepEqual([h.schluessel, h.aktion, h.titel], ['befehl:make', 'Befehl ausführen (im Hintergrund): make test', 'Befehl im Hintergrund starten']);
  assert.deepEqual(await e('hintergrund_starten', { befehl: 'tail -f log.txt' }), { aendert: false });
  assert.deepEqual(await e('unteragent', { aufgabe: 'x' }), { aendert: false });
  assert.equal((await e('unteragent', { aufgabe: 'x', art: 'arbeiten' })).schluessel, 'werkzeug:unteragent');
  // Hub: nur READ gilt als lesend; ohne Auskunft im Zweifel ändernd
  assert.deepEqual(await e('hub_aufrufen', { werkzeug: 'wissen.suchen' }, { scopeVon: async () => 'READ' }), { aendert: false });
  assert.equal((await e('hub_aufrufen', { werkzeug: 'k8s.loeschen' }, { scopeVon: async () => 'DESTRUCTIVE' })).schluessel, 'hub:k8s.loeschen');
  assert.equal((await e('hub_aufrufen', { werkzeug: 'x.y' }, { scopeVon: async () => { throw new Error('weg'); } })).aendert, true);
  assert.equal((await e('hub_aufrufen', { werkzeug: 'x.y' })).aendert, true);
  assert.deepEqual([(await e('unbekanntes_werkzeug', {})).aendert, (await e('unbekanntes_werkzeug', {})).schluessel], [true, 'werkzeug:unbekanntes_werkzeug']);
});

test('Modus: Namen, Vorgabe, Notiz ans Modell, Plan-Titel, Texte der Entscheidung', () => {
  assert.deepEqual([...MODI], ['planen', 'fragen', 'frei', 'umgehen']);
  assert.equal(MODUS_VORGABE, 'frei');
  assert.deepEqual([modusGueltig('planen'), modusGueltig('Planen'), modusGueltig(undefined)], ['planen', null, null]);
  assert.deepEqual([modusVon(null), modusVon({ modus: 'quatsch' }), modusVon({ modus: 'umgehen' })], ['frei', 'frei', 'umgehen']);
  assert.match(modusNotiz('planen'), /^\[Modus der Sitzung: planen\].*plan_vorlegen/);
  assert.match(modusNotiz('fragen'), /fragt der Runner den Menschen/);
  assert.match(modusNotiz('umgehen'), /Berechtigungen umgehen.*bitte nicht um Freigabe/);
  assert.match(modusNotiz('frei'), /^\[Modus der Sitzung: frei\]/);
  assert.equal(modusNotiz('quatsch'), modusNotiz('frei'));
  assert.equal(planTitel('# Umbau der Suche\n\n1. erst\n2. dann'), 'Umbau der Suche');
  assert.equal(planTitel('1. Datei lesen\n2. ändern'), 'Datei lesen');
  assert.equal(planTitel('egal', '  Eigener   Titel '), 'Eigener Titel');
  const f = { id: 'pl-1', aktion: 'Umbau' };
  assert.match(planAntwort(f, 'erteilt', '', 'frei'), /genehmigt.*todo[\s\S]*\[Modus der Sitzung: frei\]/);
  assert.match(planAntwort(f, 'erteilt', 'aber ohne Tests', 'umgehen'), /Anmerkung: aber ohne Tests[\s\S]*Berechtigungen umgehen/);
  assert.match(planAntwort(f, 'geaendert', 'erst Schritt 2', 'planen'), /will den Plan.*anders: erst Schritt 2.*plan_vorlegen/);
  assert.match(planAntwort(f, 'abgelehnt', '', 'planen'), /abgelehnt\. Ändere nichts/);
  assert.equal(sitzungErlaubt({ erlaubnisse: ['datei', 'befehl:npm'] }, 'befehl:npm'), true);
  assert.equal(sitzungErlaubt({ erlaubnisse: ['datei'] }, 'befehl:npm'), false);
  assert.equal(sitzungErlaubt(null, 'datei'), false);
  assert.match(ablehnungText({ status: 'abgelehnt', notiz: 'nein danke' }, 'X'), /^X: vom Menschen abgelehnt\. Begründung: nein danke/);
  assert.match(ablehnungText({ status: 'frist' }, 'X'), /nicht geantwortet/);
  assert.match(ablehnungText({ status: 'abgebrochen' }, 'X'), /abgebrochen/);
  // Freigaben der neuen Arten: ein Plan trägt seinen Text und erlaubt weder Befehl noch Werkzeug; ältere Formen bleiben, wie sie sind
  const plan = neueFreigabe({ id: 'pl-2', art: 'plan', conversationId: 1, aktion: 'Umbau', plan: 'x'.repeat(13000), befehl: 'rm', werkzeug: 'bash', risiko: 'high' });
  assert.deepEqual([plan.art, plan.plan.length, plan.befehl, plan.werkzeug, plan.zerstoererisch], ['plan', 12000, null, null, false]);
  const alt = neueFreigabe({ id: 'fr-1', conversationId: 1, aktion: 'A', risiko: 'medium' });
  for (const k of ['wartet', 'regel', 'sitzungMoeglich', 'plan']) assert.equal(k in alt, false, `${k} steht nur da, wenn gesetzt`);
  assert.deepEqual(
    Object.keys(neueFreigabe({ id: 'fr-2', conversationId: 1, aktion: 'A', wartet: true, regel: 'datei', sitzungMoeglich: true })).filter((k) => ['wartet', 'regel', 'sitzungMoeglich'].includes(k)),
    ['wartet', 'regel', 'sitzungMoeglich'],
  );
});

test('modusFuer: ein Unteragent arbeitet im Modus seines Auftraggebers', async () => {
  const docs = {
    meta: { 5: { modus: 'planen' }, 9: { aufrufer: 'persona-kind:lauf' }, 10: { aufrufer: 'persona-kind:lauf' }, 11: {} },
    laeufe: { eintraege: { 1: { kindId: 9, eltern: 5 }, 2: { kindId: 10 } } },
  };
  const api = (conversationId) => ({
    conversationId,
    snapshot: async (doc, a) => (doc === AgentMeta ? (docs.meta[a] ?? null) : docs.laeufe),
  });
  assert.deepEqual(await modusFuer(api(5), {}), { modus: 'planen', meta: docs.meta[5], kind: false });
  assert.deepEqual(await modusFuer(api(11), {}), { modus: 'frei', meta: docs.meta[11], kind: false });
  const kind = await modusFuer(api(9), {});
  assert.deepEqual([kind.modus, kind.kind, kind.meta, kind.auftraggeber], ['planen', true, docs.meta[5], 5]);
  assert.deepEqual([(await modusFuer(api(10), {})).modus, (await modusFuer(api(10), {})).kind], ['frei', true], 'ohne bekannten Auftraggeber gilt die Vorgabe');
});

// --- ganze Züge ---
/** Der Runner im lokalen Modus mit einem Faux-Modell, das je Nachricht eine Folge von Werkzeugaufrufen abspielt. */
async function mitRunner(name, fn) {
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } } },
  );
  const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
  const models = createModels();
  models.setProvider(faux.provider);
  const anfragen = [];
  // Drehbuch: die letzte Nachricht des Menschen nennt die Schritte als JSON nach „SPIEL “; je Werkzeugergebnis der nächste Schritt.
  faux.setResponses(
    Array.from({ length: 80 }, () => (context) => {
      anfragen.push(context);
      const ms = context.messages;
      let i = ms.length - 1;
      while (i >= 0 && ms[i].role !== 'user') i -= 1;
      const frage = textVon(ms[i]);
      const m = /SPIEL (\[[\s\S]*\])\s*$/.exec(frage);
      const schritte = m ? JSON.parse(m[1]) : [];
      const n = ms.slice(i + 1).filter((x) => x.role === 'toolResult').length;
      if (n < schritte.length) return fauxAssistantMessage([fauxToolCall(schritte[n][0], schritte[n][1])], { stopReason: 'toolUse' });
      return fauxAssistantMessage(`ENDE ${n}`);
    }),
  );
  const runner = new Runner(cfg, { models });
  await runner.start();
  const offene = async () => (await runner.freigaben()).filter((f) => f.status === 'offen');
  const frage = async () => (await bis(async () => ((await offene()).length ? offene() : null), 'offene Rückfrage'))[0];
  const ergebnisse = async (id) => modelle((await runner.ansicht(id, { voll: true })).entries).filter((m) => m.role === 'toolResult');
  const enden = async (id) => modelle((await runner.ansicht(id, { voll: true })).entries).filter((m) => m.role === 'assistant' && textVon(m).startsWith('ENDE')).length;
  const spiele = (id, schritte, opt) => runner.sende(id, `SPIEL ${JSON.stringify(schritte)}`, opt);
  const fertig = (id, n) => bis(async () => (await enden(id)) >= n, `Zug ${n} zu Ende`);
  try {
    await fn({ runner, cfg, ordner, anfragen, offene, frage, ergebnisse, enden, spiele, fertig });
  } finally {
    await runner.close().catch(() => {});
  }
}

test('frei: Zerstörendes hält an, der Mensch erlaubt, der Befehl läuft im selben Zug; für die Sitzung erlaubt fragt nicht wieder', async () => {
  await mitRunner('frei', async ({ runner, ordner, anfragen, offene, frage, ergebnisse, spiele, fertig }) => {
    const a = await runner.neuesGespraech({ titel: 'frei', ordner });
    const befehl = (marke) => `git branch -D gibt-es-nicht; echo lief > ${marke}.txt`;
    await spiele(a.id, [['bash', { command: befehl('eins') }]]);
    const f = await frage();
    assert.deepEqual([f.art, f.wartet, f.regel, f.sitzungMoeglich, f.zerstoererisch, f.befehl], ['freigabe', true, 'regel:branch-loeschen', true, true, befehl('eins')]);
    // Überschrift ohne den Befehl (er steht ganz daneben), der Grund ohne Namen
    assert.equal(f.aktion, 'Befehl ausführen');
    assert.match(f.kontext, /^Die Wache hat diesen Aufruf angehalten: Einen Zweig löschen entscheidet der Mensch\. Erlauben führt ihn jetzt aus\./);
    assert.equal(existsSync(join(ordner, 'eins.txt')), false, 'vor der Entscheidung läuft nichts');
    // die Karte steht im Verlauf (so sieht die Oberfläche sie) und trägt den ganzen Befehl; der Zug ist noch offen
    const vorher = (await runner.ansicht(a.id, { voll: true })).entries;
    assert.ok(vorher.some((e) => e.kind === 'fyos.freigabe' && e.data.id === f.id && e.data.wartet === true && e.data.sitzungMoeglich === true && e.data.befehl === befehl('eins')));
    assert.equal((await ergebnisse(a.id)).length, 0);

    await runner.entscheideFreigabe(f.id, { entscheidung: 'erteilt', sitzung: true });
    await fertig(a.id, 1);
    assert.equal(readFileSync(join(ordner, 'eins.txt'), 'utf8').trim(), 'lief', 'nach der Zustimmung lief genau dieser Befehl');
    const nachher = (await runner.ansicht(a.id, { voll: true })).entries;
    assert.equal(nachher.filter((e) => e.kind === 'fyos.mensch').length, 1, 'niemand wurde geweckt');
    assert.ok(nachher.some((e) => e.kind === 'fyos.freigabe-entscheidung' && e.data.id === f.id && e.data.sitzung === true));
    // zwei Modellanfragen für den ganzen Zug: Aufruf und Schlusswort (der alte Weg brauchte fünf)
    assert.equal(anfragen.length, 2);
    assert.deepEqual((await runner.harness.snapshot(AgentMeta, a.id, CTX)).erlaubnisse, ['regel:branch-loeschen']);

    // dieselbe Art von Befehl noch einmal: keine Rückfrage mehr; eine andere Regel fragt wieder
    await spiele(a.id, [['bash', { command: befehl('zwei') }]]);
    await fertig(a.id, 2);
    assert.equal(existsSync(join(ordner, 'zwei.txt')), true);
    assert.deepEqual(await offene(), []);
    await spiele(a.id, [['bash', { command: 'git reset --hard; echo lief > drei.txt' }]]);
    const g = await frage();
    assert.equal(g.regel, 'regel:lokal-verwerfen');
    await runner.entscheideFreigabe(g.id, { entscheidung: 'abgelehnt', notiz: 'nicht heute' });
    await fertig(a.id, 3);
    assert.equal(existsSync(join(ordner, 'drei.txt')), false);
    const letztes = (await ergebnisse(a.id)).at(-1);
    assert.equal(letztes.isError, true);
    assert.match(textVon(letztes), /Verwirft lokale Änderungen: vom Menschen abgelehnt\. Begründung: nicht heute/);
  });
});

test('umgehen: nichts fragt, das Modell erfährt den Modus einmal; nur was den Rechner träfe, fragt weiter', async () => {
  await mitRunner('umgehen', async ({ runner, ordner, anfragen, offene, frage, ergebnisse, spiele, fertig }) => {
    const a = await runner.neuesGespraech({ titel: 'umgehen', ordner, modus: 'umgehen' });
    assert.equal(a.meta.modus, 'umgehen');
    await spiele(a.id, [['bash', { command: 'git branch -D gibt-es-nicht; echo lief > eins.txt' }], ['freigabe_bitten', { aktion: 'Alles löschen', kontext: 'egal' }]]);
    await fertig(a.id, 1);
    assert.equal(existsSync(join(ordner, 'eins.txt')), true);
    assert.deepEqual(await runner.freigaben(), [], 'weder Rückfrage noch Freigabe');
    assert.match(textVon((await ergebnisse(a.id)).at(-1)), /Berechtigungen umgehen.*keine Freigabe nötig/);
    // die Notiz steht vor der ersten Nachricht an das Modell, nicht im sichtbaren Eintrag, und nur einmal
    assert.match(textVon(anfragen[0].messages.at(-1)), /^\[Modus der Sitzung: Berechtigungen umgehen\][\s\S]*SPIEL/);
    const eintrag = (await runner.ansicht(a.id, { voll: true })).entries.find((e) => e.kind === 'fyos.mensch');
    assert.ok(eintrag.data.text.startsWith('SPIEL'), 'der Mensch sieht seine Nachricht ohne die Notiz');
    await spiele(a.id, [['bash', { command: 'rm -rf $FYOS_TEST_NICHT_GESETZT' }]]);
    const f = await frage();
    assert.deepEqual([f.regel, f.sitzungMoeglich ?? false], ['wache:rechner', false], 'der Boden bleibt, und nie für die Sitzung');
    const zweite = anfragen.find((c) => textVon(c.messages.at(-1)).includes('FYOS_TEST_NICHT_GESETZT'));
    assert.ok(!textVon(zweite.messages.at(-1)).includes('[Modus der Sitzung'), 'die Notiz kommt nicht zweimal');
    await runner.entscheideFreigabe(f.id, { entscheidung: 'abgelehnt' });
    await fertig(a.id, 2);
    assert.deepEqual(await offene(), []);

    // zurück auf frei: die Wache fragt wieder, und das Modell erfährt auch das
    await runner.aendereGespraech(a.id, { modus: 'frei' });
    await spiele(a.id, [['bash', { command: 'git branch -D gibt-es-nicht' }]]);
    const g = await frage();
    assert.equal(g.regel, 'regel:branch-loeschen');
    assert.ok(anfragen.some((c) => textVon(c.messages.at(-1)).startsWith('[Modus der Sitzung: frei]')));
    await runner.entscheideFreigabe(g.id, { entscheidung: 'abgelehnt' });
    await fertig(a.id, 3);
  });
});

test('planen: nur lesen; der Plan wird vorgelegt, geändert, genehmigt, und danach gilt wieder der Modus von vorher', async () => {
  await mitRunner('planen', async ({ runner, ordner, anfragen, offene, frage, ergebnisse, spiele, fertig }) => {
    const a = await runner.neuesGespraech({ titel: 'planen', ordner });
    await runner.aendereGespraech(a.id, { modus: 'fragen' });
    const g = await runner.aendereGespraech(a.id, { modus: 'planen' });
    assert.deepEqual([g.meta.modus, g.meta.modusDavor], ['planen', 'fragen']);
    const PLAN = '# Notiz anlegen\n\n1. `notiz.md` schreiben\n2. Inhalt prüfen';
    await spiele(a.id, [
      ['write', { path: 'notiz.md', content: 'zu früh' }],
      ['bash', { command: 'mkdir neu' }],
      ['hintergrund_starten', { befehl: 'make' }],
      ['bash', { command: 'ls -la' }],
      ['plan_vorlegen', { plan: PLAN }],
    ]);
    await fertig(a.id, 1);
    const r = await ergebnisse(a.id);
    assert.deepEqual(r.map((m) => !!m.isError), [true, true, true, false, false]);
    assert.match(textVon(r[0]), /PLAN-MODUS: Datei schreiben: notiz\.md ändert etwas[\s\S]*plan_vorlegen/);
    assert.match(textVon(r[1]), /PLAN-MODUS: Befehl ausführen: mkdir neu/);
    assert.match(textVon(r[2]), /PLAN-MODUS: Befehl ausführen \(im Hintergrund\): make/);
    assert.equal(existsSync(join(ordner, 'notiz.md')), false);
    assert.equal(existsSync(join(ordner, 'neu')), false);
    assert.match(textVon(anfragen[0].messages.at(-1)), /^\[Modus der Sitzung: planen\]/);
    // der Plan liegt als Karte vor: kein wartender Aufruf, der Zug ist zu Ende
    const p = await frage();
    assert.deepEqual([p.art, p.plan, p.aktion, p.wartet ?? false, p.befehl], ['plan', PLAN, 'Notiz anlegen', false, null]);
    const karte = (await runner.ansicht(a.id, { voll: true })).entries.find((e) => e.kind === 'fyos.freigabe');
    assert.deepEqual([karte.data.art, karte.data.plan], ['plan', PLAN]);

    // „Ändern“ braucht eine Notiz; der Modus bleibt, der Agent bekommt die Anmerkung
    await assert.rejects(runner.entscheideFreigabe(p.id, { entscheidung: 'geaendert' }), /braucht eine Notiz/);
    await runner.entscheideFreigabe(p.id, { entscheidung: 'geaendert', notiz: 'bitte mit Datum' });
    await fertig(a.id, 2);
    assert.equal((await runner.gespraech(a.id)).meta.modus, 'planen');
    assert.ok(anfragen.some((c) => /will den Plan .* anders: bitte mit Datum/.test(textVon(c.messages.at(-1)))));
    // die Antwort auf den Plan schreibt der Runner, nicht der Mensch: so steht es am Eintrag (die Oberfläche zeigt eine Zeile)
    const vomRunner = (await runner.ansicht(a.id, { voll: true })).entries.filter((e) => e.kind === 'fyos.mensch').map((e) => [e.data.von, e.data.kurz ?? null]);
    assert.deepEqual(vomRunner, [['mensch', null], ['runner', 'Plan: Änderung gewünscht']]);

    // neuer Plan, genehmigt: zurück in den Modus von vorher (fragen), mit der Notiz dazu in derselben Nachricht
    await spiele(a.id, [['plan_vorlegen', { plan: `${PLAN}\n3. Datum ergänzen`, titel: 'Notiz mit Datum' }]]);
    await fertig(a.id, 3);
    const q = await frage();
    assert.equal(q.aktion, 'Notiz mit Datum');
    await runner.entscheideFreigabe(q.id, { entscheidung: 'erteilt' });
    await fertig(a.id, 4);
    const danach = await runner.gespraech(a.id);
    assert.equal(danach.meta.modus, 'fragen');
    const antwort = anfragen.map((c) => textVon(c.messages.at(-1))).find((t) => t.includes('ist genehmigt'));
    assert.match(antwort, /Der Plan pl-[0-9a-f-]+ \(„Notiz mit Datum“\) ist genehmigt[\s\S]*\[Modus der Sitzung: fragen\]/);
    assert.equal((await runner.gespraeche()).find((x) => x.id === a.id).modus, 'fragen', 'auch die Liste nennt den neuen Modus');
    assert.deepEqual(await offene(), []);

    // der Mensch kann beim Genehmigen einen Modus wählen
    await runner.aendereGespraech(a.id, { modus: 'planen' });
    await spiele(a.id, [['plan_vorlegen', { plan: PLAN }]]);
    await fertig(a.id, 5);
    await runner.entscheideFreigabe((await frage()).id, { entscheidung: 'erteilt', modus: 'umgehen' });
    await fertig(a.id, 6);
    assert.equal((await runner.gespraech(a.id)).meta.modus, 'umgehen');
  });
});

test('fragen: vor jeder Änderung entscheidet der Mensch; lesende Aufrufe laufen, eine Art lässt sich für die Sitzung erlauben', async () => {
  await mitRunner('fragen', async ({ runner, ordner, offene, frage, ergebnisse, spiele, fertig }) => {
    const a = await runner.neuesGespraech({ titel: 'fragen', ordner, modus: 'fragen' });
    await spiele(a.id, [['bash', { command: 'ls' }], ['write', { path: 'eins.txt', content: 'eins' }], ['write', { path: 'zwei.txt', content: 'zwei' }], ['bash', { command: 'mkdir ordner-neu' }]]);
    const f = await frage();
    assert.deepEqual([f.wartet, f.regel, f.sitzungMoeglich, f.risiko, f.zerstoererisch, f.aktion], [true, 'datei', true, 'low', false, 'Datei schreiben: eins.txt']);
    assert.match(f.kontext, /Modus „fragen“/);
    assert.equal((await ergebnisse(a.id)).length, 1, 'ls lief ohne Frage');
    assert.equal(existsSync(join(ordner, 'eins.txt')), false);
    await runner.entscheideFreigabe(f.id, { entscheidung: 'erteilt', sitzung: true });
    // die zweite Datei fragt nicht mehr; der Befehl ist eine andere Art und fragt
    const b = await bis(async () => (await offene()).find((x) => x.regel === 'befehl:mkdir') ?? null, 'Rückfrage zum Befehl');
    assert.deepEqual([readFileSync(join(ordner, 'eins.txt'), 'utf8'), readFileSync(join(ordner, 'zwei.txt'), 'utf8')], ['eins', 'zwei']);
    assert.deepEqual([b.befehl, b.aktion], ['mkdir ordner-neu', 'Befehl ausführen']);
    await runner.entscheideFreigabe(b.id, { entscheidung: 'abgelehnt' });
    await fertig(a.id, 1);
    assert.equal(existsSync(join(ordner, 'ordner-neu')), false);
    const letzte = (await ergebnisse(a.id)).at(-1);
    assert.equal(letzte.isError, true);
    assert.match(textVon(letzte), /Befehl ausführen: mkdir ordner-neu: vom Menschen abgelehnt/);
    assert.deepEqual((await runner.harness.snapshot(AgentMeta, a.id, CTX)).erlaubnisse, ['datei']);

    // Zerstörendes im Modus fragen: eine Frage genügt (die Wache fragt nach der Zustimmung nicht noch einmal)
    await spiele(a.id, [['bash', { command: 'git branch -D gibt-es-nicht; echo lief > drei.txt' }]]);
    const g = await frage();
    assert.equal(g.regel, 'befehl:git');
    await runner.entscheideFreigabe(g.id, { entscheidung: 'erteilt' });
    await fertig(a.id, 2);
    assert.equal(existsSync(join(ordner, 'drei.txt')), true);
    assert.deepEqual(await offene(), []);
    assert.equal((await runner.freigaben()).length, 3, 'drei Rückfragen insgesamt, keine doppelte');

    // Ein Befehl, der länger ist, als eine Freigabe festhält, wird nicht erfragt: der Mensch sähe nur den Anfang
    await spiele(a.id, [['bash', { command: `echo ${'x'.repeat(4100)} > lang.txt` }]]);
    await fertig(a.id, 3);
    const lang = (await ergebnisse(a.id)).at(-1);
    assert.equal(lang.isError, true);
    assert.match(textVon(lang), /RÜCKFRAGE: Der Befehl ist länger als 4000 Zeichen[\s\S]*Skriptdatei/);
    assert.equal(existsSync(join(ordner, 'lang.txt')), false);
    assert.equal((await runner.freigaben()).length, 3, 'dafür entsteht keine Rückfrage');
  });
});

test('Datei mit Zugangsdaten: Schreiben fragt den Menschen (keine Sackgasse), im Modus „umgehen“ läuft es', async () => {
  await mitRunner('zugang', async ({ runner, ordner, offene, frage, ergebnisse, spiele, fertig }) => {
    const a = await runner.neuesGespraech({ titel: 'zugang', ordner });
    // die Datei ist eine Attrappe im Testordner; ihr Name trifft die Regel für Zugangsdaten
    await spiele(a.id, [['write', { path: 'probe.env', content: 'BEISPIEL=1\n' }]]);
    const f = await frage();
    assert.deepEqual([f.aktion, f.regel, f.risiko, f.werkzeug, f.befehl, f.sitzungMoeglich], ['Datei schreiben: probe.env', 'regel:zugangsdaten-pfad', 'high', 'write', null, true]);
    assert.match(f.kontext, /Die Wache hat diesen Aufruf angehalten: Die Datei enthält Zugangsdaten oder Geheimnisse\./);
    await runner.entscheideFreigabe(f.id, { entscheidung: 'abgelehnt' });
    await fertig(a.id, 1);
    assert.equal(existsSync(join(ordner, 'probe.env')), false);
    assert.match(textVon((await ergebnisse(a.id)).at(-1)), /WACHE: Die Datei enthält Zugangsdaten oder Geheimnisse: vom Menschen abgelehnt/);

    await spiele(a.id, [['write', { path: 'probe.env', content: 'BEISPIEL=1\n' }]]);
    await runner.entscheideFreigabe((await frage()).id, { entscheidung: 'erteilt' });
    await fertig(a.id, 2);
    assert.equal(readFileSync(join(ordner, 'probe.env'), 'utf8'), 'BEISPIEL=1\n');

    await runner.aendereGespraech(a.id, { modus: 'umgehen' });
    await spiele(a.id, [['write', { path: 'zweite.env', content: 'BEISPIEL=2\n' }]]);
    await fertig(a.id, 3);
    assert.equal(readFileSync(join(ordner, 'zweite.env'), 'utf8'), 'BEISPIEL=2\n');
    assert.deepEqual(await offene(), []);
  });
});

test('Gründe der Wache im lokalen Einstieg: neutral für jede eingebaute Regel; eine eigene Regel behält ihren Text', () => {
  const lokal = Object.fromEntries(STANDARD_REGELN.regeln.map((r) => [r.id, grundFuer({ regel: r.id, grund: r.grund }, true)]));
  assert.deepEqual(lokal, {
    'zugangsdaten-pfad': 'Die Datei enthält Zugangsdaten oder Geheimnisse',
    'knoten-neustart': 'Neustart, Herunterfahren oder Upgrade des Rechners entscheidet der Mensch',
    'zugangsdaten-befehl': 'Der Befehl berührt Zugangsdaten',
    'rechte-erhoehen': 'Der Befehl läuft mit erhöhten Rechten (sudo)',
    'force-push': 'Force-Push verwirft fremde Commits',
    'rekursiv-loeschen': 'Rekursives Löschen entscheidet der Mensch',
    'branch-loeschen': 'Einen Zweig löschen entscheidet der Mensch',
    'lokal-verwerfen': 'Verwirft lokale Änderungen',
    'cluster-loeschen': 'Löschen oder Leeren im Cluster entscheidet der Mensch',
    'dienste-umstellen': 'Dienste umstellen ändert das System und entscheidet der Mensch',
  });
  // ohne `lokal` bleibt der Wortlaut der Regel, Zeichen für Zeichen
  for (const r of STANDARD_REGELN.regeln) assert.equal(grundFuer({ regel: r.id, grund: r.grund }, false), r.grund);
  assert.equal(grundFuer({ regel: 'branch-loeschen', grund: 'Eigener Text aus der Regeldatei' }, true), 'Eigener Text aus der Regeldatei');
  assert.equal(grundFuer({ regel: 'eigene-regel', grund: 'Eigener Grund' }, true), 'Eigener Grund');
  assert.equal(begruendung({ regel: 'zugangsdaten-pfad', grund: STANDARD_REGELN.regeln[0].grund, aktion: 'blockieren' }, { lokal: true }), 'Die Datei enthält Zugangsdaten oder Geheimnisse. Nicht erlaubt.');
  assert.match(hinweisText({ regel: 'rechte-erhoehen', grund: 'Rechteerhöhung ist im Dienst gesperrt', aktion: 'blockieren' }, { lokal: true }), /^Wache: Der Befehl läuft mit erhöhten Rechten \(sudo\)\. Das ist nur ein Hinweis, der Aufruf lief\.$/);
});

test('Neustart während einer Rückfrage: der Aufruf wartet danach weiter auf dieselbe Freigabe und läuft nach der Zustimmung', async () => {
  const name = 'neustart';
  const ordner = join(tmp, name, 'projekt');
  mkdirSync(ordner, { recursive: true });
  const bauen = async () => {
    const cfg = durableKonfiguration(
      { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
      { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, name, 'fyos.sqlite'), security: { token: TOKEN } } },
    );
    const bahnen = [...new Set([cfg.pi_durable.model.default, cfg.pi_durable.model.max].filter(Boolean))];
    const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: bahnen.map((id) => ({ id })) });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(
      Array.from({ length: 10 }, () => (context) =>
        context.messages.at(-1).role === 'toolResult'
          ? fauxAssistantMessage('ENDE')
          : fauxAssistantMessage([fauxToolCall('bash', { command: 'git branch -D gibt-es-nicht; echo lief > marke.txt' })], { stopReason: 'toolUse' }),
      ),
    );
    const runner = new Runner(cfg, { models });
    await runner.start();
    return runner;
  };
  let runner = await bauen();
  let id;
  let freigabe;
  try {
    const a = await runner.neuesGespraech({ titel: 'neustart', ordner });
    id = a.id;
    await runner.sende(id, 'bitte');
    freigabe = (await bis(async () => ((await runner.freigaben()).some((f) => f.status === 'offen') ? runner.freigaben() : null), 'Rückfrage'))[0];
  } finally {
    await runner.close().catch(() => {});
  }
  runner = await bauen();
  try {
    await warte(600);
    const offen = (await runner.freigaben()).filter((f) => f.status === 'offen');
    assert.deepEqual(offen.map((f) => f.id), [freigabe.id], 'dieselbe Freigabe, keine zweite');
    assert.equal(existsSync(join(ordner, 'marke.txt')), false);
    await runner.entscheideFreigabe(freigabe.id, { entscheidung: 'erteilt' });
    await bis(() => existsSync(join(ordner, 'marke.txt')), 'der Befehl lief nach dem Neustart');
    await bis(async () => modelle((await runner.ansicht(id, { voll: true })).entries).some((m) => m.role === 'assistant' && textVon(m) === 'ENDE'), 'Schlusswort');
    assert.equal((await runner.freigaben()).length, 1);
  } finally {
    await runner.close().catch(() => {});
  }
});

test('Modus über die API: anlegen, ändern, Liste; Unbekanntes ist 400, und der volle Runner kennt keinen Modus', async () => {
  mkdirSync(join(tmp, 'api'), { recursive: true });
  const cfg = durableKonfiguration(
    { FYOS_RUNNER_ORDNER_ERLAUBT: tmp, FYOS_RUNNER_PROAKTIV: '0' },
    { arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'api', 'fyos.sqlite'), security: { token: TOKEN } } },
  );
  const start = async (c) => {
    const faux = fauxProvider({ provider: c.pi_durable.model.provider, models: [{ id: 'hausmodell' }, { id: 'hausmodell-max' }] });
    const models = createModels();
    models.setProvider(faux.provider);
    const hub = { konfiguriert: false, aufrufen: async () => ({ ok: true, result: {} }), melden: async () => ({ ok: true }), bereicheMelden: async () => ({ ok: true }), gesundheit: async () => ({ ok: true }), suchen: async () => [], schema: async () => ({}) };
    const runner = new Runner(c, c.pi_durable.lokal ? { models } : { models, hub });
    await runner.start();
    const server = erstelleServer({ runner, cfg: c });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const basis = `http://127.0.0.1:${server.address().port}`;
    const rufe = async (methode, pfad, body) => {
      const r = await fetch(basis + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    return { runner, server, rufe };
  };
  const lokal = await start(cfg);
  try {
    const neu = await lokal.rufe('POST', '/api/gespraeche', { titel: 'mit Modus', modus: 'planen' });
    assert.equal(neu.status, 201, JSON.stringify(neu.json));
    assert.equal(neu.json.gespraech.meta.modus, 'planen');
    const id = neu.json.gespraech.id;
    assert.equal((await lokal.rufe('POST', '/api/gespraeche', { titel: 'x', modus: 'gibtsnicht' })).status, 400);
    const eintrag = async () => (await lokal.rufe('GET', '/api/gespraeche')).json.gespraeche.find((g) => g.id === id);
    assert.equal((await eintrag()).modus, 'planen');
    const p = await lokal.rufe('PATCH', `/api/gespraech/${id}`, { modus: 'umgehen' });
    assert.deepEqual([p.status, p.json.gespraech.meta.modus], [200, 'umgehen']);
    assert.deepEqual(p.json.gespraech.agent, neu.json.gespraech.agent, 'ein Moduswechsel stellt den Agenten nicht um');
    assert.equal((await eintrag()).modus, 'umgehen');
    const falsch = await lokal.rufe('PATCH', `/api/gespraech/${id}`, { modus: 'alles' });
    assert.equal(falsch.status, 400);
    assert.match(JSON.stringify(falsch.json), /Unbekannter Modus/);
    assert.equal((await eintrag()).modus, 'umgehen');
    // ohne Angabe ist eine Sitzung frei, und die Vorgabe steht nicht im Register
    const frei = await lokal.rufe('POST', '/api/gespraeche', { titel: 'ohne' });
    assert.equal((await lokal.rufe('GET', '/api/gespraeche')).json.gespraeche.find((g) => g.id === frei.json.gespraech.id).modus, 'frei');
  } finally {
    lokal.server.closeAllConnections?.();
    await new Promise((ok) => lokal.server.close(ok));
    await lokal.runner.close().catch(() => {});
  }
  const vollCfg = konfigurationLaden(
    { hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } }, pi_durable: { storage: join(tmp, 'api', 'voll.sqlite'), security: { token: TOKEN }, proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } },
    {},
  );
  const voll = await start(vollCfg);
  try {
    const neu = await voll.rufe('POST', '/api/gespraeche', { titel: 'voll' });
    const p = await voll.rufe('PATCH', `/api/gespraech/${neu.json.gespraech.id}`, { modus: 'umgehen' });
    assert.equal(p.status, 400);
    assert.match(JSON.stringify(p.json), /nur im lokalen Einstieg/);
    assert.equal('modus' in (await voll.rufe('GET', '/api/gespraeche')).json.gespraeche[0], false, 'die Liste des vollen Runners bleibt, wie sie war');
  } finally {
    voll.server.closeAllConnections?.();
    await new Promise((ok) => voll.server.close(ok));
    await voll.runner.close().catch(() => {});
  }
});
