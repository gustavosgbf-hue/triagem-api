import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {CORRECOES,aplicarCorrecoesCadastro} from '../correcoes-cadastro.js';

test('correção só vale sobre o texto antigo e é idempotente', async () => {
  const bioAntiga = 'Formado pela universidade Federal do Paraná ortopedia e traumatologia no Hospital XV\n\nTendo criança até idosos em várias áreas ortopedia ênfase e foco em dor';
  assert.equal(crypto.createHash('md5').update(bioAntiga).digest('hex'), CORRECOES[0].bioAntigaMd5);
  const row = { id: 19, nome_exibicao: 'dr . Diego s coelho', bio: bioAntiga };
  const md5 = t => crypto.createHash('md5').update(t || '').digest('hex');
  const pool = { query: async (sql, p) => {
    if (sql.includes('nome_exibicao=$2')) { if (row.id === p[0] && row.nome_exibicao === p[2]) { row.nome_exibicao = p[1]; return { rowCount: 1 }; } return { rowCount: 0 }; }
    if (sql.includes('bio=$2')) { if (row.id === p[0] && md5(row.bio) === p[2]) { row.bio = p[1]; return { rowCount: 1 }; } return { rowCount: 0 }; }
    throw new Error('sql inesperado');
  } };
  const quiet = { log() {}, warn() {} };
  assert.equal(await aplicarCorrecoesCadastro(pool, quiet), 2);
  assert.equal(row.nome_exibicao, 'Dr. Diego Silva Coelho');
  assert.match(row.bio, /^Médico formado pela Universidade Federal do Paraná/);
  assert.equal(await aplicarCorrecoesCadastro(pool, quiet), 0);
  row.bio = 'Texto que o próprio médico escreveu depois.';
  assert.equal(await aplicarCorrecoesCadastro(pool, quiet), 0);
  assert.equal(row.bio, 'Texto que o próprio médico escreveu depois.');
});
