/**
 * arbeitsbaum.js — Git je Sitzung (Lücke L10 in docs/current/FYOS-AGENT-LOKAL-PLAN.md): eine Sitzung kann ihren eigenen
 * Arbeitsbaum (git worktree) auf einem eigenen Zweig bekommen, ihren Stand zeigen, committen und einen PR anlegen.
 *
 *   arbeitsbaumAnlegen({ ordner, sitzung, titel })  → { repo, pfad, ordner, zweig, basis }
 *   gitStand(pfad)                                  → { zweig, kopf, basis?, voraus, dateien[], sauber, fernzweig }
 *   gitCommit(pfad, nachricht)                      → { commit, dateien } (alles Geänderte, wie `git add -A`)
 *   gitPr(pfad, { titel, text, gh })                → { url } (push des Zweigs, dann `gh pr create`)
 *
 * Der Arbeitsbaum liegt im Repo unter `.fyos-agent/arbeitsbaeume/s<Sitzung>-<kurz>`, der Zweig heißt `agent/s<Sitzung>-<kurz>`.
 * `.fyos-agent/` kommt in `.git/info/exclude` (nicht in eine versionierte Datei). Nichts hier löscht oder überschreibt: ein
 * vorhandener Zweig oder Ordner gleichen Namens ist ein Fehler, kein Anlass zum Ersetzen. Entfernen macht der Mensch.
 *
 * Git läuft immer mit festen Argumenten über execFile (keine Shell); ein Fehler trägt `status` 400 und die Meldung von git.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const ORDNER = join('.fyos-agent', 'arbeitsbaeume');

function fehler(text, status = 400) {
  return Object.assign(new Error(text), { status });
}

/** git mit festen Argumenten; → stdout (getrimmt). Wirft mit der Meldung von git. */
export function git(args, cwd, { fristMs = 30_000, env } = {}) {
  return new Promise((ok, nein) => {
    execFile('git', args, { cwd, timeout: fristMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(env ?? {}) } }, (f, aus, err) => {
      if (f) nein(fehler(String(err || f.message).trim().split('\n').slice(-3).join(' ').slice(0, 400) || 'git ist gescheitert'));
      else ok(String(aus).trim());
    });
  });
}

/** Kurzform eines Titels für Zweig und Ordner: Kleinbuchstaben, Ziffern, Bindestriche, höchstens 24 Zeichen. */
export function kurzName(titel) {
  const t = String(titel ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  return t || 'sitzung';
}

/** Die Wurzel des Repos, in dem `ordner` liegt, oder null (kein Repo). */
export async function gitWurzel(ordner) {
  try {
    return await git(['rev-parse', '--show-toplevel'], ordner, { fristMs: 10_000 });
  } catch {
    return null;
  }
}

/**
 * Legt den Arbeitsbaum einer Sitzung an. `ordner`: der Ordner, den der Mensch gewählt hat (darf ein Unterordner des Repos sein;
 * die Sitzung arbeitet dann im selben Unterordner des Arbeitsbaums). → { repo, pfad, ordner, zweig, basis }
 */
export async function arbeitsbaumAnlegen({ ordner, sitzung, titel }) {
  const repo = await gitWurzel(ordner);
  if (!repo) throw fehler('Der Ordner liegt in keinem Git-Repo: ein eigener Arbeitsbaum geht nur dort');
  const basis = await git(['rev-parse', 'HEAD'], repo).catch(() => {
    throw fehler('Das Repo hat noch keinen Commit: ein Arbeitsbaum braucht einen Stand, von dem er ausgeht');
  });
  const name = `s${sitzung}-${kurzName(titel)}`;
  const zweig = `agent/${name}`;
  const pfad = join(repo, ORDNER, name);
  if (existsSync(pfad)) throw fehler(`Den Ordner ${pfad} gibt es schon`);
  const vorhanden = await git(['branch', '--list', zweig], repo);
  if (vorhanden) throw fehler(`Den Zweig ${zweig} gibt es schon`);
  // den Ordner der Arbeitsbäume aus git heraushalten, ohne eine versionierte Datei zu ändern
  const gitDir = await git(['rev-parse', '--git-common-dir'], repo);
  const exclude = join(resolve(repo, gitDir), 'info', 'exclude');
  const zeile = '/.fyos-agent/';
  const bisher = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!bisher.split('\n').includes(zeile)) {
    mkdirSync(join(resolve(repo, gitDir), 'info'), { recursive: true });
    appendFileSync(exclude, `${bisher && !bisher.endsWith('\n') ? '\n' : ''}${zeile}\n`);
  }
  await git(['worktree', 'add', '-b', zweig, pfad, basis], repo, { fristMs: 120_000 });
  const unter = relative(repo, resolve(ordner));
  const imBaum = unter && !unter.startsWith('..') ? join(pfad, unter) : pfad;
  return { repo, pfad, ordner: existsSync(imBaum) ? imBaum : pfad, zweig, basis };
}

