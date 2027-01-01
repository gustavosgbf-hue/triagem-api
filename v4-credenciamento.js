// Credenciamento administrativo, convite automático, aceites eletrônicos e onboarding no painel (V4).
// Fluxo: admin pré-configura o perfil → conclui o credenciamento → convite sai pelo Resend →
// médico cria a senha → no primeiro acesso conhece o painel, aceita as condições e revisa o perfil.
// Nada abre horários nem liga o imediato automaticamente.
import { createHash } from 'node:crypto';
import { gerarTokenReset, hashTokenReset, normalizarEmail } from './especialista-senha-reset.js';
import { htmlConviteEspecialista } from './v4-onboarding-especialista.js';

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
const ESPECIALIDADES = ['psiquiatria', 'endocrinologia', 'ginecologia', 'ortopedia', 'cirurgia-geral'];
const NOMES = { psiquiatria: 'Psiquiatria', endocrinologia: 'Endocrinologia', ginecologia: 'Ginecologia', ortopedia: 'Ortopedia', 'cirurgia-geral': 'Cirurgia Geral' };
const MODELO_COMERCIAL = 'cc-1';
const REENVIO_MIN = 2;
const digits = x => (typeof x === 'string' || typeof x === 'number') && /^\d{1,12}$/.test(String(x).trim()) ? String(x).trim().replace(/^0+(?=\d)/, '') : null;
const sha = s => createHash('sha256').update(s).digest('hex');
const reais = c => 'R$ ' + (c / 100).toFixed(2).replace('.', ',');
const fail = (status, error, code) => Object.assign(new Error(error), { status, code });

export async function migrarCredenciamento(db) {
  await db.query(`ALTER TABLE especialistas ADD COLUMN IF NOT EXISTS v4_convite_enviado_em TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS v4_convite_envios INTEGER NOT NULL DEFAULT 0`);
  await db.query(`CREATE TABLE IF NOT EXISTS v4_contratos (versao TEXT PRIMARY KEY, titulo TEXT NOT NULL, texto TEXT NOT NULL, hash TEXT NOT NULL, publicado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  // Evidência de concordância: o texto exato aceito, seu hash, quem, quando, IP, navegador e nome digitado.
  await db.query(`CREATE TABLE IF NOT EXISTS v4_aceites (id BIGSERIAL PRIMARY KEY, especialista_id INTEGER NOT NULL, tipo TEXT NOT NULL, versao TEXT NOT NULL, hash TEXT NOT NULL,
    conteudo TEXT NOT NULL, condicoes JSONB, nome_confirmado TEXT NOT NULL, ip TEXT, user_agent TEXT, aceito_em TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (especialista_id, tipo, hash))`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_v4_aceites_esp ON v4_aceites(especialista_id, tipo, aceito_em DESC)`);
}

const cfgDe = r => r?.v4_config && typeof r.v4_config === 'object' && !Array.isArray(r.v4_config) ? r.v4_config : {};
export const modalidadesMedico = r => { const m = cfgDe(r).modalidades; return Array.isArray(m) && m.length ? m.filter(x => x === 'chat' || x === 'video') : ['chat']; };

