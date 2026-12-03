import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsaResponse, tokenValido, resolverAsa, processarEnvioAsa } from '../ios-asa-attribution.js';

const TOKEN = 'T'.repeat(40);

// Pool falso que guarda o asa_status por install_id e respeita "nunca rebaixar ok".
function fakePool() {
  const rows = new Map();
  const calls = [];
  return {
    rows, calls,
    async query(sql, params) {
      calls.push({ sql, params });
      const id = params?.[0];
      if (/^\s*SELECT asa_status/.test(sql)) {
        return { rows: rows.has(id) ? [{ asa_status: rows.get(id) }] : [] };
      }
      if (/INSERT INTO app_attributions/.test(sql)) {
        if (!rows.has(id)) rows.set(id, params[2]);
        return { rows: [] };
      }
      if (/UPDATE app_attributions/.test(sql)) {
        if (rows.get(id) === 'ok') return { rows: [] };
        rows.set(id, /asa_status='ok'/.test(sql) ? 'ok' : params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

test('parse keeps only campaign fields from Apple response', () => {
  const a = parseAsaResponse({
    attribution: true, orgId: 107443878, campaignId: 555, adGroupId: 666, keywordId: 777,
    adId: 888, conversionType: 'Download', claimType: 'Click',
    clickDate: '2026-12-03T10:00Z', countryOrRegion: 'BR', extra: 'x',
  });
  assert.equal(a.attribution, true);
  assert.equal(a.campaignId, 555);
  assert.equal(a.keywordId, 777);
  assert.equal(a.clickDate, '2026-12-03T10:00:00.000Z');
  assert.equal(a.extra, undefined);
});

test('token validation rejects junk', () => {
  assert.equal(tokenValido(''), '');
  assert.equal(tokenValido('abc'), '');
  assert.equal(tokenValido('a b c d e f g h i j k l m n o p'), '');
  assert.ok(tokenValido('A'.repeat(100) + '=='));
});

test('resolver retries on 404 then stores ok', async () => {
  const pool = fakePool();
  let n = 0;
  const fetchImpl = async () => (++n < 3 ? { status: 404 } : { status: 200, json: async () => ({ attribution: true, campaignId: 42 }) });
  const r = await resolverAsa({ pool, installId: 'ios_12345678', token: TOKEN, fetchImpl, sleep: async () => {} });
  assert.equal(r.status, 'ok');
  assert.equal(n, 3);
  assert.equal(pool.rows.get('ios_12345678'), 'ok');
});

test('timeout is treated as temporary and retried', async () => {
  const pool = fakePool();
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }
    return { status: 200, json: async () => ({ attribution: false }) };
  };
  const r = await resolverAsa({ pool, installId: 'ios_12345678', token: TOKEN, fetchImpl, sleep: async () => {} });
  assert.equal(r.status, 'ok');
  assert.equal(n, 2);
});

test('invalid token stops without retrying', async () => {
  const pool = fakePool();
  let n = 0;
  const r = await resolverAsa({ pool, installId: 'ios_12345678', token: TOKEN, fetchImpl: async () => { n += 1; return { status: 400 }; }, sleep: async () => {} });
  assert.equal(r.status, 'token_invalido');
  assert.equal(n, 1);
});

test('route logic reports resolved only after Apple confirms', async () => {
  const pool = fakePool();
  const r = await processarEnvioAsa({ pool, installId: 'ios_aaaaaaaa', token: TOKEN, fetchImpl: async () => ({ status: 200, json: async () => ({ attribution: true, campaignId: 9 }) }) });
  assert.deepEqual(r, { resolved: true, status: 'ok' });
});

test('route logic without token is not resolved and app must retry', async () => {
  const pool = fakePool();
  const r = await processarEnvioAsa({ pool, installId: 'ios_bbbbbbbb', token: '', fetchImpl: async () => { throw new Error('must not call'); } });
  assert.deepEqual(r, { resolved: false, status: 'sem_token' });
});

test('route logic is idempotent: already resolved install never calls Apple again', async () => {
  const pool = fakePool();
  pool.rows.set('ios_cccccccc', 'ok');
  const r = await processarEnvioAsa({ pool, installId: 'ios_cccccccc', token: TOKEN, fetchImpl: async () => { throw new Error('must not call'); } });
  assert.deepEqual(r, { resolved: true, status: 'ok' });
});

test('pending answer is not resolved and later failure never downgrades ok', async () => {
  const pool = fakePool();
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? { status: 404 } : { status: 200, json: async () => ({ attribution: true }) });
  const r = await processarEnvioAsa({ pool, installId: 'ios_dddddddd', token: TOKEN, fetchImpl, sleep: async () => {}, delays: [0] });
  assert.equal(r.resolved, false);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(pool.rows.get('ios_dddddddd'), 'ok');
  await resolverAsa({ pool, installId: 'ios_dddddddd', token: TOKEN, fetchImpl: async () => ({ status: 500 }), sleep: async () => {}, delays: [] });
  assert.equal(pool.rows.get('ios_dddddddd'), 'ok');
});
