import express from 'express';
import { phoneProof } from "./renovacao-inteligente.js";
import pg from 'pg';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { canaisDisponiveis, canalPedido, decidirAcessoPorTelefone, enviarCodigoSms, enviarCodigoWhatsapp, mascararTelefone } from './otp-telefone.js';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

// Índices por celular normalizado: a busca de histórico no login fazia varredura completa da fila.
(async () => {
  for (const sql of [
    `CREATE INDEX IF NOT EXISTS idx_fila_tel_norm ON fila_atendimentos ((RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11)))`,
    `CREATE INDEX IF NOT EXISTS idx_pacientes_tel_norm ON pacientes ((RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11)))`,
  ]) {
    await pool.query(sql).catch((e) => console.warn('[OTP-INDICE]', e.message));
  }
})();


const OTP_TTL_MINUTES = 5;
const OTP_MAX_ATTEMPTS = 6;
const OTP_MAX_SENDS_10_MIN = 4;
// Use a synthetic phone for store review so a real patient's number is never reserved.
const APP_REVIEW_PHONE = process.env.APP_REVIEW_PHONE || '98900000000';
const LEGACY_APP_REVIEW_PHONE = '98991344646';
const APP_REVIEW_CODE = '246810';
const APP_REVIEW_NAME = 'Apple Review Patient';
const APP_REVIEW_PATIENT_ID = Number(process.env.APP_REVIEW_PATIENT_ID || '5');
const JSON_BODY = express.json({ limit: '32kb' });
// These routes are installed before the application's global middleware.
function otpWebCors(req, res, next) {
  const origin = req.get('Origin');
  if (origin === 'https://consultaja24h.com.br' || origin === 'https://www.consultaja24h.com.br') {
    res.set('Access-Control-Allow-Origin', origin);
    res.vary('Origin');
  }
  res.set('Cache-Control', 'no-store');
  next();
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

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase().slice(0, 254);
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function maskEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@');
  if (!local || !domain) return '';
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(3, Math.min(8, local.length - visible.length)))}@${domain}`;
}

function hashOtp(code, challengeId) {
  return createHash('sha256').update(`${challengeId}:${code}:${process.env.JWT_SECRET || ''}`).digest('hex');
}

function safeHashEquals(a, b) {
  try {
    const aa = Buffer.from(String(a || ''), 'hex');
    const bb = Buffer.from(String(b || ''), 'hex');
    return aa.length === bb.length && aa.length > 0 && timingSafeEqual(aa, bb);
  } catch {
    return false;
  }
}

async function migrateLegacyReviewIdentity() {
  if (APP_REVIEW_PHONE === LEGACY_APP_REVIEW_PHONE) return;

  // The old review credential reused a real person's phone. Move only the
  // unmistakable App Review/demo records to the synthetic review identity.
  await pool.query(
    `UPDATE pacientes
        SET tel=$2
      WHERE RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11)=$1
        AND (
          LOWER(COALESCE(nome,'')) IN ('review patient','apple review patient')
          OR LOWER(COALESCE(email,''))='promosyuri@gmail.com'
        )`,
    [LEGACY_APP_REVIEW_PHONE, APP_REVIEW_PHONE],
  ).catch((error) => console.warn('[PACIENTE-OTP] Falha ao migrar conta antiga de review:', error.message));

  await pool.query(
    `UPDATE fila_atendimentos f
        SET tel=$2
      WHERE RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11)=$1
        AND (
          COALESCE(LOWER(f.pagamento_metodo),'') IN ('beta_test','admin_manual')
          OR LOWER(COALESCE(f.nome,'')) IN ('review patient','app review patient')
        )`,
    [LEGACY_APP_REVIEW_PHONE, APP_REVIEW_PHONE],
  ).catch((error) => console.warn('[PACIENTE-OTP] Falha ao migrar histórico antigo de review:', error.message));
}

async function ensureOtpTable() {
  await migrateLegacyReviewIdentity();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS paciente_otp_desafios (
      id UUID PRIMARY KEY,
      telefone TEXT NOT NULL,
      email TEXT NOT NULL,
      cpf TEXT,
      nome TEXT,
      codigo_hash TEXT NOT NULL,
      expira_em TIMESTAMPTZ NOT NULL,
      tentativas INTEGER NOT NULL DEFAULT 0,
      consumido_em TIMESTAMPTZ,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Código pelo celular (WhatsApp/SMS): o desafio pode não ter e-mail, e o paciente também.
  // Cada ajuste falha sozinho: o login por e-mail nunca pode parar por causa deles.
  for (const sql of [
    `ALTER TABLE paciente_otp_desafios ADD COLUMN IF NOT EXISTS canal TEXT NOT NULL DEFAULT 'email'`,
    `ALTER TABLE paciente_otp_desafios ALTER COLUMN email DROP NOT NULL`,
    `ALTER TABLE pacientes ALTER COLUMN email DROP NOT NULL`,
  ]) {
    await pool.query(sql).catch((e) => console.warn('[PACIENTE-OTP] ajuste de tabela:', e.message));
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_paciente_otp_tel ON paciente_otp_desafios(telefone, criado_em DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_paciente_otp_expira ON paciente_otp_desafios(expira_em)`);
}

