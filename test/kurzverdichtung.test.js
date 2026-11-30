import assert from 'node:assert/strict';
import { test } from 'node:test';
import { konfigurationLaden } from '../src/config.js';
import {
  FORTSETZUNG_AUFTRAG,
  FORTSETZUNG_VORGABE,
  KURZ_SYSTEM,
  fortsetzungsKoerper,
  fortsetzungsNachrichten,
  gespraechAlsText,
  kontextTokens,
  kurzEinstellung,
  kurzverdichtungHaken,
  mitVorgabe,
  zaehler,
} from '../src/kurzverdichtung.js';
import { aufruferVon } from '../src/aufrufer.js';
import { AgentMeta } from '../src/documents.js';

const an = (extra = {}) => ({ pi_durable: { verdichtung: { kurz: { an: true, ...extra } } } });
const GUT = '## Auftrag\nNode-Rundgang abarbeiten.\n## Erledigt\n- INC-5709 gelöst\n## Offen und nächster Schritt\n1. CHG-5708 wartet auf Besitzer\n' + 'x'.repeat(400);

function api({ antwort, modell = { id: 'hausmodell-max' }, werfen = null, agent = { model: { provider: 'hausmodell', modelId: 'hausmodell-max' } } } = {}) {
  const rufe = [];
  return {
    rufe,
    conversationId: 7,
    snapshot: async () => agent,
    models: {
      getModel: (provider, modelId) => (modell ? { ...modell, provider, modelId } : undefined),
      completeSimple: async (m, kontext, optionen) => {
        rufe.push({ m, kontext, optionen });
        if (werfen) throw werfen;
        return antwort;
      },
    },
  };
}
const stueck = {
  reason: 'threshold',
  firstKept: 99,
  entries: [],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Bitte den Rundgang fahren.' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'geheimes Denken' }, { type: 'text', text: 'Ich fahre ihn.' }, { type: 'toolCall', name: 'bash', arguments: { command: 'python3 node_rundgang.py' } }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'A'.repeat(5000) }] },
  ],
};

test('Vorgabe aus: kein Haken; Einstellung mit Grenzen; Konfiguration reicht den Schlüssel durch', () => {
  assert.equal(kurzverdichtungHaken({ cfg: {} }), null);
  assert.deepEqual(kurzEinstellung({}), { an: false, max_tokens: 4500, werkzeug_zeichen: 1500, min_zeichen: 400, fortsetzung: false });
  assert.equal(kurzEinstellung(an({ max_tokens: 10 })).max_tokens, 500);
  assert.equal(kurzEinstellung(an({ max_tokens: 99999 })).max_tokens, 16000);
  assert.equal(kurzEinstellung(an({ fortsetzung: 'ja' })).fortsetzung, false);
  const cfg = konfigurationLaden({ pi_durable: { verdichtung: { reserve: 36000, kurz: { an: true, max_tokens: 4000, fortsetzung: true } } } }, {});
  assert.deepEqual(kurzEinstellung(cfg), { an: true, max_tokens: 4000, werkzeug_zeichen: 1500, min_zeichen: 400, fortsetzung: true });
});

test('Gespräch als Text: kein Denken, Werkzeugergebnis gekürzt, Aufrufe genannt', () => {
  const t = gespraechAlsText(stueck.messages, 300);
  assert.match(t, /\[Nutzer\]: Bitte den Rundgang fahren\./);
  assert.match(t, /\[Persona\]: Ich fahre ihn\./);
  assert.match(t, /\[Persona ruft auf\]: bash\(/);
  assert.doesNotMatch(t, /geheimes Denken/);
  assert.match(t, /\[Ergebnis\]: A{300}\n\[… 4700 Zeichen gekürzt\]/);
});

test('liefert die kurze Zusammenfassung: ohne reasoning, mit Grenze, als Zusammenfasser erkennbar', async () => {
  const a = api({ antwort: { stopReason: 'stop', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: GUT }] } });
  const h = kurzverdichtungHaken({ cfg: an({ max_tokens: 4000 }), log: () => {} });
  const vorher = zaehler.geliefert;
  const erg = await h.handlers.beforeCompact(stueck, a, {});
  assert.deepEqual(erg, { summary: GUT });
  assert.equal(zaehler.geliefert, vorher + 1);
  const { kontext, optionen, m } = a.rufe[0];
  assert.equal(m.modelId, 'hausmodell-max');
  assert.equal(optionen.maxTokens, 4000);
  assert.equal(optionen.cacheRetention, 'none');
  assert.equal('reasoning' in optionen, false);
  assert.deepEqual(optionen.onPayload({ model: 'hausmodell-max', chat_template_kwargs: { a: 1 } }), { model: 'hausmodell-max', chat_template_kwargs: { a: 1, enable_thinking: false } });
  assert.deepEqual(optionen.onPayload({ model: 'x' }).chat_template_kwargs, { enable_thinking: false });
  assert.equal(kontext.messages[0].content, KURZ_SYSTEM);
  assert.equal(aufruferVon(kontext), 'zusammenfasser');
  assert.match(kontext.messages[1].content[0].text, /<gespraech>[\s\S]*<\/gespraech>[\s\S]*Höchstens 900 Wörter/);
});

