/**
 * Git je Sitzung (src/arbeitsbaum.js, L10): eigener Arbeitsbaum beim Anlegen, Stand, Commit, PR (push in ein leeres Fernziel,
 * `gh` durch ein kleines Skript ersetzt), und die Wege über HTTP. Alles in einem Zwischenordner, ohne Netz.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { arbeitsbaumAnlegen, gitStand, kurzName } from '../src/arbeitsbaum.js';
import { konfigurationLaden } from '../src/config.js';
import { durableKonfiguration } from '../src/durable.js';
import { Runner } from '../src/runner.js';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'test-token-test-token-test-token-00';
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'arbeitsbaum-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } }).trim();

/** Ein Repo mit einem Commit und einem leeren Fernziel `origin`. */
function repoAnlegen(name) {
  const repo = join(tmp, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.name', 't');
  g(repo, 'config', 'user.email', 't@x');
  writeFileSync(join(repo, 'src', 'a.txt'), 'eins\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-q', '-m', 'Anfang');
  const fern = join(tmp, `${name}-fern.git`);
  g(tmp, 'init', '-q', '--bare', fern);
  g(repo, 'remote', 'add', 'origin', fern);
  return { repo, fern };
}

test('kurzName: Umlaute, Zeichen, Länge', () => {
  assert.equal(kurzName('Größe ändern: Ü-Test!'), 'groesse-aendern-ue-test');
  assert.equal(kurzName(''), 'sitzung');
  assert.equal(kurzName('x'.repeat(40)).length, 24);
});

test('arbeitsbaumAnlegen: eigener Zweig und Ordner, Unterordner bleibt Unterordner, nichts wird überschrieben, kein Repo ist ein Fehler', async () => {
  const { repo } = repoAnlegen('unit');
  const b = await arbeitsbaumAnlegen({ ordner: join(repo, 'src'), sitzung: 7, titel: 'Fehler suchen' });
  assert.equal(b.zweig, 'agent/s7-fehler-suchen');
  assert.ok(b.pfad.endsWith(join('.fyos-agent', 'arbeitsbaeume', 's7-fehler-suchen')));
  assert.equal(b.ordner, join(b.pfad, 'src'), 'die Sitzung arbeitet im selben Unterordner');
  assert.equal(readFileSync(join(b.ordner, 'a.txt'), 'utf8'), 'eins\n');
  assert.match(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\/\.fyos-agent\/$/m);
  assert.equal(g(repo, 'status', '--porcelain'), '', 'das Haupt-Repo bleibt sauber');
  await assert.rejects(arbeitsbaumAnlegen({ ordner: repo, sitzung: 7, titel: 'Fehler suchen' }), (f) => f.status === 400 && /gibt es schon/.test(f.message));
  const leer = join(tmp, 'kein-repo');
  mkdirSync(leer);
  await assert.rejects(arbeitsbaumAnlegen({ ordner: leer, sitzung: 1, titel: 'x' }), (f) => f.status === 400 && /keinem Git-Repo/.test(f.message));
  const s = await gitStand(b.pfad, { basis: b.basis });
  assert.deepEqual([s.zweig, s.voraus, s.sauber], ['agent/s7-fehler-suchen', 0, true]);
});

function lokal(name) {
  return durableKonfiguration({ FYOS_RUNNER_PROAKTIV: '0', FYOS_RUNNER_ORDNER_ERLAUBT: tmp }, { arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, `${name}-daten`, 'f.sqlite'), security: { token: TOKEN } } });
}

