import test from 'node:test';
import assert from 'node:assert/strict';
import { registrarFunilEspecialistas } from '../funil-especialistas.js';
test('grava etapa válida sem dados pessoais e ignora inválida', async () => {
  const q = []; let h;
  const app = { post: (p, ...m) => { h = m[m.length - 1]; } };
  const pool = { query: async (s, p) => { q.push([s, p]); return { rows: [] }; } };
  registrarFunilEspecialistas(app, pool, () => (a, b, n) => n());
  const res = { code: 0, status(c) { this.code = c; return this; }, end() {} };
  await h({ body: JSON.stringify({ etapa: 'quero', s: 'abc12345xyz', area: 'psiquiatria', medico: 'psiquiatria-edilton', nome: 'Ana' }) }, res);
  const ins = q.find(([s]) => /INSERT INTO funil_especialistas/.test(s));
  assert.ok(ins); assert.equal(ins[1][1], 'quero'); assert.ok(!JSON.stringify(ins[1]).includes('Ana'));
  q.length = 0; await h({ body: { etapa: 'hack', s: 'abc12345xyz' } }, res);
  assert.ok(!q.some(([s]) => /INSERT/.test(s))); assert.equal(res.code, 204);
});
