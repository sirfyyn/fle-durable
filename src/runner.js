/**
 * runner.js — der dauerhafte FYOS-Agent.
 *
 * Ein Runner besitzt genau eine SQLite-Datei und ein Harness. Alles, was ein Client sieht —
 * Gespräche, laufende Antworten, Werkzeuge, Freigaben, Aufgaben, geteilter Zustand — kommt aus
 * dieser Datei. Der Client hält keinen zweiten Zustand; er verbindet sich und liest.
 *
 * Mehrere Clients dürfen gleichzeitig auf dasselbe Gespräch schauen. Ein Mensch kann folgen
 * (follow-up), steuern (steer) oder abbrechen. Ein Absturz des Prozesses ist kein Neuanfang:
 * beim nächsten Öffnen setzt das Harness die offenen Aufgaben am letzten Checkpoint fort.
 */
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import {
  AGENT,
  KONTEXT,
  LIVE as LiveDoc,
  NUTZUNG as UsageDoc,
  abbrechen as zugAbbrechen,
  abzweigen,
  agentVon,
  ansichtVon,
  aufgabeAbwarten,
  aktivesFenster,
  ausKontextNehmen,
  eintragSchreiben,
  ereignisse,
  fortsetzen,
  gespraechAnlegen,
  gespraechOeffnen,
  leeren as kontextLeeren,
  letzterEintragId,
  oeffneLauf,
  schliessen,
  sichtbarerVerlauf,
  umstellen,
  verdichten as verlaufVerdichten,
  verlaufVon,
  zugStarten,
} from './lauf/index.js';
import { kontextAnzeigen } from './freigabe-kontext.js';
import { AgentMeta, Aufgabenliste, Freigaben, HubAufgaben, LaufListe, Laufzeit, NachtDoc, Register, Zustand, neueFreigabe } from './documents.js';
import { SCHMIEDEN, nachtDatum, offeneVorschlaege, ruhefenster } from './nachtwerkstatt.js';
import { resolve } from 'node:path';
import { Hub } from './hub.js';
import { fensterFuerModell, hubAufrufer, modellListe, modellRef, quellProvider, rheaModelle } from './models.js';
import { Modellquellen, QUELL_PRAEFIX, quellId, quellKennung } from './modellquellen.js';
import { ModellTor } from './modelltor.js';
import { kann } from './config.js';
import { kontextAusEintraegen, kontextNachEintrag, nutzungMitKontext } from './kontext-anzeige.js';
import { normalisieren as aufgabenNormalisieren, zaehlen } from './aufgabenliste.js';
import { jobAusgabe, jobListe } from './jobs.js';
import { MODUS_VORGABE, antwortKurz, modusGueltig, modusNotiz, modusVon, planAntwort } from './modus.js';
import { STAND_ANFANG, Staende, staendeOrdner } from './staende.js';
import { ANHANG_GRENZEN, Anhaenge, Bildsicht, anhaengeOrdner, nachrichtOhneBilddaten, ohneBilddaten } from './anhaenge.js';
import { tx as zweisprachig } from './i18n.js';
import { SUCHE_GRENZEN, SucheFehler, archivModus, archivPasst, sitzungenDurchsuchen } from './suche.js';
import { baueRegistry } from './registry.js';
import { AgendaStore, agendaTools } from './ports/agenda.js';
import { createPlatform } from './platform/index.js';
import { platformTools } from './platform/tools.js';
import { oeffneSpeicher } from './storage.js';
import { Knoten } from './knoten.js';
import { Browser } from './browser.js';
import { Desktop } from './desktop.js';
import { oeffneWirkenStrom } from './wirken.js';
import { Spielmodus } from './spielmodus.js';
import { Zugkontext } from './stimme.js';
import {
  KEIN_PROVIDER,
  ProviderKette,
  blockierendAb,
  verdichtungHaupt,
  providerFuerModell,
  schaetzeTokens,
  verdichtungsUeberschreibungen,
} from './provider-kette.js';
import { Gedaechtnis } from './persona/gedaechtnis.js';
import { Befehle } from './befehle.js';
import { Ruhe } from './ruhe.js';
import { ordnerNochGueltig, ordnerPruefen } from './ordner.js';
import { arbeitsbaumAnlegen, gitCommit, gitPr, gitStand } from './arbeitsbaum.js';
import { dateiLister, dateienSuchen } from './dateisuche.js';
import { pfadGesperrt } from './sperre.js';
import { planZuege, pruefeEingabe as pruefeHarness2Eingabe } from './harness2.js';

const CTX = KONTEXT;
const jetzt = () => Date.now();
/** Wie lange eine Verdichtung vor dem Wechsel auf einen kleineren Provider höchstens dauern darf. */
const VERDICHTEN_MAX_MS = 480_000;

const TEXT = (wert, grenze) => String(wert ?? '').slice(0, grenze);

/** So viele der neuesten Einträge liest der Runner für Stände und Zurückspulen (so viele zeigt auch die Oberfläche). */
const STAENDE_VERLAUF = 400;

/** Was das Modell erfährt, wenn der Mensch Dateien zurückgesetzt hat, ohne das Gespräch zurückzuspulen (src/staende.js). */
function zurueckNotiz(dateien) {
  const liste = dateien
    .slice(0, 20)
    .map((d) => `${d.relativ} (${d.aktion === 'geloescht' ? zweisprachig('gelöscht', 'deleted') : zweisprachig('wiederhergestellt', 'restored')})`)
    .join(', ');
  const mehr = dateien.length > 20 ? zweisprachig(` und ${dateien.length - 20} weitere`, ` and ${dateien.length - 20} more`) : '';
  return zweisprachig(
    `[Hinweis des Runners: Der Mensch hat Dateien auf einen früheren Stand zurückgesetzt: ${liste}${mehr}. Deine späteren Änderungen daran gelten nicht mehr. Lies eine Datei neu, bevor du sie wieder bearbeitest.]`,
    `[Note from the runner: The person reset files to an earlier state: ${liste}${mehr}. Your later changes to them no longer apply. Read a file again before you edit it.]`,
  );
}

/** Der Ordner der Sitzung, falls gemerkt UND noch erlaubt (sonst gilt der Arbeitsbereich). */
function ordnerVon(cfg, meta) {
  return ordnerNochGueltig(cfg.pi_durable.ordnerErlaubt ?? [], meta?.ordner);
}

function agentFuer(cfg, meta) {
  const raum = cfg.arbeitsbereiche[meta?.arbeitsbereich] ?? cfg.arbeitsbereiche.standard;
  const ordner = ordnerVon(cfg, meta);
  // Ein dynamisch gefundenes Modell (src/modellquellen.js) trägt seinen Provider selbst (`meta.modellQuelle`).
  const quelle = meta?.modell && meta?.modellQuelle?.provider ? meta.modellQuelle : null;
  const modelId = quelle ? quelle.modelId : meta?.modell || cfg.pi_durable.model.default;
  return {
    model: {
      // Ein bewusst gewähltes Modell (z. B. `ersatzdenker`) gehört seinem Provider; sonst Hausmodell wie bisher.
      provider: quelle ? quelle.provider : meta?.modell ? providerFuerModell(cfg, modelId) : cfg.pi_durable.model.provider,
      modelId,
    },
    cwd: ordner ?? raum?.pfad,
    instructions: [
      `Dieses Gespräch heißt „${meta?.titel || 'Neuer Agent'}“.`,
      `Arbeitsbereich: ${raum?.titel || 'Standard'} (${raum?.pfad || process.cwd()}).`,
      ...(ordner ? [`Arbeitsordner dieser Sitzung: ${ordner}. Dateiarbeit beginnt dort.`] : []),
      'Der Mensch sieht deine Antwort live. Arbeite im Auftrag, nicht an ihm vorbei.',
    ].join('\n'),
  };
}

function registerEintrag(meta) {
  return {
    id: meta.id,
    titel: meta.titel,
    erstellt: meta.erstellt,
    arbeitsbereich: meta.arbeitsbereich,
    ordner: meta.ordner ?? null,
    modell: meta.modell,
    art: meta.art ?? 'mensch',
    parent: meta.parent ?? null,
    archiviert: !!meta.archiviert,
    // In der Seitenleiste oben halten (PATCH `angepinnt`); ältere Einträge tragen das Feld nicht.
    ...(meta.angepinnt ? { angepinnt: true } : {}),
    // eigener Arbeitsbaum (src/arbeitsbaum.js): der Zweig steht in der Seitenleiste
    ...(meta.arbeitsbaum?.zweig ? { zweig: meta.arbeitsbaum.zweig } : {}),
    // Modus der Sitzung (lokaler Einstieg, src/modus.js); die Vorgabe „frei“ steht nicht im Register.
    ...(modusGueltig(meta.modus) && meta.modus !== MODUS_VORGABE ? { modus: meta.modus } : {}),
  };
}

