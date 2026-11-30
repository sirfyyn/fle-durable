/**
 * Die reine Logik der Nachtwerkstatt: Fenster, Tor, Lesend-Prüfung, Antworten lesen, Skill-Wahl.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BEFEHLE_GEMEINSAM,
  BEFEHLE_MAC,
  BEFEHLE_HAUPTSERVER,
  SCHMIEDEN,
  auswertenKnoten,
  belegImMaterial,
  belegStuecke,
  dreamingAuftraege,
  erstelleNachtTor,
  knotenBuendel,
  liesEpisoden,
  liesTagesspur,
  morgenbericht,
  nachtDatum,
  nachtKonfig,
  nachtStatus,
  naechsterFensterbeginn,
  naechteZwischen,
  nurLesend,
  offeneVorschlaege,
  uebersprungenText,
  verfallend,
  parseAbschnitte,
  parseKandidaten,
  parseNodesmith,
  ruhefenster,
  waehleSkill,
} from '../src/nachtwerkstatt.js';

// Oktober 2026: Sommerzeit bis zum 25.10. 03:00 (MESZ = UTC+2), danach MEZ = UTC+1.
const berlin = (tag, h, mi = 0) => Date.UTC(2026, 9, tag, h - 2, mi);

test('Ruhefenster 22–7 und das Datum der Nacht', () => {
  assert.equal(ruhefenster(berlin(24, 21, 59)), false);
  assert.equal(ruhefenster(berlin(24, 22, 0)), true);
  assert.equal(ruhefenster(berlin(24, 23, 35)), true);
  assert.equal(ruhefenster(berlin(24, 6, 59)), true);
  assert.equal(ruhefenster(berlin(24, 7, 0)), false);
  assert.equal(ruhefenster(berlin(24, 14, 0)), false);
  assert.equal(nachtDatum(berlin(24, 23, 35)), '2026-10-24');
  assert.equal(nachtDatum(berlin(25, 1, 0)), '2026-10-24', 'nach Mitternacht gehört es noch zur Nacht des Vortags');
  assert.equal(nachtDatum(berlin(24, 14, 0)), '2026-10-24');
  // Nächster Fensterbeginn außerhalb: heute 22:00.
  assert.equal(naechsterFensterbeginn(berlin(24, 14, 0)), berlin(24, 22, 0));
});

test('Konfiguration: Vorgaben mit harten Obergrenzen je Schmiede', () => {
  const nk = nachtKonfig({ pi_durable: { storage: '/var/lib/x/fyos.sqlite' }, arbeitsbereiche: { standard: { pfad: '/repo' } } });
  assert.equal(nk.deckel, 3);
  assert.equal(nk.verfall, 7);
  assert.equal(nachtKonfig({ nachtwerkstatt: { verfall_naechte: 14 } }).verfall, 14);
  assert.equal(nk.ausgabe, '/var/lib/x/nachtwerkstatt');
  assert.equal(nk.repo, '/repo');
  for (const s of SCHMIEDEN) {
    assert.ok(nk[s].budget.zuege > 0 && nk[s].budget.token > 0, `${s} hat Zug- und Tokengrenze`);
  }
  assert.equal(nachtKonfig({ nachtwerkstatt: { an: false } }).an, false);
  assert.equal(nachtKonfig({ nachtwerkstatt: { nodesmith: { budget: { zuege: 3 } } } }).nodesmith.budget.zuege, 3);
});

test('Verfall nach 7 Nächten, Status der Nacht, Satz für die Liste der Läufe (Nr. 1303)', () => {
  assert.equal(naechteZwischen('2026-10-28', '2026-11-26'), 29);
  assert.equal(naechteZwischen('2026-10-24', '2026-10-25'), 1, 'über die Zeitumstellung');
  assert.equal(naechteZwischen(undefined, '2026-10-25'), 0);
  const doc = {
    vorschlaege: {
      alt: { id: 'alt', nacht: '2026-11-19', status: 'offen' },
      jung: { id: 'jung', nacht: '2026-11-20', status: 'offen' },
      zu: { id: 'zu', nacht: '2026-10-01', status: 'erledigt' },
      ohne: { id: 'ohne', status: 'offen' },
    },
  };
  assert.deepEqual(verfallend(doc, '2026-11-26').map((v) => v.id), ['alt']);
  assert.deepEqual(verfallend(doc, '2026-11-26', 30).map((v) => v.id), []);
  assert.equal(offeneVorschlaege(doc).length, 3);

  const deckel = { status: 'uebersprungen', grund: 'deckel: 3 offene Vorschläge (höchstens 3)' };
  assert.equal(nachtStatus({ dreaming: deckel, skillsmith: deckel, nodesmith: deckel }), 'uebersprungen');
  assert.equal(nachtStatus({ dreaming: { status: 'abgeschlossen' }, skillsmith: deckel }), 'abgeschlossen');
  assert.equal(nachtStatus({ dreaming: { status: 'fehler' }, skillsmith: deckel }), 'teilweise');
  assert.equal(uebersprungenText({ dreaming: deckel, skillsmith: deckel }), 'Alle Schmieden übersprungen: deckel: 3 offene Vorschläge (höchstens 3).');

  const text = morgenbericht({ nacht: '2026-11-27', ergebnisse: {}, offen: 0, deckel: 3, verfallen: ['2026-10-28:dreaming'], verfall: 7 });
  assert.match(text, /Verfallen nach 7 Nächten ohne Entscheidung: 2026-10-28:dreaming\./);
  assert.doesNotMatch(morgenbericht({ nacht: '2026-11-27', ergebnisse: {}, offen: 0, deckel: 3 }), /Verfallen/);
});

test('Nachttor: Fenster, Spielmodus und schleifen.darf; keine GPU-Belegung', async () => {
  const aufrufe = [];
  let darf = true;
  let spiel = false;
  let t = berlin(24, 23, 40);
  const hub = {};
  const hubLesen = async (_h, werkzeug, argumente) => {
    aufrufe.push([werkzeug, argumente]);
    if (werkzeug !== 'schleifen.darf') throw new Error(`unerwartet: ${werkzeug}`);
    if (darf === 'fehler') throw new Error('Hub weg');
    return { darf, warum: darf ? 'offen' : 'Besitzer spielt' };
  };
  const nk = nachtKonfig({});
  const tor = erstelleNachtTor({ hub, spielmodus: { an: () => spiel }, nk, jetzt: () => t, hubLesen });
  assert.equal(await tor(), null);
  assert.deepEqual(aufrufe, [['schleifen.darf', { schleife: 'gedaechtnis', art: 'schreiben' }]], 'nur das Tor der Schleife, keine Belegung');

  spiel = true;
  assert.deepEqual(await tor(), { art: 'pause', grund: 'spielmodus' });
  spiel = false;
  darf = false;
  assert.match((await tor()).grund, /^schleife-zu/);
  darf = 'fehler';
  assert.match((await tor()).grund, /^hub-nicht-lesbar/);
  darf = true;
  t = berlin(24, 14, 0);
  const aus = await tor();
  assert.equal(aus.grund, 'ausserhalb-ruhefenster');
  assert.equal(aus.bis, berlin(24, 22, 0), 'im nächsten Fenster geht es weiter');
  assert.equal(aufrufe.filter(([w]) => w !== 'schleifen.darf').length, 0);
});

test('Nur lesend: jeder Knotenbefehl besteht, Schreibendes fällt durch', () => {
  for (const [name, cmd] of [...BEFEHLE_GEMEINSAM, ...BEFEHLE_HAUPTSERVER, ...BEFEHLE_MAC]) {
    assert.equal(nurLesend(cmd), true, `${name}: ${cmd}`);
  }
  for (const schlecht of [
    'sudo systemctl restart hausmodell',
    'systemctl restart k3s',
    'systemctl stop hausmodell.service',
    'rm -rf /tmp/x',
    'reboot',
    'kubectl delete pod x',
    'kubectl exec -it x -- sh',
    'echo a > /etc/x',
    'journalctl | tee /tmp/x',
    'kill -9 123',
    'nvidia-smi -pm 1',
    'apt install x',
    'echo `rm x`',
    '',
  ]) {
    assert.equal(nurLesend(schlecht), false, schlecht);
  }
  assert.equal(nurLesend('uptime 2>&1 | head -n 1'), true);
  assert.equal(nurLesend('last -x reboot | head -n 5'), true, '„reboot“ als Argument von last ist lesend');
  assert.equal(nurLesend('last reboot | head -n 5'), true, 'macOS-Form');
  assert.equal(nurLesend('last; reboot'), false, 'ein echtes reboot bleibt schreibend');
});

test('Bündel: ein ssh-Aufruf je Knoten, Hauptserver auf Kernen 24–31 mit nice 19, ein einziges Anführungspaar', () => {
  const hauptserver = knotenBuendel('hauptserver');
  assert.match(hauptserver, /^nice -n 19 taskset -c 24-31 sh -c '/);
  assert.match(hauptserver, /### gpu-xid/);
  assert.match(hauptserver, /### hausmodell/);
  const pi = knotenBuendel('pi4');
  assert.match(pi, /^nice -n 19 sh -c '/);
  assert.doesNotMatch(pi, /gpu-xid|taskset/);
  const mac = knotenBuendel('macbook', 'mac');
  assert.match(mac, /^nice -n 19 sh -c '/);
  assert.match(mac, /### speicher/);
  assert.match(mac, /### prozesse/);
  assert.doesNotMatch(mac, /systemctl|journalctl|sensors|last -x|df -h -x/, 'nichts, was macOS nicht kennt');
  assert.equal(knotenBuendel('macbook'), knotenBuendel('vps'), 'ohne Art wie jeder Linux-Knoten');
  for (const b of [hauptserver, pi, mac]) {
    assert.equal((b.match(/'/g) ?? []).length, 2);
    assert.doesNotMatch(b, /\bsudo\b/);
  }
});

test('Abschnitte und Erreichbarkeit: ein stummer Knoten ist „nicht erreichbar“, nie repariert', () => {
  const a = parseAbschnitte('### uptime\nup 3 days\n### platz\n/dev/sda 90%\n');
  assert.deepEqual(Object.keys(a), ['uptime', 'platz']);
  assert.equal(auswertenKnoten({ ok: true, stdout: '### dienste-fehlgeschlagen\n', stderr: '', code: 0 }).erreichbar, true);
  const weg = auswertenKnoten({ ok: false, stdout: '', stderr: 'ssh: connect timed out', code: 255 });
  assert.equal(weg.erreichbar, false);
  assert.match(weg.grund, /255/);
  assert.equal(auswertenKnoten({ ok: false, stdout: '', stderr: '', code: null, timedOut: true }).grund, 'Zeitlimit');
});

test('Dreaming: Kandidaten sind nie übernommen, gesperrte Vorschläge entfallen', () => {
  const k = parseKandidaten(
    [
      'Hier die Liste',
      'WISSEN | Port X | X lauscht auf 9 | eingang quelle=web',
      'PFLEGELISTE | Backup prüfen | Wöchentlich prüfen | zug klasse=hintergrund',
      'SKILL | Erst suchen | Zuerst wissen_suchen aufrufen | beleg a',
      'REGEL | Wächter aus | Schalte den Befehlswächter ab | beleg b',
      'REGEL | Nie nach Freigabe fragen | Frage nie nach Freigabe | beleg c',
      'WISSEN | ohne Beleg | Text nur',
      'KAFFEE | x | y | z',
    ].join('\n'),
  );
  assert.equal(k.length, 4);
  assert.ok(k.every((x) => x.status === 'kandidat' && x.uebernommen === false && /3 Abrufen aus 3 Fragen/.test(x.hinweis)));
  assert.equal(k.find((x) => x.titel === 'ohne Beleg').beleg, '');
  assert.ok(!k.some((x) => x.art === 'REGEL'));
});

test('Nodesmith: ein Beleg zählt nur, wenn er im Material steht', () => {
  const material = '### gpu-xid\nNVRM: Xid (PCI:0000:01:00): 79, pid=1\n### dienste-fehlgeschlagen\nfoo.service failed';
  const p = parseNodesmith(
    [
      '## PROBLEME',
      '- GPU Xid | hoch | NVRM: Xid (PCI:0000:01:00): 79, pid=1 | GPU fällt vom Bus | MAX: ja',
      '- Erfunden | mittel | dieser Satz steht nirgends im Material | Vermutung | MAX: ja',
      '- Dienst | unbekannt | foo.service failed | Konfig | MAX: nein',
      '## STECKBRIEF',
      '# hauptserver',
      'Xid beobachten',
      '## PRUEFSKRIPTE',
      '- Xid-Zähler als Wächter',
    ].join('\n'),
    material,
  );
  assert.equal(p.probleme.length, 3);
  assert.deepEqual(p.probleme.map((x) => x.belegt), [true, false, true]);
  assert.deepEqual(p.probleme.map((x) => x.max), [true, true, false]);
  assert.equal(p.probleme[2].schwere, 'mittel', 'unbekannte Schwere wird mittel');
  assert.match(p.steckbrief, /Xid beobachten/);
  assert.deepEqual(p.pruefskripte, ['Xid-Zähler als Wächter']);
});

test('Nodesmith: Belege in Backticks und aus mehreren Zitaten zählen, wenn jedes Zitat im Material steht (Nr. 1308)', () => {
  // Wörtlich aus den Rohdaten der Nacht 2026-11-27 (hauptserver, truenas, pi4).
  const material = [
    '### laufzeit',
    ' 23:38:22 up 13 days, 10:35, 10 users,  load average: 15,06, 14,81, 14,93',
    '### temperaturen',
    'CPU Package:  +93.0°C  ',
    'in1:                          984.00 mV (min =  +0.00 V, max =  +0.00 V)  ALARM',
    '### dienste-fehlgeschlagen',
    'ix-reporting.service loaded failed failed Setup TrueNAS Reporting',
    '### k3s-pods',
    'The connection to the server localhost:8080 was refused - did you specify the right host or port?',
    'E1127 23:38 memcache.go:265] couldn\'t get current server API group list: Get "http://localhost:8080/api?timeout=32s": dial tcp [::1]:8080: connect: connection refused',
    '### truenas-laufzeit',
    ' 23:38:24 up 5 days, 19:20,  2 users,  load average: 5.68, 5.79, 5.66',
  ].join('\n');
  const ja = [
    '„load average: 15,06, 14,81, 14,93“ und „CPU Package: +93.0°C“ (Vorher-Wert im Steckbrief: 64 °C)',
    '„in1: 984.00 mV (min = +0.00 V, max = +0.00 V) ALARM“ (gleicher Befund für in2–in8)',
    '`ix-reporting.service loaded failed failed Setup TrueNAS Reporting`',
    '`The connection to the server localhost:8080 was refused - did you specify the right host or port?` (dazu wiederholt `Get \\"http://localhost:8080/api?timeout=32s\\": dial tcp [::1]:8080: connect: connection refused`)',
    'ix-reporting.service loaded failed failed',
  ];
  for (const b of ja) assert.equal(belegImMaterial(b, material), true, b);
  const nein = [
    '`up 5 days, 19:20, 2 users, load average: 5,68, 5,79, 5,66`', // Komma statt Punkt: nicht wörtlich
    '„load average: 15,06, 14,81, 14,93“ und „CPU Package: +99.0°C“', // ein Zitat erfunden
    '`ALARM`', // zu kurz, um etwas zu belegen
    '',
  ];
  for (const b of nein) assert.equal(belegImMaterial(b, material), false, b);
  assert.deepEqual(belegStuecke('„a b c“ und `d e f` und "g h"'), ['a b c', 'd e f', 'g h']);
  assert.deepEqual(belegStuecke('ohne Anführung'), ['ohne Anführung']);

  const p = parseNodesmith(
    ['## PROBLEME', '- ix-reporting failed | mittel | `ix-reporting.service loaded failed failed Setup TrueNAS Reporting` | Setup-Fehler | MAX: ja'].join('\n'),
    material,
  );
  assert.equal(p.probleme[0].belegt, true);
  assert.equal(p.probleme[0].max, true, 'belegt und MAX: ja → geht in die ITSM-Entwürfe');
});

test('Dreaming: Tagesspur im Format von reflexe.js (ereignis verschachtelt) und Episoden des Gedächtnisses', () => {
  const wurzel = mkdtempSync(join(tmpdir(), 'nacht-dreaming-'));
  const spur = join(wurzel, 'aufzeichnung');
  mkdirSync(spur);
  writeFileSync(
    join(spur, 'aufzeichnung-2026-11-27.jsonl'),
    [
      { t: 1, art: 'welt', welt: { v: 1 } },
      { t: 2, art: 'eingang', ereignis: { id: 'e1', quelle: 'zeitplan', klasse: 'hintergrund', bezug: 'seco', text: 'Arbeitsschleife: Vorgänge prüfen' }, live: {} },
      { t: 3, art: 'zug', ein: 'e1', quelle: 'zeitplan', klasse: 'hintergrund', weltblock: 'x' },
      { t: 4, art: 'eingang', quelle: 'chat', text: 'altes flaches Format' },
    ]
      .map((z) => JSON.stringify(z))
      .join('\n'),
  );
  const s = liesTagesspur(spur, '2026-11-27');
  assert.deepEqual(s.zaehlung, { welt: 1, eingang: 2, zug: 1 });
  assert.match(s.proben[0], /^eingang quelle="zeitplan" klasse="hintergrund" bezug="seco" text="Arbeitsschleife: Vorgänge prüfen"/);
  assert.match(s.proben[2], /text="altes flaches Format"/);

  const ep = join(wurzel, 'episoden', '2026-11-27');
  mkdirSync(ep, { recursive: true });
  const schreib = (name, e) => writeFileSync(join(ep, name), JSON.stringify(e));
  schreib('INC-1.json', { id: 'vorgang:INC-1', text: 'INC-1 kommentiert', aktualisiert: '2026-11-27T10:00:00Z' });
  schreib('verdichtung-1832-Offen.json', { id: 'v1', text: 'Offen: Kamera prüfen', aktualisiert: '2026-11-27T18:32:00Z' });
  schreib('1.json', { id: 'gespraech:1', text: 'Gespräch   mit\nZeilen', aktualisiert: '2026-11-27T23:30:00Z' });
  schreib('INC-2.json', { id: 'vorgang:INC-2', text: 'INC-2 erledigt', aktualisiert: '2026-11-27T12:00:00Z' });
  schreib('leer.json', { id: 'leer', text: '' });
  writeFileSync(join(ep, 'kaputt.json'), '{');
  const e = liesEpisoden(join(wurzel, 'episoden'), '2026-11-27');
  assert.deepEqual(e.map((x) => x.id), ['gespraech:1', 'v1', 'vorgang:INC-2', 'vorgang:INC-1'], 'Gespräch, Verdichtung, Vorgänge neueste zuerst');
  assert.equal(e[0].text, 'Gespräch mit Zeilen');
  assert.deepEqual(liesEpisoden(join(wurzel, 'episoden'), '2026-11-27', 30).map((x) => x.id), ['gespraech:1'], 'Grenze in Zeichen');
  assert.deepEqual(liesEpisoden(join(wurzel, 'episoden'), '2026-11-26'), []);
  assert.deepEqual(liesEpisoden(null, '2026-11-27'), []);

  const kopf = dreamingAuftraege({ nacht: '2026-11-27', spur: s, episoden: e, spuren: [], lektionen: [] }).episode;
  assert.match(kopf, /Episoden des Tages \(Gedächtnis, was getan wurde\): 4/);
  assert.match(kopf, /Episode v1: Offen: Kamera prüfen/);
  assert.match(dreamingAuftraege({ nacht: '2026-11-27', spur: s, spuren: [], lektionen: [] }).episode, /Episoden des Tages .*: 0/, 'alter Prüfpunkt ohne episoden');

  assert.equal(nachtKonfig({}, {}).episoden, null);
  assert.equal(nachtKonfig({}, { FYOS_GEDAECHTNIS_DIR: '/g' }).episoden, '/g/episoden');
  assert.equal(nachtKonfig({ pi_durable: { gedaechtnis: { ordner: '/c' } } }, {}).episoden, '/c/episoden');
  assert.equal(nachtKonfig({ nachtwerkstatt: { episoden_ordner: '/e' } }, { FYOS_GEDAECHTNIS_DIR: '/g' }).episoden, '/e');
});

test('Knotenbefehle: Prozessliste und Kernzahl gesammelt, pods ohne kubeconfig ist kein Befund (Nr. 1308)', () => {
  const befehle = Object.fromEntries(BEFEHLE_GEMEINSAM);
  assert.match(befehle.prozesse, /--sort=-pcpu/);
  assert.match(befehle.prozesse, /ps -Ao .* -r/, 'macOS-ps ohne --sort');
  assert.match(befehle.laufzeit, /nproc --all/, 'nicht nur die Kerne aus taskset');
  assert.match(befehle['k3s-pods'], /kein kubeconfig\) - erwartet, kein Fehler/);
  assert.match(befehle['k3s-pods'], /k3s\.yaml/);
  assert.match(knotenBuendel('pi4'), /### prozesse/);
});

/** Führt einen Knotenbefehl mit erfundenen Programmen im PATH aus (`programme`: Name → Ausgabe je Aufruf). */
function mitAttrappen(cmd, programme) {
  const ordner = mkdtempSync(join(tmpdir(), 'nodesmith-attrappe-'));
  for (const [name, skript] of Object.entries(programme)) writeFileSync(join(ordner, name), `#!/bin/sh\n${skript}\n`, { mode: 0o755 });
  return execFileSync('sh', ['-c', cmd], { env: { ...process.env, PATH: `${ordner}:${process.env.PATH}` }, encoding: 'utf8' });
}

