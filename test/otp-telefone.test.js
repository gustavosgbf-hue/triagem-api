import test from 'node:test';
import assert from 'node:assert/strict';
import { canaisDisponiveis, canalPedido, decidirAcessoPorTelefone, enviarCodigoWhatsapp, mascararTelefone, payloadWhatsappOtp, telefoneInternacional } from '../otp-telefone.js';

const envWa = { WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_OTP_TEMPLATE: 'codigo_acesso', WHATSAPP_OTP_ATIVO: '1' };

test('WhatsApp só liga com o modelo de autenticação configurado; SMS desligado', () => {
  assert.deepEqual(canaisDisponiveis({ WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1' }), { whatsapp: false, sms: false, email: true });
  assert.equal(canaisDisponiveis(envWa).whatsapp, true);
  assert.equal(canaisDisponiveis({ ...envWa, WHATSAPP_OTP_ATIVO: '' }).whatsapp, false);
  assert.equal(canalPedido('whatsapp', envWa), 'whatsapp');
  assert.equal(canalPedido('whatsapp', {}), null);
  assert.equal(canalPedido('sms', envWa), null);
  assert.equal(canalPedido(undefined, envWa), 'email');
});

test('telefone no formato do WhatsApp e máscara', () => {
  assert.equal(telefoneInternacional('(98) 99999-0000'), '5598999990000');
  assert.equal(telefoneInternacional('5598999990000'), '5598999990000');
  assert.equal(telefoneInternacional('9999'), null);
  assert.equal(mascararTelefone('98999990000'), '(98) •••••-0000');
});

test('modelo oficial de autenticação envia só parâmetro de corpo; URL legada é opcional', () => {
  const p = payloadWhatsappOtp({ telefone: '98999990000', codigo: '123456', template: 'cj24_codigo_verificacao' });
  assert.equal(p.type, 'template');
  assert.equal(p.template.components[0].parameters[0].text, '123456');
  assert.equal(p.template.components.length, 1);
  const old = payloadWhatsappOtp({ telefone: '98999990000', codigo: '123456', template: 'codigo_acesso', buttonMode: 'url' });
  assert.equal(old.template.components[1].sub_type, 'url');
  assert.equal(old.template.components[1].parameters[0].text, '123456');
});

test('falha da Meta vira erro sem expor o código', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 132001 } }) });
  await assert.rejects(enviarCodigoWhatsapp({ telefone: '98999990000', codigo: '123456', env: envWa, fetchImpl }), (e) => !String(e.message).includes('123456'));
});

const base = { pacientePorTelefone: null, temHistorico: false, cpfInformado: '52998224725', cpfConfereHistorico: false, pacientePorCpf: null, telefone: '98999990000' };

test('celular já cadastrado: envia para ele', () => {
  const p = { id: 1, tel: '98999990000' };
  assert.equal(decidirAcessoPorTelefone({ ...base, pacientePorTelefone: p, cpfInformado: '' }).acao, 'enviar');
});

test('sem cadastro: pede CPF, não pede e-mail', () => {
  assert.equal(decidirAcessoPorTelefone({ ...base, cpfInformado: '' }).acao, 'pedir_dados');
});

test('celular com atendimentos exige CPF de um desses atendimentos', () => {
  assert.equal(decidirAcessoPorTelefone({ ...base, temHistorico: true, cpfConfereHistorico: false }).status, 403);
  assert.equal(decidirAcessoPorTelefone({ ...base, temHistorico: true, cpfConfereHistorico: true }).acao, 'enviar');
});

test('CPF de cadastro com outro celular não entra pelo celular novo', () => {
  const outro = { id: 9, tel: '11988887777', email: 'a@b.com' };
  assert.equal(decidirAcessoPorTelefone({ ...base, pacientePorCpf: outro }).acao, 'usar_email_do_cadastro');
  assert.equal(decidirAcessoPorTelefone({ ...base, pacientePorCpf: { ...outro, email: null } }).status, 409);
});

test('CPF de cadastro sem celular: vincula ao mesmo paciente, sem duplicar', () => {
  const r = decidirAcessoPorTelefone({ ...base, pacientePorCpf: { id: 9, tel: '', email: null } });
  assert.equal(r.acao, 'enviar');
  assert.equal(r.paciente.id, 9);
});
