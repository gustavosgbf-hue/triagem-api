import { statusChat, garantirSchemaReabertura, sqlChatReaberto } from './reabertura.js';
import express from 'express';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import { ehTokenMedico } from './auth-tokens.js';
import { criarAcessoAtendimento, exporChave, registrarNegado, pacienteOuChave } from './acesso-atendimento.js';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

let schemaPromise;
function ensureChatSchema() {
  if (!schemaPromise) {
    schemaPromise = pool.query(`
      ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS reply_to_id BIGINT;
      ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS lido_paciente_em TIMESTAMPTZ;
      ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS lido_medico_em TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_mensagens_reply_to_id ON mensagens(reply_to_id);
    `).catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizePhone(value) {
  let n = digits(value);
  if (n.startsWith('55') && n.length >= 12) n = n.slice(2);
  return n.slice(-11);
}

function normalizeCpf(value) {
  return digits(value).slice(0, 11);
}

function authPaciente(req, res, next) {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ ok: false, error: 'Token não fornecido' });
    const decoded = jwt.verify(token, process.env.JWT_SECRET || '');
    if (decoded?.tipo !== 'paciente' || !decoded?.id) {
      return res.status(401).json({ ok: false, error: 'Token inválido' });
    }
    req.pacienteId = Number(decoded.id);
    next();
  } catch {
    return res.status(401).json({ ok: false, error: 'Sessão expirada' });
  }
}

function noStore(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.set('Surrogate-Control', 'no-store');
}

async function pacienteAtual(id) {
  const { rows } = await pool.query(
    'SELECT id, nome, email, cpf, tel FROM pacientes WHERE id=$1 LIMIT 1',
    [id],
  );
  return rows[0] || null;
}

async function atendimentoDoPaciente(pacienteId, atendimentoId) {
  const paciente = await pacienteAtual(pacienteId);
  if (!paciente) return null;
  const cpf = normalizeCpf(paciente.cpf);
  const phone = normalizePhone(paciente.tel);
  if (cpf.length !== 11 || phone.length < 10) return null;

  const { rows } = await pool.query(
    `SELECT f.*
       FROM fila_atendimentos f
      WHERE f.id=$1
        AND (((f.conta_paciente_id)::text) = $4::text OR (((f.conta_paciente_id)::text) IS NULL AND ((
          regexp_replace(COALESCE(f.cpf,''), '\\D', '', 'g') = $2
          OR regexp_replace(COALESCE(f.pagador_cpf,''), '\\D', '', 'g') = $2
        )
        AND RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11) = $3)))
      LIMIT 1`,
    [atendimentoId, cpf, phone, pacienteId],
  );
  return rows[0] || null;
}

const acessoAtendimento = criarAcessoAtendimento({ pool });
const authPacienteOuChave = pacienteOuChave(acessoAtendimento);

// Login do paciente: atendimento dele. Chave: só o atendimento da própria chave.
async function atendimentoAutorizado(req, atendimentoId) {
  if (req.pacienteId) return atendimentoDoPaciente(req.pacienteId, atendimentoId);
  if (req.chaveAtendimentoId && req.chaveAtendimentoId === atendimentoId) {
    const { rows } = await pool.query('SELECT * FROM fila_atendimentos WHERE id=$1 LIMIT 1', [atendimentoId]);
    return rows[0] || null;
  }
  return null;
}