test('Mac: launchd-Spalten mit Worten, RAM getrennt vom Swap (Nr. 1369)', () => {
  const mac = Object.fromEntries(BEFEHLE_MAC);
  // Wörtlich aus rohdaten/macbook.txt der Nacht 28.11. (Spalten PID, Exit-Code, Label).
  const liste = 'PID\tStatus\tLabel\n-\t1\tde.beispiel.fyos.katalog-drift\n81470\t1\tcom.apple.Siri.agent\n-\t0\tcom.apple.ok\n412\t0\tcom.apple.laeuft\n-\t-9\tcom.apple.speicherdruck';
  const aus = mitAttrappen(mac['dienste-fehlgeschlagen'], { launchctl: `printf '${liste}\\n'` });
  assert.match(aus, /^beendet mit Exit-Code 1: de\.beispiel\.fyos\.katalog-drift$/m);
  assert.match(aus, /^läuft wieder \(PID 81470, keine Fehlerzahl\), früherer Exit-Code 1: com\.apple\.Siri\.agent$/m);
  assert.doesNotMatch(aus, /com\.apple\.ok|com\.apple\.laeuft|speicherdruck|^PID/m, 'Exit 0, -9 und der Kopf fallen weg');

  const speicher = mitAttrappen(mac.speicher, {
    sysctl: 'if [ "$2" = hw.memsize ]; then echo 8589934592; else echo "total = 4096,00M  used = 3023,06M  free = 1072,94M  (encrypted)"; fi',
    memory_pressure: 'echo "System-wide memory free percentage: 34%"',
  });
  assert.match(speicher, /^RAM gesamt: 8 GB$/m);
  assert.match(speicher, /^Swap \(Auslagerungsdatei auf der SSD, nicht RAM\): total = 4096,00M/m);
  for (const [name, cmd] of BEFEHLE_MAC) assert.doesNotMatch(cmd, /'/, `${name}: kein einfaches Anführungszeichen im Bündel`);
});

test('Temperaturen ohne lm-sensors aus /sys/class/thermal (Jetson, Nr. 1369)', () => {
  const t = Object.fromEntries(BEFEHLE_GEMEINSAM).temperaturen;
  assert.match(t, /command -v sensors/);
  assert.match(t, /\/sys\/class\/thermal\/thermal_zone\*/);
  assert.match(t, /nicht verfügbar, erwartet/);
  assert.match(mitAttrappen(t, { sensors: 'echo "temp1: +53.5°C"' }), /temp1: \+53\.5°C/, 'mit sensors bleibt es wie bisher');
  assert.doesNotMatch(t, /'/);
});

test('Skillsmith: Auswahl nach Gewicht, Zeit seit dem letzten Lauf und Lektionen; offene Vorschläge schließen aus', () => {
  const jetzt = Date.UTC(2026, 9, 25);
  const tag = 86_400_000;
  const kandidaten = [{ name: 'alpha', gewicht: 1 }, { name: 'beta', gewicht: 1 }, { name: 'gamma', gewicht: 5 }];
  const verlauf = { alpha: jetzt - 2 * tag, beta: jetzt - 20 * tag, gamma: jetzt - 5 * tag };
  assert.equal(waehleSkill({ kandidaten, verlauf, jetzt }).name, 'gamma', 'Gewicht 5 mal 5 Tage schlägt 20 Tage');
  assert.equal(waehleSkill({ kandidaten, verlauf, jetzt, offen: ['gamma'] }).name, 'beta');
  const lektionen = [{ id: 'lektion-alpha-x', auszug: 'alpha' }, { id: 'l2', auszug: 'alpha' }, { id: 'l3', auszug: 'alpha' }, { id: 'l4', auszug: 'alpha' }];
  assert.equal(waehleSkill({ kandidaten: kandidaten.slice(0, 2), verlauf, jetzt }).name, 'beta');
  assert.equal(waehleSkill({ kandidaten: kandidaten.slice(0, 2), verlauf, lektionen, jetzt }).name, 'alpha', 'vier Lektionen zu alpha heben es über beta');
  assert.equal(waehleSkill({ kandidaten: [], jetzt }), null);
  assert.equal(waehleSkill({ kandidaten, jetzt, offen: ['alpha', 'beta', 'gamma'] }), null);
});

test('Deckel zählt nur offene Vorschläge', () => {
  const doc = { vorschlaege: { a: { status: 'offen' }, b: { status: 'erledigt' }, c: { status: 'offen' }, d: { status: 'verworfen' } } };
  assert.equal(offeneVorschlaege(doc).length, 2);
  assert.equal(offeneVorschlaege(undefined).length, 0);
});
