// Atendimento imediato de especialistas (V4).
// Regras no servidor: janela de disponibilidade do médico, distribuição dos pedidos, aceite,
// expiração e prevenção de reservas simultâneas. Agenda e imediato são independentes:
// ligar ou desligar o imediato nunca altera a disponibilidade agendada.
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { validateRequest } from './especialista-solicitacoes.js';

const MIN = 60000;
export const IMEDIATO = Object.freeze({
  PADRAO_MIN: 30,          // ao ligar
  EXTENSOES: [15, 30, 60], // botões
  MAX_MIN: 240,            // janela máxima à frente
  MIN_UTIL_MIN: 10,        // janela menor que isso não vale abrir
  AVISO_MIN: 5,            // aviso discreto antes de encerrar
  PEDIDO_ESPERA_MIN: 15,   // paciente espera um médico por até 15 min
  OFERTA_PAGAR_MIN: 5,     // depois do aceite, paciente tem 5 min para iniciar o pagamento
  PIX_MIN: 10, CARTAO_MIN: 32, // o Stripe exige sessão de pelo menos 30 min
  MAX_OFERTAS: 6,
});
const ENCERRADOS = "('encerrada','encerrado','finalizada','finalizado','realizada','realizado','concluida','concluido','cancelado','cancelada')";
const fail = (status, error, code) => Object.assign(new Error(error), { status, code });
const espRx = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

export async function migrarImediato(db) {
  await db.query("ALTER TABLE especialistas ADD COLUMN IF NOT EXISTS v4_imediato_ate TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS v4_imediato_modalidades TEXT[] NOT NULL DEFAULT '{chat}'");
  await db.query("ALTER TABLE agendamentos_especialistas ADD COLUMN IF NOT EXISTS v4_tipo TEXT");
  await db.query("ALTER TABLE IF EXISTS solicitacoes_especialistas ADD COLUMN IF NOT EXISTS imediato BOOLEAN NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS imediato_expira_em TIMESTAMPTZ");
  await db.query("CREATE INDEX IF NOT EXISTS idx_sol_esp_imediato ON solicitacoes_especialistas(especialidade,created_at) WHERE imediato AND status<>'encerrada'").catch(() => {});
}

/** Novo fim da janela, respeitando limite máximo e a próxima consulta agendada. Pura e testável. */
export function calcularJanela({ agora, ateAtual, acao, minutos, proximaConsulta, duracaoMin }) {
  const base = acao === 'estender' && ateAtual && +ateAtual > agora ? +ateAtual : agora;
  const m = acao === 'ativar' && minutos == null ? IMEDIATO.PADRAO_MIN : Number(minutos);
  if (!Number.isInteger(m) || m < 5 || m > IMEDIATO.MAX_MIN) return { ok: false, error: 'Duração inválida.' };
  let ate = Math.min(base + m * MIN, agora + IMEDIATO.MAX_MIN * MIN);
  let limitado = false;
  if (proximaConsulta) {
    // Um atendimento imediato aceito no fim da janela não pode colidir com a próxima consulta.
    const teto = +proximaConsulta - duracaoMin * MIN;
    if (teto < ate) { ate = teto; limitado = true; }
  }
  if (ate - agora < IMEDIATO.MIN_UTIL_MIN * MIN) return { ok: false, error: 'Você tem uma consulta agendada em breve. O imediato fica disponível depois dela.', code: 'conflito_agenda' };
  return { ok: true, ate: new Date(ate), limitado };
}