/** Condições comerciais complementares. O texto é determinístico: mesmo conteúdo, mesmo hash. */
export function termoComercial({ config, modalidades, especialidade }) {
  const hon = c => Math.round(c * config.repassePercentual / 100);
  const linha = (rot, c) => `- ${rot}: ${reais(c)} pagos pelo paciente; honorários de ${reais(hon(c))}`;
  const temVideo = modalidades.includes('video');
  const valores = [
    linha('Chat agendado', config.chatCentavos), ...(temVideo ? [linha('Vídeo agendado', config.videoCentavos)] : []),
    linha('Chat imediato', config.chatImediatoCentavos), ...(temVideo ? [linha('Vídeo imediato', config.videoImediatoCentavos)] : []),
  ];
  const conteudo = [
    'Condições comerciais complementares',
    `Especialidade: ${NOMES[especialidade] || especialidade}`,
    '',
    '1. Valores por modalidade',
    ...valores,
    '',
    `2. Honorários: ${config.repassePercentual}% do valor efetivamente pago pelo paciente em cada consulta, repassados quinzenalmente. As taxas de processamento dos pagamentos são de responsabilidade da contratante, conforme o contrato original.`,
    temVideo ? '3. Mudança de chat para vídeo: com o seu aceite, o paciente paga a diferença entre as modalidades do mesmo tipo (agendado ou imediato) e os honorários passam a ser calculados sobre o novo total.' : '3. Vídeo: quando a modalidade for habilitada para você, os valores de vídeo serão apresentados para novo aceite antes de valerem.',
    '4. Pagamento: o paciente paga antes da consulta. A consulta só é confirmada após a confirmação do pagamento. Ofertas de horário não pagas no prazo expiram e o horário volta para a agenda.',
    '5. Atendimento imediato: é opcional. Você liga e desliga quando quiser; ligar ou desligar não altera seus horários agendados.',
    '6. Alterações: mudanças nestes valores dependem de novo aceite no painel. Consultas já confirmadas mantêm os valores vigentes no momento da reserva.',
    '7. Estas condições complementam o contrato de prestação de serviços firmado com a JG Fonseca Serviços Médicos LTDA, sem alterar suas demais cláusulas.',
  ].join('\n');
  const condicoes = { modelo: MODELO_COMERCIAL, especialidade, modalidades, ...config };
  const hash = sha(conteudo);
  return { tipo: 'comercial', titulo: 'Condições comerciais', versao: MODELO_COMERCIAL + '-' + hash.slice(0, 10), conteudo, hash, condicoes };
}