/** Der Stand eines Arbeitsbaums: Zweig, Kopf, Commits seit `basis`, geänderte Dateien (höchstens 200). */
export async function gitStand(pfad, { basis = null } = {}) {
  if (!pfad || !existsSync(pfad)) throw fehler('Der Arbeitsbaum ist nicht mehr da', 404);
  const zweig = await git(['rev-parse', '--abbrev-ref', 'HEAD'], pfad);
  const kopf = await git(['rev-parse', '--short', 'HEAD'], pfad);
  let voraus = null;
  if (basis) voraus = Number(await git(['rev-list', '--count', `${basis}..HEAD`], pfad).catch(() => 'NaN'));
  const roh = await git(['status', '--porcelain=v1', '--untracked-files=all'], pfad);
  const dateien = roh
    .split('\n')
    .filter(Boolean)
    .slice(0, 200)
    .map((z) => ({ zustand: z.slice(0, 2).trim() || '?', pfad: z.slice(3) }));
  const fernzweig = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], pfad).catch(() => null);
  return { zweig, kopf, ...(basis ? { basis: basis.slice(0, 9) } : {}), voraus: Number.isFinite(voraus) ? voraus : null, dateien, sauber: dateien.length === 0, fernzweig };
}

/** Alles Geänderte committen (`git add -A`, dann `git commit -m`). Ohne Änderung: Fehler 409. */
export async function gitCommit(pfad, nachricht) {
  const text = String(nachricht ?? '').trim();
  if (!text) throw fehler('Die Commit-Nachricht fehlt');
  if (text.length > 4000) throw fehler('Die Commit-Nachricht ist zu lang (höchstens 4000 Zeichen)');
  const stand = await gitStand(pfad);
  if (stand.sauber) throw fehler('Es gibt nichts zu committen', 409);
  await git(['add', '-A'], pfad);
  await git(['commit', '-q', '-m', text], pfad);
  return { commit: await git(['rev-parse', '--short', 'HEAD'], pfad), dateien: stand.dateien.length };
}

/**
 * Den Zweig pushen und einen PR anlegen. `gh`: Programm für den PR (Vorgabe `gh`, Tests geben einen Ersatz). Ohne Fernziel
 * `origin` oder ohne `gh` ein Fehler mit klarer Meldung. Gibt die Adresse des PRs zurück, wie `gh` sie nennt.
 */
export async function gitPr(pfad, { titel, text = '', gh = 'gh', basisZweig = null } = {}) {
  const t = String(titel ?? '').trim();
  if (!t) throw fehler('Der Titel des PRs fehlt');
  const stand = await gitStand(pfad);
  if (!stand.sauber) throw fehler('Es gibt noch nicht committete Änderungen: erst committen', 409);
  const origin = await git(['remote', 'get-url', 'origin'], pfad).catch(() => null);
  if (!origin) throw fehler('Das Repo hat kein Fernziel origin');
  await git(['push', '-u', 'origin', stand.zweig], pfad, { fristMs: 120_000 });
  const args = ['pr', 'create', '--head', stand.zweig, '--title', t, '--body', String(text || t)];
  if (basisZweig) args.push('--base', basisZweig);
  const url = await new Promise((ok, nein) => {
    execFile(gh, args, { cwd: pfad, timeout: 60_000 }, (f, aus, err) => {
      if (f) nein(fehler(f.code === 'ENOENT' ? 'Das Programm gh fehlt: der Zweig ist gepusht, den PR bitte von Hand anlegen' : String(err || f.message).trim().slice(0, 400)));
      else ok(String(aus).trim().split('\n').pop());
    });
  });
  return { url, zweig: stand.zweig };
}

/** Liegt `pfad` in einem Arbeitsbaum, den diese Datei angelegt hat? (für Prüfungen an der Haustür) */
export function istArbeitsbaum(pfad) {
  return String(pfad ?? '').includes(`${sep}${ORDNER}${sep}`);
}