test('Rückfall auf die Bibliothek: abgeschnitten, Fehler, zu kurz, ohne Gliederung, Werkzeugaufruf, kein Modell', async () => {
  const h = kurzverdichtungHaken({ cfg: an(), log: () => {} });
  const faelle = [
    api({ antwort: { stopReason: 'length', content: [{ type: 'text', text: GUT }] } }),
    api({ werfen: new Error('Verbindung weg') }),
    api({ antwort: { stopReason: 'stop', content: [{ type: 'text', text: '## Auftrag\nkurz' }] } }),
    api({ antwort: { stopReason: 'stop', content: [{ type: 'text', text: 'y'.repeat(900) }] } }),
    api({ antwort: { stopReason: 'stop', content: [{ type: 'text', text: GUT }, { type: 'toolCall', name: 'bash', arguments: {} }] } }),
    api({ modell: null, antwort: null }),
  ];
  for (const a of faelle) assert.equal(await h.handlers.beforeCompact(stueck, a, {}), undefined);
  assert.match(zaehler.letzter_grund, /kein Modell/);
  assert.equal(await h.handlers.beforeCompact({ ...stueck, messages: [] }, api({ antwort: null }), {}), undefined);
});

test('Gesprächseinstellung nicht lesbar: Modell aus der Konfiguration', async () => {
  const a = api({ antwort: { stopReason: 'stop', content: [{ type: 'text', text: GUT }] }, agent: null });
  a.snapshot = async () => {
    throw new Error('kein Dokument');
  };
  const cfg = konfigurationLaden({ pi_durable: { verdichtung: { kurz: { an: true } } } }, {});
  const h = kurzverdichtungHaken({ cfg, log: () => {} });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, a, {}), { summary: GUT });
  assert.equal(a.rufe[0].m.provider, 'hausmodell');
});

// --- Fortsetzung (Nr. 1285): derselbe Prompt wie ein Zug, dahinter der Auftrag ---

const LIVE_GESPRAECH = [
  { role: 'system', content: 'Du bist Persona.' },
  { role: 'user', content: [{ type: 'text', text: 'Bitte den Rundgang fahren.' }] },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'Denken' }, { type: 'text', text: 'Fertig.' }] },
];

/** Wie `api`, dazu `context` (das laufende Gespräch) und `AgentMeta`; `antworten` nacheinander, ein Error-Objekt wird geworfen. */
function fortsetzungsApi({ antworten, gespraech = LIVE_GESPRAECH, meta = null, kontextFehler = null, fenster = 163840 } = {}) {
  const rufe = [];
  return {
    rufe,
    conversationId: 7,
    snapshot: async (doc) => (doc === AgentMeta ? meta : { model: { provider: 'hausmodell', modelId: 'hausmodell' } }),
    context: async () => {
      if (kontextFehler) throw kontextFehler;
      return { messages: gespraech };
    },
    models: {
      getModel: (provider, modelId) => ({ provider, modelId, contextWindow: fenster }),
      completeSimple: async (m, kontext, optionen) => {
        rufe.push({ m, kontext, optionen });
        const a = antworten[Math.min(rufe.length - 1, antworten.length - 1)];
        if (a instanceof Error) throw a;
        return a;
      },
    },
  };
}
const OK = { stopReason: 'stop', content: [{ type: 'text', text: GUT }] };

