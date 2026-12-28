// Homologação controlada do fluxo de especialista (V4), contra uma cópia LOCAL da API.
// Nunca aponte para produção: exige HOMOLOG_API em 127.0.0.1 e um banco local.
// Uso: node scripts/homologacao-v4.mjs   (com a API local rodando e as variáveis de /tmp/homolog.env)
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';

const API = process.env.HOMOLOG_API || 'http://127.0.0.1:18080';
if (!/^http:\/\/127\.0\.0\.1:/.test(API) || !/127\.0\.0\.1/.test(process.env.DATABASE_URL || '')) { console.error('Recusado: homologação só roda contra API e banco locais.'); process.exit(2); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const SEC = process.env.JWT_SECRET;
const MIN = 60000;
let ok = 0, falhas = 0;
const check = (cond, nome, extra = '') => { if (cond) { ok++; console.log('  ✓', nome); } else { falhas++; console.log('  ✗', nome, extra); } };

// ── PagBank simulado ───────────────────────────────────────────────
const pedidos = new Map();
const pagbank = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    const json = (s, d) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (req.method === 'POST' && req.url === '/orders') {
      const b = JSON.parse(body || '{}'); const id = 'ORDE_' + randomUUID().replace(/-/g, '').slice(0, 24).toUpperCase();
      const valor = b.qr_codes?.[0]?.amount?.value ?? b.items?.reduce((s, i) => s + i.unit_amount * i.quantity, 0);
      const o = { id, reference_id: b.reference_id, status: 'WAITING', items: b.items, qr_codes: [{ id: 'QRCO_' + id, amount: { value: valor }, text: '000201PIX-HOMOLOG-' + id }], charges: [] };
      pedidos.set(id, o); return json(201, o);
    }
    const m = /^\/orders\/([A-Za-z0-9_-]+)$/.exec(req.url);
    if (req.method === 'GET' && m) { const o = pedidos.get(m[1]); return o ? json(200, o) : json(404, {}); }
    json(404, {});
  });
});
const pagar = id => { const o = pedidos.get(id); o.status = 'PAID'; o.charges = [{ status: 'PAID', amount: { value: o.qr_codes[0].amount.value } }]; };

