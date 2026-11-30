/**
 * Wissen-Vorabruf: Bei Arbeits- und Alarmzügen und bei Besitzer' Textnachrichten sucht der Runner selbst (Nr. 832, 1109), dazu zu Aufträgen an Kinder.
 * Im Schatten bekommt der Zug nichts und wartet nicht, ein Fehler hält nie einen Zug auf, Sprache löst keine Suche aus, Zugänge gehen nicht in die Frage.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockAus, frageAusAuftrag, frageAusNachricht, GEHEIM, KOPF_AUFTRAG, suchbegriff, vorabFuerAuftrag, WissenVorab } from '../src/wissenvorab.js';

const alarm = { quelle: 'alarm', stromId: '1-0', text: 'KubeJobFailed: Job failed\nBeschreibung\n(namespace=fyos, pod=serving-toks-canary-1)' };
const arbeit = { quelle: 'zeitplan', stromId: 'a-1', text: 'Arbeitsschleife: Vorgang INC-4593 („FM-01: enp9s0 PCIe“) liegt bei dir seit 3 Tagen.' };
const nachricht = (text, extra = {}) => ({ quelle: 'matrix', klasse: 'max', stromId: 'm-1', text, ...extra });
const FRAGE = 'Wie rolle ich ein neues Hub-Bild aus und wo ziehe ich den Digest nach?';
const treffer = [
  { titel: 'FM-01 ist ein PCIe-Abwurf', kennung: 'docs/current/HAUPTSERVER-NETZ.md#fm-01', stand: '2026-08-11', reife: 'feldnotiz', auszug: 'x'.repeat(500) },
  { titel: 'Zwei', kennung: 'skill:hauptserver' },
  { titel: 'Drei', kennung: 'INS-2026-08-12-in-progress' },
  { titel: 'Vier' },
];

function hub(antwort) {
  const fragen = [];
  return {
    fragen,
    aufrufen: async (tool, args, opt) => {
      fragen.push({ tool, args, opt });
      if (antwort instanceof Error) throw antwort;
      return typeof antwort === 'function' ? antwort(args) : antwort;
    },
  };
}
const warte = () => new Promise((fertig) => setImmediate(fertig));

test('Suchbegriff: Alarmname und Ort, Vorgang und Titel, Besitzer\' inhaltliche Textnachricht; sonst nichts', () => {
  assert.equal(suchbegriff(alarm), 'KubeJobFailed fyos serving-toks-canary-1');
  assert.equal(suchbegriff(arbeit), 'INC-4593 FM-01: enp9s0 PCIe');
  assert.equal(suchbegriff({ quelle: 'alarm', text: 'Behoben: KubeJobFailed: x' }), null);
  assert.equal(suchbegriff(nachricht(FRAGE)), FRAGE);
  assert.equal(suchbegriff(nachricht(FRAGE, { quelle: 'web' })), FRAGE);
  assert.equal(suchbegriff(nachricht(FRAGE, { quelle: 'mensch' })), FRAGE);
  // Sprache nie (Grundsatz Alex: der Satz ginge als Frage ins Audit-Log), auch nicht als Matrix-Eingang mit Bezug stimme
  assert.equal(suchbegriff(nachricht(FRAGE, { quelle: 'web', bezug: 'stimme' })), null);
  assert.equal(suchbegriff(nachricht(FRAGE, { quelle: 'sprache' })), null);
  // nicht von Besitzer, zu kurz, Befehl, Freigabe-Antwort der App, Maschinentext
  assert.equal(suchbegriff(nachricht(FRAGE, { klasse: 'hintergrund' })), null);
  assert.equal(suchbegriff(nachricht('hallo')), null);
  assert.equal(suchbegriff(nachricht('ja mach das bitte')), null);
  assert.equal(suchbegriff(nachricht('/live aus und dann bitte weiter arbeiten')), null);
  assert.equal(suchbegriff(nachricht('{"id":"fr-1","entscheidung":"erteilt"}', { quelle: 'web', von: 'app-freigabe' })), null);
  assert.equal(suchbegriff({ quelle: 'max', text: 'Arbeitsschleife: Vorgang X („y“)', klasse: 'max' }), null);
});

test('Zugänge gehen nicht in die Frage, gewöhnliche Wörter, Pfade und kurze Kennungen bleiben', () => {
  const f = frageAusNachricht(nachricht('Trag bitte den Schlüssel sk-abc123def456ghi789jkl in die Konfiguration des Hubs ein'));
  assert.ok(!f.includes('sk-abc123') && f.includes('Konfiguration des Hubs'));
  assert.ok(!frageAusNachricht(nachricht('Das Passwort: Sommer2026!geheim gilt für den neuen Zugang zum Testserver')).includes('Sommer2026'));
  assert.ok(!frageAusNachricht(nachricht('Der Hub läuft mit sha256:c2353116c0055e2ae426e713f84b8f62ec909a70bc6627ab1064b4b73dbb741b, prüf das')).includes('c2353116c0055e2a'));
  assert.ok(!frageAusNachricht(nachricht('Nimm token=ZmFrZS1rZXktZmFrZS1rZXk für den Abruf der Wetterdaten im Plugin')).includes('ZmFrZS1rZXk'));
  const pfad = 'Schau dir deploy/runner/pi-durable/src/wissenvorab.js und INC-4593 an, Commit 3477de1f5';
  assert.equal(frageAusNachricht(nachricht(pfad)), pfad);
  assert.equal(frageAusNachricht(nachricht('token: abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL bitte')), null); // danach zu kurz
  assert.equal(GEHEIM.global, true);
});

test('Block: höchstens drei Treffer, Adressen ganz, Auszüge gekürzt, jede Kennung als Adresse', () => {
  const b = blockAus(treffer);
  assert.match(b, /kann veraltet sein/);
  assert.match(b, /^- FM-01 ist ein PCIe-Abwurf \(2026-08-11\) \[docs\/current\/HAUPTSERVER-NETZ\.md#fm-01\] feldnotiz: x+…$/m);
  assert.match(b, /^- Zwei \[skill:hauptserver\]$/m);
  assert.match(b, /^- Drei \[INS-2026-08-12-in-progress\]$/m); // seit 27.11.2026 öffnet wissen.lesen auch INS-… (Nr. 1300)
  assert.ok(!b.includes('nicht zu öffnen'));
  assert.ok(!b.includes('Vier'));
  assert.ok(b.length <= 900);
  assert.equal(blockAus([]), '');
  assert.equal(blockAus(null), '');
  // lange Adressen: alle bleiben ganz, die Auszüge teilen sich den Rest
  const lang = [0, 1, 2].map((i) => ({ titel: `Nachtrag ${i}: Paket und Bild gebaut`, kennung: `docs/current/HUB-PLUGINS-AUSROLLUNG.md#nachtrag-${i}-paket-und-bild`, auszug: 'wort '.repeat(60) }));
  const l = blockAus(lang);
  assert.ok(l.length <= 900);
  for (const t of lang) assert.ok(l.includes(`[${t.kennung}]: wort`), t.kennung);
});

test('An: Der Zug bekommt den Block; der Vorabruf sucht als eigener Aufrufer mit Art abfrage', async () => {
  const h = hub({ ok: true, result: { treffer } });
  const v = new WissenVorab({ modus: 'an', hub: h });
  assert.match(await v.fuerZug(arbeit), /FM-01 ist ein PCIe-Abwurf/);
  assert.equal(h.fragen[0].tool, 'wissen.suchen');
  assert.equal(h.fragen[0].opt.timeoutMs, 1500);
  assert.deepEqual(h.fragen[0].opt.kopf, { 'X-Hub-Caller': 'persona-vorab', 'X-Hub-Art': 'abfrage' });
  assert.equal(v.zustand().mit_treffern, 1);
  assert.equal(v.zustand().aufrufer, 'persona-vorab');
  assert.equal(new WissenVorab({ modus: 'an', hub: h, agent: 'paula' }).aufrufer, 'paula-vorab');
});

test('Abgelöstes kommt nicht in den Block', async () => {
  const h = hub({ ok: true, result: { treffer: [{ titel: 'Alt', kennung: 'skill:alt', reife: 'abgeloest' }, ...treffer] } });
  assert.ok(!(await new WissenVorab({ modus: 'an', hub: h }).fuerZug(arbeit)).includes('Alt'));
});

test('Besitzer\' Nachrichten: dieselbe Fundstelle höchstens alle 6 h; Alarm und Arbeitszug bekommen sie jedes Mal', async () => {
  let uhr = 1_000_000;
  const h = hub({ ok: true, result: { treffer } });
  const v = new WissenVorab({ modus: 'an', hub: h, jetzt: () => uhr });
  const erst = await v.fuerZug(nachricht(FRAGE));
  assert.match(erst, /FM-01/);
  const zweit = await v.fuerZug(nachricht('Und wie war das nochmal mit dem Digest im Spiegel-Job?'));
  assert.ok(!zweit.includes('FM-01') && !zweit.includes('Zwei') && !zweit.includes('Drei'), 'die drei schon gezeigten fallen weg');
  assert.match(zweit, /^- Vier$/m, 'der nächste rückt nach');
  assert.equal(v.zustand().wiederholt, 3);
  assert.match(await v.fuerZug(arbeit), /FM-01/, 'ein Arbeitszug bekommt sie trotzdem');
  uhr += 6 * 3600 * 1000 + 1;
  assert.match(await v.fuerZug(nachricht(FRAGE)), /FM-01/, 'nach 6 h wieder');
  assert.equal(v.zustand().nachrichten, 3);
});

test('Auftrag an ein Kind: Treffer im Modus an, sonst nichts; ohne registrierten Vorabruf leer', async () => {
  const h = hub({ ok: true, result: { treffer } });
  WissenVorab.loesen();
  assert.equal(await vorabFuerAuftrag('Prüfe die Qdrant-Sammlungen auf nomic und EG2'), '');
  const v = new WissenVorab({ modus: 'an', hub: h, registrieren: true });
  const b = await vorabFuerAuftrag('Prüfe die Qdrant-Sammlungen auf nomic und EG2');
  assert.ok(b.startsWith(KOPF_AUFTRAG));
  assert.equal(h.fragen.at(-1).args.q, 'Prüfe die Qdrant-Sammlungen auf nomic und EG2');
  assert.equal(await vorabFuerAuftrag('kurz'), '');
  assert.equal(v.zustand().auftraege, 1);
  new WissenVorab({ modus: 'schatten', hub: h, registrieren: true });
  assert.equal(await vorabFuerAuftrag('Prüfe die Qdrant-Sammlungen auf nomic und EG2'), '', 'im Schatten bekommt das Kind nichts');
  new WissenVorab({ modus: 'an', hub: hub(new Error('weg')), registrieren: true });
  assert.equal(await vorabFuerAuftrag('Prüfe die Qdrant-Sammlungen auf nomic und EG2'), '', 'Fehler: leer');
  WissenVorab.loesen();
  // Das Beispiel-Token entsteht erst hier: Als ganzes Wort in der Datei hält es die Sauberkeitsprüfung des Abzugs
  // (tools/sauber.py in fle-durable und fyos-agent, Geheimnis-Muster) für echt.
  const beispielToken = ['ghp', 'abcdefghijklmnop1234'].join('_');
  assert.equal(frageAusAuftrag(`Lies den Schlüssel ${beispielToken} und prüfe die Rechte am Repo`), 'Lies den Schlüssel und prüfe die Rechte am Repo');
});

test('Schatten: Der Zug bekommt nichts, das Protokoll nennt Frage und Treffer, bei Besitzer nur die Länge', async () => {
  const zeilen = [];
  const h = hub({ ok: true, result: { treffer } });
  const v = new WissenVorab({ modus: 'schatten', hub: h, log: (z) => zeilen.push(z) });
  assert.equal(await v.fuerZug(alarm), '');
  await warte();
  assert.match(zeilen[0], /Schatten ein=1-0 frage="KubeJobFailed fyos serving-toks-canary-1".*treffer=docs\/current\/HAUPTSERVER-NETZ\.md#fm-01, skill:hauptserver/);
  assert.equal(await v.fuerZug(nachricht(FRAGE)), '');
  await warte();
  assert.match(zeilen[1], new RegExp(`Schatten ein=m-1 nachricht zeichen_frage=${FRAGE.length} `));
  assert.ok(!zeilen[1].includes('Hub-Bild'));
  assert.equal(v.zustand().gefragt, 2);
});

test('Ein Fehler des Hubs hält keinen Zug auf', async () => {
  for (const antwort of [new Error('kaputt'), { ok: false, fehler: 'nein' }]) {
    const v = new WissenVorab({ modus: 'an', hub: hub(antwort) });
    assert.equal(await v.fuerZug(arbeit), '');
    assert.equal(v.zustand().fehler, 1);
    assert.ok(v.zustand().letzter_fehler);
    const s = new WissenVorab({ modus: 'schatten', hub: hub(antwort), log: () => assert.fail('kein Protokoll bei Fehler') });
    assert.equal(await s.fuerZug(arbeit), '');
    await warte();
  }
});

test('Aus ist die Vorgabe, und ohne Hub bleibt es aus', async () => {
  const h = hub({ ok: true, result: { treffer } });
  assert.equal(await new WissenVorab({ hub: h }).fuerZug(arbeit), '');
  assert.equal(await new WissenVorab({ hub: h }).fuerAuftrag('Prüfe die Qdrant-Sammlungen auf nomic und EG2'), '');
  assert.equal(h.fragen.length, 0);
  assert.equal(new WissenVorab({ modus: 'an', hub: null }).modus, 'aus');
});