export class Runner {
  constructor(cfg, { models, storage, hub, speicherDatei, kette, basis, knoten, nachtJetzt, browser, staende, anhaenge, bildsicht, modellquellen } = {}) {
    this.cfg = cfg;
    this.pd = cfg.pi_durable;
    // Weckt eine entschiedene Werkzeug-Freigabe den Agenten (entscheideFreigabe)? Im lokalen Einstieg ja. Ginnys Runner bleibt
    // beim bisherigen Verhalten, bis `pi_durable.freigabe.weckt: true` es einschaltet: dort ginge die Folgenachricht an Ruhe
    // und Spielmodus des Eingangs vorbei, das entscheidet Besitzer (Mangel F1, 11.11.2026).
    this.freigabeWeckt = typeof this.pd.freigabe?.weckt === 'boolean' ? this.pd.freigabe.weckt : this.pd.lokal === true;
    // Spielmodus und Pause: eine Quelle für Eingang, Weltmodell, Jobs und Steuerkanal.
    this.spielmodus = new Spielmodus(cfg.spielmodus);
    // Modellkette (Hausmodell, dann Ersatzdenker); ohne `provider_kette` mit einem Eintrag ist sie nicht aktiv.
    this.kette = kette ?? new ProviderKette(cfg, { spielmodus: this.spielmodus });
    this.models = models ?? rheaModelle(cfg, { kette: this.kette, ...(basis ? { basis } : {}) });
    this.basis = basis ?? null;
    // Dynamisch erkannte Modelle (src/modellquellen.js): im lokalen Einstieg immer, am vollen Runner mit `pi_durable.oberflaeche.modellsuche`.
    this.modellquellen = modellquellen ?? (kann(cfg, 'modellsuche') ? new Modellquellen({ cfg }) : null);
    this.storage = storage;
    this.speicherDatei = speicherDatei ?? this.pd.storage;
    this.hub = hub ?? new Hub({ url: cfg.hub, agent: cfg.agent, agentToken: cfg.hub_agent_token, aufrufer: hubAufrufer(cfg) });
    this.knoten = knoten ?? new Knoten(cfg);
    this.nachtJetzt = nachtJetzt ?? (() => Date.now());
    // `browser` nur für Tests und die Vorschau (ein Browser mit gestellter Maschine).
    this.browser = browser ?? new Browser(cfg);
    // Stände vor jeder Dateiänderung und Zurückspulen (src/staende.js): nur im lokalen Einstieg, abgelegt neben der Datenbank.
    this.staende = staende ?? new Staende({ ordner: this.pd.staende?.an === false ? null : staendeOrdner(cfg, this.speicherDatei) });
    // Bilder und Dateien an einer Nachricht (src/anhaenge.js): nur im lokalen Einstieg, abgelegt neben der Datenbank.
    // `bildsicht` sagt, ob das Modell Bilder sieht (Einstellung, sonst die Modellliste des Servers).
    this.anhaenge = anhaenge ?? new Anhaenge({ ordner: this.pd.anhaenge?.an === false ? null : anhaengeOrdner(cfg, this.speicherDatei), bildKante: this.pd.anhaenge?.bildKante });
    this.bildsicht = bildsicht ?? new Bildsicht({ cfg });
    this.desktop = new Desktop(cfg);
    // Wer gerade am Zug ist (Sprachsatz oder nicht): der Ausgang pflegt es, Werkzeuge lesen es (stimme.js).
    this.zugKontext = new Zugkontext();
    // Was Eingang und Reflexe als „Spielmodus“ sehen: die Marke hält nur Hausmodell an. Läuft der Ersatzdenker, gehen Aufträge
    // weiter (er bearbeitet sie); sonst ist es dasselbe Objekt wie `spielmodus`. Weltbild, Jobs und Steuerkanal sehen die Marke selbst.
    this.spielmodusEinlass = this.kette.aktiv
      ? {
          an: () => this.spielmodus.an() && !this.kette.ersatzBereit(),
          grund: () => (this.kette.ersatzBereit() ? null : this.spielmodus.grund()),
        }
      : this.spielmodus;
    this.kette.beiAusfall((name) => this.#nachAusfall(name));
    // Ginnys Gedächtnis (S5): eine Instanz für Werkzeuge, Zugkopf, Tagesprotokoll und /zustand; aus, solange Besitzer es nicht einschaltet.
    this.gedaechtnis = new Gedaechtnis({ cfg });
    // Der Ruhe-Schalter (docs/current/RUNNER-RUHE.md): Datei laut Konfiguration, sonst neben der SQLite-Datei, ohne Pfad nur im Speicher.
    this.ruhe = new Ruhe({
      datei: cfg.ruhe?.datei ?? (isAbsolute(this.speicherDatei) ? join(dirname(this.speicherDatei), 'ruhe.json') : null),
      spielmodus: this.spielmodus,
      nachtruhe: cfg.ruhe?.nachtruhe,
      pruefenS: cfg.ruhe?.pruefen_s ?? 5,
    });
    // Agenda (src/ports/agenda.js): was Besitzer und Agent zur Laufzeit einplanen. Nur mit `agenda.an` (FLE Durable setzt es); Persona ohne.
    this.agendaAn = cfg.agenda?.an === true;
    this.agenda = new AgendaStore({ harness: () => this.harness, zone: cfg.agenda?.zone ?? cfg.takt?.zone ?? 'Europe/Berlin' });
    // Was der Runner selbst mitbringt (src/platform/): Bus, Vorgänge, Kalender. Nur mit `platform.an`; FLE Durable setzt es.
    this.platform = cfg.platform?.an === true ? createPlatform(cfg) : null;
    /** Slash-Befehle (befehle.js); `bruecken` kann ein Baustein später füllen (z. B. ruhe). */
    this.befehle = new Befehle({ runner: this, cfg, bruecken: {} });
    this.harness = null;
    this.root = null;
    this.registry = null;
    this.Lauf = null;
    this.laufAnlegen = null;
    this.Harness2Pilot = null;
    this.harness2Anlegen = null;
    this.extension = null;
    this.geschlossen = false;
    this._berichte = [];
    this._watch = new Map();
    // Brücke zur Sprachsitzung: der Sprach-Agent (sprache-agent.js) ruft Schnellweg und Übergabe darüber; index.js bindet sie.
    this.spracheHaken = {};
    this.spracheErweiterung = null;
    this._spracheId = null;
    this._spracheLauf = null;
  }

  async start() {
    if (this.harness) return this;
    this.storage = this.storage ?? (await oeffneSpeicher(this.speicherDatei));
    const gebaut = baueRegistry(this.cfg, {
      hub: this.hub,
      browser: this.browser,
      desktop: this.desktop,
      // Jobs starten weder im Spielmodus noch in der Ruhe.
      spielmodus: this.ruhe.sperre,
      zugKontext: this.zugKontext,
      gedaechtnis: this.gedaechtnis,
      knoten: this.knoten,
      nachtJetzt: this.nachtJetzt,
      spracheHaken: this.spracheHaken,
      harness: () => this.harness,
      staende: this.staende,
      extraTools: [...(this.agendaAn ? agendaTools(() => this.agenda) : []), ...(this.platform ? platformTools(() => this.platform) : [])],
      cwdFuer: async (id) => {
        const conv = this.harness ? await gespraechOeffnen(this.harness, id) : undefined;
        return conv ? (await agentVon(conv)).cwd : null;
      },
    });
    this.registry = gebaut.registry;
    this.Lauf = gebaut.Lauf;
    this.laufAnlegen = gebaut.laufAnlegen;
    this.Harness2Pilot = gebaut.Harness2Pilot;
    this.harness2Anlegen = gebaut.harness2Anlegen;
    this.Nachtwerkstatt = gebaut.Nachtwerkstatt;
    this.nachtAnlegen = gebaut.nachtAnlegen;
    this.extension = gebaut.extension;
    this.spracheErweiterung = gebaut.sprache;

    this.harness = await oeffneLauf(this.storage, {
      modelle: this.models,
      register: this.registry,
      umgebung: {
        standardCwd: this.cfg.arbeitsbereiche.standard?.pfad ?? process.cwd(),
        shell: this.pd.shellPath,
        env: this.pd.env,
      },
      // Mit Sprach-Agent wählt die Standardauswahl nur die beiden Haupt-Erweiterungen; die Sprach-Erweiterung wählt nur ihr Gespräch.
      standardErweiterungen: gebaut.standard || undefined,
      // Vorgabe 180 s, im lokalen Einstieg 600 s; einstellbar über `pi_durable.model.zeitlimitS` (src/config.js)
      streamZeitlimitMs: (this.pd.model?.zeitlimitS ?? 180) * 1000,
      wiederholungen: 2,
      werkzeugAusfuehrung: 'parallel',
      // Hintergrund-Verdichtung ab contextWindow − reserve − background ≈ 120k (Besitzer 25.10.2026, Entscheidung 590):
      // über 60k fällt Katys Decode auf ≈ 54 tok/s, und ein Neuaufbau bei 190k kostet ≈ 5 min. Harte Grenze bleibt ≈ 238k.
      // Das Fenster kommt aus `pi_durable.provider.hausmodell.contextWindow`; seit 11.11.2026 (Entscheidung 1023) folgen die
      // Grenzen ihm: bei 163840 (f16-KV-Cache) Hintergrund weiter ab ≈ 120k, hart ab ≈ 140k.
      verdichtung: {
        an: true,
        ...verdichtungHaupt(fensterFuerModell(this.cfg, null), this.pd.verdichtung),
        // Mit Kette: Grenzen je Provider aus dessen Fenster (Ersatzdenker 65536 → Hintergrund ab ≈ 30k, blockierend ab ≈ 59k).
        // Lokaler Modus: das Fenster des Nutzer-Modells ist meist viel kleiner als Rheas; die Grenzen folgen ihm.
        jeModell: this.kette.aktiv || this.pd.lokal === true ? verdichtungsUeberschreibungen(this.cfg) : undefined,
      },
      beiGespraechAngelegt: async (tx, record) => {
        // Kinder eines Laufs gehören nicht in die Seitenleiste; sie werden über den Lauf geöffnet.
        if (record.owner) return;
        const reg = await tx.doc(Register);
        if (!reg.agents.some((a) => a.id === record.id)) {
          const meta = await tx.doc(AgentMeta, record.id);
          meta.erstellt = meta.erstellt ?? jetzt();
          meta.titel = meta.titel === 'Neuer Agent' ? (record.parent ? 'Zweig' : 'Neuer Agent') : meta.titel;
          meta.art = record.parent ? 'zweig' : 'mensch';
          reg.agents.push(registerEintrag({ ...meta, id: record.id }));
          reg.aktualisiert = jetzt();
          reg.geraet = this.pd.device;
        }
      },
      beiBericht: (fehler, info) => {
        const eintrag = {
          zeit: jetzt(),
          art: info?.type ?? 'unbekannt',
          nachricht: String(fehler?.message ?? fehler ?? ''),
          task: info?.task?.id ?? null,
          gespraech: info?.task?.conversationId ?? info?.conversationId ?? null,
          extension: info?.extension ?? null,
        };
        this._berichte.push(eintrag);
        if (this._berichte.length > 100) this._berichte.shift();
        console.error(`[fyos-runner] ${eintrag.art}: ${eintrag.nachricht}`);
      },
    });

    await this.#sicherstellenDocs();
    this.root = await this.harness.root(CTX);
    await this.#registriereRoot();
    fortsetzen(this.harness);
    this.ruhe.start();
    // Stände von Gesprächen abräumen, in denen lange nichts mehr geändert wurde (src/staende.js); ein Fehler hält den Start nicht auf.
    try {
      const tage = Number(this.pd.staende?.tage ?? 30);
      if (tage > 0) this.staende.aufraeumen({ tage });
    } catch {
      /* bleibt liegen */
    }
    // dasselbe für abgelegte Anhänge (src/anhaenge.js)
    try {
      const tage = Number(this.pd.anhaenge?.tage ?? 30);
      if (tage > 0) this.anhaenge.aufraeumen({ tage });
    } catch {
      /* bleibt liegen */
    }

    // Arbeitsbereiche melden: nur Namen und Titel, nie Pfade.
    // Ohne Hub gibt es nichts zu melden. Der lokale Einstieg meldet auch mit eingetragenem Hub nichts: er benutzt dessen
    // Werkzeuge, gehört aber nicht in dessen Liste der Agenten (bis 11.11.2026 setzte das erst der Abzug nach FLE Durable).
    if (this.hub.konfiguriert === false || this.pd.lokal === true) return this;
    try {
      // `name` ist der Schlüssel (^[a-z0-9_-]{1,40}$, das prüft der Hub), nicht der Titel.
      const bereiche = Object.entries(this.cfg.arbeitsbereiche).map(([name, b]) => ({ name, titel: b.titel }));
      Promise.resolve(this.hub.bereicheMelden?.(bereiche, { agent: this.cfg.agent })).catch((fehler) =>
        console.error(`[fyos-runner] Arbeitsbereiche nicht gemeldet: ${fehler.message}`),
      );
    } catch (fehler) {
      console.error(`[fyos-runner] Arbeitsbereiche nicht gemeldet: ${fehler.message}`);
    }

    return this;
  }

  async #sicherstellenDocs() {
    await this.harness.commit(async (tx) => {
      const reg = await tx.doc(Register);
      reg.geraet = this.pd.device;
      reg.aktualisiert = jetzt();
      const lz = await tx.doc(Laufzeit);
      lz.gestartet = lz.gestartet ?? jetzt();
      await tx.doc(Freigaben);
      await tx.doc(LaufListe);
      await tx.doc(Zustand);
      await tx.doc(HubAufgaben);
    }, CTX);
  }