test('Sitzung mit Arbeitsbaum über HTTP: anlegen, Stand, Commit, PR; der volle Runner kennt die Wege nicht', async () => {
  const { repo, fern } = repoAnlegen('http');
  mkdirSync(join(tmp, 'http-daten'), { recursive: true });
  const cfg = lokal('http');
  const gh = join(tmp, 'gh-ersatz.sh');
  writeFileSync(gh, '#!/bin/sh\necho "pr create $*" >> "$(dirname "$0")/gh-aufrufe.txt"\necho https://example.invalid/pull/1\n');
  chmodSync(gh, 0o755);
  cfg.pi_durable.gitGh = gh;
  const runner = new Runner(cfg);
  await runner.start();
  const server = erstelleServer({ runner, cfg });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const basis = `http://127.0.0.1:${server.address().port}`;
  const rufe = async (pfad, body, methode = body ? 'POST' : 'GET') => {
    const r = await fetch(basis + pfad, { method: methode, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    const neu = await rufe('/api/gespraeche', { titel: 'Zweig probe', ordner: repo, arbeitsbaum: true });
    assert.equal(neu.status, 201, JSON.stringify(neu.json));
    const id = neu.json.gespraech.id;
    const meta = neu.json.gespraech.meta;
    assert.equal(meta.arbeitsbaum.zweig, `agent/s${id}-zweig-probe`);
    assert.equal(meta.ordner, meta.arbeitsbaum.pfad, 'die Sitzung arbeitet im Arbeitsbaum');
    assert.equal(neu.json.gespraech.agent.cwd, meta.arbeitsbaum.pfad);
    let st = await rufe(`/api/gespraech/${id}/git`);
    assert.equal(st.status, 200);
    assert.deepEqual([st.json.zweig, st.json.sauber, st.json.voraus], [meta.arbeitsbaum.zweig, true, 0]);
    // nichts zu committen
    assert.equal((await rufe(`/api/gespraech/${id}/git/commit`, { nachricht: 'leer' })).status, 409);
    writeFileSync(join(meta.arbeitsbaum.pfad, 'src', 'b.txt'), 'zwei\n');
    st = await rufe(`/api/gespraech/${id}/git`);
    assert.deepEqual(st.json.dateien, [{ zustand: '??', pfad: 'src/b.txt' }]);
    assert.equal((await rufe(`/api/gespraech/${id}/git/commit`, { nachricht: '' })).status, 400, 'ohne Nachricht kein Commit');
    const c = await rufe(`/api/gespraech/${id}/git/commit`, { nachricht: 'b ergänzt' });
    assert.equal(c.status, 200, JSON.stringify(c.json));
    assert.equal(c.json.dateien, 1);
    st = await rufe(`/api/gespraech/${id}/git`);
    assert.deepEqual([st.json.sauber, st.json.voraus], [true, 1]);
    assert.equal(g(repo, 'log', '-1', '--format=%s', 'main'), 'Anfang', 'main bleibt, wie es war');
    const pr = await rufe(`/api/gespraech/${id}/git/pr`, { titel: 'b ergänzen', text: 'Probe' });
    assert.equal(pr.status, 200, JSON.stringify(pr.json));
    assert.equal(pr.json.url, 'https://example.invalid/pull/1');
    assert.equal(g(fern, 'log', '-1', '--format=%s', meta.arbeitsbaum.zweig), 'b ergänzt', 'der Zweig ist im Fernziel');
    assert.match(readFileSync(join(tmp, 'gh-aufrufe.txt'), 'utf8'), new RegExp(`--head ${meta.arbeitsbaum.zweig} --title b ergänzen`));
    // Sitzung ohne Arbeitsbaum: 404; Arbeitsbaum ohne Ordner: 400
    const ohne = await rufe('/api/gespraeche', { titel: 'ohne' });
    assert.equal((await rufe(`/api/gespraech/${ohne.json.gespraech.id}/git`)).status, 404);
    assert.equal((await rufe('/api/gespraeche', { titel: 'x', arbeitsbaum: true })).status, 400);
    // die Seitenleiste nennt den Zweig
    const liste = await rufe('/api/gespraeche');
    const eintrag = (liste.json.gespraeche ?? liste.json).find((x) => x.id === id);
    assert.equal(eintrag.zweig, meta.arbeitsbaum.zweig);
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
    await runner.close();
  }
  assert.ok(existsSync(join(repo, '.fyos-agent')), 'der Arbeitsbaum bleibt, entfernt wird er nur vom Menschen');
});

test('Voller Runner ohne Schalter git: kein Arbeitsbaum, Wege 404', async () => {
  mkdirSync(join(tmp, 'voll'), { recursive: true });
  const cfg = konfigurationLaden({ hub: 'http://hub.test', arbeitsbereiche: { standard: { pfad: tmp, titel: 'T' } }, pi_durable: { storage: join(tmp, 'voll', 'f.sqlite'), proactive: { enabled: false }, egress: { enabled: false }, browser: { enabled: false }, desktop: { enabled: false } } }, { FYOS_RUNNER_ORDNER_ERLAUBT: tmp });
  const runner = new Runner(cfg, { hub: { konfiguriert: false } });
  await runner.start();
  try {
    const { repo } = repoAnlegen('voll-repo');
    await assert.rejects(runner.neuesGespraech({ titel: 'x', ordner: repo, arbeitsbaum: true }), (f) => f.status === 400);
    const s = await runner.neuesGespraech({ titel: 'y' });
    await assert.rejects(runner.gitStand(s.id), (f) => f.status === 404);
  } finally {
    await runner.close();
  }
});