function installChatExperience(app) {
  if (app.locals.__chatExperienceInstalled) return;
  app.locals.__chatExperienceInstalled = true;

  // Este preload registra rotas antes do middleware CORS de server.js.
  // Autoriza apenas os frontends oficiais para que painel e paciente
  // consigam ler as respostas do chat no navegador.
  const origensPermitidas = new Set([
    'https://consultaja24h.com.br',
    'https://www.consultaja24h.com.br',
    'https://painel.consultaja24h.com.br',
  ]);
  app.use((req, res, next) => {
    const origem = req.get('origin');
    if (origem && origensPermitidas.has(origem)) {
      res.set('Access-Control-Allow-Origin', origem);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.vary('Origin');
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
      res.set('Access-Control-Allow-Headers', req.get('access-control-request-headers') || 'Authorization, Content-Type');
      return res.sendStatus(204);
    }
    return next();
  });

  // Mantém o endpoint legado do painel, mas devolve também os metadados de
  // resposta/visualização. Como este preload é registrado antes do server.js,
  // esta rota atende o painel sem exigir mudanças no contrato existente.
  app.get('/api/chat/:atendimentoId', async (req, res, next) => {
    try {
      noStore(res);
      res.set('X-Chat-History-Version', '2026-08-24-preload-cors-nostore');
      await ensureChatSchema();
      const atendimentoId = Number(req.params.atendimentoId);
      if (!atendimentoId) return next();

      const raw = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      let decoded = null;
      if (raw) {
        try { decoded = jwt.verify(raw, process.env.JWT_SECRET || ''); } catch {}
      }

      const acessoChat = await acessoAtendimento.avaliar(req, atendimentoId);
      if (!acessoChat.ok) {
        registrarNegado(req, 'GET /api/chat/:id', atendimentoId, acessoChat.motivo);
        return res.status(401).json({ ok: false, code: 'ACESSO_NECESSARIO', error: 'Confirme seu acesso para ver esta conversa.' });
      }
      if (acessoChat.chaveNova) exporChave(res, atendimentoId, acessoChat.chaveNova);

      if (ehTokenMedico(decoded)) {
        await pool.query(
          `UPDATE mensagens
              SET lido_medico_em = COALESCE(lido_medico_em, NOW())
            WHERE atendimento_id=$1 AND autor='paciente'`,
          [atendimentoId],
        );
      }

      const { rows } = await pool.query(
        `SELECT id, atendimento_id, autor, texto, arquivo_url, arquivo_tipo, arquivo_nome,
                criado_em, reply_to_id, lido_paciente_em, lido_medico_em
           FROM mensagens
          WHERE atendimento_id=$1
          ORDER BY criado_em ASC, id ASC`,
        [atendimentoId],
      );
      return res.json({ ok: true, mensagens: rows });
    } catch (error) {
      console.error('[CHAT-LEGACY-V2]', error);
      return next();
    }
  });

  app.get('/api/paciente/atendimento/:id/chat-v2', authPacienteOuChave, async (req, res) => {
    try {
      noStore(res);
      await ensureChatSchema();
      const atendimentoId = Number(req.params.id);
      if (!atendimentoId) return res.status(400).json({ ok: false, error: 'Atendimento inválido' });
      const atendimento = await atendimentoAutorizado(req, atendimentoId);
      if (!atendimento) return res.status(404).json({ ok: false, error: 'Atendimento não encontrado' });
      if (!['confirmado','isento_admin'].includes(String(atendimento.pagamento_status || '').toLowerCase())) {
        return res.status(402).json({ ok: false, error: 'Pagamento confirmado é necessário para acessar esta consulta.' });
      }

      await pool.query(
        `UPDATE mensagens
            SET lido_paciente_em = COALESCE(lido_paciente_em, NOW())
          WHERE atendimento_id=$1 AND autor='medico'`,
        [atendimentoId],
      );

      const { rows } = await pool.query(
        `SELECT id, atendimento_id, autor, texto, arquivo_url, arquivo_tipo, arquivo_nome,
                criado_em, reply_to_id, lido_paciente_em, lido_medico_em
           FROM mensagens
          WHERE atendimento_id=$1
          ORDER BY criado_em ASC, id ASC`,
        [atendimentoId],
      );

      return res.json({
        ok: true,
        atendimento: {
          id: atendimento.id,
          status: await statusChat(pool,atendimento),
          medico_nome: atendimento.medico_nome || null,
        },
        mensagens: rows,
      });
    } catch (error) {
      console.error('[CHAT-V2-GET]', error);
      return res.status(500).json({ ok: false, error: 'Não foi possível carregar a conversa.' });
    }
  });

  app.post('/api/paciente/atendimento/:id/chat-v2', express.json({ limit: '1mb' }), authPacienteOuChave, async (req, res) => {
    try {
      noStore(res);
      await ensureChatSchema();
      const atendimentoId = Number(req.params.id);
      const texto = String(req.body?.texto || '').trim().slice(0, 3000);
      const replyToId = req.body?.reply_to_id ? Number(req.body.reply_to_id) : null;
      if (!atendimentoId || !texto) return res.status(400).json({ ok: false, error: 'Mensagem vazia' });

      const atendimento = await atendimentoAutorizado(req, atendimentoId);
      if (!atendimento) return res.status(404).json({ ok: false, error: 'Atendimento não encontrado' });
      if (!['confirmado','isento_admin'].includes(String(atendimento.pagamento_status || '').toLowerCase())) {
        return res.status(402).json({ ok: false, error: 'Pagamento confirmado é necessário para acessar esta consulta.' });
      }
      if (String(atendimento.tipo || '').toLowerCase().startsWith('renovacao_')) {
        return res.status(403).json({ ok: false, error: 'Renovação de receita não possui chat. A solicitação será analisada com a documentação enviada.' });
      }
      if ((await statusChat(pool,atendimento)) !== 'assumido' || !atendimento.medico_id) {
        return res.status(409).json({ ok: false, error: 'Este atendimento não está mais disponível para novas mensagens.' });
      }

      if (replyToId) {
        const alvo = await pool.query(
          'SELECT id FROM mensagens WHERE id=$1 AND atendimento_id=$2 LIMIT 1',
          [replyToId, atendimentoId],
        );
        if (!alvo.rowCount) return res.status(400).json({ ok: false, error: 'Mensagem respondida não encontrada.' });
      }

      const { rows } = await pool.query(
        `INSERT INTO mensagens
          (atendimento_id, autor, autor_id, texto, arquivo_url, arquivo_tipo, reply_to_id)
         VALUES ($1, 'paciente', $2, $3, NULL, NULL, $4)
         RETURNING id, atendimento_id, autor, texto, arquivo_url, arquivo_tipo, arquivo_nome,
                   criado_em, reply_to_id, lido_paciente_em, lido_medico_em`,
        [atendimentoId, req.pacienteId || null, texto, replyToId],
      );
      return res.json({ ok: true, mensagem: rows[0] });
    } catch (error) {
      console.error('[CHAT-V2-SEND]', error);
      return res.status(500).json({ ok: false, error: 'Não foi possível enviar a mensagem.' });
    }
  });
}

const originalInit = express.application.init;
express.application.init = function patchedChatExperienceInit(...args) {
  const result = originalInit.apply(this, args);
  installChatExperience(this);
  return result;
};