export function registrarCredenciamentoV4(app, { pool, checkAdmin, authEspecialista, config, sendMail = async () => false, apiBaseUrl = 'https://triagem-api.onrender.com', medicoBloqueado = () => false, enviarFoto, upload, rlUpload = (_q, _s, n) => n(), videoPublico = () => false, imediatoPublico = () => false, now = Date.now }) {
  let pronto;
  const ready = () => pronto ||= migrarCredenciamento(pool).catch(e => { pronto = null; throw e; });
  const adm = (req, res, next) => { res.set('Cache-Control', 'no-store'); if (req.query.senha !== undefined) return res.status(403).json({ ok: false, error: 'Acesso negado' }); return checkAdmin(req, res, next); };
  const wrap = fn => async (req, res) => { try { await ready(); await fn(req, res); } catch (e) { if (!e.status) console.warn('[V4-CRED]', e.message); res.status(e.status || 503).json({ ok: false, code: e.code, error: e.status ? e.message : 'Não foi possível concluir. Tente novamente.' }); } };
  const COLS = "id,nome,nome_exibicao,email,especialidade,crm,uf,rqe,bio,foto_url,ativo,visivel,v4_config,(senha_hash IS NOT NULL) AS tem_acesso,(to_jsonb(especialistas)->>'v4_rqe_verificado_em') AS verificado_em,v4_convite_criado_em,v4_convite_enviado_em,v4_convite_envios,senha_reset_expira_em";

  async function contratoAtual(db = pool) { return (await db.query('SELECT versao,titulo,texto,hash,publicado_em FROM v4_contratos ORDER BY publicado_em DESC LIMIT 1')).rows[0] || null; }
  // Termos que o médico precisa aceitar agora (vazio = em dia).
  async function pendencias(r, db = pool) {
    const cfg = cfgDe(r), out = [];
    const com = termoComercial({ config: config(r), modalidades: modalidadesMedico(r), especialidade: r.especialidade });
    if (cfg.contratoModo === 'eletronico') {
      const c = await contratoAtual(db);
      if (!c) out.push({ tipo: 'contrato', indisponivel: true, titulo: 'Contrato de prestação de serviços' });
      else if (!(await db.query('SELECT 1 FROM v4_aceites WHERE especialista_id=$1 AND tipo=$2 AND hash=$3', [r.id, 'contrato', c.hash])).rowCount) out.push({ tipo: 'contrato', titulo: c.titulo, versao: c.versao, conteudo: c.texto, hash: c.hash });
    }
    // Vale o aceite do mesmo texto, ou de condições com os mesmos valores e modalidades.
    // Ajuste só de redação não obriga novo aceite; mudança de valor, repasse ou modalidade obriga.
    const ult = (await db.query("SELECT hash,condicoes FROM v4_aceites WHERE especialista_id=$1 AND tipo='comercial' ORDER BY aceito_em DESC LIMIT 1", [r.id])).rows[0];
    const chaves = ['especialidade', 'chatCentavos', 'videoCentavos', 'chatImediatoCentavos', 'videoImediatoCentavos', 'repassePercentual'];
    const mesmosValores = ult?.condicoes && chaves.every(k => ult.condicoes[k] === com.condicoes[k]) && JSON.stringify([...(ult.condicoes.modalidades || [])].sort()) === JSON.stringify([...com.condicoes.modalidades].sort());
    if (ult?.hash !== com.hash && !mesmosValores) out.push({ tipo: 'comercial', titulo: com.titulo, versao: com.versao, conteudo: com.conteudo, hash: com.hash, condicoes: com.condicoes });
    return out;
  }
  const statusDe = r => {
    const cfg = cfgDe(r);
    if (r.tem_acesso) return cfg.onboardingConcluidoEm ? 'ativo' : 'primeiro_acesso';
    if (r.v4_convite_enviado_em) return r.senha_reset_expira_em && +new Date(r.senha_reset_expira_em) < now() ? 'convite_expirado' : 'convidado';
    return cfg.credenciamentoConcluidoEm ? 'concluido_sem_convite' : 'rascunho';
  };
  const faltando = r => {
    const f = [];
    if (!r.nome_exibicao) f.push('nome de exibição'); if (!normalizarEmail(r.email)) f.push('e-mail');
    if (!digits(r.crm) || !UFS.has(r.uf)) f.push('CRM/UF'); if (!digits(r.rqe)) f.push('RQE');
    if (!r.verificado_em) f.push('conferência no CFM'); if (!ESPECIALIDADES.includes(r.especialidade)) f.push('especialidade');
    const cfg = cfgDe(r); if (!['externo', 'eletronico'].includes(cfg.contratoModo)) f.push('forma do contrato');
    else if (cfg.contratoModo === 'externo' && !cfg.contratoAssinadoEm) f.push('data de assinatura do contrato');
    return f;
  };
  const visao = async r => ({
    id: r.id, nome: r.nome, nome_exibicao: r.nome_exibicao, tratamento: cfgDe(r).tratamento || null, email: r.email, especialidade: r.especialidade, crm: r.crm, uf: r.uf, rqe: r.rqe,
    bio: r.bio || '', foto_url: r.foto_url || null, modalidades: modalidadesMedico(r), contrato_modo: cfgDe(r).contratoModo || null, contrato_assinado_em: cfgDe(r).contratoAssinadoEm || null, preco_proprio: cfgDe(r).precoProprio === true,
    precos: config(r), status: statusDe(r), faltando: faltando(r), convite: { enviado_em: r.v4_convite_enviado_em, envios: r.v4_convite_envios || 0, expira_em: r.senha_reset_expira_em },
    tem_acesso: r.tem_acesso, visivel: r.visivel, onboarding_concluido_em: cfgDe(r).onboardingConcluidoEm || null,
    aceites_pendentes: r.tem_acesso || r.v4_convite_enviado_em ? (await pendencias(r)).map(p => p.tipo) : [],
  });

  // ── Administrativo ────────────────────────────────────────────────
  app.get('/api/admin/especialistas/v4/credenciamento', adm, wrap(async (_req, res) => {
    const { rows } = await pool.query(`SELECT ${COLS} FROM especialistas WHERE v4_convite_criado_em IS NOT NULL OR (to_jsonb(especialistas)->>'v4_rqe_verificado_em') IS NOT NULL OR (v4_config ? 'credenciamento') ORDER BY id DESC LIMIT 200`);
    res.json({ ok: true, especialistas: await Promise.all(rows.map(visao)), contrato: await contratoAtual().then(c => c && { versao: c.versao, titulo: c.titulo, publicado_em: c.publicado_em }) });
  }));

  async function enviarConvite(id, { forcar = false } = {}) {
    const db = await pool.connect(); let r, token;
    try {
      await db.query('BEGIN');
      r = (await db.query(`SELECT ${COLS},senha_reset_solicitado_em FROM especialistas WHERE id=$1 FOR UPDATE`, [id])).rows[0];
      if (!r) throw fail(404, 'Cadastro não encontrado.');
      if (r.tem_acesso) throw fail(409, 'Este médico já criou o acesso. Não é preciso outro convite; se esqueceu a senha, ele usa "Esqueci minha senha".', 'ja_tem_acesso');
      const f = faltando(r); if (f.length) throw fail(400, 'Antes do convite, complete: ' + f.join(', ') + '.', 'incompleto');
      if (!r.ativo) throw fail(409, 'Cadastro inativo.');
      const ultimo = r.v4_convite_enviado_em || r.senha_reset_solicitado_em;
      if (ultimo && now() - new Date(ultimo) < REENVIO_MIN * 60000) throw fail(429, 'Convite enviado há menos de 2 minutos. Aguarde antes de reenviar.', 'recente');
      if (!forcar && r.v4_convite_enviado_em && r.senha_reset_expira_em && +new Date(r.senha_reset_expira_em) > now()) throw fail(409, 'Já existe um convite válido até ' + new Date(r.senha_reset_expira_em).toLocaleString('pt-BR', { timeZone: 'America/Fortaleza' }) + '. Use "Reenviar" se o médico não recebeu.', 'convite_valido');
      token = gerarTokenReset();
      await db.query(`UPDATE especialistas SET senha_reset_hash=$2,senha_reset_expira_em=NOW()+INTERVAL '72 hours',senha_reset_solicitado_em=NOW(),senha_reset_tentativas=0,
        v4_convite_criado_em=COALESCE(v4_convite_criado_em,NOW()),v4_convite_enviado_em=NOW(),v4_convite_envios=COALESCE(v4_convite_envios,0)+1 WHERE id=$1`, [id, hashTokenReset(token)]);
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
    const link = apiBaseUrl.replace(/\/$/, '') + '/especialista/redefinir-senha#token=' + token;
    // Só pedidos que este médico veria agora no Atendimento: mesma especialidade, sem outro médico escolhido, chat agendado, sem oferta ativa nem consulta paga.
    let pedidos = 0; try { pedidos = Number((await pool.query(`SELECT count(*)::int n FROM solicitacoes_especialistas s WHERE s.especialidade=$1 AND (s.especialista_id IS NULL OR s.especialista_id=$2) AND s.modalidade='chat' AND s.status<>'encerrada'
      AND NOT COALESCE((to_jsonb(s)->>'imediato')::boolean,false) AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.v4_solicitacao_id=s.id AND a.status NOT IN ('cancelado','cancelada') AND (a.v4_oferta_expira_em>NOW() OR a.v4_oferta_meio IS NOT NULL OR a.pagamento_status='confirmado'))`, [r.especialidade, r.id])).rows[0]?.n) || 0; } catch {}
    const html = htmlConviteEspecialista({ nomeExibicao: r.nome_exibicao, especialidade: r.especialidade, link, pedidos, tratamento: cfgDe(r).tratamento, contratoModo: cfgDe(r).contratoModo, validadeHoras: 72 });
    const enviado = await sendMail({ to: r.email, subject: 'Boas-vindas à ConsultaJá24h | Crie seu acesso profissional', html, key: 'v4-convite-' + r.id + '-' + hashTokenReset(token).slice(0, 16) }).then(x => x === true).catch(() => false);
    if (!enviado) await pool.query('UPDATE especialistas SET v4_convite_enviado_em=NULL WHERE id=$1', [id]).catch(() => {});
    return { enviado };
  }

  // Cria ou atualiza o credenciamento. concluir:true valida tudo e dispara o convite em seguida.
  app.post('/api/admin/especialistas/v4/credenciamento', adm, wrap(async (req, res) => {
    const b = req.body || {};
    const id = b.id == null ? null : Number(b.id);
    const nome = String(b.nome || '').trim(), tratamento = b.tratamento === 'dra' ? 'dra' : 'dr';
    const nomeExib = String(b.nome_exibicao || '').trim() || (nome ? (tratamento === 'dra' ? 'Dra. ' : 'Dr. ') + nome.split(/\s+/).slice(0, 2).join(' ') : '');
    const email = normalizarEmail(b.email), crm = digits(b.crm), rqe = digits(b.rqe), uf = String(b.uf || '').trim().toUpperCase(), esp = String(b.especialidade || '').trim().toLowerCase();
    const bio = String(b.bio || '').trim().slice(0, 1200);
    const mods = Array.isArray(b.modalidades) ? [...new Set(b.modalidades.filter(x => x === 'chat' || x === 'video'))] : ['chat'];
    const contratoModo = ['externo', 'eletronico'].includes(b.contrato_modo) ? b.contrato_modo : null;
    // Data real da assinatura do contrato físico/externo (AAAA-MM-DD). Nunca presumida.
    const dataContrato = typeof b.contrato_assinado_em === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.contrato_assinado_em) ? b.contrato_assinado_em : null;
    if (dataContrato && (Number.isNaN(Date.parse(dataContrato + 'T12:00:00-03:00')) || Date.parse(dataContrato + 'T12:00:00-03:00') > now() || dataContrato < '2020-01-01')) throw fail(400, 'Data de assinatura do contrato inválida.');
    if (nome.length < 3 || nome.length > 180 || !email || !crm || !UFS.has(uf) || !ESPECIALIDADES.includes(esp) || !mods.includes('chat')) throw fail(400, 'Confira nome, e-mail, CRM/UF e especialidade. Chat é obrigatório.');
    if (b.rqe && !rqe) throw fail(400, 'RQE inválido.');
    if (medicoBloqueado({ nome, email })) throw fail(409, 'Cadastro bloqueado.');
    let preco = null;
    if (b.preco_proprio && typeof b.preco_proprio === 'object') preco = b.preco_proprio; // validado no servidor pela tabela de preços
    const db = await pool.connect(); let row;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['v4-cred:' + email]);
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['v4-crm:' + uf + ':' + crm]);
      // Nunca duplica: mesmo e-mail ou mesmo CRM/UF é o mesmo médico.
      const dup = (await db.query("SELECT id FROM especialistas WHERE (lower(trim(email))=$1 OR (regexp_replace(crm,'^0+','')=$2 AND upper(trim(uf))=$3)) AND ($4::int IS NULL OR id<>$4)", [email, crm, uf, id])).rows;
      if (dup.length) throw fail(409, 'Já existe um cadastro com este e-mail ou CRM (#' + dup[0].id + '). Abra o cadastro existente em vez de criar outro.', 'duplicado');
      // Bloqueia criar (ou trocar o e-mail para) o e-mail de um generalista. Editar o cadastro que já existe com o
      // mesmo e-mail continua permitido: o mesmo médico pode atender como generalista e como especialista.
      const emailAtual = id ? normalizarEmail((await db.query('SELECT email FROM especialistas WHERE id=$1', [id])).rows[0]?.email) : null;
      const geral = emailAtual === email ? null : (await db.query("SELECT id FROM medicos WHERE lower(trim(email))=$1", [email])).rows[0];
      if (geral) throw fail(409, 'Este e-mail já é de um médico generalista (#' + geral.id + '). Use a vinculação existente.', 'generalista');
      const extra = { tratamento, modalidades: mods, credenciamento: true, ...(contratoModo ? { contratoModo } : {}), ...(contratoModo === 'externo' && dataContrato ? { contratoAssinadoEm: dataContrato } : {}) };
      const remover = contratoModo === 'externo' && !dataContrato ? ['contratoAssinadoEm', 'contratoConfirmadoEm'] : contratoModo === 'eletronico' ? ['contratoAssinadoEm', 'contratoConfirmadoEm'] : [];
      if (preco) { const { configurarModalidades } = await import('./v4-modalidades.js'); Object.assign(extra, configurarModalidades({ chatCentavos: preco.chatCentavos, videoCentavos: preco.videoCentavos, chatImediatoCentavos: preco.chatImediatoCentavos, videoImediatoCentavos: preco.videoImediatoCentavos, repassePercentual: preco.repassePercentual }), { precoProprio: true }); }
      else if (b.preco_proprio === false) extra.precoProprio = false;
      const verificado = b.confirmado_cfm === true;
      if (id) {
        const cur = (await db.query(`SELECT ${COLS} FROM especialistas WHERE id=$1 FOR UPDATE`, [id])).rows[0];
        if (!cur) throw fail(404, 'Cadastro não encontrado.');
        // Depois do acesso criado, e-mail e documentos não mudam por aqui (evita trocar a identidade de quem já entrou).
        if (cur.tem_acesso && (normalizarEmail(cur.email) !== email || digits(cur.crm) !== crm || cur.uf !== uf || (cur.rqe && digits(cur.rqe) !== rqe) || cur.especialidade !== esp)) throw fail(409, 'Este médico já tem acesso. E-mail, CRM, RQE e especialidade só mudam com conferência manual.', 'identidade');
        row = (await db.query(`UPDATE especialistas SET nome=$2,nome_exibicao=$3,email=$4,crm=$5,uf=$6,rqe=$7,especialidade=$8,bio=$9,
          v4_config=(COALESCE(v4_config,'{}'::jsonb)-$11::text[])||$10::jsonb${verificado ? ",v4_rqe_verificado_em=COALESCE(v4_rqe_verificado_em,NOW())" : ''} WHERE id=$1 RETURNING ${COLS}`,
          [id, nome, nomeExib, email, crm, uf, rqe, esp, bio, JSON.stringify(extra), remover])).rows[0];
      } else {
        row = (await db.query(`INSERT INTO especialistas (nome,nome_exibicao,email,crm,uf,rqe,especialidade,bio,valor_consulta,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,precisa_trocar_senha)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,119.90,true,false,'[]'::jsonb,$9::jsonb,$10,false) RETURNING ${COLS}`,
          [nome, nomeExib, email, crm, uf, rqe, esp, bio, JSON.stringify(extra), verificado ? new Date(now()) : null])).rows[0];
      }
      if (b.concluir === true) {
        const f = faltando(row); if (f.length) throw fail(400, 'Para concluir, complete: ' + f.join(', ') + '.', 'incompleto');
        row = (await db.query(`UPDATE especialistas SET v4_config=v4_config||jsonb_build_object('credenciamentoConcluidoEm',to_jsonb(NOW())) WHERE id=$1 RETURNING ${COLS}`, [row.id])).rows[0];
      }
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
    let convite = null;
    if (b.concluir === true && !row.tem_acesso) {
      try { convite = await enviarConvite(row.id); } catch (e) { convite = { enviado: false, motivo: e.message, code: e.code }; }
    }
    const atual = (await pool.query(`SELECT ${COLS} FROM especialistas WHERE id=$1`, [row.id])).rows[0];
    res.json({ ok: true, especialista: await visao(atual), convite });
  }));

  app.post('/api/admin/especialistas/:id/v4/convite', adm, wrap(async (req, res) => {
    const id = Number(req.params.id); if (!Number.isSafeInteger(id) || id < 1) throw fail(400, 'Cadastro inválido.');
    const r = await enviarConvite(id, { forcar: req.body?.reenviar === true });
    const atual = (await pool.query(`SELECT ${COLS} FROM especialistas WHERE id=$1`, [id])).rows[0];
    res.status(r.enviado ? 200 : 502).json({ ok: r.enviado, error: r.enviado ? undefined : 'O e-mail não saiu. Tente reenviar em alguns minutos.', especialista: await visao(atual) });
  }));

  if (upload && enviarFoto) app.post('/api/admin/especialistas/:id/v4/foto', rlUpload, adm, upload.single('foto'), wrap(async (req, res) => {
    const id = Number(req.params.id); if (!Number.isSafeInteger(id) || id < 1) throw fail(400, 'Cadastro inválido.');
    const f = req.file; if (!f) throw fail(400, 'Envie uma imagem.');
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[f.mimetype]; if (!ext) throw fail(400, 'Use JPG, PNG ou WebP.');
    if (f.size > 3 * 1024 * 1024) throw fail(400, 'Imagem até 3 MB.');
    const { rowCount } = await pool.query('SELECT 1 FROM especialistas WHERE id=$1', [id]); if (!rowCount) throw fail(404, 'Cadastro não encontrado.');
    const url = await enviarFoto({ key: `especialistas/${id}_${now()}.${ext}`, body: f.buffer, contentType: f.mimetype });
    await pool.query('UPDATE especialistas SET foto_url=$2 WHERE id=$1', [id, url]);
    res.json({ ok: true, foto_url: url });
  }));

  // Publica uma nova versão do contrato integral (para credenciamentos com aceite eletrônico).
  app.put('/api/admin/especialistas/v4/contrato', adm, wrap(async (req, res) => {
    const versao = String(req.body?.versao || '').trim(), titulo = String(req.body?.titulo || 'Contrato de prestação de serviços médicos').trim(), texto = String(req.body?.texto || '').trim();
    if (!/^[\w.-]{1,40}$/.test(versao) || texto.length < 200 || texto.length > 200000) throw fail(400, 'Informe a versão (ex.: 2027.1) e o texto completo do contrato.');
    const r = await pool.query('INSERT INTO v4_contratos (versao,titulo,texto,hash) VALUES ($1,$2,$3,$4) ON CONFLICT (versao) DO NOTHING RETURNING versao,publicado_em', [versao, titulo.slice(0, 160), texto, sha(texto)]);
    if (!r.rowCount) throw fail(409, 'Esta versão já foi publicada. Use um novo número de versão.');
    res.json({ ok: true, versao, publicado_em: r.rows[0].publicado_em });
  }));

  app.get('/api/admin/especialistas/:id/v4/aceites', adm, wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT tipo,versao,hash,nome_confirmado,ip,user_agent,aceito_em,condicoes FROM v4_aceites WHERE especialista_id=$1 ORDER BY aceito_em DESC', [Number(req.params.id)]);
    res.json({ ok: true, aceites: rows });
  }));

  // ── Médico ────────────────────────────────────────────────────────
  async function meu(id, db = pool, lock = false) {
    const r = (await db.query(`SELECT ${COLS} FROM especialistas WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
    if (!r?.ativo || !r.verificado_em) throw fail(403, 'Credenciamento V4 necessário.');
    return r;
  }
  app.get('/api/especialista/v4/onboarding', authEspecialista, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const r = await meu(req.especialistaId), cfg = config(r), mods = modalidadesMedico(r), pend = await pendencias(r);
    const hon = c => Math.round(c * cfg.repassePercentual / 100);
    const disp = { chat: true, video: mods.includes('video') && videoPublico(), imediato: imediatoPublico() };
    res.json({
      ok: true, concluido: !!cfgDe(r).onboardingConcluidoEm, mostrar: !cfgDe(r).onboardingConcluidoEm || pend.length > 0, so_aceite: !!cfgDe(r).onboardingConcluidoEm && pend.length > 0,
      perfil: { nome_exibicao: r.nome_exibicao, especialidade: r.especialidade, especialidade_nome: NOMES[r.especialidade] || r.especialidade, crm: r.crm, uf: r.uf, rqe: r.rqe, bio: r.bio || '', foto_url: r.foto_url || null, tratamento: cfgDe(r).tratamento || null },
      modalidades: mods, disponivel: disp,
      valores: [
        { tipo: 'agendado', modalidade: 'chat', paciente: cfg.chatCentavos, honorarios: hon(cfg.chatCentavos) },
        ...(mods.includes('video') ? [{ tipo: 'agendado', modalidade: 'video', paciente: cfg.videoCentavos, honorarios: hon(cfg.videoCentavos) }] : []),
        { tipo: 'imediato', modalidade: 'chat', paciente: cfg.chatImediatoCentavos, honorarios: hon(cfg.chatImediatoCentavos) },
        ...(mods.includes('video') ? [{ tipo: 'imediato', modalidade: 'video', paciente: cfg.videoImediatoCentavos, honorarios: hon(cfg.videoImediatoCentavos) }] : []),
      ],
      repasse_percentual: cfg.repassePercentual, repasse_periodicidade: 'quinzenal',
      aceites_pendentes: pend,
    });
  }));

  app.post('/api/especialista/v4/aceites', authEspecialista, wrap(async (req, res) => {
    const b = req.body || {};
    if (b.concordo !== true || !['comercial', 'contrato'].includes(b.tipo) || typeof b.hash !== 'string') throw fail(400, 'Marque que leu e concorda.');
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const r = await meu(req.especialistaId, db, true);
      const p = (await pendencias(r, db)).find(x => x.tipo === b.tipo);
      if (!p) { await db.query('ROLLBACK'); return res.json({ ok: true, ja_aceito: true }); }
      if (p.indisponivel) throw fail(409, 'O contrato ainda não foi publicado. A equipe vai avisar.', 'contrato_indisponivel');
      // O hash garante que ele aceitou exatamente o texto que viu (se os valores mudaram no meio, recarrega).
      if (p.hash !== b.hash) throw fail(409, 'As condições foram atualizadas enquanto você lia. Confira a nova versão.', 'versao_mudou');
      const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\b(dr|dra)\.?\s*/g, '').replace(/\s+/g, ' ').trim();
      const digitado = String(b.nome || '').trim().slice(0, 180);
      const ref = norm(r.nome), dig = norm(digitado);
      if (dig.length < 5 || !ref.split(' ').filter(w => w.length > 2).slice(0, 1).every(w => dig.includes(w))) throw fail(400, 'Digite seu nome completo para confirmar.', 'nome');
      await db.query('INSERT INTO v4_aceites (especialista_id,tipo,versao,hash,conteudo,condicoes,nome_confirmado,ip,user_agent) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING',
        [r.id, p.tipo, p.versao, p.hash, p.conteudo, p.condicoes ? JSON.stringify(p.condicoes) : null, digitado, String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64), String(req.headers['user-agent'] || '').slice(0, 300)]);
      await db.query('COMMIT');
      res.json({ ok: true, aceito_em: new Date(now()).toISOString() });
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; } finally { db.release(); }
  }));

  // O médico consulta e baixa o que aceitou (texto exato, versão, data e código de verificação).
  app.get('/api/especialista/v4/aceites', authEspecialista, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await meu(req.especialistaId);
    const { rows } = await pool.query('SELECT id,tipo,versao,hash,conteudo,nome_confirmado,aceito_em FROM v4_aceites WHERE especialista_id=$1 ORDER BY aceito_em DESC', [req.especialistaId]);
    res.json({ ok: true, aceites: rows });
  }));

  app.patch('/api/especialista/v4/perfil', authEspecialista, wrap(async (req, res) => {
    const bio = String(req.body?.bio ?? '').trim();
    if (bio.length > 1200) throw fail(400, 'Apresentação com até 1.200 caracteres.');
    if (/@|https?:\/\/|\b\d{8,}\b/.test(bio)) throw fail(400, 'Sem contatos, links ou telefones na apresentação.');
    await meu(req.especialistaId);
    await pool.query('UPDATE especialistas SET bio=$2 WHERE id=$1', [req.especialistaId, bio]);
    res.json({ ok: true, bio });
  }));

  app.post('/api/especialista/v4/onboarding/concluir', authEspecialista, wrap(async (req, res) => {
    const r = await meu(req.especialistaId);
    if ((await pendencias(r)).length) throw fail(409, 'Falta aceitar as condições.', 'aceite_pendente');
    // Só marca o onboarding. Horários e imediato continuam como estão (fechados).
    await pool.query("UPDATE especialistas SET v4_config=COALESCE(v4_config,'{}'::jsonb)||jsonb_build_object('onboardingConcluidoEm',to_jsonb(NOW())) WHERE id=$1 AND NOT (COALESCE(v4_config,'{}'::jsonb) ? 'onboardingConcluidoEm')", [r.id]);
    res.json({ ok: true });
  }));

  // Sem as condições aceitas, o médico não oferece horário nem aceita imediato. Consultas confirmadas seguem.
  async function exigirAceites(req, res, next) {
    try {
      await ready();
      const r = (await pool.query(`SELECT ${COLS} FROM especialistas WHERE id=$1`, [req.especialistaId])).rows[0];
      if (!r) return next();
      if ((await pendencias(r)).length) return res.status(409).json({ ok: false, code: 'aceite_pendente', error: 'Aceite as condições comerciais no painel para continuar.' });
      next();
    } catch { res.status(503).json({ ok: false, error: 'Não foi possível conferir os aceites.' }); }
  }
  app.post('/api/especialista/v4/solicitacoes/:id/aceitar', authEspecialista, exigirAceites);
  app.post('/api/especialista/v4/imediato/pedidos/:id/aceitar', authEspecialista, exigirAceites);
  app.post('/api/especialista/v4/imediato', authEspecialista, (req, res, next) => ['ativar', 'estender', 'definir'].includes(req.body?.acao) ? exigirAceites(req, res, next) : next());
  setTimeout(() => ready().catch(() => {}), 5000).unref?.();
  return { pendencias, termoComercial, enviarConvite };
}