  async #registriereRoot() {
    await this.root.commit(async (tx) => {
      const meta = await tx.doc(AgentMeta, this.root.id);
      if (!meta.erstellt) meta.erstellt = jetzt();
      if (!meta.titel || meta.titel === 'Neuer Agent') meta.titel = 'Hauptgespräch';
      meta.art = 'root';
      meta.arbeitsbereich = this.cfg.arbeitsbereiche[meta.arbeitsbereich]
        ? meta.arbeitsbereich
        : 'standard';
      const reg = await tx.doc(Register);
      const vorhanden = reg.agents.find((a) => a.id === this.root.id);
      if (vorhanden) Object.assign(vorhanden, registerEintrag({ ...meta, id: this.root.id }));
      else reg.agents.push(registerEintrag({ ...meta, id: this.root.id }));
      reg.aktualisiert = jetzt();
    }, CTX);
    const meta = await this.harness.snapshot(AgentMeta, this.root.id, CTX);
    await this.root.configure(agentFuer(this.cfg, { ...meta, id: this.root.id }), CTX);
  }

  async close() {
    if (this.geschlossen) return;
    this.geschlossen = true;
    this.ruhe.stop();
    for (const watch of this._watch.values()) {
      await watch.stop().catch(() => {});
    }
    this._watch.clear();
    await this.browser.schliessen().catch(() => {});
    if (this.harness) await schliessen(this.harness);
    this.platform?.close();
  }

  /**
   * Die Sitzungen. `archiv`: `0` (Standard, ohne Archivierte), `1` (nur Archivierte) oder `alle`; jedes Gespräch trägt `archiviert`.
   * Ohne Argument genau das Verhalten von vor dem Archiv-Weg (alle anderen Aufrufer im Runner).
   */
  async gespraeche({ archiv } = {}) {
    const modus = archivModus(archiv);
    const reg = (await this.harness.snapshot(Register, CTX)) ?? { agents: [] };
    const out = [];
    for (const eintrag of reg.agents ?? []) {
      if (modus === 'aktiv' && eintrag.archiviert) continue;
      const meta = (await this.harness.snapshot(AgentMeta, eintrag.id, CTX)) ?? eintrag;
      if (modus !== 'aktiv' && !archivPasst(meta, modus)) continue;
      out.push({
        ...registerEintrag({ ...meta, id: eintrag.id }),
        ...eintrag,
        id: eintrag.id,
        titel: meta.titel ?? eintrag.titel,
        arbeitsbereich: meta.arbeitsbereich ?? eintrag.arbeitsbereich,
        modell: meta.modell ?? eintrag.modell,
        archiviert: !!meta.archiviert,
        angepinnt: !!meta.angepinnt,
        ...(this.pd.lokal === true ? { modus: modusVon(meta) } : {}),
        ordner: meta.ordner ?? null,
        // Das Arbeitsverzeichnis, wie die Werkzeuge es sehen (Ordner der Sitzung, sonst der Arbeitsbereich).
        agent: { cwd: agentFuer(this.cfg, { ...meta, id: eintrag.id }).cwd ?? null },
      });
    }
    out.sort((a, b) => {
      if (a.art === 'root' && b.art !== 'root') return -1;
      if (b.art === 'root' && a.art !== 'root') return 1;
      return (b.erstellt ?? 0) - (a.erstellt ?? 0);
    });
    return out;
  }

  /** Die Registereinträge nach Archiv-Modus (`aktiv`, `archiviert`, `alle`), Hauptgespräch zuerst, dann neueste zuerst. Ein Dokument, keine Metalesung je Sitzung. */
  async registerListe(modus = 'aktiv') {
    const reg = (await this.harness.snapshot(Register, CTX)) ?? { agents: [] };
    return (reg.agents ?? [])
      .filter((e) => archivPasst(e, modus))
      .sort((a, b) => {
        if (a.art === 'root' && b.art !== 'root') return -1;
        if (b.art === 'root' && a.art !== 'root') return 1;
        return (b.erstellt ?? 0) - (a.erstellt ?? 0);
      });
  }

  /**
   * Suche über Titel und sichtbaren Verlauf (suche.js) für `GET /api/suche`. Nur lesend; höchstens `gleichzeitig` Suchen zugleich
   * (sonst `SucheFehler` 429). Grenzen aus `pi_durable.suche` (Standard: SUCHE_GRENZEN).
   */
  async suche({ q, limit, archiv } = {}) {
    const grenzen = { ...SUCHE_GRENZEN, ...(this.pd.suche ?? {}) };
    if ((this._suchen ?? 0) >= grenzen.gleichzeitig) throw new SucheFehler(429, 'Es läuft schon eine Suche, bitte gleich noch einmal');
    this._suchen = (this._suchen ?? 0) + 1;
    try {
      return await sitzungenDurchsuchen(this, { q, limit, archiv }, grenzen);
    } finally {
      this._suchen -= 1;
    }
  }

  /** Das Kontextfenster (Token) des Modells, das die Sitzung gerade benutzt; fällt auf Rheas Fenster zurück. */
  async kontextFenster(id) {
    try {
      // ein Dokument lesen (wie die Nutzung), kein Gespräch öffnen: die Ansicht wird von der Oberfläche oft abgefragt
      const agent = await this.harness.snapshot(AGENT, id, CTX);
      return this.#fenster(agent?.model);
    } catch {
      return fensterFuerModell(this.cfg, null);
    }
  }

  /**
   * Bahnen (ADR-209): Besitzer' Klasse läuft auf dem Besitzer-Modell, Hintergrund auf dem Standardmodell.
   * Gesprächsmodelle, die ein Mensch bewusst gewählt hat (`meta.modell`), bleiben unberührt.
   * Gibt `true` zurück, wenn die Bahn das Modell bestimmt hat (auch wenn es schon stimmte), sonst `false`.
   */
  async bahnEinstellen(id, klasse) {
    const bahn = this.cfg.bahnen?.[klasse === 'max' ? 'max' : 'hintergrund'];
    if (!bahn?.provider || !bahn?.modelId) return false;
    const meta = await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null);
    if (meta?.modell) return false;
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) return false;
    const agent = await agentVon(conv);
    // Kette: der erste brauchbare Provider; die Bahn gilt, solange es ihr eigener Provider ist.
    if (this.kette.aktiv && this.kette.provider(bahn.provider)) {
      const ziel = await this.kette.waehlen(); // wirft KEIN_PROVIDER, wenn keiner erreichbar ist
      if (ziel.name !== bahn.provider) {
        await this.#wechseln(conv, agent, ziel, klasse === 'max' ? 'max' : 'standard', { geplant: true });
        return true;
      }
    }
    if (agent.model?.provider === bahn.provider && agent.model?.modelId === bahn.modelId) return true;
    await umstellen(conv, { model: { provider: bahn.provider, modelId: bahn.modelId } });
    return true;
  }

  /**
   * Vor einem Zug eines Menschen (`sende`): bei aktiver Kette den ersten brauchbaren Provider wählen. Die Rolle des
   * bisherigen Modells (Standard oder Vorfahrt) bleibt; ein bewusst gewähltes Modell (`meta.modell`) bleibt unberührt.
   */
  async #providerWaehlen(conv, id) {
    if (!this.kette.aktiv) return;
    const meta = await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null);
    if (meta?.modell) return;
    const agent = await agentVon(conv);
    const von = this.kette.provider(agent.model?.provider);
    if (!von) return;
    const ziel = await this.kette.waehlen();
    if (ziel.name === von.name) return;
    const rolle = von.maxModelId !== von.modelId && agent.model?.modelId === von.maxModelId ? 'max' : 'standard';
    await this.#wechseln(conv, agent, ziel, rolle, { geplant: true });
  }

  /**
   * Das Gespräch auf `ziel` umstellen. Ist `ziel` kleiner als der bisherige Provider und lebt der bisherige noch
   * (`geplant`), wird zuerst dort verdichtet: der Harness verdichtet sonst mit dem kleinen Modell, dem der lange
   * Verlauf als Ganzes nicht passt.
   */
  async #wechseln(conv, agent, ziel, rolle, { geplant }) {
    const modelId = rolle === 'max' ? ziel.maxModelId : ziel.modelId;
    if (agent.model?.provider === ziel.name && agent.model?.modelId === modelId) return false;
    const von = this.kette.provider(agent.model?.provider);
    if (geplant && von && ziel.contextWindow < von.contextWindow && !this.kette.gesperrt(von.name)) {
      await this.#vorherVerdichten(conv, ziel);
    }
    await umstellen(conv, { model: { provider: ziel.name, modelId } });
    console.log(`[fyos-provider] Gespräch ${conv.id}: ${agent.model?.provider ?? '—'} → ${ziel.name}/${modelId}`);
    return true;
  }

  /** Passt der Verlauf nicht mit Luft in das Fenster von `ziel`, auf dem bisherigen Modell verdichten (höchstens zweimal). */
  async #vorherVerdichten(conv, ziel) {
    const grenze = blockierendAb(ziel) - Math.round(ziel.contextWindow * 0.1);
    for (let i = 0; i < 2; i++) {
      const ctx = await aktivesFenster(conv);
      if (schaetzeTokens(ctx.messages) <= grenze) return;
      try {
        const task = await verlaufVerdichten(conv);
        let timer;
        await Promise.race([
          aufgabeAbwarten(this.harness, task),
          new Promise((_, nein) => {
            timer = setTimeout(() => nein(new Error('Verdichtung dauert zu lange')), VERDICHTEN_MAX_MS);
            timer.unref?.();
          }),
        ]).finally(() => clearTimeout(timer));
      } catch (fehler) {
        console.error(`[fyos-provider] Verdichtung vor dem Wechsel auf ${ziel.name} fehlgeschlagen: ${fehler.message}`);
        return;
      }
    }
  }

  /**
   * Ein Provider ist mitten im Zug ausgefallen: Gespräche, die auf ihm stehen (und kein bewusst gewähltes Modell haben),
   * auf den nächsten brauchbaren umstellen. Der Wiederholungsversuch des Harness liest das Modell neu und läuft dort.
   * Ohne brauchbaren Ersatz bleibt alles stehen; der nächste Zug meldet KEIN_PROVIDER.
   */
  async #nachAusfall(name) {
    if (!this.harness) return;
    let ziel;
    try {
      ziel = await this.kette.waehlen({ ausser: [name] });
    } catch (fehler) {
      if (fehler?.code === KEIN_PROVIDER) {
        console.error(`[fyos-provider] ${fehler.message}`);
        return;
      }
      throw fehler;
    }
    const reg = (await this.harness.snapshot(Register, CTX).catch(() => null)) ?? { agents: [] };
    for (const eintrag of reg.agents ?? []) {
      if (eintrag.archiviert) continue;
      const meta = await this.harness.snapshot(AgentMeta, eintrag.id, CTX).catch(() => null);
      if (meta?.modell) continue;
      const conv = await gespraechOeffnen(this.harness, eintrag.id).catch(() => null);
      if (!conv) continue;
      const agent = await agentVon(conv);
      if (agent.model?.provider !== name) continue;
      const von = this.kette.provider(name);
      const rolle = von && von.maxModelId !== von.modelId && agent.model?.modelId === von.maxModelId ? 'max' : 'standard';
      await this.#wechseln(conv, agent, ziel, rolle, { geplant: false });
    }
  }

  async gespraech(id) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) return null;
    const meta = (await this.harness.snapshot(AgentMeta, id, CTX)) ?? {
      id,
      titel: 'Gespräch',
      erstellt: null,
      arbeitsbereich: 'standard',
      modell: null,
      archiviert: false,
      art: 'mensch',
    };
    const usage = await this.harness.snapshot(UsageDoc, id, CTX);
    const agent = await agentVon(conv);
    return {
      id,
      meta,
      agent: { model: agent.model ?? null, cwd: agent.cwd ?? null, tools: agent.tools.map((t) => t.name) },
      usage: usage ?? null,
    };
  }

  /**
   * Der sichtbare Verlauf: die neuesten `limit` Einträge in aufsteigender Reihenfolge, AUCH vor dem letzten Kopf-Marker
   * (`pi.reset`, `pi.compaction`). `conv.context()` und der erste Snapshot des Stroms liefern nur das aktive Fenster ab dem
   * Marker; nach `leeren` bleibt dort nur der Marker, nach Verdichten Zusammenfassung plus ca. 32k Token. Die Clients
   * versprechen aber „der bisherige Verlauf bleibt sichtbar“ (befehle.js, #neu).
   */
  async verlauf(id, limit = 400) {
    return verlaufVon(this.harness, id, { limit });
  }

  // --- Browser für die Oberfläche (lokaler Einstieg, Paket A6) -------------------------------------------------------

  /** Nur im lokalen Einstieg oder, mit `name`, wo diese Fähigkeit der Oberfläche eingeschaltet ist (`kann` in src/config.js). */
  #nurLokal(name = null) {
    const an = name ? kann(this.cfg, name) : this.pd.lokal === true;
    if (!an) throw Object.assign(new Error('Unbekannte Route'), { status: 404 });
  }

  /** Stand des Browsers, ohne ihn zu starten: gibt es einen, läuft er, welche Seite. */
  async browserStand() {
    this.#nurLokal('browser');
    return this.browser.stand();
  }

  /**
   * Das Bild der Seite für die Fläche in der Oberfläche. `kenn`: Kennung des Bildes, das die Oberfläche schon hat; ist das
   * neue gleich, kommt es nicht noch einmal. Läuft der Browser nicht, gibt es kein Bild (er wird dafür nicht gestartet).
   */
  async browserBild(kenn = '') {
    this.#nurLokal('browser');
    const stand = await this.browser.stand();
    if (!stand.laeuft) return { ...stand, bild: null };
    const b = await this.browser.bildRoh().catch(() => null);
    if (!b) return { ...stand, bild: null };
    if (kenn && b.kenn === kenn) return { ...stand, kenn: b.kenn, unveraendert: true };
    return { ...stand, kenn: b.kenn, typ: b.typ, bild: b.base64 };
  }

  /**
   * Der Mensch bedient den Browser aus der Oberfläche. `gespraech`: die sichtbare Sitzung, deren Ordner für Dateien und
   * relative Pfade gilt. Antwort wie `browserBild`.
   */
  async browserAktion({ gespraech = null, ...aktion } = {}) {
    this.#nurLokal('browser');
    if (!this.browser.verfuegbar()) throw Object.assign(new Error((await this.browser.stand()).grund), { status: 409 });
    let ordner = null;
    if (gespraech !== null && gespraech !== undefined && gespraech !== '') {
      const conv = await gespraechOeffnen(this.harness, gespraech).catch(() => undefined);
      ordner = conv ? ((await agentVon(conv)).cwd ?? null) : null;
    }
    try {
      await this.browser.mensch(aktion, { ordner });
    } catch (fehler) {
      throw Object.assign(new Error(String(fehler?.message ?? fehler).split('\n')[0].slice(0, 300)), { status: 400 });
    }
    return this.browserBild();
  }

  // --- Stände und Zurückspulen (lokaler Einstieg, Paket A5 dritter Teil, src/staende.js) -----------------------------

  /** Gesprächs-Griff und Ordner der Sitzung; 404, wenn es hier keine Stände gibt (voller Runner, ausgeschaltet). */
  async #staendeLage(id) {
    this.#nurLokal('staende');
    if (!this.staende.an) throw Object.assign(new Error('Unbekannte Route'), { status: 404 });
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw Object.assign(new Error('Gespräch nicht gefunden'), { status: 404 });
    return { conv, ordner: (await agentVon(conv)).cwd ?? null };
  }

  /**
   * Der sichtbare Verlauf für die Stände: die Einträge und die Kennungen derer, die ein früheres Zurückspulen schon aus dem
   * Kontext des Modells genommen hat.
   */
  async #staendeVerlauf(conv) {
    const eintraege = await sichtbarerVerlauf(conv, { limit: STAENDE_VERLAUF });
    const ausgelassen = new Set();
    for (const e of eintraege) for (const x of e.edits ?? []) if (x?.action === 'omit') ausgelassen.add(x.target);
    return { eintraege, ausgelassen };
  }

  /**
   * Geänderte Dateien und Stände eines Gesprächs, für die Tafel „Änderungen“ der Oberfläche.
   * → { ordner, dateien: [{ pfad, relativ, zustand, plus, minus, aenderungen, fremd, gesichert }], staende: [{ id, zeit, titel, aenderungen, dateien, gespraech }], gesamt }
   */
  async staendeVon(id) {
    const { conv, ordner } = await this.#staendeLage(id);
    const { eintraege, ausgelassen } = await this.#staendeVerlauf(conv);
    return { ordner, ...this.staende.uebersicht(id, { ordner, eintraege: eintraege.filter((e) => !ausgelassen.has(e.id)) }) };
  }

  /** Der Unterschied einer Datei zwischen dem Stand vor der Arbeit des Agenten und jetzt (Unified-Patch). */
  async staendeDiff(id, pfad) {
    const { ordner } = await this.#staendeLage(id);
    if (!pfad) throw Object.assign(new Error('pfad fehlt'), { status: 400 });
    return this.staende.diff(id, String(pfad), { ordner });
  }

  // --- Dateisuche für die Oberfläche (lokaler Einstieg, Tafel „Dateien“) ----------------------------------------------

  /**
   * Dateien im Ordner der Sitzung nach einem getippten Text suchen. Derselbe Weg wie das Werkzeug `find` (rg, sonst git,
   * sonst der eigene Gang: beachtet .gitignore), ohne Dateien der Sperrliste. Gesucht wird nur im eigenen Ordner der
   * Sitzung, solange er erlaubt ist: dieselbe Grenze wie beim Lesen einer Datei (`GET /api/datei`).
   * → { ordner, weg, treffer: [{ relativ, name }], gesamt, gekuerzt, unvollstaendig }
   */
  async dateienSuche(id, q, limit) {
    this.#nurLokal('dateien');
    const frage = TEXT(q, 200).trim();
    if (!frage) throw Object.assign(new Error('q fehlt'), { status: 400 });
    let g = null;
    try {
      g = await this.gespraech(id);
    } catch {
      g = null;
    }
    if (!g) throw Object.assign(new Error('Gespräch nicht gefunden'), { status: 404 });
    const ordner = ordnerVon(this.cfg, g.meta);
    if (!ordner) throw Object.assign(new Error('Diese Sitzung hat keinen eigenen Ordner'), { status: 409 });
    const hoechstens = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 50;
    this.dateiLister ??= dateiLister({ env: { ...process.env, ...(this.pd.env ?? {}) } });
    const liste = await this.dateiLister(ordner);
    const sperre = this.pd.dateiSperre ?? [];
    const { treffer, gesamt } = dateienSuchen(
      liste.pfade.filter((p) => !pfadGesperrt(p, sperre)),
      frage,
      hoechstens,
    );
    return {
      ordner,
      weg: liste.weg,
      treffer: treffer.map((relativ) => ({ relativ, name: relativ.slice(relativ.lastIndexOf('/') + 1) })),
      gesamt,
      gekuerzt: gesamt > treffer.length,
      // die Liste der Dateien selbst war zu lang oder die Zeit lief ab: es kann mehr Treffer geben, als gezählt sind
      unvollstaendig: liste.mehr === true,
    };
  }

  /**
   * Zurückspulen. Zwei Formen:
   *  - `stand`: Dateien und Gespräch auf den Stand vor einer Nachricht des Menschen. `dateien: false` lässt die Dateien,
   *    `gespraech: false` das Gespräch, wie es ist. Das Gespräch bleibt dasselbe: was nach dem Stand kam, bleibt lesbar und
   *    zählt für das Modell nicht mehr. Liegt der Stand vor einem Leeren oder Verdichten, geht nur der Teil mit den Dateien.
   *  - `datei`: eine Datei auf ihren Zustand vor der Arbeit des Agenten; das Gespräch bleibt, das Modell erfährt es vor
   *    der nächsten Nachricht.
   * `probe: true` ändert nichts und sagt, was geschähe. Wurde eine Datei seit der letzten Änderung des Agenten von jemand
   * anderem geändert, geschieht nichts (Status 409 mit `konflikte`), außer mit `trotzdem`. Während der Agent arbeitet: 409.
   */
  async zurueck(id, { stand = null, datei = null, dateien = true, gespraech = true, trotzdem = false, probe = false } = {}) {
    const { conv, ordner } = await this.#staendeLage(id);
    const live = await this.harness.snapshot(LiveDoc, id, CTX).catch(() => null);
    if (live?.run && !probe) throw Object.assign(new Error('Der Agent arbeitet gerade. Erst anhalten, dann zurückspulen.'), { status: 409 });
    const kurzListe = (liste) => liste.map((d) => ({ relativ: d.relativ, aktion: d.aktion }));

    if (datei !== null && datei !== undefined && datei !== '') {
      const pfad = String(datei);
      if (probe) return { probe: true, datei: pfad, gespraech: false, dateien: this.staende.pruefen(id, { datei: pfad, ordner }).dateien };
      const r = this.staende.zurueck(id, { datei: pfad, trotzdem: trotzdem === true, ordner });
      const geaendert = r.dateien.filter((d) => d.aktion === 'wiederhergestellt' || d.aktion === 'geloescht');
      await eintragSchreiben(conv, { eintrag: { art: 'fyos.zurueck', daten: { art: 'datei', zeit: jetzt(), gespraech: false, dateien: kurzListe(r.dateien) } } });
      if (geaendert.length) await this.#notizFuerModell(conv, id, zurueckNotiz(geaendert));
      return { ok: true, gespraech: false, dateien: r.dateien, nachricht: null };
    }

    const standId = String(stand ?? '');
    if (!standId) throw Object.assign(new Error('stand oder datei fehlt'), { status: 400 });
    const { eintraege, ausgelassen } = await this.#staendeVerlauf(conv);
    const stelle = standId === STAND_ANFANG ? -1 : eintraege.findIndex((e) => e.kind === 'fyos.mensch' && e.data?.von !== 'runner' && String(e.id) === standId);
    let kopf = -1;
    eintraege.forEach((e, i) => {
      if (e.kind === 'pi.reset' || e.kind === 'pi.compaction') kopf = i;
    });
    const m = stelle >= 0 ? eintraege[stelle] : null;
    // Das Gespräch kann mit zurück, wenn die Nachricht noch im Kontext des Modells liegt.
    const geht = m !== null && stelle > kopf && !ausgelassen.has(m.id);
    const mitGespraech = gespraech !== false && geht;
    const mitDateien = dateien !== false;
    if (!mitGespraech && !mitDateien) {
      throw Object.assign(new Error(geht ? 'Weder Dateien noch Gespräch gewählt' : 'Das Gespräch lässt sich auf diesen Stand nicht zurückspulen (er liegt vor einem Leeren oder Verdichten, oder ist schon zurückgenommen)'), { status: 409 });
    }
    // Was das Modell nach dem Zurückspulen nicht mehr sieht: alles ab der Nachricht. Die Einträge des Systemtexts bleiben.
    const ziele = mitGespraech ? eintraege.slice(stelle).filter((e) => (e.model ?? []).length > 0 && !String(e.kind).startsWith('pi.system') && !ausgelassen.has(e.id)) : [];
    if (probe) {
      return {
        probe: true,
        stand: standId,
        zeit: m?.data?.zeit ?? null,
        gespraech: mitGespraech,
        ...(gespraech !== false && !geht ? { gespraechGrund: m === null ? 'nicht_im_verlauf' : ausgelassen.has(m.id) ? 'schon_zurueck' : 'verdichtet' } : {}),
        eintraege: ziele.length,
        dateien: mitDateien ? this.staende.pruefen(id, { stand: standId, ordner }).dateien : [],
      };
    }
    // Erst die Dateien (ein Konflikt bricht hier ab, bevor irgendetwas geändert ist), dann das Gespräch.
    const getan = mitDateien ? this.staende.zurueck(id, { stand: standId, trotzdem: trotzdem === true, ordner }).dateien : [];
    const daten = {
      art: 'stand',
      stand: standId,
      zeit: jetzt(),
      standZeit: m?.data?.zeit ?? null,
      gespraech: mitGespraech,
      ...(mitGespraech ? { ab: m.id } : {}),
      dateien: kurzListe(getan),
    };
    if (mitGespraech) {
      await ausKontextNehmen(conv, { eintrag: { art: 'fyos.zurueck', daten }, ziele: ziele.map((e) => e.id) });
      await this.#nachZurueck(conv, id, eintraege.slice(0, stelle).filter((e) => !ausgelassen.has(e.id)));
    } else {
      await eintragSchreiben(conv, { eintrag: { art: 'fyos.zurueck', daten } });
      const geaendert = getan.filter((d) => d.aktion === 'wiederhergestellt' || d.aktion === 'geloescht');
      if (geaendert.length) await this.#notizFuerModell(conv, id, zurueckNotiz(geaendert));
    }
    return { ok: true, stand: standId, gespraech: mitGespraech, dateien: getan, nachricht: mitGespraech ? String(m.data?.text ?? '') : null };
  }

  /** Eine Notiz, die das Modell vor der nächsten Nachricht einmal liest (sende). */
  async #notizFuerModell(conv, id, text) {
    await conv.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, id);
      doc.notizen = [...(Array.isArray(doc.notizen) ? doc.notizen : []), TEXT(text, 1500)].slice(-5);
    }, CTX);
  }

  /**
   * Nach dem Zurückspulen des Gesprächs: die Aufgabenliste zeigt wieder, was das Modell zuletzt gesetzt hatte (sein letzter
   * `todo`-Aufruf vor dem Stand), und der Modus der Sitzung wird vor der nächsten Nachricht neu genannt, falls eine Notiz
   * dazu mit zurückgenommen wurde.
   */
  async #nachZurueck(conv, id, davor) {
    let roh = null;
    for (const e of davor) {
      for (const n of e.model ?? []) {
        if (n?.role !== 'assistant' || !Array.isArray(n.content)) continue;
        for (const b of n.content) if (b?.type === 'toolCall' && b.name === 'todo') roh = b.arguments?.eintraege ?? [];
      }
    }
    const liste = roh === null ? [] : aufgabenNormalisieren(roh).eintraege;
    const alt = await this.harness.snapshot(Aufgabenliste, id, CTX).catch(() => null);
    const listeAendern = Boolean(alt?.eintraege?.length) || liste.length > 0;
    await conv.commit(async (tx) => {
      const meta = await tx.doc(AgentMeta, id);
      if (meta.modusGemeldet) meta.modusNeuMelden = true;
      if (!listeAendern) return;
      const doc = await tx.doc(Aufgabenliste, id);
      doc.eintraege = liste;
      doc.geaendert = jetzt();
    }, CTX);
  }

  /**
   * Die Aufgabenliste eines Gesprächs, die der Agent mit `todo` führt (aufgabenliste.js). Leer, solange er keine angelegt hat.
   * @returns {Promise<{eintraege: Array<{text: string, zustand: string}>, geaendert: number|null, fertig: number, laeuft: number, offen: number}>}
   */
  async aufgaben(id) {
    const doc = await this.harness.snapshot(Aufgabenliste, id, CTX).catch(() => null);
    const eintraege = Array.isArray(doc?.eintraege) ? doc.eintraege : [];
    return { eintraege, geaendert: doc?.geaendert ?? null, ...zaehlen(eintraege) };
  }

  async ansicht(id, { voll = false, limit = 400 } = {}) {
    const [sicht, meta, usage, aufgaben] = await Promise.all([
      ansichtVon(this.harness, id, { voll, limit }),
      this.harness.snapshot(AgentMeta, id, CTX).catch(() => null),
      this.harness.snapshot(UsageDoc, id, CTX).catch(() => null),
      this.aufgaben(id),
    ]);
    if (!sicht) return null;
    // `usage.context = { tokens, window }` (kontext-anzeige.js): Füllung nach der letzten Antwort (null nach leeren/verdichten) und Fenster des Modells.
    const kontext = nutzungMitKontext(usage, kontextAusEintraegen(sicht.entries), await this.kontextFenster(id));
    return {
      id,
      meta: meta ?? null,
      // Lokaler Einstieg: angehängte Bilder gehen ohne ihre Daten an die Oberfläche (src/anhaenge.js `ohneBilddaten`)
      entries: kann(this.cfg, 'anhaenge') ? sicht.entries.map(ohneBilddaten) : sicht.entries,
      fenster: sicht.fenster,
      messages: sicht.messages,
      usage: kontext,
      aufgaben,
    };
  }

  async neuesGespraech({ titel, arbeitsbereich = 'standard', modell = null, art = 'mensch', ordner = null, modus = null, arbeitsbaum = false } = {}) {
    if (!this.cfg.arbeitsbereiche[arbeitsbereich]) {
      throw new Error(`Unbekannter Arbeitsbereich: ${arbeitsbereich}`);
    }
    // Modus der Sitzung (src/modus.js): nur im lokalen Einstieg, sonst gibt es ihn nicht.
    const startModus = this.#modusPruefen(modus);
    // Ordner je Sitzung: gewinnt gegen den Arbeitsbereich als cwd; geprüft wird hier (nicht nur an der Haustür), gespeichert
    // wird der aufgelöste Pfad. Fehler tragen `status` 400/403/404 (OrdnerFehler).
    let ordnerEcht = null;
    if (ordner !== null && ordner !== undefined && ordner !== '') {
      ordnerEcht = (await ordnerPruefen(this.pd.ordnerErlaubt ?? [], ordner)).echt;
    }
    if (modell && !modellListe(this.cfg).some((m) => m.id === modell)) {
      throw new Error(`Unbekanntes Modell: ${modell}`);
    }
    const meta = {
      titel: TEXT(titel, 120) || 'Neuer Agent',
      arbeitsbereich,
      ordner: ordnerEcht,
      modell,
      erstellt: jetzt(),
      art,
    };
    const conv = await gespraechAnlegen(this.harness, { agent: agentFuer(this.cfg, { ...meta, id: 'neu' }) });
    await conv.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, conv.id);
      Object.assign(doc, {
        titel: meta.titel,
        arbeitsbereich,
        ordner: ordnerEcht,
        modell,
        erstellt: meta.erstellt,
        art,
        archiviert: false,
        ...(startModus && startModus !== MODUS_VORGABE ? { modus: startModus } : {}),
      });
      const reg = await tx.doc(Register);
      const eintrag = reg.agents.find((a) => a.id === conv.id);
      const neu = registerEintrag({ ...doc, id: conv.id });
      if (eintrag) Object.assign(eintrag, neu);
      else reg.agents.push(neu);
      reg.aktualisiert = jetzt();
    }, CTX);
    // Git je Sitzung (src/arbeitsbaum.js, L10): ein eigener Arbeitsbaum auf eigenem Zweig, die Sitzung arbeitet darin.
    if (arbeitsbaum === true) await this.#arbeitsbaumEinrichten(conv, ordnerEcht, meta.titel);
    return this.gespraech(conv.id);
  }

  async #arbeitsbaumEinrichten(conv, ordnerEcht, titel) {
    if (!kann(this.cfg, 'git')) throw Object.assign(new Error('Git je Sitzung ist an diesem Runner nicht eingeschaltet'), { status: 400 });
    if (!ordnerEcht) throw Object.assign(new Error('Ein eigener Arbeitsbaum braucht einen Ordner in einem Git-Repo'), { status: 400 });
    const baum = await arbeitsbaumAnlegen({ ordner: ordnerEcht, sitzung: conv.id, titel });
    const ordnerBaum = (await ordnerPruefen(this.pd.ordnerErlaubt ?? [], baum.ordner)).echt;
    await conv.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, conv.id);
      Object.assign(doc, { ordner: ordnerBaum, arbeitsbaum: { repo: baum.repo, pfad: baum.pfad, zweig: baum.zweig, basis: baum.basis } });
      const reg = await tx.doc(Register);
      const eintrag = reg.agents.find((a) => a.id === conv.id);
      if (eintrag) Object.assign(eintrag, registerEintrag({ ...doc, id: conv.id }));
      reg.aktualisiert = jetzt();
    }, CTX);
    const meta = await this.harness.snapshot(AgentMeta, conv.id, CTX);
    await umstellen(conv, agentFuer(this.cfg, { ...meta, id: conv.id }));
  }

  /** Der Arbeitsbaum der Sitzung `id` oder ein Fehler 404 (keine Sitzung, kein Arbeitsbaum, Git aus). */
  async #arbeitsbaumVon(id) {
    if (!kann(this.cfg, 'git')) throw Object.assign(new Error('Unbekannte Route'), { status: 404 });
    const meta = await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null);
    if (!meta) throw Object.assign(new Error('Gespräch nicht gefunden'), { status: 404 });
    if (!meta.arbeitsbaum?.pfad) throw Object.assign(new Error('Diese Sitzung hat keinen eigenen Arbeitsbaum'), { status: 404 });
    return meta.arbeitsbaum;
  }

  /** Stand des Arbeitsbaums: Zweig, Kopf, Commits seit dem Anlegen, geänderte Dateien. */
  async gitStand(id) {
    const b = await this.#arbeitsbaumVon(id);
    return { ...(await gitStand(b.pfad, { basis: b.basis })), repo: b.repo, pfad: b.pfad };
  }

  /** Alles Geänderte im Arbeitsbaum committen (der Mensch gibt die Nachricht). */
  async gitCommit(id, nachricht) {
    const b = await this.#arbeitsbaumVon(id);
    return gitCommit(b.pfad, nachricht);
  }

  /** Zweig pushen und PR anlegen (`gh`). Nur auf ausdrücklichen Wunsch des Menschen (Knopf in der Oberfläche). */
  async gitPr(id, { titel, text } = {}) {
    const b = await this.#arbeitsbaumVon(id);
    return gitPr(b.pfad, { titel, text, gh: this.pd.gitGh || 'gh' });
  }

  /** Ein gewünschter Modus: `null` (nichts gewünscht) oder gültig und im lokalen Einstieg; sonst ein Fehler mit `status` 400. */
  #modusPruefen(modus) {
    if (modus === null || modus === undefined || modus === '') return null;
    if (this.pd.lokal !== true) throw Object.assign(new Error('Einen Modus je Sitzung gibt es nur im lokalen Einstieg'), { status: 400 });
    const m = modusGueltig(String(modus));
    if (!m) throw Object.assign(new Error('Unbekannter Modus (planen, fragen, frei, umgehen)'), { status: 400 });
    return m;
  }

  /**
   * Das Sprachgespräch „Persona Sprache“ (sprache-agent.js, RUNNER-SPRACHE.md#sprach-agent): ein eigenes, ewiges Gespräch mit kurzem Systemkopf,
   * nur den Sprach-Werkzeugen und der Bahn max. Es wird beim ersten Gebrauch angelegt und danach über das Register wiedergefunden
   * (Art `sprache`), auch nach einem Neustart. Wirft, wenn der Sprach-Agent nicht eingeschaltet ist (`sprache.agent.an`).
   */
  spracheAgent() {
    if (!this._spracheLauf) {
      this._spracheLauf = this.#spracheAgentSuchen().finally(() => {
        this._spracheLauf = null;
      });
    }
    return this._spracheLauf;
  }

  async #spracheAgentSuchen() {
    if (!this.spracheErweiterung) throw new Error('Sprach-Agent nicht eingeschaltet (sprache.agent.an)');
    if (this._spracheId !== null) {
      const c = await gespraechOeffnen(this.harness, this._spracheId).catch(() => null);
      if (c) return this._spracheId;
      this._spracheId = null;
    }
    const reg = (await this.harness.snapshot(Register, CTX)) ?? { agents: [] };
    for (const e of reg.agents ?? []) {
      if (e.art !== 'sprache' || e.archiviert) continue;
      const c = await gespraechOeffnen(this.harness, e.id).catch(() => null);
      if (c) {
        this._spracheId = e.id;
        return e.id;
      }
    }
    const roh = this.cfg.sprache?.agent?.modell;
    const modell = roh
      ? { provider: roh.provider ?? this.cfg.pi_durable.model.provider, modelId: roh.modelId ?? roh }
      : modellRef(this.cfg, 'max');
    const raum = this.cfg.arbeitsbereiche.standard;
    const conv = await gespraechAnlegen(this.harness, {
      agent: { model: modell, cwd: raum?.pfad, extensions: [this.spracheErweiterung] },
    });
    await conv.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, conv.id);
      Object.assign(doc, { titel: 'Persona Sprache', arbeitsbereich: 'standard', modell: null, erstellt: jetzt(), art: 'sprache', archiviert: false });
      const r = await tx.doc(Register);
      const neu = registerEintrag({ ...doc, id: conv.id });
      const eintrag = r.agents.find((a) => a.id === conv.id);
      if (eintrag) Object.assign(eintrag, neu);
      else r.agents.push(neu);
      r.aktualisiert = jetzt();
    }, CTX);
    this._spracheId = conv.id;
    return conv.id;
  }

  async aendereGespraech(id, { titel, arbeitsbereich, modell, archiviert, angepinnt, modus } = {}) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    const alt = (await this.harness.snapshot(AgentMeta, id, CTX)) ?? {};
    const neuerModus = modus === undefined ? null : this.#modusPruefen(modus);
    const neu = {
      titel: titel === undefined ? alt.titel : TEXT(titel, 120) || alt.titel,
      arbeitsbereich: arbeitsbereich ?? alt.arbeitsbereich ?? 'standard',
      modell: modell === undefined ? alt.modell : modell,
      archiviert: archiviert === undefined ? !!alt.archiviert : !!archiviert,
      // Anpinnen ändert nur die Reihenfolge in der Seitenleiste, nichts am Agenten.
      angepinnt: angepinnt === undefined ? !!alt.angepinnt : !!angepinnt,
      // Modus der Sitzung (src/modus.js). Wer in den Plan-Modus wechselt, merkt sich den Modus davor: dorthin geht es nach
      // einem genehmigten Plan zurück. Das Modell erfährt den Wechsel vor der nächsten Nachricht (sende).
      ...(neuerModus ? { modus: neuerModus, ...(neuerModus === 'planen' && modusVon(alt) !== 'planen' ? { modusDavor: modusVon(alt) } : {}) } : {}),
    };
    if (!this.cfg.arbeitsbereiche[neu.arbeitsbereich]) throw new Error('Unbekannter Arbeitsbereich');
    // Ein gefundenes Modell (`<modelId>@<provider>`, src/modellquellen.js) wird angemeldet und mit seiner Quelle gemerkt.
    if (modell !== undefined) {
      const k = neu.modell ? quellKennung(neu.modell) : null;
      if (k) {
        const e = await this.#quelleAnmelden(k.provider, k.modelId);
        if (!e) throw Object.assign(new Error('Dieses Modell antwortet gerade nicht'), { status: 400 });
        neu.modellQuelle = { provider: k.provider, modelId: k.modelId, baseUrl: e.baseUrl, titel: e.titel ?? null, contextWindow: e.contextWindow ?? null };
      } else {
        if (neu.modell && !modellListe(this.cfg).some((m) => m.id === neu.modell)) throw new Error('Unbekanntes Modell');
        neu.modellQuelle = null;
      }
    }
    // Wer nur anpinnt oder den Modus wechselt, lässt den Agenten in Ruhe; jede andere Änderung stellt ihn wie bisher neu ein.
    const nurAnzeige = (angepinnt !== undefined || modus !== undefined) && titel === undefined && arbeitsbereich === undefined && modell === undefined && archiviert === undefined;
    if (!nurAnzeige) await umstellen(conv, agentFuer(this.cfg, { ...alt, ...neu, id }));
    await conv.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, id);
      Object.assign(doc, neu);
      const reg = await tx.doc(Register);
      const eintrag = reg.agents.find((a) => a.id === id);
      if (eintrag) Object.assign(eintrag, registerEintrag({ ...doc, id }));
      reg.aktualisiert = jetzt();
    }, CTX);
    return this.gespraech(id);
  }

  /**
   * `kanal` (z. B. `sprache`) steht im Eintrag; `kopf` ist ein Zusatz-Abschnitt, der nur dem Modell vorangestellt wird
   * (Sprachprofil), nicht im Eintrag steht und im Verlauf der Clients nicht erscheint.
   * `klasse` ('max' | 'hintergrund') stellt vor dem Zug die Bahn ein (ADR-209); ohne sie bleibt das Modell, wie es ist.
   * `von: 'runner'` kennzeichnet eine Nachricht, die der Runner selbst schreibt (Antwort auf einen Plan oder eine Freigabe im
   * lokalen Einstieg): die Oberfläche zeigt statt der Nachricht die kurze Zeile `kurz`, nicht eine Nachricht des Menschen.
   */
  async sende(id, text, { art = 'folgen', requestId, kanal = null, kopf = null, klasse = null, von = 'mensch', kurz = null, anhaenge = null } = {}) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    let inhalt = TEXT(text, 40_000).trim();
    // Anhänge (Bilder, Dateien) nimmt der lokale Einstieg an und der volle Runner mit `pi_durable.oberflaeche.anhaenge`
    // (src/anhaenge.js); mit ihnen darf der Satz leer sein.
    const mitAnhang = Array.isArray(anhaenge) && anhaenge.length > 0;
    if (mitAnhang && (!kann(this.cfg, 'anhaenge') || !this.anhaenge.an)) throw Object.assign(new Error('Dieser Runner nimmt keine Anhänge an'), { status: 400 });
    if (!inhalt && !mitAnhang) throw new Error('Nachricht ist leer');
    // Slash-Befehle: ein bekannter Befehl wird hier ausgeführt und erreicht das Modell nicht. Skills und
    // Prompt-Vorlagen werden zu Text und gehen als gewöhnliche Nachricht weiter; Unbekanntes bleibt Text.
    let vorlage = null;
    if (inhalt.startsWith('/') && art !== 'abweisen') {
      const b = await this.befehle.versuche(id, inhalt, { requestId });
      if (b && !b.modell) {
        return { id: null, art, befehl: { name: b.name, ok: b.ok, text: b.text, aktion: b.aktion ?? null, ...(b.wiederholt ? { wiederholt: true } : {}) } };
      }
      if (b?.modell) {
        vorlage = { name: b.name, art: b.art, eingabe: inhalt };
        inhalt = TEXT(b.text, 40_000);
      }
    }
    // Besitzer' Züge aus App und FLE Link laufen auf der Besitzer-Bahn, sonst gibt ihnen das Tor keine Vorfahrt (Nr. 971).
    // ein gefundenes Modell (src/modellquellen.js) nach einem Neustart wieder anmelden, bevor der Zug es braucht
    await this.#quelleSicherstellen(await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null));
    if (!(klasse && (await this.bahnEinstellen(id, klasse)))) await this.#providerWaehlen(conv, id);
    // Lokaler Einstieg: hat sich der Modus der Sitzung geändert, erfährt es das Modell vor dieser Nachricht (einmal). Im
    // Systemtext steht der Modus nicht: der bleibt gleich und damit im Prompt-Cache.
    if (this.pd.lokal === true) {
      const meta = await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null);
      const modus = modusVon(meta);
      // `modusNeuMelden`: ein Zurückspulen hat die Notiz zum Modus mit aus dem Kontext genommen (zurueck).
      const modusNeu = meta?.modusNeuMelden === true || modus !== (modusGueltig(meta?.modusGemeldet) ?? MODUS_VORGABE);
      // Hat der Mensch Dateien zurückgesetzt, ohne das Gespräch zurückzuspulen, erfährt es das Modell ebenfalls hier, einmal.
      const notizen = Array.isArray(meta?.notizen) ? meta.notizen.filter((n) => typeof n === 'string' && n) : [];
      if (modusNeu || notizen.length) {
        kopf = [...(modusNeu ? [modusNotiz(modus)] : []), ...notizen, kopf].filter(Boolean).join('\n\n');
        await conv.commit(async (tx) => {
          const doc = await tx.doc(AgentMeta, id);
          if (modusNeu) {
            doc.modusGemeldet = modus;
            doc.modusNeuMelden = false;
          }
          if (notizen.length) doc.notizen = [];
        }, CTX);
      }
    }
    // Anhänge: ablegen und Bilder fürs Modell vorbereiten. Das Modell liest hinter dem Satz, was angehängt ist und wo es liegt;
    // Bilder bekommt es als Bild-Blöcke, wenn es Bilder sieht. Im Verlauf steht der Satz des Menschen ohne diese Zeilen.
    let anhang = null;
    if (mitAnhang) {
      const sicht = await this.bildsicht.sieht();
      anhang = await this.anhaenge.annehmen(id, anhaenge, { bilderAnsModell: sicht.bilder });
    }
    const satz = anhang?.text ? [inhalt, anhang.text].filter(Boolean).join('\n\n') : inhalt;
    const submission = await zugStarten(conv, {
      text: kopf ? `${TEXT(kopf, 4000)}\n\n${satz}` : satz,
      ...(anhang?.bilder.length ? { bilder: anhang.bilder } : {}),
      wennBeschaeftigt: art === 'steuern' ? 'steuern' : art === 'abweisen' ? 'abweisen' : 'folgen',
      anfrageId: requestId || `web:${randomUUID()}`,
      eintrag: {
        art: 'fyos.mensch',
        daten: {
          text: vorlage ? vorlage.eingabe : inhalt,
          von: von === 'runner' ? 'runner' : 'mensch',
          ...(von === 'runner' && kurz ? { kurz: TEXT(kurz, 80) } : {}),
          art,
          zeit: jetzt(),
          ...(kanal ? { kanal: TEXT(kanal, 24) } : {}),
          ...(vorlage ? { vorlage: vorlage.name, vorlageArt: vorlage.art } : {}),
          ...(anhang?.eintraege.length ? { anhaenge: anhang.eintraege } : {}),
        },
      },
    });
    return { id: submission.id, art, ...(anhang?.eintraege.length ? { anhaenge: anhang.eintraege.map(({ art: a, name, groesse, ansModell }) => ({ art: a, name, groesse, ...(a === 'bild' ? { ansModell } : {}) })) } : {}) };
  }

  /**
   * Was dieser Runner an einer Nachricht annimmt (lokaler Einstieg, Paket A7): ob überhaupt, ob das Modell Bilder sieht
   * (und woher er das weiß), und die Grenzen. Die Oberfläche richtet ihre Büroklammer danach.
   */
  async anhaengeStand() {
    this.#nurLokal('anhaenge');
    if (!this.anhaenge.an) throw Object.assign(new Error('Unbekannte Route'), { status: 404 });
    const sicht = await this.bildsicht.sieht();
    return {
      an: true,
      bilder: sicht.bilder,
      bilderQuelle: sicht.quelle,
      grenzen: {
        anzahl: ANHANG_GRENZEN.anzahl,
        bildBytes: ANHANG_GRENZEN.bildBytes,
        dateiBytes: ANHANG_GRENZEN.dateiBytes,
        gesamtBytes: ANHANG_GRENZEN.gesamtBytes,
        bildKante: this.anhaenge.bildKante,
      },
    };
  }

  async abbrechen(id) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    await zugAbbrechen(conv);
  }

  async leeren(id, uebergabe) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    await kontextLeeren(conv, uebergabe ? TEXT(uebergabe, 4000) : undefined);
    // Die Aufgabenliste (todo) gehört zum geleerten Kontext: das Modell sieht sie danach nicht mehr, also zeigt sie auch die
    // Oberfläche nicht weiter. Nur wenn es eine gibt; ein Gespräch ohne Liste bekommt hier kein Dokument.
    const liste = await this.harness.snapshot(Aufgabenliste, id, CTX).catch(() => null);
    if (liste?.eintraege?.length) {
      await conv.commit(async (tx) => {
        const doc = await tx.doc(Aufgabenliste, id);
        doc.eintraege = [];
        doc.geaendert = Date.now();
      }, CTX);
    }
  }

  async verdichten(id, hinweis) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    return verlaufVerdichten(conv, hinweis ? TEXT(hinweis, 1000) : undefined);
  }

  async zweig(id, entryId, titel) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    const at = entryId || (await letzterEintragId(conv));
    if (!at) throw new Error('Das Gespräch hat noch keinen Eintrag zum Abzweigen');
    const original = (await this.harness.snapshot(AgentMeta, id, CTX)) ?? {};
    const fork = await abzweigen(conv, at, {
      agent: agentFuer(this.cfg, { ...original, titel: titel || `${original.titel ?? 'Gespräch'} · Zweig` }),
    });
    await fork.commit(async (tx) => {
      const doc = await tx.doc(AgentMeta, fork.id);
      Object.assign(doc, {
        titel: TEXT(titel, 120) || `${original.titel ?? 'Gespräch'} · Zweig`,
        arbeitsbereich: original.arbeitsbereich ?? 'standard',
        ordner: original.ordner ?? null,
        modell: original.modell ?? null,
        erstellt: jetzt(),
        archiviert: false,
        art: 'zweig',
        // Das Register trug `parent` bisher nie ein (Protokoll verspricht es); /baum liest es.
        parent: id,
      });
      const reg = await tx.doc(Register);
      const eintrag = reg.agents.find((a) => a.id === fork.id);
      const neu = registerEintrag({ ...doc, id: fork.id });
      if (eintrag) Object.assign(eintrag, neu);
      else reg.agents.push(neu);
      reg.aktualisiert = jetzt();
    }, CTX);
    return this.gespraech(fork.id);
  }

  async freigaben() {
    const doc = (await this.harness.snapshot(Freigaben, CTX)) ?? { eintraege: {} };
    const reg = (await this.harness.snapshot(Register, CTX)) ?? { agents: [] };
    const titel = new Map((reg.agents ?? []).map((a) => [a.id, a.titel]));
    return Object.values(doc.eintraege ?? {})
      .map((f) => {
        const gespraechTitel = titel.get(f.conversationId) ?? f.conversationId;
        // Entscheidung 586: jede Freigabe trägt einen Kurzkontext, auch ältere Einträge ohne (dann der Rückfall).
        return { ...f, gespraechTitel, kontext: kontextAnzeigen(f, { titel: titel.get(f.conversationId) }) };
      })
      .sort((a, b) => (b.erstellt ?? 0) - (a.erstellt ?? 0));
  }

  /**
   * `sitzung` (nur bei einer Rückfrage mit `sitzungMoeglich`, src/rueckfrage.js): die Zustimmung gilt für den Rest der Sitzung
   * (`AgentMeta.erlaubnisse`). `modus` (nur bei einem Plan, src/modus.js): in welchem Modus der Agent den Plan ausführt.
   */
  async entscheideFreigabe(id, { entscheidung, notiz, von = 'mensch', sitzung = false, modus = null }) {
    if (!['erteilt', 'abgelehnt', 'geaendert'].includes(entscheidung)) throw new Error('Entscheidung: erteilt, abgelehnt oder geaendert');
    const doc = (await this.harness.snapshot(Freigaben, CTX)) ?? { eintraege: {} };
    const f = doc.eintraege?.[id];
    if (!f) throw new Error('Freigabe nicht gefunden');
    if (f.status !== 'offen') throw new Error(`Freigabe ist bereits ${f.status}`);
    // Nur Karten und Pläne kennen „Ändern“: Ein Lauf behandelt jeden Status außer `abgelehnt` als Zustimmung (lauf.js).
    if (entscheidung === 'geaendert' && f.art !== 'karte' && f.art !== 'plan') throw new Error('„Ändern“ gibt es nur bei Karten');
    if (entscheidung === 'geaendert' && !String(notiz ?? '').trim()) throw new Error('„Ändern“ braucht eine Notiz: was soll anders sein?');
    const conv = await gespraechOeffnen(this.harness, f.conversationId);
    if (!conv) throw new Error('Gespräch zur Freigabe nicht gefunden');
    const text = TEXT(notiz, 600);
    const fuerSitzung = entscheidung === 'erteilt' && sitzung === true && f.sitzungMoeglich === true && !!f.regel;
    // Ein genehmigter Plan beendet den Modus „planen“: gewählt, sonst der Modus von vorher, sonst die Vorgabe.
    let planModus = null;
    await conv.commit(async (tx) => {
      const d = await tx.doc(Freigaben);
      const e = d.eintraege[id];
      e.status = entscheidung;
      e.entschieden = jetzt();
      e.entschiedenVon = TEXT(von, 64) || 'mensch';
      e.notiz = text || null;
      if (fuerSitzung) {
        e.sitzung = true;
        const meta = await tx.doc(AgentMeta, f.conversationId);
        meta.erlaubnisse = [...new Set([...(Array.isArray(meta.erlaubnisse) ? meta.erlaubnisse : []), f.regel])].slice(-60);
      }
      if (f.art === 'plan' && entscheidung === 'erteilt') {
        const meta = await tx.doc(AgentMeta, f.conversationId);
        const gewaehlt = modusGueltig(modus);
        if (gewaehlt && gewaehlt !== 'planen') meta.modus = gewaehlt;
        else if (modusVon(meta) === 'planen') meta.modus = modusGueltig(meta.modusDavor) && meta.modusDavor !== 'planen' ? meta.modusDavor : MODUS_VORGABE;
        planModus = modusVon(meta);
        meta.modusGemeldet = planModus; // die Antwort unten nennt dem Modell den neuen Modus
        const reg = await tx.doc(Register);
        const eintrag = reg.agents.find((a) => a.id === f.conversationId);
        if (eintrag) Object.assign(eintrag, registerEintrag({ ...meta, id: f.conversationId }));
      }
      await tx.appendEntry(f.conversationId, {
        kind: 'fyos.freigabe-entscheidung',
        data: { id, entscheidung, von, notiz: text || null, zeit: jetzt(), ...(fuerSitzung ? { sitzung: true } : {}) },
      });
    }, CTX);

    // Eine Rückfrage hält ihren Werkzeugaufruf selbst an (src/rueckfrage.js): er liest die Entscheidung und läuft weiter
    // oder gibt die Ablehnung zurück. Niemand wird geweckt.
    if (f.wartet === true) return this.freigaben();

    if (f.art === 'plan') {
      await this.sende(f.conversationId, planAntwort(f, entscheidung, text, planModus ?? MODUS_VORGABE), {
        art: 'folgen',
        requestId: `freigabe-antwort:${id}`,
        klasse: 'max',
        von: 'runner',
        kurz: antwortKurz(f, entscheidung),
      }).catch((fehler) => console.error(`[fyos-runner] Planantwort nicht zugestellt: ${fehler.message}`));
      return this.freigaben();
    }

    // Ein Werkzeug-Freigabewunsch (freigabe_bitten, karte_vorlegen) hat den Zug beendet. Die Entscheidung kommt als neue
    // Nachricht zurück, damit der Agent weiterarbeiten kann. Ein Lauf wartet dagegen selbst auf das Dokument (lauf.js,
    // Kennung `fr-lauf-…`) und wird hier nicht doppelt geweckt.
    // Bis 11.11.2026 hing das allein an `!f.taskId`. Die Werkzeuge legen ihre Freigabe aber immer mit der Kennung ihres
    // Aufrufs an (tools.js), die Folgenachricht ging deshalb nie hinaus und der Agent blieb nach „Erlauben“ stehen (Mangel F1).
    const istLauf = String(id).startsWith('fr-lauf-');
    if (!f.taskId || (this.freigabeWeckt && !istLauf)) {
      const satz =
        f.art === 'karte'
          ? {
              erteilt: `Karte ${id}: Die Antwort ist ja. Vorschlag: ${f.aktion}. Setze ihn um.${text ? ` Notiz: ${text}` : ''} Zerstörendes braucht weiter eine eigene Freigabe.`,
              abgelehnt: `Karte ${id}: Die Antwort ist nein. Vorschlag: ${f.aktion}.${text ? ` Begründung: ${text}` : ''} Nicht ausführen und nicht erneut vorlegen, solange sich die Lage nicht ändert.`,
              geaendert: `Karte ${id}: Gewünscht ist etwas anderes. Vorschlag war: ${f.aktion}. Änderung: ${text} Setze das so um; ist es nicht mehr klein, lege eine neue Karte vor.`,
            }[entscheidung]
          : entscheidung === 'erteilt'
            ? `Freigabe ${id} ist erteilt. Aktion: ${f.aktion}. Du kannst jetzt fortfahren.${text ? ` Notiz: ${text}` : ''}`
            : `Freigabe ${id} wurde abgelehnt. Aktion: ${f.aktion}.${text ? ` Begründung: ${text}` : ''} Bitte nicht ausführen; schlage eine Alternative vor.`;
      await this.sende(f.conversationId, satz, {
        art: 'folgen',
        requestId: `freigabe-antwort:${id}`,
        // Lokaler Einstieg: die Zeile stammt vom Runner, nicht vom Menschen (der volle Runner bleibt, wie er ist)
        ...(this.pd.lokal === true ? { von: 'runner', kurz: antwortKurz(f, entscheidung) } : {}),
      }).catch((fehler) => console.error(`[fyos-runner] Freigabeantwort nicht zugestellt: ${fehler.message}`));
    }
    return this.freigaben();
  }

  async neuerLauf(id, eingabe) {
    const conv = await gespraechOeffnen(this.harness, id);
    if (!conv) throw new Error('Gespräch nicht gefunden');
    const raum = this.cfg.arbeitsbereiche[eingabe.arbeitsbereich ?? 'standard'];
    if (!raum) throw new Error('Unbekannter Arbeitsbereich');
    if (!String(eingabe.auftrag ?? '').trim()) throw new Error('Auftrag fehlt');
    const laufId = await conv.commit(
      (tx) =>
        this.laufAnlegen(tx, this.Lauf, {
          titel: eingabe.titel || 'Lauf',
          auftrag: eingabe.auftrag,
          arbeitsbereich: eingabe.arbeitsbereich ?? 'standard',
          cwd: raum.pfad,
          freigabe: !!eingabe.freigabe,
          modell: eingabe.modell || null,
          quelle: 'mensch',
          elternId: id,
          risiko: eingabe.risiko ?? 'medium',
        }),
      CTX,
    );
    fortsetzen(this.harness);
    return this.lauf(laufId);
  }

  /**
   * Harness2-Pilot starten (Schatten): Eingabe prüfen und die Aufgabe am Hauptgespräch anlegen.
   * Das Ergebnis liegt nur im Ausgabeordner der Eingabe; der Pilot übernimmt nichts.
   */
  async neuerHarness2Pilot(eingabe) {
    const raum = this.cfg.arbeitsbereiche[eingabe?.arbeitsbereich ?? 'standard'];
    if (!raum) throw new Error('Unbekannter Arbeitsbereich');
    const input = pruefeHarness2Eingabe({ ...eingabe, cwd: raum.pfad, elternId: this.root.id });
    const id = await this.root.commit((tx) => this.harness2Anlegen(tx, this.Harness2Pilot, input), CTX);
    fortsetzen(this.harness);
    return this.harness2Stand(id);
  }

  /**
   * Die Nachtwerkstatt für eine Nacht starten (Takt `nachtwerkstatt` oder von Hand). Je Nacht genau eine Aufgabe:
   * ein zweiter Aufruf mit demselben Datum liefert die vorhandene (außer mit `erneut`). Nur Vorschläge, nur lesend.
   */
  async nachtwerkstattStarten({ nacht, schmieden, fensterIgnorieren = false, erneut = false, quelle = 'mensch' } = {}) {
    const nk = this.Nachtwerkstatt.nk;
    if (!nk.an) return { gestartet: false, grund: 'Nachtwerkstatt aus (cfg.nachtwerkstatt.an=false)' };
    const datum = nacht ?? nachtDatum(this.nachtJetzt(), nk.zone);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) throw new Error('nacht: JJJJ-MM-TT');
    const gewuenscht = (schmieden ?? SCHMIEDEN).map(String);
    if (!gewuenscht.every((s) => SCHMIEDEN.includes(s))) throw new Error(`schmieden: ${SCHMIEDEN.join(', ')}`);
    const bekannt = new Set(this.knoten.liste().map((k) => k.id));
    const knotenIds = (Array.isArray(this.cfg.pi_durable.nodes) ? this.cfg.pi_durable.nodes : [])
      .map((n) => String(n.id ?? '').toLowerCase())
      .filter((id) => bekannt.has(id));
    const input = {
      nacht: datum,
      basis: resolve(nk.ausgabe),
      schmieden: gewuenscht,
      knotenIds,
      cwd: this.cfg.arbeitsbereiche.standard?.pfad ?? null,
      fensterIgnorieren: Boolean(fensterIgnorieren),
      quelle: String(quelle).slice(0, 20),
    };
    const erg = await this.root.commit(async (tx) => {
      const doc = await tx.doc(NachtDoc);
      if (doc.naechte[datum] && !erneut) return { schon: doc.naechte[datum] };
      return { id: await this.nachtAnlegen(tx, this.Nachtwerkstatt.Nacht, input) };
    }, CTX);
    if (erg.schon) return { gestartet: false, grund: 'diese Nacht läuft oder lief schon', id: erg.schon, nacht: datum };
    fortsetzen(this.harness);
    return { gestartet: true, id: erg.id, nacht: datum, schmieden: gewuenscht };
  }

  async nachtwerkstattStand(id) {
    const task = await this.harness.getTask(Number(id), CTX).catch(() => undefined);
    if (!task || task.kind !== 'fyos.nachtwerkstatt') return null;
    const cp = task.state.checkpoint ?? {};
    return {
      id: String(id),
      taskStatus: task.state.status,
      phase: cp.phase ?? null,
      kinder: cp.kinder ?? {},
      ergebnisse: cp.ergebnisse ?? {},
      outcome: task.state.status === 'terminal' ? task.state.outcome : null,
    };
  }

  /** Zustand für den Steuerkanal (`/zustand` → `nachtwerkstatt`) und die Verwaltungsansicht. */
  async nachtwerkstattZustand() {
    const nk = this.Nachtwerkstatt.nk;
    const doc = (await this.harness.snapshot(NachtDoc, CTX)) ?? { vorschlaege: {}, naechte: {}, bericht: null };
    const liste = (await this.harness.snapshot(LaufListe, CTX)) ?? { eintraege: {} };
    const offen = offeneVorschlaege(doc);
    return {
      an: nk.an,
      fenster: { von: nk.von, bis: nk.bis, zone: nk.zone, jetzt_im_fenster: ruhefenster(this.nachtJetzt(), nk.zone, nk.von, nk.bis) },
      deckel: nk.deckel,
      offen: offen.length,
      vorschlaege: offen.map(({ id, schmiede, nacht, titel, ordner }) => ({ id, schmiede, nacht, titel, ordner })),
      letzter_bericht: doc.bericht ? { nacht: doc.bericht.nacht, pfad: doc.bericht.pfad, status: doc.bericht.status } : null,
      laufend: Object.values(liste.eintraege ?? {})
        .filter((e) => String(e.art ?? '').startsWith('nachtwerkstatt') && e.status === 'laeuft')
        .map((e) => ({ id: e.id, art: e.art, phase: e.phase })),
    };
  }

  /** Einen Vorschlag als erledigt oder verworfen markieren (macht der Mensch; gibt dem Deckel wieder Platz). */
  async vorschlagSchliessen(id, status) {
    if (!['erledigt', 'verworfen'].includes(status)) throw new Error('status: erledigt oder verworfen');
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(NachtDoc);
      const v = doc.vorschlaege[id];
      if (!v) throw new Error('Vorschlag nicht gefunden');
      v.status = status;
      v.geschlossen = Date.now();
    }, CTX);
    return this.nachtwerkstattZustand();
  }

  /** Stand eines Pilots aus seinem Prüfpunkt: Phase, Runde, Verbrauch, Fortschritt, am Ende das Ergebnis. */
  async harness2Stand(id) {
    const task = await this.harness.getTask(Number(id), CTX).catch(() => undefined);
    if (!task || task.kind !== 'fyos.harness2-pilot') return null;
    const cp = task.state.checkpoint ?? {};
    const input = task.input ?? {};
    const fertig = Object.values(cp.laeufe ?? {}).filter((r) => r.ende).length;
    const terminal = task.state.status === 'terminal';
    return {
      id: String(id),
      taskStatus: task.state.status,
      phase: cp.phase ?? null,
      runde: cp.runde ?? null,
      k: input.k ?? null,
      verbrauch: cp.verbrauch ?? null,
      budget: input.budget ?? null,
      geplant: input.aufgaben ? planZuege(input.aufgaben.length, input.n, input.k) : null,
      messlaeufe: fertig,
      abbruch: cp.abbruch ?? null,
      outcome: terminal ? task.state.outcome : null,
    };
  }

  async laeufe() {
    const doc = (await this.harness.snapshot(LaufListe, CTX)) ?? { eintraege: {} };
    const out = [];
    for (const e of Object.values(doc.eintraege ?? {})) {
      const task = await this.harness.getTask(Number(e.id), CTX).catch(() => undefined);
      out.push({
        ...e,
        taskStatus: task?.state?.status ?? 'unbekannt',
        outcome: task?.state?.status === 'terminal' ? task.state.outcome : null,
        abgebrochen: !!task?.abortRequested,
      });
    }
    out.sort((a, b) => (b.erstellt ?? 0) - (a.erstellt ?? 0));
    return out;
  }

  async lauf(id) {
    const doc = (await this.harness.snapshot(LaufListe, CTX)) ?? { eintraege: {} };
    const e = doc.eintraege?.[String(id)];
    if (!e) return null;
    const task = await this.harness.getTask(Number(id), CTX).catch(() => undefined);
    return {
      ...e,
      taskStatus: task?.state?.status ?? 'unbekannt',
      outcome: task?.state?.status === 'terminal' ? task.state.outcome : null,
    };
  }

  async laufAbbrechen(id) {
    const task = await this.harness.getTask(Number(id), CTX);
    if (!task) throw new Error('Lauf nicht gefunden');
    return this.harness.abortTask(Number(id), CTX);
  }

  /** Hintergrundjobs für die Oberfläche (jobs.js): laufende und die der letzten 24 Stunden, neueste zuerst. */
  jobs() {
    return jobListe(this.cfg);
  }

  /** Befehl und letzte Zeilen eines Hintergrundjobs; null, wenn es ihn nicht gibt. */
  jobAusgabe(id, zeilen) {
    return jobAusgabe(this.cfg, String(id ?? ''), { zeilen });
  }

  async zustand() {
    return (await this.harness.snapshot(Zustand, CTX)) ?? { werte: {}, geaendert: null, von: null };
  }

  async zustandSetzen(schluessel, wert) {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(schluessel)) throw new Error('Ungültiger Schlüssel');
    let anzahl = 0;
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(Zustand);
      if (wert === null) delete doc.werte[schluessel];
      else doc.werte[schluessel] = wert;
      doc.geaendert = jetzt();
      doc.von = 'mensch';
      anzahl = Object.keys(doc.werte).length;
    }, CTX);
    return { anzahl, zustand: await this.zustand() };
  }

  knotenListe() {
    return this.knoten.liste();
  }

  async knotenPruefen() {
    return this.knoten.allePruefen();
  }

  /** Hub-Werkzeuge für die Oberfläche. Ohne Hub (lokaler Einstieg) eine leere Liste statt eines Fehlers (Mangel F7, 11.11.2026). */
  async werkzeuge(q) {
    if (this.hub.konfiguriert === false) return [];
    return this.hub.suchen(q ?? '', { voll: true, limit: 200 });
  }

  /** Schema eines Hub-Werkzeugs; ohne Hub `null` (der Server antwortet 404). */
  async werkzeugSchema(name) {
    if (this.hub.konfiguriert === false) return null;
    return this.hub.schema(name);
  }

  /**
   * Die wählbaren Modelle: die feste Liste der Konfiguration, dazu (mit Modellsuche) jedes Modell, das eine Quelle gerade
   * anbietet und das dort noch fehlt. Gefundene tragen `gefunden: true`, ihre Quelle (`quelle`) und die Kennung `<modelId>@<provider>`.
   */
  async modelle() {
    const fest = modellListe(this.cfg);
    if (!this.modellquellen) return fest;
    const gefunden = await this.modellquellen.liste().catch(() => []);
    const dazu = [];
    for (const m of gefunden) {
      const e = m.eingetragen;
      if (e && (m.modelId === e.modelId || m.modelId === e.maxModelId)) continue; // steht schon fest in der Liste
      if (!e && m.art === 'eingetragen' && fest.some((f) => f.id === m.modelId)) continue;
      dazu.push({ id: quellId(m.modelId, m.provider), modelId: m.modelId, provider: m.provider, name: `${m.modelId} · ${m.titel}`, max: false, contextWindow: m.contextWindow ?? null, quelle: m.titel, gefunden: true });
    }
    return [...fest, ...dazu];
  }

  /**
   * Meldet den Provider einer gefundenen Quelle bei den Modellen an (alle zuletzt gesehenen Modelle dieser Quelle). `vorgabe`:
   * was in `meta.modellQuelle` steht, falls die Quelle gerade nicht gefragt wurde (nach einem Neustart). → der Eintrag oder null.
   */
  async #quelleAnmelden(provider, modelId, vorgabe = null) {
    if (!String(provider).startsWith(QUELL_PRAEFIX)) return null;
    let eintrag = this.modellquellen?.gesehen(provider, modelId) ?? null;
    if (!eintrag && this.modellquellen) {
      await this.modellquellen.liste({ frisch: true }).catch(() => []);
      eintrag = this.modellquellen.gesehen(provider, modelId);
    }
    eintrag = eintrag ?? vorgabe;
    if (!eintrag?.baseUrl) return null;
    const alle = this.modellquellen ? [...this.modellquellen.bekannt.values()].filter((x) => x.provider === provider) : [];
    const modelle = [...new Map([...alle, eintrag].map((x) => [x.modelId, { modelId: x.modelId, contextWindow: x.contextWindow ?? null }])).values()];
    this.models.setProvider(quellProvider(this.cfg, { name: provider, titel: eintrag.titel || provider, baseUrl: eintrag.baseUrl, apiKey: eintrag.apiKey, modelle }, this.basis ? { basis: this.basis } : {}));
    return eintrag;
  }

  /**
   * Das Tor, das vor einer Nachricht an Sitzung `id` gefragt wird: hat die Sitzung ein gefundenes Modell gewählt
   * (`meta.modellQuelle`), dessen Server; sonst `standard` (das Tor des eingetragenen Modells). Sonst stünde eine Sitzung
   * auf einem laufenden Modell still, nur weil das eingetragene gerade aus ist (12.11.2026: 503 in der App).
   */
  async modellTorFuer(id, standard = null) {
    const meta = await this.harness.snapshot(AgentMeta, id, CTX).catch(() => null);
    const q = meta?.modell && meta?.modellQuelle?.baseUrl ? meta.modellQuelle : null;
    if (!q) return standard;
    this._quellTore = this._quellTore ?? new Map();
    let tor = this._quellTore.get(q.baseUrl);
    if (!tor) {
      tor = new ModellTor({ baseUrl: q.baseUrl });
      this._quellTore.set(q.baseUrl, tor);
    }
    return tor;
  }

  /** Das Fenster eines Modells: bei einer gefundenen Quelle aus ihrer Anmeldung, sonst wie in der Konfiguration (models.js). */
  #fenster(model) {
    if (model?.provider && String(model.provider).startsWith(QUELL_PRAEFIX)) {
      const def = this.models.getProvider?.(model.provider)?.getModels?.()?.find?.((m) => m.id === model.modelId);
      if (Number.isFinite(def?.contextWindow)) return def.contextWindow;
    }
    return fensterFuerModell(this.cfg, model);
  }

  /** Vor einem Zug: ist das Modell der Sitzung eine gefundene Quelle, die (nach einem Neustart) noch nicht angemeldet ist, jetzt. */
  async #quelleSicherstellen(meta) {
    const q = meta?.modell && meta?.modellQuelle;
    if (!q?.provider || this.models.getProvider?.(q.provider)?.getModels?.().some?.((m) => m.id === q.modelId)) return;
    await this.#quelleAnmelden(q.provider, q.modelId, q);
  }

  /** Der Ruhe-Schalter für `/api/ruhe`: Zustand, ohne etwas zu ändern. */
  ruheZustand() {
    const ruhe = this.ruhe.zustand();
    return { ruhe, pausiert: ruhe.pausiert, spielmodus: ruhe.spielmodus };
  }

  /**
   * Ruhe an oder aus. `von` kommt vom Aufrufer (Token, Steuerkanal), nie aus dem Rumpf. Mit `sofort` wird zusätzlich
   * abgebrochen, was gerade läuft: der Zug im Hauptgespräch und alle laufenden Läufe.
   */
  async ruheSetzen({ an, bis, grund, stufe, sofort } = {}, von = null) {
    const ergebnis = this.ruhe.setzen({ an, bis, grund, stufe, sofort, von });
    const angehalten = [];
    if (an === true && sofort === true) {
      if (this.root?.id !== undefined) {
        await this.abbrechen(this.root.id).then(() => angehalten.push(`gespraech:${this.root.id}`), () => {});
      }
      for (const lauf of await this.laeufe().catch(() => [])) {
        if (lauf.status !== 'laeuft') continue;
        await this.laufAbbrechen(lauf.id).then(() => angehalten.push(`lauf:${lauf.id}`), () => {});
      }
    }
    return { ...this.ruheZustand(), ruhe: ergebnis, angehalten };
  }

  async health() {
    const hub = await this.hub.gesundheit();
    const ruhe = this.ruheZustand();
    return {
      ok: !this.geschlossen,
      // `pausiert`: Ruhe oder Spielmodus; `spielmodus`: Name der geltenden Marke oder null (Clients zeigen beides).
      ruhe: ruhe.ruhe,
      pausiert: ruhe.pausiert,
      spielmodus: ruhe.spielmodus,
      agent: this.cfg.agent,
      geraet: this.pd.device,
      knoten: this.knoten.liste().map(({ id, titel, weg, local }) => ({ id, titel, weg, local })),
      gespraeche: (await this.gespraeche()).length,
      speicher: this.speicherDatei,
      hub,
      ...(this.kette.aktiv ? { provider: this.kette.zustand() } : {}),
      berichte: this._berichte.slice(-10),
      zeit: jetzt(),
    };
  }

  async watchConversation(id, { voll = false, limit = 400 } = {}) {
    // Mit `voll` ersetzt der sichtbare Verlauf (auch vor Reset und Verdichtung) die Einträge des Snapshots (lauf/ereignisse.js).
    const stream = await ereignisse(this.harness, id, { voll, limit });
    // `usage.context = { tokens, window }` im Snapshot und in jedem `usage_changed` (kontext-anzeige.js). Der Stand wird aus den
    // Einträgen nachgeführt, die der Strom ohnehin liefert; es kommt keine zusätzliche Datenbanklesung dazu.
    let tokens = kontextAusEintraegen(stream.snapshot?.entries);
    let fenster = this.#fenster(stream.snapshot?.agent?.model); // der Snapshot trägt die Einstellung schon
    const mitKontext = (u) => nutzungMitKontext(u, tokens, fenster);
    // Wo es Anhänge gibt (lokaler Einstieg, oder `pi_durable.oberflaeche.anhaenge`): angehängte Bilder gehen ohne ihre Daten an
    // die Oberfläche (src/anhaenge.js `ohneBilddaten`)
    const lokal = kann(this.cfg, 'anhaenge');
    const leicht = (eintraege) => (lokal && Array.isArray(eintraege) ? eintraege.map(ohneBilddaten) : eintraege);
    return {
      snapshot: { ...stream.snapshot, entries: leicht(stream.snapshot?.entries), usage: mitKontext(stream.snapshot?.usage) },
      start: (listener) => {
        stream.start(async (events) => {
          const liste = Array.isArray(events) ? events : [events];
          // erst den Stand über die ganze Gruppe nachführen (die Reihenfolge von usage_changed und message_end ist nicht zugesichert) ...
          for (const ev of liste) {
            if (ev?.type === 'snapshot') {
              tokens = kontextAusEintraegen(ev.entries);
            } else if (ev?.type === 'agent_changed') {
              fenster = this.#fenster(ev.agent?.model);
            } else if (ev?.entry) {
              tokens = kontextNachEintrag(tokens, ev.entry);
            }
          }
          // ... dann die Ereignisse mit Kontext versehen; alles andere bleibt, wie es kommt
          const ergaenzt = liste.map((ev) => {
            if (ev?.type === 'usage_changed') return { ...ev, usage: mitKontext(ev.usage) };
            if (ev?.type === 'snapshot') return { ...ev, entries: leicht(ev.entries), usage: mitKontext(ev.usage) };
            if (lokal && ev?.entry?.kind === 'fyos.mensch') return { ...ev, entry: ohneBilddaten(ev.entry) };
            if (lokal && ev?.type === 'message_start' && ev.message?.role === 'user') return { ...ev, message: nachrichtOhneBilddaten(ev.message) };
            return ev;
          });
          await listener(Array.isArray(events) ? ergaenzt : ergaenzt[0]);
        });
      },
      stop: () => stream.stop().catch(() => ({ reason: 'closed' })),
    };
  }

  /** Der Strom der autonomen Arbeit über alle Gespräche (Standardansicht jedes Clients). */
  oeffneWirkenStrom() {
    return oeffneWirkenStrom(this.harness);
  }

  async watchDokumente(listener) {
    const strom = await this.oeffneDokumenteStrom();
    strom.start(listener);
    return { stop: strom.stop };
  }

  /** Dokumente als ein Strom; `werte` ist der Stand beim Anhängen, `start` die Fortsetzung. */
  async oeffneDokumenteStrom() {
    const watches = [];
    const werte = {};
    const anhaengen = async (name, token) => {
      const w = await this.harness.watchDoc(token, CTX);
      if (!w) return;
      watches.push([name, w]);
      werte[name] = w.value;
    };
    await anhaengen('register', Register);
    await anhaengen('freigaben', Freigaben);
    await anhaengen('laeufe', LaufListe);
    await anhaengen('zustand', Zustand);
    return {
      werte,
      start: (listener) => {
        for (const [name, w] of watches) {
          w.start(async (wert) => {
            await listener(name, wert);
          });
        }
      },
      stop: async () => {
        for (const [, w] of watches) await w.stop().catch(() => {});
      },
    };
  }

  async watchAufgaben(listener) {
    const strom = await this.oeffneAufgabenStrom();
    strom.start(listener);
    return { stop: strom.stop };
  }

  async oeffneAufgabenStrom() {
    const w = await this.harness.watchTaskGraph(CTX);
    return {
      wert: w.value,
      start: (listener) => {
        w.start(async (wert) => listener(wert));
      },
      stop: () => w.stop().catch(() => ({ reason: 'closed' })),
    };
  }
}