test('Fortsetzung: laufendes Gespräch unverändert, Auftrag dahinter, Slot des Gesprächs, Vorgabe und tool_choice none', async () => {
  const a = fortsetzungsApi({ antworten: [OK] });
  const h = kurzverdichtungHaken({ cfg: an({ fortsetzung: true }), log: () => {} });
  const vorher = zaehler.fortsetzung;
  assert.deepEqual(await h.handlers.beforeCompact(stueck, a, {}), { summary: GUT });
  assert.equal(zaehler.fortsetzung, vorher + 1);
  assert.equal(a.rufe.length, 1);
  const { kontext, optionen } = a.rufe[0];
  // Der Präfix: genau die Nachrichten, die ein Zug schickt (gleiche Objekte bis auf die Marke an der ersten).
  assert.equal(kontext.messages.length, LIVE_GESPRAECH.length + 1);
  assert.equal(kontext.messages[0].content, LIVE_GESPRAECH[0].content);
  for (let i = 1; i < LIVE_GESPRAECH.length; i++) assert.equal(kontext.messages[i], LIVE_GESPRAECH[i]);
  const auftrag = kontext.messages.at(-1);
  assert.equal(auftrag.role, 'user');
  assert.equal(auftrag.content[0].text, FORTSETZUNG_AUFTRAG);
  assert.equal(aufruferVon(kontext), 'persona-haupt');
  // Kein enable_thinking (änderte den Systemkopf), keine cacheRetention; im Körper tool_choice none und die Vorgabe als letzte Nachricht.
  assert.equal(optionen.maxTokens, 4500);
  assert.equal('cacheRetention' in optionen, false);
  assert.equal(optionen.onPayload, fortsetzungsKoerper);
  const vorher_k = { model: 'hausmodell', chat_template_kwargs: { a: 1 }, tools: [{ x: 1 }], messages: [{ role: 'user', content: 'a' }] };
  const k = optionen.onPayload(vorher_k);
  assert.deepEqual(k.chat_template_kwargs, { a: 1 });
  assert.deepEqual(k.tools, [{ x: 1 }]);
  assert.equal(k.tool_choice, 'none');
  assert.equal('thinking_budget_tokens' in k, false);
  assert.deepEqual(k.messages, [{ role: 'user', content: 'a' }, { role: 'assistant', content: FORTSETZUNG_VORGABE }]);
  assert.equal(vorher_k.messages.length, 1);
});

test('Vorgabe: steht vorn, ob der Server sie mitliefert oder nicht; ohne Vorgabe im Text zählt die Länge mit ihr', async () => {
  assert.equal(mitVorgabe(GUT), GUT);
  assert.equal(mitVorgabe('Node-Rundgang.\n## Offen'), `${FORTSETZUNG_VORGABE}Node-Rundgang.\n## Offen`);
  const ohne = GUT.slice('## Auftrag\n'.length);
  const a = fortsetzungsApi({ antworten: [{ stopReason: 'stop', content: [{ type: 'text', text: ohne }] }] });
  const h = kurzverdichtungHaken({ cfg: an({ fortsetzung: true }), log: () => {} });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, a, {}), { summary: GUT });
  assert.equal(a.rufe.length, 1);
});

test('Fortsetzung: Art kommt aus dem Gespräch ohne den Auftrag (Kind, Arbeitsschleife), Schwerpunkt angehängt', () => {
  const kind = fortsetzungsNachrichten(LIVE_GESPRAECH, { meta: { aufrufer: 'persona-kind:lauf' } });
  assert.equal(aufruferVon({ messages: kind }), 'persona-kind:lauf');
  const arbeit = [...LIVE_GESPRAECH.slice(0, 1), { role: 'user', content: 'Eingang von zeitplan · Bezug arbeit-42\nweiter' }];
  assert.equal(aufruferVon({ messages: fortsetzungsNachrichten(arbeit) }), 'arbeit');
  const mit = fortsetzungsNachrichten(LIVE_GESPRAECH, { instructions: 'Rundgang' });
  assert.match(mit.at(-1).content[0].text, /<\/verdichtung>\n\nZusätzlicher Schwerpunkt: Rundgang$/);
});

