import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAsaResponse, tokenValido, resolverAsa } from '../ios-asa-attribution.js';

test('parse keeps only campaign fields from Apple response', () => {
  const a = parseAsaResponse({
    attribution: true, orgId: 107443878, campaignId: 555, adGroupId: 666, keywordId: 777,
    adId: 888, conversionType: 'Download', claimType: 'Click',
    clickDate: '2026-12-03T10:00Z', countryOrRegion: 'BR', extra: 'x',
  });
  assert.equal(a.attribution, true);
  assert.equal(a.campaignId, 555);
  assert.equal(a.keywordId, 777);
  assert.equal(a.country, 'BR');
  assert.equal(a.clickDate, '2026-12-03T10:00:00.000Z');
  assert.equal(a.extra, undefined);
});

test('organic response keeps attribution false', () => {
  const a = parseAsaResponse({ attribution: false });
  assert.equal(a.attribution, false);
  assert.equal(a.campaignId, null);
});

test('token validation rejects junk', () => {
  assert.equal(tokenValido(''), '');
  assert.equal(tokenValido('abc'), '');
  assert.equal(tokenValido('a b c d e f g h i j k l m n o p'), '');
  assert.ok(tokenValido('A'.repeat(100) + '=='));
});

test('resolver retries on 404 then stores result', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } };
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n < 3) return { status: 404 };
    return { status: 200, json: async () => ({ attribution: true, campaignId: 42, keywordId: 7 }) };
  };
  const r = await resolverAsa({ pool, installId: 'ios_12345678', token: 'T'.repeat(40), fetchImpl, sleep: async () => {} });
  assert.equal(r.status, 'ok');
  assert.equal(n, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params[3], 42);
});

test('resolver gives up on invalid token without retrying', async () => {
  const pool = { query: async () => ({ rows: [] }) };
  let n = 0;
  const r = await resolverAsa({ pool, installId: 'ios_12345678', token: 'T'.repeat(40), fetchImpl: async () => { n += 1; return { status: 400 }; }, sleep: async () => {} });
  assert.equal(r.status, 'token_invalido');
  assert.equal(n, 1);
});