let tableReady;
function otpTableReady() {
  if (!tableReady) tableReady = ensureOtpTable().catch((error) => {
    tableReady = null;
    throw error;
  });
  return tableReady;
}

async function cleanupExpiredChallenges() {
  await pool.query(`DELETE FROM paciente_otp_desafios WHERE expira_em < NOW() - INTERVAL '1 day'`).catch(() => {});
}

async function assertSendRate(phone) {
  await otpTableReady();
  const result = await pool.query(
    `SELECT COUNT(*)::int AS total
       FROM paciente_otp_desafios
      WHERE telefone=$1
        AND criado_em > NOW() - INTERVAL '10 minutes'`,
    [phone],
  );
  if (Number(result.rows[0]?.total || 0) >= OTP_MAX_SENDS_10_MIN) {
    const error = new Error('Muitos códigos solicitados. Aguarde alguns minutos e tente novamente.');
    error.statusCode = 429;
    throw error;
  }
}

async function findPatientByPhone(phone) {
  // O número sintético é reservado a uma única conta, mesmo se houver registros legados duplicados.
  if (phone === APP_REVIEW_PHONE) {
    if (!Number.isSafeInteger(APP_REVIEW_PATIENT_ID) || APP_REVIEW_PATIENT_ID <= 0) throw new Error('Conta Review não configurada');
    const result = await pool.query(
      `SELECT id, nome, email, cpf, tel FROM pacientes
        WHERE id=$1 AND RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11)=$2 LIMIT 1`,
      [APP_REVIEW_PATIENT_ID, phone],
    );
    if (!result.rows[0]) throw new Error('Conta Review indisponível');
    return result.rows[0];
  }
  const result = await pool.query(
    `SELECT id, nome, email, cpf, tel
       FROM pacientes
      WHERE RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11) = $1
      ORDER BY id DESC
      LIMIT 1`,
    [phone],
  );
  return result.rows[0] || null;
}

function linkableHistoryFilter(alias = 'f') {
  return `
    AND COALESCE(LOWER(${alias}.pagamento_metodo),'') NOT IN ('beta_test','admin_manual')
    AND COALESCE(LOWER(${alias}.status),'') NOT IN ('pagamento_pendente','triagem','cancelado','expirado','arquivado')
    AND COALESCE(LOWER(${alias}.pagamento_status),'') <> 'pendente'
  `;
}

