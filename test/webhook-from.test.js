/**
 * Webhook `POST /api/events`: FLE Links Agent-Seite zeigt den Aufruf mit `from` (`{"id":"ci-42","from":"ci","text":…}`), der Runner
 * las bis 01.12.2026 nur `von`. Der Absender ging verloren und hieß immer `webhook` (Prüfung FLE Durable 0.2.4 unter FLE Link, CHG-6292).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { erstelleServer } from '../src/server.js';

const TOKEN = 'haupt-geheimnis-0123456789';

async function einreihen(koerper) {
  const eingereiht = [];
  const ingress = { konfiguriert: true, einreihen: async (e) => (eingereiht.push(e), true) };
  const cfg = { pi_durable: { security: { token: TOKEN, allowedOrigins: [] }, limits: { maxBodyBytes: 65536 }, clientDir: '/tmp' } };
  const server = erstelleServer({ runner: {}, cfg, ingress });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const status = await new Promise((fertig, scheitern) => {
      const inhalt = JSON.stringify(koerper);
      const q = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/events', method: 'POST', agent: false,
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => fertig(res.statusCode));
      });
      q.on('error', scheitern);
      q.end(inhalt);
    });
    return { status, eingereiht };
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
  }
}

test('`from` aus dem Beispiel von FLE Link wird zum Absender', async () => {
  const { status, eingereiht } = await einreihen({ id: 'ci-42', from: 'ci', text: 'Build 42 failed on main' });
  assert.equal(status, 202);
  assert.equal(eingereiht.length, 1);
  assert.equal(eingereiht[0].von, 'ci');
  assert.equal(eingereiht[0].id, 'webhook:ci-42');
  assert.equal(eingereiht[0].quelle, 'webhook');
});

test('`von` geht vor `from`, ohne beides heißt der Absender webhook', async () => {
  assert.equal((await einreihen({ text: 'x', von: 'nachtbau', from: 'ci' })).eingereiht[0].von, 'nachtbau');
  assert.equal((await einreihen({ text: 'x' })).eingereiht[0].von, 'webhook');
  assert.equal((await einreihen({ text: 'x', from: '   ' })).eingereiht[0].von, 'webhook');
});
