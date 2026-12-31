import test from 'node:test';
import assert from 'node:assert/strict';
import { createJulieLembrete, mensagemLembrete, horarioPermitido, INTENCOES_LEMBRETE } from '../julie-lembrete.js';

test('mensagens têm botão com link do site e opção de parar', () => {
  for (const k of ['consultation', 'renewal']) {
    const m = mensagemLembrete(k);
    assert.equal(m.interactive.type, 'cta_url');
    assert.match(m.interactive.action.parameters.url, /^https:\/\/consultaja24h\.com\.br\/.*utm_source=julie/);
    assert.match(m.interactive.body.text, /PARAR/);
  }
});
test('horário permitido 8h às 21h em Fortaleza', () => {
  assert.equal(horarioPermitido(new Date('2026-12-30T13:00:00Z')), true);  // 10h
  assert.equal(horarioPermitido(new Date('2026-12-31T02:00:00Z')), false); // 23h
  assert.equal(horarioPermitido(new Date('2026-12-30T10:30:00Z')), false); // 7h30
});
test('só registra intenção de compra', async () => {
  const q = []; const pool = { query: async (sql, p) => { q.push([sql, p]); return { rows: [], rowCount: 0 }; } };
  const l = createJulieLembrete(pool, { enabled: true, send: async () => 'x' });
  await l.registrar('5598', '5598', 'menu');
  assert.equal(q.length, 0);
  await l.registrar('5598', '5598', 'consultation');
  assert.ok(q.some(([s]) => /INSERT INTO julie_lembretes/.test(s)));
  assert.ok(INTENCOES_LEMBRETE.has('renewal'));
});
test('desligado ou fora do horário não envia', async () => {
  let n = 0; const pool = { query: async () => { n++; return { rows: [] }; } };
  assert.deepEqual(await createJulieLembrete(pool, { enabled: false, send: async () => 'x' }).enviarPendentes(), { sent: 0 });
  assert.deepEqual(await createJulieLembrete(pool, { enabled: true, send: async () => 'x', now: () => new Date('2026-12-31T02:00:00Z') }).enviarPendentes(), { sent: 0 });
  assert.equal(n, 0);
});
test('envia uma vez por candidato reservado', async () => {
  const sent = [];
  const pool = { query: async (sql) => {
    if (/to_regclass/.test(sql)) return { rows: [{ s: false, c: true }] };
    if (/SELECT l\.phone_key/.test(sql)) { if (/julie_wa_sessions/.test(sql)) throw new Error('tabela inexistente usada'); } 
    if (/SELECT l\.phone_key/.test(sql)) return { rows: [{ phone_key: '559888887777', recipient: '559888887777', kind: 'consultation' }] };
    if (/SET sent_at=now\(\), status='claimed'/.test(sql)) return { rowCount: 1, rows: [{}] };
    return { rows: [], rowCount: 0 };
  } };
  const l = createJulieLembrete(pool, { enabled: true, send: async (to, m) => { sent.push([to, m]); return 'w1'; }, now: () => new Date('2026-12-30T15:00:00Z') });
  assert.deepEqual(await l.enviarPendentes(), { sent: 1 });
  assert.equal(sent[0][0], '559888887777');
});