async function findHistoryIdentity(phone) {
  const result = await pool.query(
    `SELECT
       NULLIF(TRIM(COALESCE(f.nome,'')), '') AS nome,
       NULLIF(regexp_replace(COALESCE(f.cpf,''), '\\D', '', 'g'), '') AS cpf
       FROM fila_atendimentos f
      WHERE RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11) = $1
        ${linkableHistoryFilter('f')}
      ORDER BY COALESCE(NULLIF((f.criado_em)::text,'')::timestamptz, NOW()) DESC
      LIMIT 1`,
    [phone],
  );
  return result.rows[0] || null;
}

async function historyHasCpf(phone, cpf) {
  if (!cpf) return false;
  const result = await pool.query(
    `SELECT 1
       FROM fila_atendimentos f
      WHERE RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11) = $1
        ${linkableHistoryFilter('f')}
        AND (
          regexp_replace(COALESCE(f.cpf,''), '\\D', '', 'g') = $2
          OR regexp_replace(COALESCE(f.pagador_cpf,''), '\\D', '', 'g') = $2
        )
      LIMIT 1`,
    [phone, cpf],
  );
  return result.rowCount > 0;
}

async function phoneHasHistory(phone) {
  const result = await pool.query(
    `SELECT 1
       FROM fila_atendimentos f
      WHERE RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11) = $1
        ${linkableHistoryFilter('f')}
      LIMIT 1`,
    [phone],
  );
  return result.rowCount > 0;
}

async function sendOtpEmail(email, code) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY não configurada');

  const from = process.env.RESEND_DEFAULT_FROM || 'ConsultaJá24h <contato@consultaja24h.com.br>';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [email],
      subject: `${code} é seu código de acesso | ConsultaJá24h`,
      text: `Seu código de acesso à ConsultaJá24h é ${code}. Ele expira em ${OTP_TTL_MINUTES} minutos. Se você não solicitou este acesso, ignore este e-mail.`,
      html: `<div style="font-family:Arial,sans-serif;background:#07100f;padding:32px 18px;color:#14201d"><div style="max-width:520px;margin:auto;background:#fff;border-radius:18px;padding:28px"><div style="font-size:14px;font-weight:700;color:#16c783;margin-bottom:12px">ConsultaJá24h</div><h1 style="font-size:22px;margin:0 0 10px">Seu código de acesso</h1><div style="font-size:34px;font-weight:800;letter-spacing:8px;margin:22px 0;color:#07100f">${code}</div><p style="color:#4b5563;line-height:1.5">Digite este código no app. Ele expira em ${OTP_TTL_MINUTES} minutos.</p><p style="color:#8a97a6;font-size:12px;margin-top:24px">Se você não solicitou este acesso, ignore este e-mail.</p></div></div>`,
      tags: [{ name: 'tipo', value: 'otp_paciente' }],
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data?.id) {
    throw new Error(data?.message || data?.error || `Falha ao enviar e-mail (${response.status})`);
  }
}

