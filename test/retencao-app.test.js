import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizarEventoRetencao, versaoConsentimento } from '../retencao-app.js';

const agora = new Date('2026-12-18T23:00:00Z');
const base = { event_name: 'review_prompt_requested', platform: 'android', install_id: 'android_12345678', origem: 'retorno_7d', atendimento_id: 123, captured_at: '2026-12-18T22:59:30Z' };

test('aceita tentativa de avaliação no Android e no iOS, separando a plataforma', () => {
  const a = normalizarEventoRetencao(base, agora);
  assert.equal(a.evento, 'review_prompt_requested');
  assert.equal(a.metadata.platform, 'android');
  const i = normalizarEventoRetencao({ ...base, platform: 'ios', install_id: 'ios_12345678' }, agora);
  assert.equal(i.metadata.platform, 'ios');
  assert.notEqual(a.chave, i.chave);
});

test('não existe evento de avaliação confirmada: a loja não informa isso', () => {
  for (const nome of ['review_submitted', 'review_done', 'avaliou']) {
    assert.equal(normalizarEventoRetencao({ ...base, event_name: nome }, agora).erro, 'evento_invalido');
  }
});

test('recusa plataforma, origem e install_id inválidos', () => {
  assert.equal(normalizarEventoRetencao({ ...base, platform: 'web' }, agora).erro, 'plataforma_invalida');
  assert.equal(normalizarEventoRetencao({ ...base, origem: 'x' }, agora).erro, 'origem_invalida');
  assert.equal(normalizarEventoRetencao({ ...base, install_id: 'a b' }, agora).erro, 'install_id_invalido');
});

test('não copia dados pessoais para o registro', () => {
  const r = normalizarEventoRetencao({ ...base, nome: 'Fulano', cpf: '12345678900', tel: '98999999999' }, agora);
  const texto = JSON.stringify(r);
  assert.ok(!texto.includes('Fulano') && !texto.includes('12345678900') && !texto.includes('98999999999'));
});

test('horário implausível do aparelho vira o horário do servidor', () => {
  const r = normalizarEventoRetencao({ ...base, captured_at: '2030-01-01T00:00:00Z' }, agora);
  assert.equal(r.capturadoEm, agora.toISOString());
});

test('reenvio no mesmo minuto gera a mesma chave (sem duplicar)', () => {
  const a = normalizarEventoRetencao(base, agora);
  const b = normalizarEventoRetencao({ ...base, captured_at: '2026-12-18T22:59:50Z' }, agora);
  assert.equal(a.chave, b.chave);
});

test('versão do consentimento: só v1 ou v2, padrão v1', () => {
  assert.equal(versaoConsentimento('v2'), 'v2');
  assert.equal(versaoConsentimento(undefined), 'v1');
  assert.equal(versaoConsentimento('v9'), 'v1');
});