test('Fortsetzung scheitert: eigener Text wie bisher (Fehler, Werkzeugaufruf, zu kurz, Überlauf, zu groß, Kontext nicht lesbar)', async () => {
  const h = kurzverdichtungHaken({ cfg: an({ fortsetzung: true }), log: () => {} });
  const faelle = [
    { a: fortsetzungsApi({ antworten: [new Error('Verbindung weg'), OK] }), rufe: 2 },
    { a: fortsetzungsApi({ antworten: [{ stopReason: 'stop', content: [{ type: 'text', text: GUT }, { type: 'toolCall', name: 'bash', arguments: {} }] }, OK] }), rufe: 2 },
    { a: fortsetzungsApi({ antworten: [{ stopReason: 'stop', content: [{ type: 'text', text: '## kurz' }] }, OK] }), rufe: 2 },
    { a: fortsetzungsApi({ antworten: [OK] }), v: { ...stueck, reason: 'overflow' }, rufe: 1 },
    { a: fortsetzungsApi({ antworten: [OK], fenster: 8000 }), rufe: 1 },
    { a: fortsetzungsApi({ antworten: [OK], kontextFehler: new Error('weg') }), rufe: 1 },
  ];
  for (const { a, v = stueck, rufe } of faelle) {
    const vorher = zaehler.fortsetzung_rueckfall;
    assert.deepEqual(await h.handlers.beforeCompact(v, a, {}), { summary: GUT });
    assert.equal(zaehler.fortsetzung_rueckfall, vorher + 1);
    assert.equal(a.rufe.length, rufe);
    // Der letzte Aufruf ist der eigene Text mit eigenem Kopf.
    assert.equal(a.rufe.at(-1).kontext.messages[0].content, KURZ_SYSTEM);
  }
});

test('ohne fortsetzung bleibt alles wie bisher: kein Gesprächslesen, eigener Text', async () => {
  const a = fortsetzungsApi({ antworten: [OK], kontextFehler: new Error('darf nicht gelesen werden') });
  const h = kurzverdichtungHaken({ cfg: an(), log: () => {} });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, a, {}), { summary: GUT });
  assert.equal(a.rufe.length, 1);
  assert.equal(a.rufe[0].kontext.messages[0].content, KURZ_SYSTEM);
});

test('Gesprächsgröße: Serverzahl der letzten Antwort plus Text danach; Bilder und Metadaten blähen nicht auf (26.11. 09:26)', () => {
  const bild = { type: 'image', data: 'A'.repeat(400000), mimeType: 'image/png' };
  const gespraech = [
    { role: 'system', content: 'Kopf' },
    { role: 'toolResult', content: [bild, { type: 'text', text: 'x'.repeat(1000) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 1321, cacheRead: 109629, output: 686, totalTokens: 111636 } },
    { role: 'toolResult', content: [{ type: 'text', text: 'y'.repeat(250) }, bild], details: { roh: 'z'.repeat(500000) } },
  ];
  // 111636 vom Server, danach 250 Zeichen / 2,5 = 100 Token und ein Bild zu 1600.
  assert.equal(kontextTokens(gespraech), 111636 + 100 + 1600);
  // Ohne Serverzahl: nur Text und Bilder, dazu der Zuschlag; die 400.000 Zeichen Bilddaten zählen nicht als Text.
  const ohne = gespraech.map(({ usage: _u, ...m }) => m);
  assert.equal(kontextTokens(ohne), Math.ceil((4 + 1000 + 2 + 250) / 2.5) + 2 * 1600 + 6000);
  assert.equal(kontextTokens(undefined), 6000);
});

test('Fortsetzung läuft bei großem Gespräch mit Serverzahl unter dem Fenster', async () => {
  const gross = [...LIVE_GESPRAECH.slice(0, 2), { ...LIVE_GESPRAECH[2], usage: { totalTokens: 111636 } }];
  const zuGross = [...LIVE_GESPRAECH.slice(0, 2), { ...LIVE_GESPRAECH[2], usage: { totalTokens: 160000 } }];
  const h = kurzverdichtungHaken({ cfg: an({ fortsetzung: true }), log: () => {} });
  const a = fortsetzungsApi({ antworten: [OK], gespraech: gross });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, a, {}), { summary: GUT });
  assert.equal(a.rufe.length, 1);
  assert.notEqual(a.rufe[0].kontext.messages[0].content, KURZ_SYSTEM);
  const b = fortsetzungsApi({ antworten: [OK], gespraech: zuGross });
  assert.deepEqual(await h.handlers.beforeCompact(stueck, b, {}), { summary: GUT });
  assert.equal(b.rufe.at(-1).kontext.messages[0].content, KURZ_SYSTEM);
});