async function createChallenge({ phone, email, cpf = '', name = '', canal = 'email' }) {
  await otpTableReady();
  await assertSendRate(phone);
  cleanupExpiredChallenges();

  const id = randomUUID();
  const isAppReview = normalizePhone(phone) === APP_REVIEW_PHONE;
  if (isAppReview) {
    // Keep the dedicated review identity professional and start every fresh login
    // without a stale demo consultation blocking the reviewer.
    await pool.query(
      `UPDATE pacientes SET nome=$2
         WHERE RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11)=$1 AND id=$3`,
      [APP_REVIEW_PHONE, APP_REVIEW_NAME, APP_REVIEW_PATIENT_ID],
    ).catch(() => {});
    await pool.query(
      `UPDATE fila_atendimentos f
          SET status='arquivado'
        WHERE RIGHT(regexp_replace(COALESCE(f.tel,''), '\\D', '', 'g'), 11)=$1
          AND COALESCE(f.pagamento_metodo,'')='beta_test'
          AND COALESCE(LOWER(f.status),'') NOT IN ('encerrado','finalizado','finalizada','concluido','concluído','cancelado','expirado','arquivado')`,
      [APP_REVIEW_PHONE],
    ).catch(() => {});
    console.log('[PACIENTE-OTP] App Review account reset para uma sessão limpa.');
  }
  const code = isAppReview
    ? APP_REVIEW_CODE
    : String(randomInt(0, 1_000_000)).padStart(6, '0');
  const codeHash = hashOtp(code, id);

  await pool.query(
    `INSERT INTO paciente_otp_desafios
      (id, telefone, email, cpf, nome, codigo_hash, expira_em, canal)
     VALUES ($1,$2,$3,$4,$5,$6,NOW() + ($7 || ' minutes')::interval,$8)`,
    [id, phone, email || null, cpf || null, name || null, codeHash, String(OTP_TTL_MINUTES), canal],
  );

  if (isAppReview) {
    console.log('[PACIENTE-OTP] App Review challenge criado com código fixo para a conta dedicada.');
    return id;
  }

  try {
    if (canal === 'whatsapp') await enviarCodigoWhatsapp({ telefone: phone, codigo: code });
    else if (canal === 'sms') await enviarCodigoSms({ telefone: phone, codigo: code });
    else await sendOtpEmail(email, code);
  } catch (error) {
    await pool.query(`DELETE FROM paciente_otp_desafios WHERE id=$1`, [id]).catch(() => {});
    throw error;
  }

  return id;
}

async function findPatientByCpf(cpf) {
  if (!cpf || cpf.length !== 11) return null;
  const result = await pool.query(
    `SELECT id, nome, email, cpf, tel FROM pacientes
      WHERE regexp_replace(COALESCE(cpf,''), '\\D', '', 'g') = $1
      ORDER BY id ASC LIMIT 1`,
    [cpf],
  );
  return result.rows[0] || null;
}

// Paciente confirmado pelo próprio celular (WhatsApp/SMS). Nunca junta contas pelo e-mail informado,
// porque esse e-mail não foi confirmado: só pelo celular ou pelo CPF de um cadastro sem outro celular.
async function ensurePatientByPhoneChannel({ phone, email, cpf, name }) {
  const porTelefone = await findPatientByPhone(phone);
  if (porTelefone) return porTelefone;
  const porCpf = await findPatientByCpf(cpf);
  if (porCpf) {
    const telCadastro = normalizePhone(porCpf.tel);
    if (telCadastro && telCadastro !== phone) throw new Error('CPF vinculado a outro celular');
    await pool.query(`UPDATE pacientes SET tel=$2 WHERE id=$1`, [porCpf.id, phone]);
    const atualizado = await pool.query(`SELECT id,nome,email,cpf,tel FROM pacientes WHERE id=$1`, [porCpf.id]);
    return atualizado.rows[0];
  }
  let emailLivre = null;
  if (email && validEmail(email)) {
    const usado = await pool.query(`SELECT 1 FROM pacientes WHERE LOWER(email)=LOWER($1) LIMIT 1`, [email]);
    if (!usado.rowCount) emailLivre = email;
  }
  const passwordHash = await bcrypt.hash(randomUUID() + randomUUID(), 10);
  const inserted = await pool.query(
    `INSERT INTO pacientes (nome,email,senha_hash,cpf,tel)
     VALUES ($1,$2,$3,NULLIF($4,''),$5)
     RETURNING id,nome,email,cpf,tel`,
    [name || 'Paciente', emailLivre, passwordHash, cpf || '', phone],
  );
  return inserted.rows[0];
}

