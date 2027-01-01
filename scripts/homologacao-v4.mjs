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
const emails = [];
const resend = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { emails.push(JSON.parse(b)); } catch {} res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'em_' + emails.length })); }); });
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
  await new Promise(r => resend.listen(18091, '127.0.0.1', r));
  await q("DELETE FROM v4_aceites WHERE especialista_id IN (SELECT id FROM especialistas WHERE email LIKE '%@homolog.local')").catch(() => {});
  await q("DELETE FROM v4_contratos WHERE versao LIKE 'homolog%'").catch(() => {});
  console.log('\nPreparando médico e paciente fictícios');
  await q("DELETE FROM agendamentos_especialistas WHERE especialista_id IN (SELECT id FROM especialistas WHERE email LIKE '%@homolog.local')");
  await q("DELETE FROM especialistas WHERE email LIKE '%@homolog.local'");
  await q("DELETE FROM solicitacoes_especialistas WHERE contato LIKE '%@homolog.local'");
  await q("DELETE FROM pacientes WHERE email LIKE '%@homolog.local'");
  await q("DELETE FROM v4_precos_especialidade").catch(() => {});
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

  // Médicos de teste aceitam as condições comerciais pelo mesmo caminho do painel.
  const aceitarCondicoes = async (t, nome) => { const o = await call('GET', '/api/especialista/v4/onboarding', { token: t }); for (const p of o.d.aceites_pendentes || []) await call('POST', '/api/especialista/v4/aceites', { token: t, body: { tipo: p.tipo, hash: p.hash, nome, concordo: true } }); };
  await aceitarCondicoes(tMed, 'Médica Teste Homologação'); await aceitarCondicoes(tMed2, 'Médico Teste Dois');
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


  console.log('\n8. Preços por especialidade (administrativo)');
  const precos0 = await call('GET', '/api/admin/especialistas/v4/precos', { admin: true });
  const psi0 = precos0.d.precos?.find(p => p.especialidade === 'psiquiatria')?.config;
  check(psi0?.chatCentavos === 11990 && psi0?.videoCentavos === 19990 && psi0?.chatImediatoCentavos === 12990 && psi0?.videoImediatoCentavos === 21990 && psi0?.repassePercentual === 70, 'tabela padrão: 119,90 / 199,90 agendado, 129,90 / 219,90 imediato, repasse 70%', JSON.stringify(psi0));
  const invalido = await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatImediatoCentavos: 30000 } });
  check(invalido.status === 400, 'vídeo mais barato que chat é recusado');
  const semAdmin = await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { body: { chatCentavos: 1 } });
  check(semAdmin.status === 401 || semAdmin.status === 403, 'sem senha de admin não altera preço', String(semAdmin.status));
  const novo = await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatImediatoCentavos: 13990 } });
  check(novo.d.config?.chatImediatoCentavos === 13990 && novo.d.config?.chatCentavos === 11990, 'admin muda só o chat imediato');
  const [agAntigo] = await q('SELECT valor_cobrado FROM agendamentos_especialistas WHERE id=$1', [ag1.id]);
  check(Number(agAntigo.valor_cobrado) === 119.9, 'consulta já paga mantém o valor original');

  console.log('\n9. Atendimento imediato');
  const novoMed = async (n) => { const [r] = await q(`INSERT INTO especialistas (nome,nome_exibicao,email,crm,uf,rqe,especialidade,valor_consulta,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,v4_convite_criado_em,senha_hash,precisa_trocar_senha)
    VALUES ($1,$1,$2,$3,'MA',$3,'psiquiatria',119.90,true,true,'[]'::jsonb,'{}'::jsonb,NOW(),NOW(),'homolog',false) RETURNING id`, ['Médico Imediato ' + n, 'imediato' + n + '@homolog.local', String(90000 + n)]); return { id: r.id, t: jwt.sign({ id: r.id, tipo: 'especialista' }, SEC, { expiresIn: '1h' }) }; };
  const m3 = await novoMed(3), m4 = await novoMed(4), m5 = await novoMed(5);
  for (const [mm, n] of [[m3, 3], [m4, 4], [m5, 5]]) await aceitarCondicoes(mm.t, 'Médico Imediato ' + n);
  let disp = await call('GET', '/api/especialistas/v4/imediato/disponibilidade?especialidade=psiquiatria');
  check(disp.d.disponivel?.chat === false, 'sem médico no imediato, paciente vê indisponível', JSON.stringify(disp.d));
  const semMed = await call('POST', '/api/especialistas/v4/imediato/pedidos', { body: { request_id: randomUUID(), especialidade: 'psiquiatria', modalidade: 'chat', nome: 'Paciente Sem Medico', contato: 'semmedico@homolog.local', consentimento: true } });
  check(semMed.status === 409 && semMed.d.code === 'sem_medico', 'pedido imediato sem médico online é recusado com orientação');
  let i3 = await call('POST', '/api/especialista/v4/imediato', { token: m3.t, body: { acao: 'ativar' } });
  check(i3.d.ativo && Math.abs(i3.d.restante_s - 1800) <= 2, 'ligar: 30 minutos automáticos, contador no servidor', JSON.stringify({ a: i3.d.ativo, r: i3.d.restante_s }));
  i3 = await call('POST', '/api/especialista/v4/imediato', { token: m3.t, body: { acao: 'estender', minutos: 15 } });
  check(Math.abs(i3.d.restante_s - 2700) <= 2, '+15 soma ao tempo restante');
  const ext20 = await call('POST', '/api/especialista/v4/imediato', { token: m3.t, body: { acao: 'estender', minutos: 20 } });
  check(ext20.status === 400, 'extensão fora de 15/30/60 é recusada');
  const agendaAntes = (await call('GET', '/api/especialista/v4/agenda/completa', { token: m3.t })).d.horarios?.length;
  await call('POST', '/api/especialista/v4/imediato', { token: m4.t, body: { acao: 'ativar' } });
  check((await call('GET', '/api/especialista/v4/agenda/completa', { token: m3.t })).d.horarios?.length === agendaAntes, 'ligar o imediato não mexe na agenda');
  disp = await call('GET', '/api/especialistas/v4/imediato/disponibilidade?especialidade=psiquiatria');
  check(disp.d.disponivel?.chat === true && disp.d.precos?.chat === 13990, 'paciente vê disponível e o preço imediato da especialidade', JSON.stringify(disp.d));
  const pedI = await call('POST', '/api/especialistas/v4/imediato/pedidos', { body: { request_id: randomUUID(), especialidade: 'psiquiatria', modalidade: 'chat', nome: 'Paciente Imediato', contato: 'imediato1@homolog.local', consentimento: true } });
  check(pedI.status === 200 && pedI.d.token, 'paciente pede atendimento imediato', JSON.stringify(pedI.d));
  let stI = await call('POST', '/api/especialistas/v4/imediato/pedidos/status', { body: { token: pedI.d.token } });
  check(stI.d.estado === 'aguardando', 'paciente aguarda um especialista');
  const vis3 = await call('GET', '/api/especialista/v4/imediato', { token: m3.t }), vis4 = await call('GET', '/api/especialista/v4/imediato', { token: m4.t });
  check(vis3.d.pedidos?.some(p => p.id === pedI.d.id) && vis4.d.pedidos?.some(p => p.id === pedI.d.id), 'pedido aparece para os dois médicos online');
  check((await call('GET', '/api/especialista/v4/solicitacoes', { token: tMed })).d.solicitacoes.every(s => s.id !== pedI.d.id), 'pedido imediato não entra na fila de agendamento');
  const [a3, a4] = await Promise.all([
    call('POST', `/api/especialista/v4/imediato/pedidos/${pedI.d.id}/aceitar`, { token: m3.t }),
    call('POST', `/api/especialista/v4/imediato/pedidos/${pedI.d.id}/aceitar`, { token: m4.t })]);
  check([a3.status, a4.status].sort().join() === '200,409', 'dois médicos aceitam ao mesmo tempo: só um fica', `${a3.status},${a4.status}`);
  const ganhou = a3.status === 200 ? m3 : m4, perdeu = a3.status === 200 ? m4 : m3;
  check((a3.status === 200 ? a3 : a4).d.valor_centavos === 13990, 'valor da oferta = chat imediato da especialidade');
  stI = await call('POST', '/api/especialistas/v4/imediato/pedidos/status', { body: { token: pedI.d.token } });
  check(stI.d.estado === 'aceito' && stI.d.oferta_token, 'paciente é avisado na tela de espera', JSON.stringify(stI.d));
  const est = await call('GET', '/api/especialista/v4/imediato', { token: ganhou.t });
  check(est.d.ocupado === 'aguardando_pagamento' && est.d.pedidos.length === 0, 'médico que aceitou fica reservado e não recebe outros pedidos', JSON.stringify(est.d));
  const pedI2 = await call('POST', '/api/especialistas/v4/imediato/pedidos', { body: { request_id: randomUUID(), especialidade: 'psiquiatria', modalidade: 'chat', nome: 'Paciente Imediato Dois', contato: 'imediato2@homolog.local', consentimento: true } });
  const dup2 = await call('POST', `/api/especialista/v4/imediato/pedidos/${pedI2.d.id}/aceitar`, { token: ganhou.t });
  check(dup2.status === 409 && dup2.d.code === 'ocupado', 'médico reservado não aceita um segundo pedido ao mesmo tempo');
  const oc = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: stI.d.oferta_token } });
  check(oc.d.tipo === 'imediato' && oc.d.valor_centavos === 13990, 'página de pagamento mostra imediato e o valor certo', JSON.stringify(oc.d));
  const ckI = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: stI.d.oferta_token, metodo: 'pix', email: 'imediato1@homolog.local', cpf: '52998224725' } });
  check(ckI.status === 200 && Math.abs(+new Date(ckI.d.expira_em) - Date.now() - 10 * MIN) < 5000, 'Pix do imediato com 10 minutos para pagar', JSON.stringify(ckI.d));
  pagar([...pedidos.values()].find(o => o.qr_codes[0].text === ckI.d.codigo).id);
  const cI = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: stI.d.oferta_token } });
  check(cI.d.estado === 'confirmada', 'pagamento confirma o imediato');
  const [agI] = await q("SELECT id,paciente_id,v4_tipo,valor_cobrado FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada')", [pedI.d.id]);
  const tPacI = jwt.sign({ id: agI.paciente_id, tipo: 'paciente' }, SEC, { expiresIn: '1h' });
  check((await call('PUT', `/api/especialista/consulta/${agI.id}/iniciar`, { token: ganhou.t, body: {} })).status === 200, 'médico inicia o imediato');
  await call('POST', '/api/especialista/v4/imediato', { token: ganhou.t, body: { acao: 'desativar' } });
  const [agI2] = await q('SELECT status FROM agendamentos_especialistas WHERE id=$1', [agI.id]);
  check(agI2.status === 'em_andamento', 'desligar o imediato não interrompe a consulta em andamento');
  await q("UPDATE agendamentos_especialistas SET v4_iniciado_em=NOW()-INTERVAL '9 minutes' WHERE id=$1", [agI.id]);
  const stU = await call('GET', `/api/especialista/v4/consulta/${agI.id}/upgrade/status`, { token: tPacI });
  check(stU.d.diferenca_centavos === 21990 - 13990, 'upgrade do imediato = vídeo imediato − chat imediato', JSON.stringify(stU.d));
  await call('POST', `/api/especialista/v4/consulta/${agI.id}/upgrade/solicitar`, { token: tPacI });
  await call('POST', `/api/especialista/v4/consulta/${agI.id}/upgrade/responder`, { token: ganhou.t, body: { aceitar: true } });
  const pxI = await call('POST', `/api/especialista/v4/consulta/${agI.id}/upgrade/pix`, { token: tPacI });
  pagar(pxI.d.order_id);
  await call('GET', `/api/especialista/v4/consulta/${agI.id}/upgrade/status`, { token: tPacI });
  const [agI3] = await q('SELECT modalidade,v4_total_pago_centavos,v4_repasse_centavos FROM agendamentos_especialistas WHERE id=$1', [agI.id]);
  check(agI3.modalidade === 'video' && agI3.v4_total_pago_centavos === 21990 && agI3.v4_repasse_centavos === 15393, 'imediato vira vídeo: total R$ 219,90, repasse R$ 153,93', JSON.stringify(agI3));
  const vPerdeu = await call('GET', '/api/especialista/v4/imediato', { token: perdeu.t });
  check(vPerdeu.d.pedidos.some(p => p.id === pedI2.d.id), 'segundo pedido segue para o médico livre');
  const acP = await call('POST', `/api/especialista/v4/imediato/pedidos/${pedI2.d.id}/aceitar`, { token: perdeu.t });
  check(acP.status === 200, 'médico livre aceita o segundo pedido');
  await q("UPDATE agendamentos_especialistas SET v4_oferta_expira_em=NOW()-INTERVAL '1 minute' WHERE v4_solicitacao_id=$1", [pedI2.d.id]);
  const st2 = await call('POST', '/api/especialistas/v4/imediato/pedidos/status', { body: { token: pedI2.d.token } });
  check(st2.d.estado === 'aguardando', 'oferta não paga no prazo: pedido volta a aguardar', JSON.stringify(st2.d));
  const ofTk2 = jwt.sign({ tipo: 'v4-oferta', id: (await q('SELECT id,v4_oferta_nonce FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1', [pedI2.d.id]))[0].id, nonce: (await q('SELECT v4_oferta_nonce FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1', [pedI2.d.id]))[0].v4_oferta_nonce }, SEC);
  const ckVenc = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: ofTk2, metodo: 'pix', email: 'imediato2@homolog.local', cpf: '52998224725' } });
  check(ckVenc.status === 409, 'oferta imediata vencida não aceita pagamento');
  check((await call('GET', '/api/especialista/v4/imediato', { token: perdeu.t })).d.pedidos.some(p => p.id === pedI2.d.id), 'pedido volta para os médicos online');
  await q("UPDATE solicitacoes_especialistas SET imediato_expira_em=NOW()-INTERVAL '1 minute' WHERE id=$1", [pedI2.d.id]);
  const st3 = await call('POST', '/api/especialistas/v4/imediato/pedidos/status', { body: { token: pedI2.d.token } });
  check(st3.d.estado === 'agendamento', 'ninguém aceitou em 15 min: pedido segue para agendamento', JSON.stringify(st3.d));
  await q("UPDATE especialistas SET v4_imediato_ate=NOW()-INTERVAL '1 second' WHERE id=$1", [perdeu.id]);
  const exp = await call('GET', '/api/especialista/v4/imediato', { token: perdeu.t });
  check(exp.d.ativo === false, 'janela vencida desliga sozinha, mesmo com o painel fechado');
  // conflito com consulta agendada
  await q(`INSERT INTO agendamentos_especialistas (especialista_id,especialista_nome,especialidade,paciente_nome,paciente_email,horario_agendado,valor_cobrado,modalidade,pagamento_status,status)
    VALUES ($1,'x','psiquiatria','Paciente Agendado','agendado@homolog.local',NOW()+INTERVAL '65 minutes',119.90,'chat','confirmado','confirmado')`, [m5.id]);
  const conf = await call('POST', '/api/especialista/v4/imediato', { token: m5.t, body: { acao: 'ativar' } });
  check(conf.status === 409 && conf.d.code === 'conflito_agenda', 'consulta agendada em breve impede abrir o imediato', JSON.stringify(conf.d));
  const lim = await call('POST', '/api/especialista/v4/imediato', { token: m5.t, body: { acao: 'definir', minutos: 5 } });
  check(lim.status === 409, 'janela curta demais também é recusada');
  await q("UPDATE agendamentos_especialistas SET horario_agendado=NOW()+INTERVAL '100 minutes' WHERE especialista_id=$1", [m5.id]);
  const lim2 = await call('POST', '/api/especialista/v4/imediato', { token: m5.t, body: { acao: 'definir', minutos: 120 } });
  check(lim2.status === 200 && lim2.d.limitado && lim2.d.restante_s <= 40 * 60 + 2, 'janela é cortada antes da próxima consulta', JSON.stringify({ l: lim2.d.limitado, r: lim2.d.restante_s }));

  console.log('\n10. Assistente da agenda (prévia e confirmação)');
  const dStr = t => new Date(t - 3 * 3600000).toISOString().slice(0, 10);
  const amanha = dStr(Date.now() + 86400000), fimRec = dStr(Date.now() + 21 * 86400000);
  const plano = { operacoes: [
    { tipo: 'abrir', recorrencia: { dias: [1, 3, 5], de: amanha, ate: fimRec }, inicio: '14:00', fim: '16:00', modalidade: 'chat' },
    { tipo: 'abrir', datas: [amanha], inicio: '19:00', fim: '20:00', modalidade: 'video' },
    { tipo: 'imediato', acao: 'definir', minutos: 45 }] };
  const pv = await call('POST', '/api/especialista/v4/agenda/plano/previa', { token: m4.t, body: { plano } });
  check(pv.status === 200 && pv.d.token && pv.d.contextos.join() === 'agendamentos,imediato', 'prévia com contextos Agendamentos e Imediato', JSON.stringify(pv.d).slice(0, 300));
  check(pv.d.contagem?.adicionar > 0 && pv.d.adicionar.some(x => x.modalidade === 'video'), 'prévia lista horários por modalidade');
  const antesAplicar = (await call('GET', '/api/especialista/v4/agenda/completa', { token: m4.t })).d.horarios.length;
  check(antesAplicar === 0, 'prévia não grava nada');
  const ap = await call('POST', '/api/especialista/v4/agenda/plano/aplicar', { token: m4.t, body: { token: pv.d.token } });
  check(ap.status === 200 && ap.d.agenda?.horarios === pv.d.contagem.adicionar && ap.d.imediato?.ativo, 'confirmar aplica agenda e imediato juntos', JSON.stringify(ap.d).slice(0, 300));
  const outro = await call('POST', '/api/especialista/v4/agenda/plano/aplicar', { token: m3.t, body: { token: pv.d.token } });
  check(outro.status === 403, 'prévia de um médico não serve para outro');
  const comp = await call('GET', '/api/especialista/v4/agenda/completa', { token: m4.t });
  check(comp.d.horarios.some(h => h.modalidade === 'video') && comp.d.horarios.some(h => h.modalidade === 'chat'), 'modalidade gravada por horário');
  const solM4 = await call('GET', '/api/especialista/v4/solicitacoes', { token: m4.t });
  const isoVideo = comp.d.horarios.filter(h => h.modalidade === 'video').map(h => +new Date(h.iso));
  check(solM4.d.slots.every(s => !isoVideo.includes(+new Date(s))), 'pedido de chat não recebe horário só de vídeo');
  const amb = await call('POST', '/api/especialista/v4/agenda/plano/previa', { token: m4.t, body: { plano: { pergunta: 'Até que horas na terça?' } } });
  check(amb.d.pergunta === 'Até que horas na terça?', 'ambiguidade vira pergunta, sem alterar nada');
  const voz = await call('POST', '/api/especialista/v4/agenda/plano/previa', { token: m4.t, body: { texto: 'ficar no imediato por 1 hora' } });
  check(voz.status === 200 && voz.d.imediato?.minutos === 60, 'comando de voz do imediato funciona sem a IA', JSON.stringify(voz.d).slice(0, 200));
  // fechar um dia com consulta marcada preserva a consulta
  const diaRes = dStr(Date.now() + 86400000);
  const isoRes = comp.d.horarios.find(h => h.iso.startsWith(diaRes) && h.modalidade === 'video').iso;
  await q(`INSERT INTO agendamentos_especialistas (especialista_id,especialista_nome,especialidade,paciente_nome,paciente_email,horario_agendado,valor_cobrado,modalidade,pagamento_status,status)
    VALUES ($1,'x','psiquiatria','Paciente Marcado','marcado@homolog.local',$2,199.90,'video','confirmado','confirmado')`, [m4.id, new Date(isoRes).toISOString()]);
  const fe = await call('POST', '/api/especialista/v4/agenda/plano/previa', { token: m4.t, body: { plano: { operacoes: [{ tipo: 'fechar', datas: [diaRes] }] } } });
  check(fe.d.contagem?.preservados === 1, 'prévia avisa que a consulta marcada continua', JSON.stringify(fe.d.contagem));
  await call('POST', '/api/especialista/v4/agenda/plano/aplicar', { token: m4.t, body: { token: fe.d.token } });
  const [marc] = await q("SELECT status FROM agendamentos_especialistas WHERE paciente_email='marcado@homolog.local'");
  check(marc.status === 'confirmado', 'consulta confirmada não é cancelada ao fechar o dia');
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatImediatoCentavos: 12990 } });

  console.log('\n11. Credenciamento, convite, aceites e onboarding');
  const para = a => emails.filter(e => JSON.stringify(e.to).includes(a));
  const base11 = { nome: 'Augusto Teste Homologação', tratamento: 'dr', email: 'augusto@homolog.local', especialidade: 'psiquiatria', crm: '95409', uf: 'MA', rqe: '92351', bio: 'Psiquiatra com foco em ansiedade e depressão.', modalidades: ['chat'], contrato_modo: 'externo', contrato_assinado_em: '2026-12-01' };
  const rasc = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: base11 });
  check(rasc.status === 200 && rasc.d.especialista.status === 'rascunho' && para('augusto@homolog.local').length === 0, 'rascunho salvo sem enviar nada', JSON.stringify(rasc.d).slice(0, 200));
  const idA = rasc.d.especialista.id;
  check(rasc.d.especialista.nome_exibicao === 'Dr. Augusto Teste', 'nome de exibição sugerido com o tratamento');
  const dupE = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, crm: '95410' } });
  const dupC = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, email: 'outro@homolog.local' } });
  check(dupE.status === 409 && dupC.status === 409, 'mesmo e-mail ou mesmo CRM não cria outro cadastro');
  await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, id: idA, contrato_assinado_em: undefined } });
  const [cfgSem] = await q('SELECT v4_config FROM especialistas WHERE id=$1', [idA]);
  check(!cfgSem.v4_config.contratoAssinadoEm && !cfgSem.v4_config.contratoConfirmadoEm, 'sem data informada, nenhuma data de contrato é gravada');
  const semData = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, id: idA, contrato_assinado_em: undefined, confirmado_cfm: true, concluir: true } });
  check(semData.status === 400 && /data de assinatura/.test(semData.d.error), 'sem a data real do contrato, não conclui (nada presumido)', JSON.stringify(semData.d));
  await q("UPDATE especialistas SET v4_rqe_verificado_em=NULL WHERE id=$1", [idA]);
  const inc = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, id: idA, concluir: true } });
  check(inc.status === 400 && /CFM/.test(inc.d.error), 'não conclui sem a conferência no CFM', JSON.stringify(inc.d));
  const conc = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, id: idA, confirmado_cfm: true, concluir: true } });
  check(conc.d.convite?.enviado === true && conc.d.especialista.status === 'convidado' && para('augusto@homolog.local').length === 1, 'concluir dispara o convite automaticamente', JSON.stringify(conc.d.convite));
  const html = para('augusto@homolog.local')[0]?.html || '';
  check(/Dr\. Augusto Teste/.test(html) && /o senhor/.test(html) && /confirme as condições comerciais/.test(html) && /3 dias/.test(html), 'e-mail personalizado (tratamento, condições, validade)');
  const tokenSenha = (html.match(/redefinir-senha#token=([A-Za-z0-9_-]+)/) || [])[1];
  check(!!tokenSenha, 'link individual de criação de senha no e-mail');
  const r2x = await call('POST', `/api/admin/especialistas/${idA}/v4/convite`, { admin: true, body: { reenviar: true } });
  check(r2x.status === 429 && para('augusto@homolog.local').length === 1, 'reenvio imediato é barrado (sem duplicidade)');
  await q("UPDATE especialistas SET v4_convite_enviado_em=NOW()-INTERVAL '3 minutes',senha_reset_solicitado_em=NOW()-INTERVAL '3 minutes' WHERE id=$1", [idA]);
  const r3x = await call('POST', `/api/admin/especialistas/${idA}/v4/convite`, { admin: true, body: {} });
  check(r3x.status === 409 && r3x.d.code === 'convite_valido', 'convite ainda válido: pede confirmação de reenvio');
  const r4x = await call('POST', `/api/admin/especialistas/${idA}/v4/convite`, { admin: true, body: { reenviar: true } });
  check(r4x.status === 200 && para('augusto@homolog.local').length === 2 && r4x.d.especialista.convite.envios === 2, 'reenvio manual funciona e conta os envios');
  const tokenNovo = (para('augusto@homolog.local')[1]?.html.match(/redefinir-senha#token=([A-Za-z0-9_-]+)/) || [])[1];
  const velho = await call('POST', '/api/especialista/redefinir-senha', { body: { token: tokenSenha, novaSenha: 'SenhaForte#2027', confirmarSenha: 'SenhaForte#2027' } });
  check(velho.status >= 400, 'link antigo deixa de valer após o reenvio');
  const def = await call('POST', '/api/especialista/redefinir-senha', { body: { token: tokenNovo, novaSenha: 'SenhaForte#2027', confirmarSenha: 'SenhaForte#2027' } });
  check(def.status === 200, 'médico cria a senha pelo link', JSON.stringify(def.d));
  const jaTem = await call('POST', `/api/admin/especialistas/${idA}/v4/convite`, { admin: true, body: { reenviar: true } });
  check(jaTem.status === 409 && jaTem.d.code === 'ja_tem_acesso' && para('augusto@homolog.local').length === 2, 'quem já tem acesso não recebe outro convite');
  const tA = jwt.sign({ id: idA, tipo: 'especialista' }, SEC, { expiresIn: '1h' });
  let ob = await call('GET', '/api/especialista/v4/onboarding', { token: tA });
  check(ob.d.mostrar && !ob.d.concluido && ob.d.aceites_pendentes.map(p => p.tipo).join() === 'comercial', 'primeiro acesso: onboarding e aceite comercial (contrato já assinado)', JSON.stringify(ob.d.aceites_pendentes?.map(p => p.tipo)));
  check(ob.d.valores.length === 2 && ob.d.valores[0].honorarios === 8393 && ob.d.valores[1].honorarios === 9093 && ob.d.disponivel.video === false, 'valores e honorários só das modalidades dele (chat)', JSON.stringify(ob.d.valores));
  check(/R\$ 119,90/.test(ob.d.aceites_pendentes[0].conteudo) && /honorários de R\$ 83,93/.test(ob.d.aceites_pendentes[0].conteudo), 'condições trazem valores por modalidade');
  check(/taxas de processamento dos pagamentos são de responsabilidade da contratante/.test(ob.d.aceites_pendentes[0].conteudo), 'condições: taxas de processamento por conta da contratante');
  const pedA = await pedir('Paciente Augusto', 'pacaug@homolog.local');
  await call('PATCH', '/api/especialista/v4/agenda', { token: tA, body: { acao: 'adicionar', horarios: [new Date(Math.ceil((Date.now() + 3 * 3600e3) / 1800e3) * 1800e3).toISOString()] } });
  const solA = await call('GET', '/api/especialista/v4/solicitacoes', { token: tA });
  const bloq = await call('POST', `/api/especialista/v4/solicitacoes/${pedA.id}/aceitar`, { token: tA, body: { horario: solA.d.slots?.[0] } });
  check(bloq.status === 409 && bloq.d.code === 'aceite_pendente', 'sem aceite, não oferece horário');
  check((await call('POST', '/api/especialista/v4/imediato', { token: tA, body: { acao: 'ativar' } })).d.code === 'aceite_pendente', 'sem aceite, não liga o imediato');
  const p0 = ob.d.aceites_pendentes[0];
  check((await call('POST', '/api/especialista/v4/aceites', { token: tA, body: { tipo: 'comercial', hash: 'x'.repeat(64), nome: 'Augusto Teste Homologação', concordo: true } })).d.code === 'versao_mudou', 'aceite de versão diferente é recusado');
  check((await call('POST', '/api/especialista/v4/aceites', { token: tA, body: { tipo: 'comercial', hash: p0.hash, nome: 'Fulano', concordo: true } })).d.code === 'nome', 'exige o nome completo digitado');
  const ac = await call('POST', '/api/especialista/v4/aceites', { token: tA, body: { tipo: 'comercial', hash: p0.hash, nome: 'Augusto Teste Homologação', concordo: true } });
  check(ac.status === 200, 'aceite registrado');
  const ev = await call('GET', `/api/admin/especialistas/${idA}/v4/aceites`, { admin: true });
  check(ev.d.aceites?.[0]?.hash === p0.hash && ev.d.aceites[0].nome_confirmado && ev.d.aceites[0].aceito_em && ev.d.aceites[0].user_agent && ev.d.aceites[0].condicoes?.chatCentavos === 11990, 'evidência: texto, hash, nome, data, navegador e valores', JSON.stringify(ev.d.aceites?.[0]).slice(0, 200));
  check((await call('PATCH', '/api/especialista/v4/perfil', { token: tA, body: { bio: 'Me chame em fulano@x.com' } })).status === 400, 'apresentação sem contatos');
  check((await call('PATCH', '/api/especialista/v4/perfil', { token: tA, body: { bio: 'Psiquiatra. Atendo adultos.' } })).status === 200, 'médico revisa a apresentação');
  check((await call('POST', '/api/especialista/v4/onboarding/concluir', { token: tA })).status === 200, 'conclui o onboarding');
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tA });
  const [ag0] = await q('SELECT disponibilidade,v4_imediato_ate FROM especialistas WHERE id=$1', [idA]);
  check(!ob.d.mostrar && ag0.v4_imediato_ate === null && ag0.disponibilidade.length === 1, 'nada abre sozinho: imediato desligado e agenda só com o que ele abriu', JSON.stringify(ag0));
  check((await call('POST', `/api/especialista/v4/solicitacoes/${pedA.id}/aceitar`, { token: tA, body: { horario: solA.d.slots?.[0] } })).status === 200, 'depois do aceite, oferece normalmente');
  const [agConf] = await q("SELECT id FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1", [pedA.id]);
  await q("UPDATE agendamentos_especialistas SET pagamento_status='confirmado',status='confirmado' WHERE id=$1", [agConf.id]);
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatCentavos: 12990 } });
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tA });
  check(ob.d.mostrar && ob.d.so_aceite && /R\$ 129,90/.test(ob.d.aceites_pendentes[0]?.conteudo), 'mudança de preço: novo aceite aparece no painel');
  const [agConf2] = await q('SELECT status,valor_cobrado FROM agendamentos_especialistas WHERE id=$1', [agConf.id]);
  check(agConf2.status === 'confirmado' && Number(agConf2.valor_cobrado) === 119.9, 'consulta confirmada mantém valor e status');
  // Consulta confirmada antes da mudança: o upgrade segue os valores da reserva (diferença R$ 80,00, não R$ 90,00).
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatCentavos: 11990, videoCentavos: 20990 } });
  await q("UPDATE agendamentos_especialistas SET status='em_andamento',v4_iniciado_em=NOW()-INTERVAL '9 minutes',horario_agendado=NOW()-INTERVAL '10 minutes' WHERE id=$1", [agConf.id]);
  const [pacConf] = await q('SELECT paciente_id FROM agendamentos_especialistas WHERE id=$1', [agConf.id]);
  if (!pacConf.paciente_id) { const [pp] = await q("INSERT INTO pacientes (nome,email) VALUES ('Paciente Augusto','pacaug@homolog.local') RETURNING id"); await q('UPDATE agendamentos_especialistas SET paciente_id=$2 WHERE id=$1', [agConf.id, pp.id]); pacConf.paciente_id = pp.id; }
  const stConf = await call('GET', `/api/especialista/v4/consulta/${agConf.id}/upgrade/status`, { token: jwt.sign({ id: pacConf.paciente_id, tipo: 'paciente' }, SEC, { expiresIn: '1h' }) });
  check(stConf.d.diferenca_centavos === 8000, 'aumento posterior do vídeo não muda o upgrade de consulta já confirmada', JSON.stringify(stConf.d));
  // Aceite anterior com os mesmos valores (redação antiga) continua valendo.
  await q("UPDATE v4_aceites SET hash='redacao-antiga' WHERE especialista_id=$1 AND tipo='comercial'", [idA]);
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatCentavos: 11990, videoCentavos: 19990 } });
  const obRed = await call('GET', '/api/especialista/v4/onboarding', { token: tA });
  check(!obRed.d.mostrar && obRed.d.aceites_pendentes.length === 0, 'mudança só de redação não pede novo aceite (valores iguais)', JSON.stringify(obRed.d.aceites_pendentes?.map(p => p.tipo)));
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatCentavos: 11990, videoCentavos: 20990 } });
  const meus = await call('GET', '/api/especialista/v4/aceites', { token: tA });
  check(meus.d.aceites?.length === 1 && /quinzenalmente/.test(meus.d.aceites[0].conteudo), 'médico consulta o que aceitou (com repasse quinzenal)');
  await call('PUT', '/api/admin/especialistas/v4/precos/psiquiatria', { admin: true, body: { chatCentavos: 11990, videoCentavos: 19990 } });
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tA });
  check(!ob.d.mostrar, 'voltando ao valor aceito, nada pendente');
  // contrato eletrônico (futuros credenciamentos)
  const el = await call('POST', '/api/admin/especialistas/v4/credenciamento', { admin: true, body: { ...base11, nome: 'Beatriz Teste Eletronico', tratamento: 'dra', email: 'beatriz@homolog.local', crm: '95411', rqe: '92352', contrato_modo: 'eletronico', modalidades: ['chat', 'video'], confirmado_cfm: true, concluir: true } });
  const idB = el.d.especialista.id;
  check(el.d.convite?.enviado && /aceite o contrato/.test(para('beatriz@homolog.local')[0]?.html) && /a senhora/.test(para('beatriz@homolog.local')[0]?.html), 'convite do contrato eletrônico');
  await q("UPDATE especialistas SET senha_hash='homolog' WHERE id=$1", [idB]);
  const tB = jwt.sign({ id: idB, tipo: 'especialista' }, SEC, { expiresIn: '1h' });
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tB });
  check(ob.d.aceites_pendentes.some(p => p.tipo === 'contrato' && p.indisponivel), 'sem contrato publicado, fica pendente (não deixa atender)');
  check(ob.d.valores.length === 4 && ob.d.disponivel.video === true, 'médico com vídeo vê as quatro modalidades', JSON.stringify(ob.d.disponivel));
  const texto = 'CONTRATO DE TESTE DA HOMOLOGAÇÃO. '.repeat(10).trim();
  check((await call('PUT', '/api/admin/especialistas/v4/contrato', { admin: true, body: { versao: 'homolog-1', texto } })).status === 200, 'admin publica a versão do contrato');
  check((await call('PUT', '/api/admin/especialistas/v4/contrato', { admin: true, body: { versao: 'homolog-1', texto } })).status === 409, 'versão publicada não é sobrescrita');
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tB });
  const ct = ob.d.aceites_pendentes.find(p => p.tipo === 'contrato');
  check(ct?.versao === 'homolog-1' && ct.conteudo === texto, 'médico vê o contrato integral para aceitar');
  for (const p of ob.d.aceites_pendentes) await call('POST', '/api/especialista/v4/aceites', { token: tB, body: { tipo: p.tipo, hash: p.hash, nome: 'Beatriz Teste Eletronico', concordo: true } });
  ob = await call('GET', '/api/especialista/v4/onboarding', { token: tB });
  check(ob.d.aceites_pendentes.length === 0, 'contrato e condições aceitos');
  const listaCred = await call('GET', '/api/admin/especialistas/v4/credenciamento', { admin: true });
  const la = listaCred.d.especialistas?.find(e => e.id === idA);
  check(la?.status === 'ativo' && la.convite.envios === 2, 'admin acompanha o status de cada credenciamento', JSON.stringify(la).slice(0, 200));
  await q("DELETE FROM v4_contratos WHERE versao LIKE 'homolog%'");

  console.log('\n12. Convite com escolha de horário (quem pagar primeiro)');
  const cv1 = await pedir('Paciente Convite Um', 'convite1@homolog.local'), cv2 = await pedir('Paciente Convite Dois', 'convite2@homolog.local'), cvTel = await pedir('Paciente Convite Tel', '98999990000');
  const cvAntes = emails.length;
  const cvEnvio = await call('POST', '/api/admin/especialistas/v4/convites', { admin: true, body: { especialista_id: med.id, solicitacoes: [cv1.id, cv2.id, cvTel.id], enviar: true, copia_para: 'gustavosgbf@gmail.com' } });
  const cvPorSol = id => cvEnvio.d.convites?.find(c => c.solicitacao_id === id);
  check(cvPorSol(cv1.id)?.enviado && cvPorSol(cv2.id)?.enviado, 'convites individuais enviados por e-mail', JSON.stringify(cvEnvio.d).slice(0, 300));
  const cvNovos = emails.slice(cvAntes);
  check(cvNovos.every(e => !e.cc && !e.bcc && (Array.isArray(e.to) ? e.to.length === 1 : true)), 'sem CC nem cópia oculta, um destinatário por e-mail');
  check(!cvNovos.some(e => JSON.stringify(e.to).includes('convite1') && /convite2|Convite Dois/.test(e.html)), 'e-mail não menciona outro paciente');
  check(cvPorSol(cvTel.id)?.canal === 'whatsapp' && /Escolha o seu horário/.test(cvPorSol(cvTel.id).whatsapp) && !cvPorSol(cvTel.id).enviado, 'telefone: mensagem pronta para WhatsApp, nada enviado automaticamente');
  const cvCopias = cvNovos.filter(e => JSON.stringify(e.to).includes('gustavosgbf@gmail.com') && /\[Cópia\]/.test(e.subject));
  check(cvCopias.length === 3 && cvCopias.every(c => /escolha fica desativada/.test(c.html)), 'cópia separada para conferência, com link só de visualização');
  const cvTk1 = (cvNovos.find(e => JSON.stringify(e.to).includes('convite1')).html.match(/escolher\/#([A-Za-z0-9._-]+)/) || [])[1];
  const cvTk2 = (cvNovos.find(e => JSON.stringify(e.to).includes('convite2')).html.match(/escolher\/#([A-Za-z0-9._-]+)/) || [])[1];
  const cvTkPrev = (cvCopias[0].html.match(/escolher\/#([A-Za-z0-9._-]+)/) || [])[1];
  const cvC1 = await call('POST', '/api/especialistas/v4/convite/consultar', { body: { token: cvTk1 } });
  check(cvC1.d.estado === 'escolher' && cvC1.d.medico?.nome === 'Dra. Teste' && cvC1.d.valor_centavos === 11990 && cvC1.d.horarios.some(h => h.livre) && cvC1.d.horarios.some(h => !h.livre), 'página mostra perfil, preço e horários livres e ocupados', JSON.stringify(cvC1.d).slice(0, 200));
  const cvAlvo = cvC1.d.horarios.find(h => h.livre).iso;
  check((await call('POST', '/api/especialistas/v4/convite/reservar', { body: { token: cvTkPrev, horario: cvAlvo } })).status === 403, 'link de conferência não reserva');
  const [cvR1, cvR2] = await Promise.all([call('POST', '/api/especialistas/v4/convite/reservar', { body: { token: cvTk1, horario: cvAlvo } }), call('POST', '/api/especialistas/v4/convite/reservar', { body: { token: cvTk2, horario: cvAlvo } })]);
  check([cvR1.status, cvR2.status].sort().join() === '200,409', 'duas pacientes no mesmo horário ao mesmo tempo: só uma reserva', `${cvR1.status},${cvR2.status}`);
  const cvGanhou = cvR1.status === 200 ? { r: cvR1, tk: cvTk1, email: 'convite1@homolog.local' } : { r: cvR2, tk: cvTk2, email: 'convite2@homolog.local' };
  const cvPerdeu = cvR1.status === 200 ? cvTk2 : cvTk1;
  const cvDe2 = await call('POST', '/api/especialistas/v4/convite/reservar', { body: { token: cvGanhou.tk, horario: cvAlvo } });
  check(cvDe2.d.oferta_token === cvGanhou.r.d.oferta_token, 'clicar de novo devolve a mesma reserva (sem segunda oferta)');
  const cvVPerd = await call('POST', '/api/especialistas/v4/convite/consultar', { body: { token: cvPerdeu } });
  check(cvVPerd.d.horarios.find(h => h.iso === cvAlvo)?.livre === false, 'para a outra paciente o horário aparece riscado');
  const cvOfC = await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: cvGanhou.r.d.oferta_token } });
  check(cvOfC.d.estado === 'ofertada' && cvOfC.d.valor_centavos === 11990, 'segue para o checkout V4 existente com preço congelado');
  const cvCk = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: cvGanhou.r.d.oferta_token, metodo: 'pix', email: cvGanhou.email, cpf: '52998224725' } });
  const cvCk2 = await call('POST', '/api/especialistas/v4/oferta/checkout', { body: { token: cvGanhou.r.d.oferta_token, metodo: 'pix', email: cvGanhou.email, cpf: '52998224725' } });
  check(cvCk.status === 200 && cvCk2.d.codigo === cvCk.d.codigo, 'Pix único mesmo com clique duplo');
  pagar([...pedidos.values()].find(o => o.qr_codes[0].text === cvCk.d.codigo).id);
  await call('POST', '/api/especialistas/v4/oferta/consultar', { body: { token: cvGanhou.r.d.oferta_token } });
  const cvFim = await call('POST', '/api/especialistas/v4/convite/consultar', { body: { token: cvGanhou.tk } });
  check(cvFim.d.estado === 'confirmada', 'convite mostra consulta confirmada depois do pagamento');
  const [cvAg] = await q("SELECT v4_repasse_centavos,valor_cobrado,pagamento_status FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada')", [cvR1.status === 200 ? cv1.id : cv2.id]);
  check(cvAg.pagamento_status === 'confirmado' && Number(cvAg.valor_cobrado) === 119.9, 'pagamento confirmado com o valor da tabela', JSON.stringify(cvAg));
  const cvReenv = await call('POST', '/api/admin/especialistas/v4/convites', { admin: true, body: { especialista_id: med.id, solicitacoes: [cvR1.status === 200 ? cv1.id : cv2.id], enviar: true } });
  check(cvReenv.d.convites[0].estado === 'ja_em_andamento', 'quem já pagou não recebe novo convite');
  console.log(`\nResultado: ${ok} aprovados, ${falhas} reprovados`);
  pagbank.close(); resend.close(); await pool.end(); process.exit(falhas ? 1 : 0);
}
main().catch(e => { console.error('Falha na homologação:', e); process.exit(1); });