async function call(method, path, { token, body, admin } = {}) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  if (admin) h['x-admin-password'] = process.env.ADMIN_PASSWORD;
  const r = await fetch(API + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
const q = (sql, p) => pool.query(sql, p).then(r => r.rows);

async function main() {
  await new Promise(r => pagbank.listen(18090, '127.0.0.1', r));
  console.log('\nPreparando médico e paciente fictícios');
  await q("DELETE FROM agendamentos_especialistas WHERE especialista_id IN (SELECT id FROM especialistas WHERE email LIKE '%@homolog.local')");
  await q("DELETE FROM especialistas WHERE email LIKE '%@homolog.local'");
  await q("DELETE FROM solicitacoes_especialistas WHERE contato LIKE '%@homolog.local'");
  await q("DELETE FROM pacientes WHERE email LIKE '%@homolog.local'");
  // Horários livres: de 1h a 48h a partir de agora, a cada 30 min (múltiplos exatos de 30 min).
  const base = Math.ceil((Date.now() + 60 * MIN) / (30 * MIN)) * 30 * MIN;
  const slots = Array.from({ length: 60 }, (_, i) => new Date(base + i * 30 * MIN).toISOString());
  const cfg = { chatCentavos: 11990, videoCentavos: 19990, repassePercentual: 70, contratoConfirmadoEm: new Date().toISOString() };
  const [med] = await q(`INSERT INTO especialistas (nome,nome_exibicao,email,crm,uf,rqe,especialidade,valor_consulta,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,v4_convite_criado_em,senha_hash,precisa_trocar_senha)
    VALUES ('Médica Teste Homologação','Dra. Teste','medica@homolog.local','99999','MA','99999','psiquiatria',119.90,true,true,$1::jsonb,$2::jsonb,NOW(),NOW(),'homolog',false) RETURNING id`, [JSON.stringify(slots), JSON.stringify(cfg)]);
  const [med2] = await q(`INSERT INTO especialistas (nome,nome_exibicao,email,crm,uf,rqe,especialidade,valor_consulta,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,v4_convite_criado_em,senha_hash,precisa_trocar_senha)
    VALUES ('Médico Teste Dois','Dr. Teste Dois','medico2@homolog.local','99998','MA','99998','psiquiatria',119.90,true,true,$1::jsonb,$2::jsonb,NOW(),NOW(),'homolog',false) RETURNING id`, [JSON.stringify(slots), JSON.stringify(cfg)]);
  const tMed = jwt.sign({ id: med.id, tipo: 'especialista' }, SEC, { expiresIn: '1h' });
  const tMed2 = jwt.sign({ id: med2.id, tipo: 'especialista' }, SEC, { expiresIn: '1h' });

  const pedir = async (nome, contato) => {
    const id = randomUUID();
    const r = await call('POST', '/api/especialistas/solicitacoes', { body: { request_id: id, especialidade: 'psiquiatria', modalidade: 'chat', nome, contato, preferencia: 'qualquer', consentimento: true } });
    return { r, id: r.d.id || id };
  };
  const tokenOferta = async solId => { const [a] = await q("SELECT id,v4_oferta_nonce FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada') ORDER BY id DESC LIMIT 1", [solId]); return a && jwt.sign({ tipo: 'v4-oferta', id: a.id, nonce: a.v4_oferta_nonce }, SEC, { expiresIn: '7d' }); };

  console.log('\n1. Pedido da paciente e oferta do médico');
  const p1 = await pedir('Paciente Teste Um', 'paciente1@homolog.local');
  check(p1.r.status === 200, 'paciente consegue pedir consulta', JSON.stringify(p1.r.d));
  const lista = await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed });
  check(lista.d.solicitacoes?.some(s => s.id === p1.id), 'pedido aparece para a médica');
  check(lista.d.solicitacoes?.every(s => !('nome' in s) && !('contato' in s)), 'médica não vê nome nem contato antes do pagamento');
  const h1 = lista.d.slots[0];
  const of1 = await call('POST', `/api/especialista/v4/solicitacoes/${p1.id}/aceitar`, { token: tMed, body: { horario: h1 } });
  check(of1.status === 200, 'médica oferece horário', JSON.stringify(of1.d));
  const lista2 = await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed });
  check(lista2.d.ofertas?.some(o => o.solicitacao_id === p1.id), 'oferta aparece como aguardando pagamento');
  check(!lista2.d.slots.includes(h1), 'horário oferecido some dos horários livres da médica');
  const dup = await call('POST', `/api/especialista/v4/solicitacoes/${p1.id}/aceitar`, { token: tMed, body: { horario: lista2.d.slots[0] } });
  check(dup.status === 409, 'não dá para oferecer duas vezes para o mesmo pedido');

  console.log('\n2. Mesmo horário disputado por dois médicos e dois pedidos');
  const pA = await pedir('Paciente Teste A', 'pacienteA@homolog.local'), pB = await pedir('Paciente Teste B', 'pacienteB@homolog.local');
  const hx = lista2.d.slots[1];
  const [rA, rB] = await Promise.all([
    call('POST', `/api/especialista/v4/solicitacoes/${pA.id}/aceitar`, { token: tMed, body: { horario: hx } }),
    call('POST', `/api/especialista/v4/solicitacoes/${pB.id}/aceitar`, { token: tMed, body: { horario: hx } })]);
  check([rA.status, rB.status].sort().join() === '200,409', 'mesma médica, mesmo horário, dois pedidos ao mesmo tempo: só um passa', `${rA.status},${rB.status}`);
  const [rC, rD] = await Promise.all([
    call('POST', `/api/especialista/v4/solicitacoes/${(rA.status === 200 ? pB : pA).id}/aceitar`, { token: tMed2, body: { horario: hx } }),
    call('POST', `/api/especialista/v4/solicitacoes/${(rA.status === 200 ? pB : pA).id}/aceitar`, { token: tMed2, body: { horario: lista2.d.slots[2] } })]);
  check([rC.status, rD.status].filter(s => s === 200).length === 1, 'dois cliques do outro médico no mesmo pedido: só uma oferta', `${rC.status},${rD.status}`);

  console.log('\n3. Pagamento por Pix (PagBank simulado)');
  const tk1 = await tokenOferta(p1.id);
  const c0 = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: tk1 } });
  check(c0.d.estado === 'ofertada' && c0.d.valor_centavos === 11990, 'paciente vê a oferta com R$ 119,90', JSON.stringify(c0.d));
  const errado = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tk1, metodo: 'pix', email: 'outro@homolog.local', cpf: '52998224725' } });
  check(errado.status === 403, 'e-mail diferente do pedido é recusado');
  const ck = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tk1, metodo: 'pix', email: 'paciente1@homolog.local', cpf: '52998224725' } });
  check(ck.status === 200 && /PIX-HOMOLOG/.test(ck.d.codigo || ''), 'Pix gerado', JSON.stringify(ck.d));
  const ck2 = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tk1, metodo: 'pix', email: 'paciente1@homolog.local', cpf: '52998224725' } });
  check(ck2.status === 200 && ck2.d.codigo === ck.d.codigo, 'clicar de novo devolve o MESMO Pix, sem cobrar duas vezes');
  check(pedidos.size === 1, 'só um pedido foi criado no PagBank', String(pedidos.size));
  const cart = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tk1, metodo: 'cartao', email: 'paciente1@homolog.local', cpf: '52998224725' } });
  check(cart.status === 409 || cart.status === 503, 'com Pix em andamento, não abre cartão em paralelo', String(cart.status));
  const [ag1] = await q('SELECT id FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1', [p1.id]);
  pagar([...pedidos.keys()][0]);
  const c1 = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: tk1 } });
  check(c1.d.estado === 'confirmada', 'pagamento confirmado ao consultar', JSON.stringify(c1.d));
  const c2 = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: tk1 } });
  const [ag1b] = await q('SELECT pagamento_status,valor_cobrado,paciente_id FROM agendamentos_especialistas WHERE id=$1', [ag1.id]);
  check(c2.d.estado === 'confirmada' && ag1b.pagamento_status === 'confirmado', 'confirmação repetida não duplica nada');

  console.log('\n4. Reserva expirada');
  const pE = await pedir('Paciente Teste Expira', 'pacienteE@homolog.local');
  const livres = (await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed2 })).d.slots;
  const ofE = await call('POST', `/api/especialista/v4/solicitacoes/${pE.id}/aceitar`, { token: tMed2, body: { horario: livres[0] } });
  check(ofE.status === 200, 'oferta criada');
  await q("UPDATE agendamentos_especialistas SET v4_oferta_expira_em=NOW()-INTERVAL '1 minute' WHERE v4_solicitacao_id=$1", [pE.id]);
  const tkE = await tokenOferta(pE.id);
  const ckE = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tkE, metodo: 'pix', email: 'pacienteE@homolog.local', cpf: '52998224725' } });
  check(ckE.status === 409, 'oferta vencida não aceita pagamento', String(ckE.status));
  const cE = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: tkE } });
  check(['expirada', 'indisponivel', 'cancelada'].includes(cE.d.estado), 'paciente vê horário indisponível', cE.d.estado);
  const livres2 = (await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed2 })).d.slots;
  check(livres2.includes(livres[0]), 'horário da oferta vencida volta para a agenda');
  const reof = await call('POST', `/api/especialista/v4/solicitacoes/${pE.id}/aceitar`, { token: tMed2, body: { horario: livres2[0] } });
  check(reof.status === 200, 'médico pode oferecer de novo depois que venceu', JSON.stringify(reof.d));

  console.log('\n5. Consulta, mudança para vídeo (Pix) e repasse');
  const [pac] = await q("SELECT id FROM pacientes WHERE email='paciente1@homolog.local'");
  const tPac = jwt.sign({ id: pac.id, tipo: 'paciente' }, SEC, { expiresIn: '1h' });
  await q("UPDATE agendamentos_especialistas SET horario_agendado=NOW()-INTERVAL '5 minutes' WHERE id=$1", [ag1.id]);
  const ini = await call('PUT', `/api/especialista/consulta/${ag1.id}/iniciar`, { token: tMed, body: {} });
  check(ini.status === 200, 'médica inicia a consulta', JSON.stringify(ini.d));
  let st = await call('GET', `/api/especialista/v4/consulta/${ag1.id}/upgrade/status`, { token: tPac });
  check(st.d.upgrade_disponivel === true && st.d.oferta_automatica === false, 'logo no início: opção existe, oferta automática ainda não', JSON.stringify(st.d));
  await q("UPDATE agendamentos_especialistas SET v4_iniciado_em=NOW()-INTERVAL '9 minutes' WHERE id=$1", [ag1.id]);
  st = await call('GET', `/api/especialista/v4/consulta/${ag1.id}/upgrade/status`, { token: tPac });
  check(st.d.oferta_automatica === true && st.d.diferenca_centavos === 8000, 'depois de 8 min a oferta aparece, diferença R$ 80,00', JSON.stringify(st.d));
  const vid0 = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/video/convite`, { token: tMed });
  check(vid0.status === 409 && vid0.d.code === 'modalidade_chat', 'consulta de chat não abre vídeo antes do pagamento');
  const sol = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/solicitar`, { token: tPac });
  check(sol.d.status === 'solicitado', 'paciente pede vídeo');
  const sol2 = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/solicitar`, { token: tPac });
  check(sol2.d.status === 'solicitado', 'pedir de novo não cria outro pedido');
  const pixAntes = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/pix`, { token: tPac });
  check(pixAntes.status === 409, 'sem aceite do médico não há cobrança');
  const med1 = await call('GET', `/api/especialista/v4/consulta/${ag1.id}/upgrade/medico`, { token: tMed });
  check(med1.d.repasse_atual_centavos === 8393 && med1.d.repasse_video_centavos === 13993, 'cartão do médico: R$ 83,93 → R$ 139,93', JSON.stringify(med1.d));
  const ace = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/responder`, { token: tMed, body: { aceitar: true } });
  check(ace.d.status === 'aceito', 'médica aceita');
  const px = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/pix`, { token: tPac });
  check(px.status === 200 && px.d.diferenca_centavos === 8000, 'Pix da diferença gerado', JSON.stringify(px.d));
  const px2 = await call('POST', `/api/especialista/v4/consulta/${ag1.id}/upgrade/pix`, { token: tPac });
  check(px2.status === 409, 'segundo Pix da diferença é recusado (sem cobrança dupla)');
  pagar(px.d.order_id);
  st = await call('GET', `/api/especialista/v4/consulta/${ag1.id}/upgrade/status`, { token: tPac });
  check(st.d.modalidade === 'video', 'pagamento da diferença confirmado: consulta vira vídeo', JSON.stringify(st.d));
  const [ag1c] = await q('SELECT modalidade,v4_upgrade_status,v4_upgrade_pago_centavos,v4_total_pago_centavos,v4_repasse_centavos FROM agendamentos_especialistas WHERE id=$1', [ag1.id]);
  check(ag1c.v4_total_pago_centavos === 19990 && ag1c.v4_repasse_centavos === 13993, 'total R$ 199,90 e repasse R$ 139,93 gravados', JSON.stringify(ag1c));
  st = await call('GET', `/api/especialista/v4/consulta/${ag1.id}/upgrade/status`, { token: tPac });
  const [ag1d] = await q('SELECT v4_total_pago_centavos FROM agendamentos_especialistas WHERE id=$1', [ag1.id]);
  check(ag1d.v4_total_pago_centavos === 19990, 'confirmação repetida não soma de novo');
  const fim = await call('PUT', `/api/especialista/consulta/${ag1.id}/encerrar`, { token: tMed, body: {} });
  check(fim.status === 200, 'médica encerra a consulta', JSON.stringify(fim.d));
  const gan = await call('GET', '/api/especialista/v4/ganhos', { token: tMed });
  check(gan.d.ganhos?.some(g => g.id === ag1.id && g.repasse_centavos === 13993), 'repasse de R$ 139,93 aparece em Ganhos', JSON.stringify(gan.d));

  console.log('\n6. Sugestão do médico e diferença por cartão (webhook do Stripe simulado)');
  const pS = await pedir('Paciente Teste Cartao', 'pacienteS@homolog.local');
  const livres3 = (await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed })).d.slots;
  await call('POST', `/api/especialista/v4/solicitacoes/${pS.id}/aceitar`, { token: tMed, body: { horario: livres3[0] } });
  const tkS = await tokenOferta(pS.id);
  const ckS = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: tkS, metodo: 'pix', email: 'pacientes@homolog.local', cpf: '52998224725' } });
  pagar([...pedidos.values()].find(o => o.qr_codes[0].text === ckS.d.codigo).id);
  await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: tkS } });
  const [agS] = await q('SELECT id,paciente_id FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1', [pS.id]);
  const tPacS = jwt.sign({ id: agS.paciente_id, tipo: 'paciente' }, SEC, { expiresIn: '1h' });
  await q("UPDATE agendamentos_especialistas SET horario_agendado=NOW()-INTERVAL '2 minutes' WHERE id=$1", [agS.id]);
  await call('PUT', `/api/especialista/consulta/${agS.id}/iniciar`, { token: tMed, body: {} });
  await q("UPDATE especialistas SET v4_config=v4_config||'{\"aceitaUpgrade\":false}'::jsonb WHERE id=$1", [med.id]);
  st = await call('GET', `/api/especialista/v4/consulta/${agS.id}/upgrade/status`, { token: tPacS });
  check(st.d.upgrade_disponivel === false, 'interruptor desligado: paciente não vê a opção');
  const pedeS = await call('POST', `/api/especialista/v4/consulta/${agS.id}/upgrade/solicitar`, { token: tPacS });
  check(pedeS.status === 403, 'interruptor desligado: pedido da paciente é recusado');
  const sug = await call('POST', `/api/especialista/v4/consulta/${agS.id}/upgrade/sugerir`, { token: tMed });
  check(sug.d.status === 'sugerido', 'médica sugere vídeo mesmo com o interruptor desligado e logo no início', JSON.stringify(sug.d));
  const sug2 = await call('POST', `/api/especialista/v4/consulta/${agS.id}/upgrade/sugerir`, { token: tMed });
  check(sug2.status === 409, 'só uma sugestão por consulta');
  const aceS = await call('POST', `/api/especialista/v4/consulta/${agS.id}/upgrade/sugestao`, { token: tPacS, body: { aceitar: true } });
  check(aceS.d.status === 'aceito', 'paciente aceita a sugestão');
  const sessId = 'cs_test_homolog_' + randomUUID().replace(/-/g, '').slice(0, 16);
  await q("UPDATE agendamentos_especialistas SET v4_upgrade_order_id=$2 WHERE id=$1", [agS.id, 'STRIPE-' + sessId]);
  const stripe = new Stripe('sk_test_homolog_falso');
  const enviarWebhook = async valor => {
    const evento = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'checkout.session.completed', data: { object: { id: sessId, object: 'checkout.session', payment_status: 'paid', currency: 'brl', amount_total: valor, metadata: { origem: 'especialista_upgrade', agendamento_id: String(agS.id) } } } });
    const sig = stripe.webhooks.generateTestHeaderString({ payload: evento, secret: process.env.STRIPE_WEBHOOK_SECRET });
    const r = await fetch(API + '/api/stripe/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': sig }, body: evento });
    return r.status;
  };
  const falsa = await fetch(API + '/api/stripe/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=falso' }, body: '{}' });
  check(falsa.status === 400, 'webhook sem assinatura válida é rejeitado');
  await enviarWebhook(5000);
  let [agS1] = await q('SELECT modalidade FROM agendamentos_especialistas WHERE id=$1', [agS.id]);
  check(agS1.modalidade === 'chat', 'valor errado no cartão não libera vídeo');
  const w1 = await enviarWebhook(8000), w2 = await enviarWebhook(8000);
  [agS1] = await q('SELECT modalidade,v4_total_pago_centavos,v4_repasse_centavos FROM agendamentos_especialistas WHERE id=$1', [agS.id]);
  check(w1 === 200 && w2 === 200 && agS1.modalidade === 'video' && agS1.v4_total_pago_centavos === 19990 && agS1.v4_repasse_centavos === 13993, 'cartão confirmado uma vez só, mesmo com aviso duplicado do Stripe', JSON.stringify(agS1));

  console.log('\n7. Acesso indevido');
  const outra = jwt.sign({ id: 999999, tipo: 'paciente' }, SEC, { expiresIn: '1h' });
  const ind = await call('GET', `/api/especialista/v4/consulta/${agS.id}/upgrade/status`, { token: outra });
  check(ind.status === 404, 'outra paciente não vê a consulta');
  const indm = await call('GET', `/api/especialista/v4/consulta/${agS.id}/upgrade/medico`, { token: tMed2 });
  check(indm.status === 404, 'outro médico não vê a consulta');

  console.log(`\nResultado: ${ok} aprovados, ${falhas} reprovados`);
  pagbank.close(); await pool.end(); process.exit(falhas ? 1 : 0);
}
main().catch(e => { console.error('Falha na homologação:', e); process.exit(1); });