async function ensurePatient({ phone, email, cpf, name }) {
  let patient = await findPatientByPhone(phone);
  if (patient) return patient;

  const byEmail = await pool.query(
    `SELECT id, nome, email, cpf, tel FROM pacientes WHERE LOWER(email)=LOWER($1) LIMIT 1`,
    [email],
  );
  if (byEmail.rows[0]) {
    patient = byEmail.rows[0];
    await pool.query(
      `UPDATE pacientes
          SET tel = COALESCE(NULLIF(tel,''), $2),
              cpf = COALESCE(NULLIF(cpf,''), NULLIF($3,'')),
              nome = CASE WHEN NULLIF(TRIM(nome),'') IS NULL THEN $4 ELSE nome END
        WHERE id=$1`,
      [patient.id, phone, cpf || '', name || 'Paciente'],
    );
    const refreshed = await pool.query(`SELECT id,nome,email,cpf,tel FROM pacientes WHERE id=$1`, [patient.id]);
    return refreshed.rows[0];
  }

  const randomPassword = randomUUID() + randomUUID();
  const passwordHash = await bcrypt.hash(randomPassword, 10);
  const inserted = await pool.query(
    `INSERT INTO pacientes (nome,email,senha_hash,cpf,tel)
     VALUES ($1,$2,$3,NULLIF($4,''),$5)
     RETURNING id,nome,email,cpf,tel`,
    [name || 'Paciente', email, passwordHash, cpf || '', phone],
  );
  return inserted.rows[0];
}


