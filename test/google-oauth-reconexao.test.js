import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { cifrar, decifrar, createGoogleOauthReconexao } from '../google-oauth-reconexao.js';

test('cifra e decifra', () => {
  const c = cifrar('1//abc', 's'); assert.notEqual(c, '1//abc'); assert.equal(decifrar(c, 's'), '1//abc');
  assert.throws(() => decifrar(c, 'outro'));
});
test('link e callback guardam token e passam a valer', async () => {
  const q = []; const pool = { query: async (sql, p) => { q.push([sql, p]); return { rows: [] }; } };
  let conectou = 0;
  const r = createGoogleOauthReconexao(pool, { segredo: 's', clientId: 'cid', clientSecret: 'sec', apiUrl: 'https://api.x', jwt,
    fetchImpl: async (url, o) => { assert.match(String(o.body), /grant_type=authorization_code/); return { ok: true, json: async () => ({ refresh_token: 'RT', scope: 'a b' }) }; },
    aoConectar: () => conectou++ });
  const u = new URL(r.urlAutorizacao());
  assert.equal(u.searchParams.get('redirect_uri'), 'https://api.x/api/google-oauth/callback');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(r.refreshTokenPara('cid', 'ENV'), 'ENV');
  await r.concluir('CODE', u.searchParams.get('state'));
  assert.equal(r.refreshTokenPara('cid', 'ENV'), 'RT');
  assert.equal(r.refreshTokenPara('outro', 'ENV'), 'ENV');
  assert.equal(conectou, 1);
  assert.deepEqual(r.credencial(), { clientId: 'cid', clientSecret: 'sec', refreshToken: 'RT' });
  const ins = q.find(([s]) => /INSERT INTO google_oauth_tokens/.test(s));
  assert.ok(ins && !ins[1].includes('RT'));
});
test('state inválido é recusado', async () => {
  const r = createGoogleOauthReconexao({ query: async () => ({ rows: [] }) }, { segredo: 's', clientId: 'c', clientSecret: 'x', apiUrl: 'https://a', jwt });
  await assert.rejects(r.concluir('C', 'lixo'));
});