export function registrarImediatoV4(app, { pool, authEspecialista, secret, config, preco, enabled = () => false, publico = () => false, piloto = () => false, videoLiberado = () => false, duracaoMin = 60, ofertaReservaAtiva, sendMail = async () => false, now = Date.now, limiter }) {
  const gate = (req, res, next) => { res.set('Cache-Control', 'no-store'); return enabled() ? next() : res.status(404).json({ ok: false, error: 'Atendimento imediato indisponível.' }); };
  const gatePublico = (req, res, next) => { res.set('Cache-Control', 'no-store'); return enabled() && publico() ? next() : res.status(404).json({ ok: false, error: 'Atendimento imediato indisponível.' }); };
  const limit = limiter || rateLimit({ windowMs: 15 * MIN, max: 10, standardHeaders: true, legacyHeaders: false, message: { ok: false, error: 'Muitas tentativas. Aguarde e tente novamente.' } });
  const limitStatus = rateLimit({ windowMs: MIN, max: 40, standardHeaders: true, legacyHeaders: false });
  const wrap = fn => async (req, res) => { try { await fn(req, res); } catch (e) { if (!e.status) console.warn('[V4-IMEDIATO] operação não concluída', e.message); res.status(e.status || 503).json({ ok: false, code: e.code, error: e.status ? e.message : 'Não foi possível concluir. Tente novamente.' }); } };
  const modalidadesPermitidas = () => videoLiberado() ? ['chat', 'video'] : ['chat'];
  const iso = d => d ? new Date(d).toISOString() : null;

  async function tx(fn) {
    const db = await pool.connect();
    try { await db.query('BEGIN'); const r = await fn(db); await db.query('COMMIT'); return r; }
    catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  }
  async function medico(db, id, lock = false) {
    const { rows } = await db.query("SELECT id,nome_exibicao,especialidade,ativo,v4_config,v4_imediato_ate,v4_imediato_modalidades,(to_jsonb(especialistas)->>'v4_rqe_verificado_em') AS verificado,(senha_hash IS NOT NULL) AS credencial FROM especialistas WHERE id=$1" + (lock ? ' FOR UPDATE' : ''), [id]);
    const m = rows[0];
    if (!m?.ativo || !m.verificado || !m.credencial) throw fail(403, 'Credenciamento necessário para o atendimento imediato.');
    return m;
  }
  // Próxima consulta agendada ainda válida (paga ou reservada) a partir de agora.
  async function proximaConsulta(db, id) {
    const { rows } = await db.query(`SELECT horario_agendado FROM agendamentos_especialistas WHERE especialista_id=$1 AND horario_agendado>NOW() AND COALESCE(v4_tipo,'agendado')<>'imediato' AND status NOT IN ${ENCERRADOS} AND ${ofertaReservaAtiva} ORDER BY horario_agendado LIMIT 1`, [id]);
    return rows[0]?.horario_agendado || null;
  }
  // Ocupado = consulta em andamento, oferta imediata aguardando pagamento, ou consulta agendada perto de agora.
  async function ocupacao(db, id) {
    const { rows } = await db.query(`SELECT id,status,v4_tipo,horario_agendado,pagamento_status FROM agendamentos_especialistas
      WHERE especialista_id=$1 AND status NOT IN ${ENCERRADOS}
        AND (status='em_andamento'
          OR (v4_tipo='imediato' AND (pagamento_status='confirmado' OR (${ofertaReservaAtiva})))
          OR (COALESCE(v4_tipo,'agendado')<>'imediato' AND horario_agendado > NOW() - make_interval(mins => $2::int) AND horario_agendado < NOW() + make_interval(mins => $2::int) AND ${ofertaReservaAtiva}))
      ORDER BY horario_agendado LIMIT 1`, [id, duracaoMin]);
    return rows[0] || null;
  }
  const pedidosAbertos = `SELECT s.id,s.modalidade,s.created_at,s.imediato_expira_em FROM solicitacoes_especialistas s
     WHERE s.imediato AND s.status<>'encerrada' AND s.imediato_expira_em>NOW() AND s.especialidade=$1 AND s.modalidade=ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.v4_solicitacao_id=s.id AND a.status NOT IN ('cancelado','cancelada') AND (a.v4_oferta_expira_em>NOW() OR a.v4_oferta_meio IS NOT NULL OR a.pagamento_status='confirmado'))
     ORDER BY s.created_at LIMIT 20`;

  async function estadoMedico(id) {
    const m = await medico(pool, id);
    const agora = now();
    const ativo = !!m.v4_imediato_ate && +new Date(m.v4_imediato_ate) > agora;
    const mods = (m.v4_imediato_modalidades || ['chat']).filter(x => modalidadesPermitidas().includes(x));
    const prox = await proximaConsulta(pool, id);
    const ocup = await ocupacao(pool, id);
    const cfg = config(m);
    let pedidos = [];
    if (ativo && !ocup) pedidos = (await pool.query(pedidosAbertos, [espRx(m.especialidade), mods.length ? mods : ['chat']])).rows.map(p => ({ id: p.id, modalidade: p.modalidade, espera_desde: p.created_at, expira_em: p.imediato_expira_em }));
    const { rows: of } = await pool.query("SELECT id,v4_solicitacao_id,v4_oferta_expira_em,v4_oferta_meio,v4_oferta_checkout_ate,pagamento_status,status,modalidade FROM agendamentos_especialistas WHERE especialista_id=$1 AND v4_tipo='imediato' AND status NOT IN ('cancelado','cancelada') AND pagamento_status<>'confirmado' AND (v4_oferta_expira_em>NOW() OR v4_oferta_meio IS NOT NULL) ORDER BY id DESC LIMIT 1", [id]);
    return {
      ok: true, liberado: publico(), visivel: publico() || piloto(Number(id)), ativo, ate: ativo ? iso(m.v4_imediato_ate) : null,
      restante_s: ativo ? Math.max(0, Math.round((+new Date(m.v4_imediato_ate) - agora) / 1000)) : 0,
      aviso_s: IMEDIATO.AVISO_MIN * 60, extensoes: IMEDIATO.EXTENSOES, padrao_min: IMEDIATO.PADRAO_MIN,
      modalidades: mods.length ? mods : ['chat'], modalidades_disponiveis: modalidadesPermitidas(),
      proxima_consulta: iso(prox), ocupado: ocup ? (ocup.status === 'em_andamento' ? 'em_atendimento' : ocup.v4_tipo === 'imediato' ? (ocup.pagamento_status === 'confirmado' ? 'consulta_imediata' : 'aguardando_pagamento') : 'consulta_agendada') : null,
      oferta: of[0] ? { agendamento_id: of[0].id, solicitacao_id: of[0].v4_solicitacao_id, modalidade: of[0].modalidade, expira_em: of[0].v4_oferta_meio ? of[0].v4_oferta_checkout_ate : of[0].v4_oferta_expira_em, pagando: !!of[0].v4_oferta_meio } : null,
      pedidos,
      precos: { chat: preco(cfg, 'chat', 'imediato'), video: preco(cfg, 'video', 'imediato') },
      // O que o médico recebe: é o número que importa na hora de aceitar.
      honorarios: { chat: Math.round(preco(cfg, 'chat', 'imediato') * cfg.repassePercentual / 100), video: Math.round(preco(cfg, 'video', 'imediato') * cfg.repassePercentual / 100) },
    };
  }

  app.get('/api/especialista/v4/imediato', gate, authEspecialista, wrap(async (req, res) => res.json(await estadoMedico(req.especialistaId))));

  // ativar (30 min padrão) | estender (+15/+30/+60) | definir (minutos a partir de agora, usado pela IA) | desativar | modalidades
  async function alterar(especialistaId, b) {
    const acao = b.acao;
    if (!['ativar', 'estender', 'definir', 'desativar', 'modalidades'].includes(acao)) throw fail(400, 'Ação inválida.');
    let mods = null;
    if (b.modalidades !== undefined) {
      if (!Array.isArray(b.modalidades) || !b.modalidades.length || b.modalidades.some(x => !modalidadesPermitidas().includes(x))) throw fail(400, 'Modalidade indisponível no momento.');
      mods = [...new Set(b.modalidades)];
    }
    const extra = await tx(async db => {
      const m = await medico(db, especialistaId, true);
      if (acao === 'desativar') {
        // Consultas em andamento e ofertas já aceitas seguem normalmente.
        await db.query('UPDATE especialistas SET v4_imediato_ate=NULL WHERE id=$1', [m.id]);
        return {};
      }
      if (acao === 'modalidades') {
        if (!mods) throw fail(400, 'Informe as modalidades.');
        await db.query('UPDATE especialistas SET v4_imediato_modalidades=$2 WHERE id=$1', [m.id, mods]);
        return {};
      }
      if (acao === 'estender' && !IMEDIATO.EXTENSOES.includes(Number(b.minutos))) throw fail(400, 'Use +15, +30 ou +60 minutos.');
      if (acao === 'estender' && !(m.v4_imediato_ate && +new Date(m.v4_imediato_ate) > now())) throw fail(409, 'O imediato está desligado.');
      const j = calcularJanela({ agora: now(), ateAtual: m.v4_imediato_ate, acao, minutos: acao === 'ativar' ? (b.minutos ?? null) : b.minutos, proximaConsulta: await proximaConsulta(db, m.id), duracaoMin });
      if (!j.ok) throw fail(409, j.error, j.code);
      await db.query('UPDATE especialistas SET v4_imediato_ate=$2' + (mods ? ',v4_imediato_modalidades=$3' : '') + ' WHERE id=$1', mods ? [m.id, j.ate, mods] : [m.id, j.ate]);
      return { limitado: j.limitado };
    });
    return { ...(await estadoMedico(especialistaId)), ...extra };
  }
  app.post('/api/especialista/v4/imediato', gate, authEspecialista, wrap(async (req, res) => res.json(await alterar(req.especialistaId, req.body || {}))));
  // Usado pelo assistente depois da confirmação do médico.
  async function aplicarOperacao(especialistaId, op) {
    try { return await alterar(especialistaId, op); } catch (e) { return { ok: false, error: e.status ? e.message : 'Não foi possível alterar o imediato.' }; }
  }

  // Primeiro médico que aceita fica com o pedido. Lock no pedido (entre médicos) e no médico (entre pedidos).
  app.post('/api/especialista/v4/imediato/pedidos/:id/aceitar', gate, authEspecialista, wrap(async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw fail(400, 'Pedido inválido.');
    const a = await tx(async db => {
      await db.query('SELECT pg_advisory_xact_lock(72402,$1::int)', [req.especialistaId]);
      const m = await medico(db, req.especialistaId, true);
      if (!m.v4_imediato_ate || +new Date(m.v4_imediato_ate) <= now()) throw fail(409, 'Ligue o imediato para aceitar pedidos.', 'imediato_desligado');
      const sr = await db.query("SELECT * FROM solicitacoes_especialistas WHERE id=$1 FOR UPDATE", [id]);
      const s = sr.rows[0];
      if (!s || !s.imediato || s.status === 'encerrada' || +new Date(s.imediato_expira_em) <= now() || s.especialidade !== espRx(m.especialidade)) throw fail(404, 'Este pedido não está mais disponível.', 'indisponivel');
      if (!(m.v4_imediato_modalidades || ['chat']).includes(s.modalidade) || !modalidadesPermitidas().includes(s.modalidade)) throw fail(409, 'Modalidade fora do seu imediato.');
      await db.query("UPDATE agendamentos_especialistas SET status='cancelado' WHERE v4_solicitacao_id=$1 AND pagamento_status='pendente' AND v4_oferta_meio IS NULL AND v4_oferta_expira_em<=NOW() AND status NOT IN ('cancelado','cancelada')", [id]);
      const prev = await db.query("SELECT 1 FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada')", [id]);
      if (prev.rowCount) throw fail(409, 'Outro especialista já aceitou este pedido.', 'ja_aceito');
      const n = await db.query('SELECT count(*)::int AS n FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1', [id]);
      if (n.rows[0].n >= IMEDIATO.MAX_OFERTAS) throw fail(409, 'Este pedido não está mais disponível.', 'indisponivel');
      if (await ocupacao(db, m.id)) throw fail(409, 'Você já tem um atendimento em andamento ou uma consulta agora.', 'ocupado');
      const cfg = config(m);
      const horario = new Date(Math.floor(now() / MIN) * MIN);
      const exp = new Date(now() + IMEDIATO.OFERTA_PAGAR_MIN * MIN);
      const emailOk = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s.contato);
      const { rows } = await db.query(`INSERT INTO agendamentos_especialistas (especialista_id,especialista_nome,especialidade,paciente_nome,paciente_email,paciente_tel,horario_agendado,valor_cobrado,modalidade,v4_preco_config,v4_solicitacao_id,v4_oferta_nonce,v4_oferta_expira_em,v4_oferta_aviso_admin,v4_oferta_aviso_paciente,v4_tipo)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pendente','pendente','imediato') RETURNING *`,
        [m.id, m.nome_exibicao, m.especialidade, s.nome, emailOk ? s.contato : '', emailOk ? '' : s.contato, horario.toISOString(), preco(cfg, s.modalidade, 'imediato') / 100, s.modalidade, JSON.stringify(cfg), s.id, randomUUID(), exp]);
      await db.query("UPDATE solicitacoes_especialistas SET status='em_contato',updated_at=NOW() WHERE id=$1 AND status='pendente'", [id]);
      return { ...rows[0], contato: s.contato };
    });
    // O paciente acompanha pela tela de espera; o e-mail é só um reforço.
    if (/@/.test(a.contato)) {
      const link = 'https://consultaja24h.com.br/especialistas/confirmar/#' + jwt.sign({ tipo: 'v4-oferta', id: a.id, nonce: a.v4_oferta_nonce }, secret, { expiresIn: '1d' });
      sendMail({ to: a.contato, subject: 'ConsultaJá24h | Especialista disponível agora', html: '<p>Um especialista aceitou seu atendimento imediato.</p><p>Conclua o pagamento em até ' + IMEDIATO.OFERTA_PAGAR_MIN + ' minutos para começar.</p><p><a href="' + link + '">Pagar e iniciar</a></p>', key: 'imediato-' + a.v4_oferta_nonce }).catch(() => {});
    }
    res.json({ ok: true, agendamento_id: a.id, expira_em: a.v4_oferta_expira_em, modalidade: a.modalidade, valor_centavos: Math.round(Number(a.valor_cobrado) * 100) });
  }));

  // ── Paciente ──────────────────────────────────────────────────────────
  async function online(especialidade, modalidade) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM especialistas e WHERE e.ativo AND e.senha_hash IS NOT NULL AND (to_jsonb(e)->>'v4_rqe_verificado_em') IS NOT NULL
      AND e.v4_imediato_ate > NOW() + INTERVAL '3 minutes' AND $2=ANY(e.v4_imediato_modalidades)
      AND lower(translate(e.especialidade,'áàâãéêíóôõúç','aaaaeeiooouc'))=$1
      AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.especialista_id=e.id AND a.status NOT IN ${ENCERRADOS} AND (a.status='em_andamento' OR (a.v4_tipo='imediato' AND ${ofertaReservaAtiva})))`, [especialidade, modalidade]);
    return rows[0].n;
  }
  app.get('/api/especialistas/v4/imediato/disponibilidade', gatePublico, limitStatus, wrap(async (req, res) => {
    const e = espRx(req.query.especialidade);
    if (!/^[a-z][a-z0-9-]{2,89}$/.test(e)) throw fail(400, 'Especialidade inválida.');
    const out = {};
    for (const m of modalidadesPermitidas()) out[m] = (await online(e, m)) > 0;
    const { rows } = await pool.query("SELECT id,especialidade,v4_config FROM especialistas WHERE ativo AND lower(translate(especialidade,'áàâãéêíóôõúç','aaaaeeiooouc'))=$1 ORDER BY id LIMIT 1", [e]);
    const cfg = rows[0] ? config(rows[0]) : null;
    res.json({ ok: true, disponivel: out, precos: cfg ? { chat: preco(cfg, 'chat', 'imediato'), video: preco(cfg, 'video', 'imediato') } : null });
  }));

  app.post('/api/especialistas/v4/imediato/pedidos', gatePublico, limit, wrap(async (req, res) => {
    const data = validateRequest({ ...req.body, preferencia: 'qualquer' }, { dynamic: true });
    if (!data || data.especialista_id) throw fail(400, 'Confira os dados informados e o consentimento.');
    if (!modalidadesPermitidas().includes(data.modalidade)) throw fail(409, 'Modalidade indisponível no momento.');
    data.especialidade = espRx(data.especialidade);
    if ((await online(data.especialidade, data.modalidade)) < 1) throw fail(409, 'Nenhum especialista disponível agora. Você pode pedir um horário agendado.', 'sem_medico');
    const r = await pool.query(`INSERT INTO solicitacoes_especialistas (id,especialidade,modalidade,nome,contato,preferencia,consentimento,imediato,imediato_expira_em)
      VALUES ($1,$2,$3,$4,$5,'qualquer',true,true,NOW()+make_interval(mins => $6::int)) ON CONFLICT(id) DO NOTHING RETURNING id`, [data.id, data.especialidade, data.modalidade, data.nome, data.contato, IMEDIATO.PEDIDO_ESPERA_MIN]);
    if (!r.rows.length) {
      const ex = await pool.query('SELECT id FROM solicitacoes_especialistas WHERE id=$1 AND imediato AND contato=$2', [data.id, data.contato]);
      if (!ex.rows.length) throw fail(409, 'Protocolo já utilizado.');
    }
    res.json({ ok: true, id: data.id, token: jwt.sign({ tipo: 'v4-imediato', id: data.id }, secret, { expiresIn: '1d' }), espera_min: IMEDIATO.PEDIDO_ESPERA_MIN });
  }));

  app.post('/api/especialistas/v4/imediato/pedidos/status', gatePublico, limitStatus, wrap(async (req, res) => {
    let d; try { d = jwt.verify(String(req.body?.token || ''), secret, { algorithms: ['HS256'] }); } catch { throw fail(404, 'Pedido não encontrado.'); }
    if (d.tipo !== 'v4-imediato') throw fail(404, 'Pedido não encontrado.');
    const { rows } = await pool.query('SELECT id,imediato,status,imediato_expira_em FROM solicitacoes_especialistas WHERE id=$1', [d.id]);
    const s = rows[0]; if (!s) throw fail(404, 'Pedido não encontrado.');
    const { rows: ag } = await pool.query("SELECT id,v4_oferta_nonce,v4_oferta_expira_em,v4_oferta_meio,pagamento_status,status,especialista_nome,modalidade,valor_cobrado FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada') ORDER BY id DESC LIMIT 1", [s.id]);
    const a = ag[0];
    if (a && (a.pagamento_status === 'confirmado' || a.v4_oferta_meio || +new Date(a.v4_oferta_expira_em) > now())) {
      return res.json({ ok: true, estado: a.pagamento_status === 'confirmado' ? 'pago' : 'aceito', profissional: a.especialista_nome, modalidade: a.modalidade, valor_centavos: Math.round(Number(a.valor_cobrado) * 100), expira_em: a.v4_oferta_expira_em, oferta_token: jwt.sign({ tipo: 'v4-oferta', id: a.id, nonce: a.v4_oferta_nonce }, secret, { expiresIn: '1d' }) });
    }
    if (s.imediato && s.status !== 'encerrada' && +new Date(s.imediato_expira_em) > now()) return res.json({ ok: true, estado: 'aguardando', espera_ate: s.imediato_expira_em });
    if (s.status === 'encerrada') return res.json({ ok: true, estado: 'encerrado' });
    // Sem médico no prazo: o pedido segue para a fila de agendamento (nada se perde).
    return res.json({ ok: true, estado: 'agendamento' });
  }));

  // Varredura: pedidos sem médico viram pedidos agendados; janelas vencidas são limpas (o "ativo" já é calculado pelo horário).
  let varrendo = false;
  async function varrer() {
    if (!enabled() || varrendo) return; varrendo = true;
    try {
      await pool.query(`UPDATE solicitacoes_especialistas s SET imediato=false,updated_at=NOW(),status=CASE WHEN status='em_contato' THEN 'pendente' ELSE status END
        WHERE s.imediato AND s.status<>'encerrada' AND s.imediato_expira_em<=NOW()
          AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.v4_solicitacao_id=s.id AND a.status NOT IN ('cancelado','cancelada') AND (a.v4_oferta_expira_em>NOW() OR a.v4_oferta_meio IS NOT NULL OR a.pagamento_status='confirmado'))`);
      // Oferta imediata não iniciada no prazo volta o pedido para a fila (status pendente) enquanto ele ainda estiver aberto.
      await pool.query(`UPDATE agendamentos_especialistas SET status='cancelado' WHERE v4_tipo='imediato' AND pagamento_status='pendente' AND v4_oferta_meio IS NULL AND v4_oferta_expira_em<=NOW() AND status NOT IN ('cancelado','cancelada')`);
      await pool.query(`UPDATE solicitacoes_especialistas s SET status='pendente',updated_at=NOW() WHERE s.imediato AND s.status='em_contato'
        AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.v4_solicitacao_id=s.id AND a.status NOT IN ('cancelado','cancelada'))`);
      await pool.query('UPDATE especialistas SET v4_imediato_ate=NULL WHERE v4_imediato_ate<=NOW()');
    } catch (e) { console.warn('[V4-IMEDIATO] varredura não concluída'); } finally { varrendo = false; }
  }
  return { varrer, estadoMedico, aplicarOperacao };
}