// Login com Google: o Google prova a posse do e-mail, o mesmo que o código por e-mail prova hoje.
const googleLoginClient = new OAuth2Client();
function googleLoginAudiences() {
  return String(process.env.GOOGLE_LOGIN_CLIENT_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

async function verifyGoogleCredential(credential) {
  const audience = googleLoginAudiences();
  if (!audience.length) {
    const error = new Error('Login com Google indisponível');
    error.statusCode = 503;
    throw error;
  }
  const ticket = await googleLoginClient.verifyIdToken({ idToken: String(credential || ''), audience });
  const payload = ticket.getPayload() || {};
  const email = normalizeEmail(payload.email);
  if (!email || payload.email_verified !== true || !validEmail(email)) {
    const error = new Error('Conta Google sem e-mail verificado');
    error.statusCode = 401;
    throw error;
  }
  return { email, name: String(payload.name || '').trim().slice(0, 120) };
}

async function findPatientByEmail(email) {
  const result = await pool.query(
    `SELECT id, nome, email, cpf, tel FROM pacientes WHERE LOWER(email)=LOWER($1) ORDER BY id DESC LIMIT 1`,
    [email],
  );
  return result.rows[0] || null;
}

function issuePatientToken(patient) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET não configurada');
  return jwt.sign({ id: patient.id, tipo: 'paciente' }, secret, { expiresIn: '30d' });
}

// Limite de CPF errado por celular (evita tentar CPFs até acertar). Memória do processo: some no deploy.
const CPF_ERRADO_MAX = 5;
const CPF_ERRADO_JANELA_MS = 15 * 60 * 1000;
const cpfErrado = new Map();
function cpfBloqueado(phone) {
  const r = cpfErrado.get(phone);
  if (!r || Date.now() - r.inicio > CPF_ERRADO_JANELA_MS) return false;
  return r.total >= CPF_ERRADO_MAX;
}
function registrarCpfErrado(phone) {
  const agora = Date.now();
  const r = cpfErrado.get(phone);
  if (!r || agora - r.inicio > CPF_ERRADO_JANELA_MS) cpfErrado.set(phone, { inicio: agora, total: 1 });
  else r.total += 1;
  if (cpfErrado.size > 5000) for (const [k, v] of cpfErrado) if (agora - v.inicio > CPF_ERRADO_JANELA_MS) cpfErrado.delete(k);
}

function installMobileOtpRoutes(app) {
  if (app.locals.__mobileOtpInstalled) return;
  app.locals.__mobileOtpInstalled = true;
  // Rotas do paciente instaladas antes do CORS global respondiam sem Access-Control-Allow-Origin,
  // e a área do paciente no site não conseguia ler histórico e documentos.
  app.use('/api/paciente', otpWebCors);

  app.post('/api/paciente/google', otpWebCors, JSON_BODY, async (req, res) => {
    try {
      const google = await verifyGoogleCredential(req.body?.credential);

      // 1) E-mail já cadastrado: entra direto.
      const existing = await findPatientByEmail(google.email);
      if (existing) {
        return res.json({ ok: true, token: issuePatientToken(existing), paciente: existing });
      }

      // 2) Primeiro acesso com Google: vincula ao celular, com as mesmas regras do código por e-mail.
      const phone = normalizePhone(req.body?.telefone);
      if (phone.length < 10) {
        return res.json({ ok: true, precisa_dados: true, precisa_cpf: false, email_mascarado: maskEmail(google.email) });
      }
      const byPhone = await findPatientByPhone(phone);
      if (byPhone?.email && normalizeEmail(byPhone.email) !== google.email) {
        return res.status(409).json({
          ok: false,
          error: 'Este celular já está ligado a outro e-mail. Entre pelo código enviado ao e-mail cadastrado.',
        });
      }
      const hasHistory = await phoneHasHistory(phone);
      const cpf = normalizeCpf(req.body?.cpf);
      if (hasHistory && cpf.length !== 11) {
        return res.json({ ok: true, precisa_dados: true, precisa_cpf: true, email_mascarado: maskEmail(google.email) });
      }
      if (hasHistory && !(await historyHasCpf(phone, cpf))) {
        return res.status(403).json({ ok: false, error: 'O CPF não confere com os dados dos atendimentos vinculados a este celular.' });
      }

      const history = hasHistory ? await findHistoryIdentity(phone) : null;
      let patient;
      if (byPhone) {
        await pool.query(`UPDATE pacientes SET email = COALESCE(NULLIF(email,''), $2) WHERE id=$1`, [byPhone.id, google.email]);
        patient = (await pool.query(`SELECT id,nome,email,cpf,tel FROM pacientes WHERE id=$1`, [byPhone.id])).rows[0];
      } else {
        patient = await ensurePatient({
          phone,
          email: google.email,
          cpf: cpf || normalizeCpf(history?.cpf),
          name: history?.nome || google.name || 'Paciente',
        });
      }
      return res.json({ ok: true, token: issuePatientToken(patient), paciente: patient });
    } catch (error) {
      const status = Number(error?.statusCode) || (/token|audience|signature|expired|jwt/i.test(String(error?.message)) ? 401 : 500);
      if (status >= 500) console.error('[PACIENTE-GOOGLE]', error);
      return res.status(status).json({
        ok: false,
        error: status === 401 ? 'Não foi possível confirmar sua conta Google. Tente novamente.'
          : status === 503 ? error.message
          : 'Não foi possível entrar agora. Tente novamente.',
      });
    }
  });

  // Quais canais de código estão ligados (o app mostra só esses).
  app.get('/api/paciente/otp/canais', otpWebCors, (req, res) => {
    res.json({ ok: true, canais: canaisDisponiveis() });
  });

  app.post('/api/paciente/otp/solicitar', otpWebCors, JSON_BODY, async (req, res) => {
    try {
      await otpTableReady();
      const phone = normalizePhone(req.body?.telefone);
      const suppliedEmail = normalizeEmail(req.body?.email);
      const suppliedCpf = normalizeCpf(req.body?.cpf);

      if (phone.length < 10) return res.status(400).json({ ok: false, error: 'Celular inválido' });

      // Código pelo celular. Sem "canal" (versões antigas do app), segue o fluxo por e-mail abaixo.
      const canal = canalPedido(req.body?.canal);
      if (canal === null) return res.status(400).json({ ok: false, error: 'Este canal não está disponível agora.' });
      if (canal === 'whatsapp' || canal === 'sms') {
        if (cpfBloqueado(phone)) return res.status(429).json({ ok: false, error: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' });
        const pacientePorTelefone = await findPatientByPhone(phone);
        // Número reciclado ou de outra pessoa: quem chega pelo celular precisa saber o CPF do cadastro.
        const cpfCadastro = normalizeCpf(pacientePorTelefone?.cpf);
        if (pacientePorTelefone && cpfCadastro.length === 11) {
          if (!suppliedCpf) return res.json({ ok: true, precisa_dados: true, precisa_cpf: true, email_opcional: true });
          if (suppliedCpf !== cpfCadastro) {
            registrarCpfErrado(phone);
            return res.status(403).json({ ok: false, error: 'O CPF não confere com o cadastro deste celular.' });
          }
        }
        const temHistorico = pacientePorTelefone ? false : await phoneHasHistory(phone);
        const decisao = decidirAcessoPorTelefone({
          pacientePorTelefone,
          temHistorico,
          cpfInformado: suppliedCpf,
          cpfConfereHistorico: temHistorico && suppliedCpf ? await historyHasCpf(phone, suppliedCpf) : false,
          pacientePorCpf: pacientePorTelefone ? null : await findPatientByCpf(suppliedCpf),
          telefone: phone,
        });
        if (decisao.acao === 'pedir_dados') return res.json({ ok: true, precisa_dados: true, precisa_cpf: true, email_opcional: true });
        if (decisao.acao === 'erro') {
          if (decisao.status === 403) registrarCpfErrado(phone);
          return res.status(decisao.status).json({ ok: false, error: decisao.erro });
        }
        if (decisao.acao === 'usar_email_do_cadastro') {
          const p = decisao.paciente;
          const challengeId = await createChallenge({ phone: normalizePhone(p.tel), email: normalizeEmail(p.email), cpf: normalizeCpf(p.cpf), name: p.nome || '' });
          return res.json({ ok: true, challenge_id: challengeId, canal: 'email', email_mascarado: maskEmail(p.email), aviso: 'Este CPF já tem cadastro com outro celular. Enviamos o código para o e-mail desse cadastro.' });
        }
        const p = decisao.paciente;
        const history = p ? null : await findHistoryIdentity(phone);
        const challengeId = await createChallenge({
          phone,
          email: p ? normalizeEmail(p.email) : suppliedEmail,
          cpf: p ? normalizeCpf(p.cpf) : suppliedCpf,
          name: p?.nome || history?.nome || '',
          canal,
        });
        return res.json({ ok: true, challenge_id: challengeId, canal, destino_mascarado: mascararTelefone(phone), tem_email: Boolean(p?.email) });
      }

      const patient = await findPatientByPhone(phone);
      if (patient?.email) {
        const challengeId = await createChallenge({
          phone,
          email: normalizeEmail(patient.email),
          cpf: normalizeCpf(patient.cpf),
          name: patient.nome || '',
        });
        return res.json({ ok: true, challenge_id: challengeId, email_mascarado: maskEmail(patient.email) });
      }

      const hasHistory = await phoneHasHistory(phone);
      if (!suppliedEmail || !suppliedCpf) {
        return res.json({ ok: true, precisa_dados: true, precisa_cpf: hasHistory });
      }
      if (!validEmail(suppliedEmail)) return res.status(400).json({ ok: false, error: 'E-mail inválido' });
      if (suppliedCpf.length !== 11) return res.status(400).json({ ok: false, error: 'CPF inválido' });

      if (hasHistory && !(await historyHasCpf(phone, suppliedCpf))) {
        return res.status(403).json({ ok: false, error: 'O CPF não confere com os dados dos atendimentos vinculados a este celular.' });
      }

      const history = await findHistoryIdentity(phone);
      const challengeId = await createChallenge({
        phone,
        email: suppliedEmail,
        cpf: suppliedCpf,
        name: history?.nome || '',
      });
      return res.json({ ok: true, challenge_id: challengeId, email_mascarado: maskEmail(suppliedEmail) });
    } catch (error) {
      console.error('[PACIENTE-OTP] solicitar:', error);
      const status = Number(error?.statusCode) || 500;
      return res.status(status).json({
        ok: false,
        error: status === 429 ? error.message : 'Não foi possível enviar o código agora. Tente novamente.',
      });
    }
  });

  app.post('/api/paciente/otp/verificar', otpWebCors, JSON_BODY, async (req, res) => {
    try {
      await otpTableReady();
      const challengeId = String(req.body?.challenge_id || '').trim();
      const code = digits(req.body?.codigo).slice(0, 6);
      if (!challengeId || code.length !== 6) {
        return res.status(400).json({ ok: false, error: 'Código inválido' });
      }

      const result = await pool.query(
        `SELECT * FROM paciente_otp_desafios WHERE id=$1 LIMIT 1`,
        [challengeId],
      );
      const challenge = result.rows[0];
      if (!challenge || challenge.consumido_em || new Date(challenge.expira_em).getTime() < Date.now()) {
        return res.status(401).json({ ok: false, error: 'Código expirado. Solicite um novo.' });
      }
      if (Number(challenge.tentativas || 0) >= OTP_MAX_ATTEMPTS) {
        return res.status(429).json({ ok: false, error: 'Muitas tentativas. Solicite um novo código.' });
      }

      const received = hashOtp(code, challengeId);
      if (!safeHashEquals(challenge.codigo_hash, received)) {
        await pool.query(`UPDATE paciente_otp_desafios SET tentativas=tentativas+1 WHERE id=$1`, [challengeId]);
        return res.status(401).json({ ok: false, error: 'Código incorreto' });
      }
      // Uso único mesmo com duas confirmações simultâneas: só a primeira consome o código.
      const consumo = await pool.query(
        `UPDATE paciente_otp_desafios SET consumido_em=NOW()
          WHERE id=$1 AND consumido_em IS NULL AND expira_em > NOW() AND tentativas < $2
          RETURNING id`,
        [challengeId, OTP_MAX_ATTEMPTS],
      );
      if (!consumo.rowCount) return res.status(401).json({ ok: false, error: 'Código expirado. Solicite um novo.' });

      const dadosPaciente = {
        phone: challenge.telefone,
        email: challenge.email,
        cpf: normalizeCpf(challenge.cpf),
        name: challenge.nome || 'Paciente',
      };
      const patient = (challenge.canal === 'whatsapp' || challenge.canal === 'sms')
        ? await ensurePatientByPhoneChannel(dadosPaciente)
        : await ensurePatient(dadosPaciente);

      if (normalizePhone(challenge.telefone) === APP_REVIEW_PHONE) {
        if (Number(patient.id) !== APP_REVIEW_PATIENT_ID) return res.status(403).json({ok:false,error:'Conta Review indisponível'});
        await pool.query('UPDATE pacientes SET nome=$2 WHERE id=$1', [patient.id, APP_REVIEW_NAME]);
        patient.nome = APP_REVIEW_NAME;
      }

      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('JWT_SECRET não configurada');
      const verifiedPhone = ['whatsapp','sms'].includes(challenge.canal) && normalizePhone(challenge.telefone)!==APP_REVIEW_PHONE;
      const token = jwt.sign({ id: patient.id, tipo: 'paciente',
        ...(verifiedPhone ? { telefone_verificado_hash: phoneProof(challenge.telefone,secret), telefone_verificado_em: Date.now() } : {})
      }, secret, { expiresIn: '30d' });
      return res.json({ ok: true, token, paciente: patient });
    } catch (error) {
      console.error('[PACIENTE-OTP] verificar:', error);
      return res.status(500).json({ ok: false, error: 'Não foi possível validar o código agora. Tente novamente.' });
    }
  });
}

const originalInit = express.application.init;
express.application.init = function patchedInit(...args) {
  const result = originalInit.apply(this, args);
  installMobileOtpRoutes(this);
  return result;
};
