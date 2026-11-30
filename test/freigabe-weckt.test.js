/**
 * freigabe-weckt.test.js — eine entschiedene Werkzeug-Freigabe weckt den Agenten (Mangel F1, 11.11.2026).
 *
 * Anders als die übrigen Freigabe-Tests entsteht die Freigabe hier über das ECHTE Werkzeug `freigabe_bitten` (das Faux-Modell
 * ruft es auf). Nur so trägt sie die `taskId` des Werkzeugaufrufs, an der die Folgenachricht bis dahin scheiterte: Die Tests mit
 * von Hand angelegter Freigabe (`taskId: null`) waren grün, während der Agent nach „Erlauben“ in der App stehen blieb.
 *
 *   - lokaler Einstieg: nach „erteilt“ bekommt das Modell die Folgenachricht und arbeitet weiter;
 *   - Ginnys Runner (nicht lokal): unverändert, bis `pi_durable.freigabe.weckt: true` gesetzt ist;
 *   - Lauf-Freigaben (`fr-lauf-…`) warten selbst auf das Dokument und werden nie zusätzlich geweckt.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { konfigurationLaden } from '../src/config.js';
import { Freigaben, neueFreigabe } from '../src/documents.js';
import { Runner } from '../src/runner.js';

const CTX = BACKGROUND_CONTEXT;
const tmp = mkdtempSync(join(tmpdir(), 'freigabe-weckt-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const warte = (ms) => new Promise((r) => setTimeout(r, ms));
async function bis(fn, { ms = 15000, was = 'Bedingung' } = {}) {
  const ende = Date.now() + ms;
  while (Date.now() < ende) {
    const w = await fn();
    if (w) return w;
    await warte(40);
  }
  throw new Error(`Zeit abgelaufen: ${was}`);
}

const fakeHub = () => ({
  konfiguriert: true,
  aufrufen: async () => ({ ok: true, result: {} }),
  melden: async () => ({ ok: true }),
  bereicheMelden: async () => ({ ok: true }),
  gesundheit: async () => ({ ok: true }),
  suchen: async () => [],
  schema: async () => ({}),
});

const KONTEXT = 'Im Repo soll der Wegwerfzweig probe gelöscht werden. Der Auftrag verlangt es. Der Zweig verschwindet, der Stand bleibt. Das Risiko ist klein. Rückweg: Zweig neu anlegen.';

/** Ein Runner mit Faux-Modell: erst der Aufruf von freigabe_bitten, dann je eine kurze Antwort. Zählt die Anfragen ans Modell. */
async function mitRunner(name, { lokal, pd = {} }, fn) {
  const cfg = konfigurationLaden(
    {
      hub: lokal ? '' : 'http://hub.test',
      arbeitsbereiche: { standard: { pfad: tmp, titel: 'Test' } },
      spielmodus: [],
      pi_durable: {
        storage: join(tmp, `${name}.sqlite`),
        security: { token: 'test-token-test-token-test-token-02' },
        proactive: { enabled: false },
        egress: { enabled: false },
        browser: { enabled: false },
        desktop: { enabled: false },
        ...pd,
      },
    },
    lokal ? { FYOS_RUNNER_LOKAL: '1' } : {},
  );
  const faux = fauxProvider({ provider: cfg.pi_durable.model.provider, models: [{ id: cfg.pi_durable.model.default }, { id: cfg.pi_durable.model.max }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const zaehler = { anfragen: 0 };
  const antwort = (bau) => () => {
    zaehler.anfragen += 1;
    return bau();
  };
  faux.setResponses([
    antwort(() => fauxAssistantMessage([fauxToolCall('freigabe_bitten', { aktion: 'Zweig probe löschen', risiko: 'medium', kontext: KONTEXT, werkzeug: 'bash', befehl: 'git branch -D probe' })], { stopReason: 'toolUse' })),
    antwort(() => fauxAssistantMessage('Ich warte auf die Freigabe.')),
    antwort(() => fauxAssistantMessage('Fortgesetzt nach der Entscheidung.')),
    antwort(() => fauxAssistantMessage('noch eine Antwort')),
  ]);
  const runner = new Runner(cfg, lokal ? { models } : { models, hub: fakeHub() });
  await runner.start();
  try {
    const g = await runner.neuesGespraech({ titel: name });
    const id = g.id ?? g.gespraech?.id;
    await runner.sende(id, 'Lösche den Zweig probe.', { art: 'folgen', klasse: 'max' });
    // Die Freigabe stammt aus dem echten Werkzeug: sie trägt die Kennung des Werkzeugaufrufs.
    const offen = await bis(async () => (await runner.freigaben()).find((f) => f.status === 'offen'), { was: 'offene Freigabe' });
    assert.ok(offen.taskId !== null && offen.taskId !== undefined, 'freigabe_bitten legt die Freigabe mit taskId an');
    assert.match(offen.id, /^fr-[0-9a-f]/);
    await bis(() => zaehler.anfragen >= 2, { was: 'Zug nach freigabe_bitten beendet' });
    await warte(200);
    await fn({ runner, id, offen, zaehler });
  } finally {
    await runner.close().catch(() => {});
  }
}

const verlauf = async (runner, id) => JSON.stringify((await runner.ansicht(id))?.entries ?? []);

test('lokaler Einstieg: nach „erteilt“ bekommt der Agent die Folgenachricht und arbeitet weiter', async () => {
  await mitRunner('lokal-erteilt', { lokal: true }, async ({ runner, id, offen, zaehler }) => {
    assert.equal(zaehler.anfragen, 2);
    await runner.entscheideFreigabe(offen.id, { entscheidung: 'erteilt', von: 'test' });
    await bis(() => zaehler.anfragen >= 3, { was: 'Modell nach der Entscheidung erneut gefragt' });
    const text = await bis(async () => {
      const t = await verlauf(runner, id);
      return t.includes('Fortgesetzt nach der Entscheidung.') ? t : null;
    }, { was: 'Antwort nach der Entscheidung' });
    assert.ok(text.includes(`Freigabe ${offen.id} ist erteilt`), 'die Folgenachricht steht im Verlauf');
    assert.ok(text.includes('Du kannst jetzt fortfahren'));
  });
});

test('lokaler Einstieg: auch „abgelehnt“ kommt beim Agenten an', async () => {
  await mitRunner('lokal-abgelehnt', { lokal: true }, async ({ runner, id, offen, zaehler }) => {
    await runner.entscheideFreigabe(offen.id, { entscheidung: 'abgelehnt', notiz: 'nicht heute', von: 'test' });
    await bis(() => zaehler.anfragen >= 3, { was: 'Modell nach der Ablehnung erneut gefragt' });
    const text = await bis(async () => {
      const t = await verlauf(runner, id);
      return t.includes(`Freigabe ${offen.id} wurde abgelehnt`) ? t : null;
    }, { was: 'Ablehnung im Verlauf' });
    assert.ok(text.includes('nicht heute'));
  });
});

test('Ginnys Runner (nicht lokal) bleibt beim bisherigen Verhalten, bis pi_durable.freigabe.weckt es einschaltet', async () => {
  await mitRunner('hauptserver-vorgabe', { lokal: false }, async ({ runner, id, offen, zaehler }) => {
    assert.equal(runner.freigabeWeckt, false);
    await runner.entscheideFreigabe(offen.id, { entscheidung: 'erteilt', von: 'test' });
    await warte(1200);
    assert.equal(zaehler.anfragen, 2, 'keine Folgenachricht ohne den Schalter');
    assert.ok(!(await verlauf(runner, id)).includes('Du kannst jetzt fortfahren'));
    // Die Entscheidung selbst steht trotzdem im Verlauf und im Dokument.
    assert.equal((await runner.freigaben()).find((f) => f.id === offen.id).status, 'erteilt');
  });
  await mitRunner('hauptserver-schalter', { lokal: false, pd: { freigabe: { weckt: true } } }, async ({ runner, id, offen, zaehler }) => {
    assert.equal(runner.freigabeWeckt, true);
    await runner.entscheideFreigabe(offen.id, { entscheidung: 'erteilt', von: 'test' });
    await bis(() => zaehler.anfragen >= 3, { was: 'Modell nach der Entscheidung erneut gefragt (Schalter an)' });
    await bis(async () => (await verlauf(runner, id)).includes('Fortgesetzt nach der Entscheidung.'), { was: 'Antwort nach der Entscheidung (Schalter an)' });
  });
});

test('eine Lauf-Freigabe (fr-lauf-…) wird nicht zusätzlich geweckt, auch im lokalen Einstieg', async () => {
  await mitRunner('lokal-lauf', { lokal: true }, async ({ runner, id, zaehler }) => {
    await runner.harness.commit(async (tx) => {
      const doc = await tx.doc(Freigaben);
      doc.eintraege['fr-lauf-77'] = neueFreigabe({ id: 'fr-lauf-77', conversationId: id, taskId: 77, aktion: 'Phase freigeben', risiko: 'medium', kontext: KONTEXT });
    }, CTX);
    const vorher = zaehler.anfragen;
    await runner.entscheideFreigabe('fr-lauf-77', { entscheidung: 'erteilt', von: 'test' });
    await warte(1200);
    assert.equal(zaehler.anfragen, vorher, 'der Lauf fragt das Dokument selbst ab');
    assert.ok(!(await verlauf(runner, id)).includes('Freigabe fr-lauf-77 ist erteilt'));
  });
});
