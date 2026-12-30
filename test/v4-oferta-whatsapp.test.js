import test from 'node:test';
import assert from 'node:assert/strict';
import { makeOfertaWhatsapp, TEMPLATE_OFERTA } from '../v4-oferta-whatsapp.js';

const base = { token: 't', phoneId: 'p', accountId: 'a' };
const args = { telefone: '(98) 98888-7777', primeiro: 'Ana', medico: 'Dr. X', quando: '30/12/2026 18:00', ate: '30/12/2026 16:00', token: 'jwt' };

test('desligada não chama a Meta', async () => {
  let n = 0; const f = makeOfertaWhatsapp({ ...base, enabled: false, fetchFn: async () => { n++; } });
  assert.equal(await f(args), false); assert.equal(n, 0);
});
test('sem template aprovado não envia', async () => {
  const calls = []; const f = makeOfertaWhatsapp({ ...base, enabled: true, fetchFn: async (u) => { calls.push(u); return { ok: true, json: async () => ({ data: [{ name: TEMPLATE_OFERTA, status: 'PENDING', language: 'pt_BR' }] }) }; } });
  assert.equal(await f(args), false); assert.equal(calls.length, 1);
});
test('com template aprovado envia template com botão', async () => {
  let body; const f = makeOfertaWhatsapp({ ...base, enabled: true, fetchFn: async (u, o) => {
    if (u.includes('message_templates')) return { ok: true, json: async () => ({ data: [{ name: TEMPLATE_OFERTA, status: 'APPROVED', language: 'pt_BR' }] }) };
    body = JSON.parse(o.body); return { ok: true, json: async () => ({ messages: [{ id: 'w1' }] }) }; } });
  assert.equal(await f(args), true);
  assert.equal(body.type, 'template'); assert.equal(body.template.name, TEMPLATE_OFERTA);
  assert.equal(body.to, '559888887777');
  assert.equal(body.template.components[1].parameters[0].text, 'jwt');
});
test('telefone inválido não envia', async () => {
  const f = makeOfertaWhatsapp({ ...base, enabled: true, fetchFn: async () => { throw Error('x'); } });
  assert.equal(await f({ ...args, telefone: '123' }), false);
});
