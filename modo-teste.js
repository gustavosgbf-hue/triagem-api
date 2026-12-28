// Ambiente de Testes (modo teste) do painel administrativo.
//
// Isolamento por construção:
//  - Atendimentos fictícios vivem SOMENTE em modo_teste_atendimentos / modo_teste_mensagens.
//    Nada é gravado em fila_atendimentos, mensagens, pacientes, pagamentos, repasses,
//    margens, planilhas ou tabelas de notificação. Por isso nenhuma fila, indicador,
//    relatório, conversão (Google/Meta) ou automação consegue enxergá-los.
//  - Para reaproveitar as mesmas telas do painel e do paciente, o atendimento fictício é
//    exposto com ID NEGATIVO (ex.: -17). As rotas usadas por essas telas são interceptadas
//    antes das rotas reais quando o ID é negativo; IDs positivos seguem intocados.
//    Mesmo que algo escapasse, as rotas reais não encontram ID negativo (SERIAL > 0).
//  - Lado médico: somente a conta administradora (e-mail fixo + médico ativo no banco).
//  - Lado paciente: somente quem tem a chave aleatória do atendimento fictício.
//  - Memed: apenas ambiente de homologação, com prescritor fictício (sem CPF real).
//  - Nenhum e-mail, SMS, WhatsApp, push, cobrança, Sheets ou Google Ads é acionado.
import multer from "multer";
import { randomUUID } from "node:crypto";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import express from "express";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { readFile } from "node:fs/promises";
import { ehTokenMedico } from "./auth-tokens.js";

export const ADMIN_EMAIL_PADRAO = "gustavosgbf@gmail.com";
export const MEMED_HOMOLOG_API_URL = "https://integrations.api.memed.com.br/v1";
export const MEMED_HOMOLOG_SCRIPT_URL =
  "https://integrations.memed.com.br/modulos/plataforma.sinapse-prescricao/build/sinapse-prescricao.min.js";
// Par de chaves FIXO e PÚBLICO do ambiente de homologação, publicado na documentação
// oficial da Memed (doc.memed.com.br/integracao-rapida). Não é credencial de produção.
const MEMED_HOMOLOG_API_KEY_PUBLICA = "iJGiB4kjDGOLeDFPWMG3no9VnN7Abpqe3w1jEFm6olkhkZD6oSfSmYCm";
const MEMED_HOMOLOG_SECRET_KEY_PUBLICA = "Xe8M5GvBGCr4FStKfxXKisRo3SfYKI7KrTMkJpCAstzu2yXVN4av5nmL";

export const ORIGENS_PERMITIDAS = new Set([
  "https://consultaja24h.com.br",
  "https://www.consultaja24h.com.br",
  "https://painel.consultaja24h.com.br",
]);

export const PACIENTE_EXEMPLO = Object.freeze({
  nome: "Mariana Exemplo Demonstração",
  cpf: "01915899001",
  data_nascimento: "1990-05-14",
  sexo: "Feminino",
  queixa: "Dor de garganta e febre baixa há 2 dias, com dor ao engolir. Nega falta de ar.",
});

const STATUS_VALIDOS = new Set(["triagem", "aguardando", "assumido", "encerrado"]);
const TEL_FICTICIO = "00000000000";

// ── Utilidades puras ─────────────────────────────────────────────────────────
export function idInternoTeste(valor) {
  const s = String(valor ?? "").trim();
  if (!/^-\d{1,15}$/.test(s)) return 0;
  const n = -Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function cpfValido(valor) {
  const c = String(valor || "").replace(/\D/g, "");
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (base) => {
    let soma = 0;
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (base.length + 1 - i);
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(c.slice(0, 9)) === Number(c[9]) && dv(c.slice(0, 10)) === Number(c[10]);
}

export function normalizarDataIso(valor) {
  const s = String(valor || "").trim();
  let a, m, d;
  let r = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (r) [, a, m, d] = r;
  else if ((r = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/))) [, d, m, a] = r;
  else return "";
  const dt = new Date(`${a}-${m}-${d}T12:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.getUTCDate() !== Number(d) || dt.getUTCMonth() + 1 !== Number(m)) return "";
  if (dt > new Date() || Number(a) < 1900) return "";
  return `${a}-${m}-${d}`;
}

export function idadeDe(dataIso, agora = new Date()) {
  if (!dataIso) return "";
  const [a, m, d] = dataIso.split("-").map(Number);
  let idade = agora.getFullYear() - a;
  if (agora.getMonth() + 1 < m || (agora.getMonth() + 1 === m && agora.getDate() < d)) idade -= 1;
  return idade >= 0 && idade < 130 ? String(idade) : "";
}

function texto(valor, max) {
  return String(valor ?? "").replace(/\u0000/g, "").trim().slice(0, max);
}

function sexoNormalizado(valor) {
  const s = String(valor || "").trim().toLowerCase();
  if (/^(f|fem|feminino|feminina|mulher)$/.test(s)) return "Feminino";
  if (/^(m|masc|masculino|masculina|homem)$/.test(s)) return "Masculino";
  return "";
}

export function chavesIguais(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Linha do banco → formato idêntico ao que as telas reais consomem.
export function formatarAtendimento(row) {
  if (!row) return null;
  const nasc = row.data_nascimento || "";
  return {
    id: -Number(row.id),
    modo_teste: true,
    origem_plataforma: "web",
    nome: row.nome,
    tel: row.tel || TEL_FICTICIO,
    tel_documentos: row.tel || TEL_FICTICIO,
    cpf: row.cpf,
    email: row.email || "",
    data_nascimento: nasc,
    idade: idadeDe(nasc),
    sexo: row.sexo || "",
    alergias: row.alergias || "",
    cronicas: row.cronicas || "",
    medicacoes: row.medicacoes || "",
    queixa: row.queixa || "",
    triagem: row.triagem || row.queixa || "",
    solicita: "",
    tipo: row.tipo || "chat",
    status: row.status,
    medico_id: row.medico_id || null,
    medico_nome: row.medico_nome || null,
    meet_link: row.meet_link || null,
    prontuario: row.prontuario || "",
    prontuario_salvo: row.prontuario || "",
    status_atendimento: row.status_atendimento || null,
    documentos_emitidos: row.documentos_emitidos || null,
    categoria_atendimento: "clinico",
    especialidade_solicitada: null,
    pagamento_status: "isento_admin",
    pagamento_metodo: "modo_teste",
    pagamento_confirmado_em: row.criado_em,
    mostrar_avaliacao_google: false,
    fallback_disponivel: false,
    criado_em: row.criado_em,
    assumido_em: row.assumido_em || null,
    encerrado_em: row.encerrado_em || null,
  };
}

const CAMPOS_PACIENTE = [
  "id", "status", "tipo", "medico_nome", "meet_link", "criado_em", "assumido_em", "encerrado_em",
  "pagamento_status", "pagamento_confirmado_em", "categoria_atendimento", "especialidade_solicitada",
  "mostrar_avaliacao_google", "fallback_disponivel", "nome", "tel", "cpf", "email", "data_nascimento", "modo_teste",
];
export function formatarParaPaciente(row) {
  const a = formatarAtendimento(row);
  const out = {};
  for (const k of CAMPOS_PACIENTE) out[k] = a[k];
  return out;
}

export function formatarMensagem(m) {
  return {
    id: Number(m.id),
    atendimento_id: -Number(m.atendimento_id),
    autor: m.autor,
    texto: m.texto || "",
    arquivo_url: m.arquivo_url || null,
    arquivo_tipo: m.arquivo_tipo || null,
    arquivo_nome: m.arquivo_nome || null,
    criado_em: m.criado_em,
    reply_to_id: m.reply_to_id ? Number(m.reply_to_id) : null,
    lido_paciente_em: m.lido_paciente_em || null,
    lido_medico_em: m.lido_medico_em || null,
  };
}

// CPF fictício (dígitos válidos) do prescritor de homologação: nunca usamos o CPF real.
export function cpfFicticioPrescritor(medicoId) {
  const base = String(900000000 + (Number(medicoId) % 99999999)).slice(-9);
  const dv = (b) => {
    let soma = 0;
    for (let i = 0; i < b.length; i++) soma += Number(b[i]) * (b.length + 1 - i);
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  const d1 = dv(base);
  return base + d1 + dv(base + d1);
}

// ── Fábrica ──────────────────────────────────────────────────────────────────
export function criarModoTeste({
  pool,
  jwtSecret = process.env.JWT_SECRET || "",
  adminEmail = process.env.MODO_TESTE_ADMIN_EMAIL || ADMIN_EMAIL_PADRAO,
  siteUrl = "https://consultaja24h.com.br",
  memed = {},
  fetchImpl = globalThis.fetch,
  log = console,
} = {}) {
  const ADMIN = String(adminEmail).trim().toLowerCase();
  const memedCfg = {
    apiUrl: memed.apiUrl || process.env.MEMED_HOMOLOG_API_URL || MEMED_HOMOLOG_API_URL,
    apiKey: memed.apiKey || process.env.MEMED_HOMOLOG_API_KEY || MEMED_HOMOLOG_API_KEY_PUBLICA,
    secretKey: memed.secretKey || process.env.MEMED_HOMOLOG_SECRET_KEY || MEMED_HOMOLOG_SECRET_KEY_PUBLICA,
    scriptUrl: memed.scriptUrl || process.env.MEMED_HOMOLOG_SCRIPT_URL || MEMED_HOMOLOG_SCRIPT_URL,
  };
  // Trava de segurança: o modo teste nunca fala com a Memed de produção.
  if (/\/\/api\.memed\.com\.br/i.test(memedCfg.apiUrl) || /\/\/(www\.)?memed\.com\.br\/modulos|partners\.memed/i.test(memedCfg.scriptUrl)) {
    throw new Error("Modo teste: URL da Memed de produção não é permitida");
  }

  let schemaPronto = null;
  function garantirSchema() {
    if (!schemaPronto) {
      schemaPronto = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS modo_teste_atendimentos (
            id BIGSERIAL PRIMARY KEY,
            admin_medico_id INTEGER NOT NULL,
            nome TEXT NOT NULL,
            cpf TEXT NOT NULL,
            data_nascimento TEXT NOT NULL DEFAULT '',
            sexo TEXT NOT NULL DEFAULT '',
            queixa TEXT NOT NULL DEFAULT '',
            tel TEXT NOT NULL DEFAULT '${TEL_FICTICIO}',
            email TEXT NOT NULL DEFAULT '',
            tipo TEXT NOT NULL DEFAULT 'chat',
            inicio TEXT NOT NULL DEFAULT 'aguardando',
            status TEXT NOT NULL DEFAULT 'aguardando',
            triagem TEXT,
            alergias TEXT, cronicas TEXT, medicacoes TEXT,
            prontuario TEXT,
            medico_id INTEGER, medico_nome TEXT, meet_link TEXT,
            status_atendimento TEXT, documentos_emitidos TEXT,
            chave TEXT NOT NULL,
            criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            assumido_em TIMESTAMPTZ, encerrado_em TIMESTAMPTZ
          )`);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS modo_teste_mensagens (
            id BIGSERIAL PRIMARY KEY,
            atendimento_id BIGINT NOT NULL REFERENCES modo_teste_atendimentos(id) ON DELETE CASCADE,
            autor TEXT NOT NULL CHECK (autor IN ('paciente','medico')),
            texto TEXT NOT NULL DEFAULT '',
            arquivo_url TEXT, arquivo_tipo TEXT, arquivo_nome TEXT,
            reply_to_id BIGINT,
            criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            lido_paciente_em TIMESTAMPTZ, lido_medico_em TIMESTAMPTZ
          )`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_modo_teste_msg_at ON modo_teste_mensagens(atendimento_id, id)`);
      })().catch((e) => { schemaPronto = null; throw e; });
    }
    return schemaPronto;
  }

  // ── Autenticação ──
  const cacheAdmin = new Map();
  async function adminDaRequisicao(req) {
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    if (!token || !jwtSecret) return null;
    let decoded;
    try { decoded = jwt.verify(token, jwtSecret); } catch { return null; }
    if (!ehTokenMedico(decoded)) return null;
    if (String(decoded.email || "").trim().toLowerCase() !== ADMIN) return null;
    const chave = `${decoded.id}`;
    const c = cacheAdmin.get(chave);
    if (c && Date.now() - c.em < 30_000) return c.medico;
    const { rows } = await pool.query(
      `SELECT id, nome, email, crm, uf FROM medicos
        WHERE id=$1 AND LOWER(TRIM(email))=$2 AND ativo=true LIMIT 1`,
      [Number(decoded.id), ADMIN]
    );
    const medico = rows[0] || null;
    cacheAdmin.set(chave, { em: Date.now(), medico });
    return medico;
  }

  function cors(req, res) {
    const origem = req.get("origin");
    if (origem && ORIGENS_PERMITIDAS.has(origem)) {
      res.set("Access-Control-Allow-Origin", origem);
      res.set("Access-Control-Allow-Credentials", "true");
      res.set("Access-Control-Expose-Headers", "X-Atendimento-Chave-Nova, X-Atendimento-Id");
      res.vary("Origin");
    }
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private, max-age=0");
    res.set("X-Modo-Teste", "1");
  }

  async function carregar(idInterno) {
    await garantirSchema();
    const { rows } = await pool.query(`SELECT * FROM modo_teste_atendimentos WHERE id=$1`, [idInterno]);
    return rows[0] || null;
  }

  // Resolve quem está acessando um atendimento fictício: admin (médico) ou paciente (chave).
  async function papelNoAtendimento(req, row) {
    const admin = await adminDaRequisicao(req);
    if (admin && Number(row.admin_medico_id) === Number(admin.id)) return { papel: "medico", admin };
    const chave = req.get("x-atendimento-chave") || req.get("x-teste-chave") || "";
    if (chavesIguais(chave, row.chave)) return { papel: "paciente" };
    return { papel: null };
  }

  const naoEncontrado = (res) => res.status(404).json({ ok: false, modo_teste: true, error: "Atendimento de teste não encontrado" });
  const negado = (res) => res.status(401).json({ ok: false, modo_teste: true, code: "ACESSO_NECESSARIO", error: "Acesso restrito ao Ambiente de Testes." });

  function linkPaciente(row) {
    return `${siteUrl}/atendimento/?consulta=${-Number(row.id)}&cj_teste=1#k=${encodeURIComponent(row.chave)}`;
  }

  async function inserirMensagem(idInterno, autor, txt, extra = {}) {
    const { rows } = await pool.query(
      `INSERT INTO modo_teste_mensagens (atendimento_id, autor, texto, reply_to_id, arquivo_url, arquivo_tipo, arquivo_nome)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [idInterno, autor, txt, extra.reply_to_id || null, extra.arquivo_url || null, extra.arquivo_tipo || null, extra.arquivo_nome || null]
    );
    return rows[0];
  }

  // Wrapper: registra a rota só para IDs negativos; demais seguem para as rotas reais.
  function rotaId(extrair, handler) {
    return async (req, res, next) => {
      let idInterno = 0;
      try { idInterno = idInternoTeste(extrair(req)); } catch { idInterno = 0; }
      if (!idInterno) return next();
      cors(req, res);
      try {
        const row = await carregar(idInterno);
        if (!row) return naoEncontrado(res);
        const acesso = await papelNoAtendimento(req, row);
        if (!acesso.papel) return negado(res);
        return await handler(req, res, { row, idInterno, ...acesso });
      } catch (e) {
        log.error?.("[MODO-TESTE]", req.method, req.path, e?.message || e);
        return res.status(500).json({ ok: false, modo_teste: true, error: "Erro no Ambiente de Testes" });
      }
    };
  }
  const soMedico = (res, ctx) => {
    if (ctx.papel !== "medico") { negado(res); return false; }
    return true;
  };

  function rotaAdmin(handler) {
    return async (req, res) => {
      cors(req, res);
      try {
        const admin = await adminDaRequisicao(req);
        if (!admin) return res.status(403).json({ ok: false, error: "Ambiente de Testes disponível apenas para a conta administradora." });
        await garantirSchema();
        return await handler(req, res, admin);
      } catch (e) {
        log.error?.("[MODO-TESTE-ADMIN]", req.method, req.path, e?.message || e);
        return res.status(500).json({ ok: false, error: "Erro no Ambiente de Testes" });
      }
    };
  }

  async function doAdmin(admin, idParam) {
    const idInterno = idInternoTeste(idParam) || (/^\d+$/.test(String(idParam)) ? Number(idParam) : 0);
    if (!idInterno) return null;
    const { rows } = await pool.query(
      `SELECT * FROM modo_teste_atendimentos WHERE id=$1 AND admin_medico_id=$2`, [idInterno, admin.id]);
    return rows[0] || null;
  }

  function resumoAdmin(row, extra = {}) {
    return { ...formatarAtendimento(row), link_paciente: linkPaciente(row), ...extra };
  }

  // ── Memed homologação ──
  async function tokenMemedHomologacao(admin) {
    const externalId = `consultaja-teste-${admin.id}`;
    const partes = String(admin.nome || "Médico Demonstração").trim().split(/\s+/);
    const base = `${memedCfg.apiUrl}/sinapse-prescricao/usuarios`;
    const q = `api-key=${encodeURIComponent(memedCfg.apiKey)}&secret-key=${encodeURIComponent(memedCfg.secretKey)}`;
    const headers = { Accept: "application/vnd.api+json", "Content-Type": "application/json" };
    const getRes = await fetchImpl(`${base}/${encodeURIComponent(externalId)}?${q}`, { headers, signal: AbortSignal.timeout(15000) });
    if (getRes.ok) {
      const d = await getRes.json().catch(() => ({}));
      const token = d?.data?.attributes?.token;
      if (token) return token;
    }
    const attributes = {
      external_id: externalId,
      nome: partes[0] || "Médico",
      sobrenome: partes.slice(1).join(" ") || "Demonstração",
      cpf: cpfFicticioPrescritor(admin.id),
      data_nascimento: "01/01/1985",
      board: {
        board_code: "CRM",
        board_number: String(admin.crm || "").replace(/\D/g, "") || "123456",
        board_state: /^[A-Z]{2}$/.test(String(admin.uf || "").toUpperCase()) ? String(admin.uf).toUpperCase() : "MA",
      },
    };
    const postRes = await fetchImpl(`${base}?${q}`, {
      method: "POST", headers, body: JSON.stringify({ data: { type: "usuarios", attributes } }), signal: AbortSignal.timeout(15000),
    });
    const d = await postRes.json().catch(() => ({}));
    const token = d?.data?.attributes?.token;
    if (!token) {
      const err = new Error(`Memed homologação recusou o prescritor (status ${postRes.status})`);
      err.status = postRes.status;
      throw err;
    }
    return token;
  }

  // ── Instalação ──
  function instalar(app) {
    if (app.locals.__modoTesteInstalado) return;
    app.locals.__modoTesteInstalado = true;
    const json = express.json({ limit: "1mb" });
    const corpo = (campo) => (req) => req.body?.[campo];
    const corpoId = (req) => req.body?.atendimentoId ?? req.body?.filaId;

    // Anexos do Ambiente de Testes (paciente ou médico fictício). Rota própria, para não
    // consumir o corpo multipart antes da rota real /api/chat/upload.
    const anexoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    let r2 = null;
    const clienteR2 = () => (r2 ||= new S3Client({ region: "auto", endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY } }));
    app.post("/api/admin/modo-teste/anexo/:id", (req, res, next) => { cors(req, res); next(); }, (req, res, next) => anexoUpload.single("arquivo")(req, res, (e) => {
      if (e) return res.status(400).json({ ok: false, error: e.code === "LIMIT_FILE_SIZE" ? "Arquivo acima de 10 MB." : "Arquivo inválido." });
      next();
    }), async (req, res) => {
      try {
        let idInterno = 0; try { idInterno = idInternoTeste(req.params.id); } catch { idInterno = 0; }
        if (!idInterno) return naoEncontrado(res);
        const row = await carregar(idInterno);
        if (!row) return naoEncontrado(res);
        const { papel } = await papelNoAtendimento(req, row);
        if (!papel) return negado(res);
        if (papel === "paciente" && row.status !== "assumido") return res.status(403).json({ ok: false, error: "O envio de arquivos abre quando o médico iniciar a consulta." });
        const f = req.file;
        if (!f) return res.status(400).json({ ok: false, error: "Nenhum arquivo enviado." });
        const imagem = /^image\/(jpeg|png|webp|heic|heif)$/.test(f.mimetype), pdf = f.mimetype === "application/pdf";
        if (!imagem && !pdf) return res.status(400).json({ ok: false, error: "Envie uma foto ou um PDF." });
        if (!process.env.R2_BUCKET_NAME || !process.env.R2_PUBLIC_URL) return res.status(503).json({ ok: false, error: "Envio de arquivos indisponível." });
        const ext = pdf ? "pdf" : (f.mimetype.split("/")[1] || "jpg").replace("jpeg", "jpg");
        const key = `modo-teste/${randomUUID()}.${ext}`;
        await clienteR2().send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, Body: f.buffer, ContentType: f.mimetype }));
        const nome = String(f.originalname || "").replace(/[\r\n\t<>]/g, " ").slice(0, 120) || ("arquivo." + ext);
        const m = await inserirMensagem(idInterno, papel, "", { arquivo_url: `${process.env.R2_PUBLIC_URL}/${key}`, arquivo_tipo: pdf ? "pdf" : "imagem", arquivo_nome: nome });
        return res.json({ ok: true, mensagem: formatarMensagem(m) });
      } catch (e) {
        console.error("[MODO-TESTE] anexo:", e.message);
        return res.status(502).json({ ok: false, error: "Não foi possível enviar o arquivo." });
      }
    });

    // Pré-flight das rotas novas.
    app.options("/api/admin/modo-teste/*", (req, res) => {
      cors(req, res);
      res.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.set("Access-Control-Allow-Headers", req.get("access-control-request-headers") || "Authorization, Content-Type");
      return res.sendStatus(204);
    });

    // ---- Administração ----
    // Protótipo estático privado: nenhuma chamada clínica e nenhum dado real.
    app.get("/api/admin/modo-teste/especialistas-v4", rotaAdmin(async (req, res) => {
      const html = await readFile(new URL("./private-preview/especialistas-v4.html", import.meta.url), "utf8");
      return res.json({ ok: true, html });
    }));

    app.get("/api/admin/modo-teste/estado", rotaAdmin(async (req, res, admin) => {
      return res.json({
        ok: true,
        admin: { id: admin.id, nome: admin.nome },
        paciente_exemplo: { ...PACIENTE_EXEMPLO, cpf_valido: cpfValido(PACIENTE_EXEMPLO.cpf) },
        memed: { ambiente: "homologacao", script: memedCfg.scriptUrl },
      });
    }));

    app.get("/api/admin/modo-teste/atendimentos", rotaAdmin(async (req, res, admin) => {
      const { rows } = await pool.query(
        `SELECT a.*, (SELECT COUNT(*)::int FROM modo_teste_mensagens m WHERE m.atendimento_id=a.id) AS total_mensagens
           FROM modo_teste_atendimentos a WHERE a.admin_medico_id=$1 ORDER BY a.id DESC LIMIT 200`, [admin.id]);
      return res.json({ ok: true, atendimentos: rows.map((r) => resumoAdmin(r, { total_mensagens: r.total_mensagens })) });
    }));

    app.post("/api/admin/modo-teste/atendimentos", json, rotaAdmin(async (req, res, admin) => {
      const b = req.body || {};
      const nome = texto(b.nome, 160).replace(/\s+/g, " ");
      const cpf = String(b.cpf || "").replace(/\D/g, "");
      const nasc = normalizarDataIso(b.data_nascimento);
      const sexo = sexoNormalizado(b.sexo);
      const queixa = texto(b.queixa, 4000);
      const tipo = b.tipo === "video" ? "video" : "chat";
      const inicio = b.inicio === "triagem" ? "triagem" : "aguardando";
      if (nome.length < 3) return res.status(400).json({ ok: false, error: "Informe o nome do paciente fictício." });
      if (!cpfValido(cpf)) return res.status(400).json({ ok: false, error: "CPF inválido (dígitos verificadores não conferem)." });
      if (!nasc) return res.status(400).json({ ok: false, error: "Data de nascimento inválida." });
      if (!sexo) return res.status(400).json({ ok: false, error: "Informe o sexo (Feminino ou Masculino)." });
      if (inicio === "aguardando" && queixa.length < 3) return res.status(400).json({ ok: false, error: "Informe a queixa clínica." });
      const chave = crypto.randomBytes(24).toString("base64url");
      const { rows } = await pool.query(
        `INSERT INTO modo_teste_atendimentos
           (admin_medico_id,nome,cpf,data_nascimento,sexo,queixa,tipo,inicio,status,triagem,chave)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10) RETURNING *`,
        [admin.id, nome, cpf, nasc, sexo, queixa, tipo, inicio, inicio === "aguardando" ? queixa : null, chave]
      );
      log.log?.(`[MODO-TESTE] Atendimento fictício #${-rows[0].id} criado.`);
      return res.json({ ok: true, atendimento: resumoAdmin(rows[0]) });
    }));

    app.post("/api/admin/modo-teste/atendimentos/:id/assumir", rotaAdmin(async (req, res, admin) => {
      const row = await doAdmin(admin, req.params.id);
      if (!row) return naoEncontrado(res);
      if (row.status === "triagem") return res.status(409).json({ ok: false, error: "O paciente fictício ainda está na triagem. Conclua a triagem pela tela do paciente ou reinicie." });
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos
            SET status='assumido', medico_id=$2, medico_nome=$3, assumido_em=COALESCE(assumido_em,NOW()),
                encerrado_em=NULL, status_atendimento=NULL
          WHERE id=$1 RETURNING *`, [row.id, admin.id, admin.nome]);
      return res.json({ ok: true, atendimento: resumoAdmin(rows[0]) });
    }));

    app.post("/api/admin/modo-teste/atendimentos/:id/reiniciar", rotaAdmin(async (req, res, admin) => {
      const row = await doAdmin(admin, req.params.id);
      if (!row) return naoEncontrado(res);
      await pool.query(`DELETE FROM modo_teste_mensagens WHERE atendimento_id=$1`, [row.id]);
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos
            SET status=inicio, triagem=CASE WHEN inicio='aguardando' THEN queixa ELSE NULL END,
                prontuario=NULL, medico_id=NULL, medico_nome=NULL, meet_link=NULL,
                status_atendimento=NULL, documentos_emitidos=NULL, alergias=NULL, cronicas=NULL, medicacoes=NULL,
                assumido_em=NULL, encerrado_em=NULL, criado_em=NOW()
          WHERE id=$1 RETURNING *`, [row.id]);
      return res.json({ ok: true, atendimento: resumoAdmin(rows[0]) });
    }));

    app.delete("/api/admin/modo-teste/atendimentos/:id", rotaAdmin(async (req, res, admin) => {
      const row = await doAdmin(admin, req.params.id);
      if (!row) return naoEncontrado(res);
      await pool.query(`DELETE FROM modo_teste_atendimentos WHERE id=$1 AND admin_medico_id=$2`, [row.id, admin.id]);
      return res.json({ ok: true, excluido: -Number(row.id) });
    }));

    app.get("/api/admin/modo-teste/memed/token", rotaAdmin(async (req, res, admin) => {
      try {
        const token = await tokenMemedHomologacao(admin);
        return res.json({ ok: true, token, ambiente: "homologacao", script: memedCfg.scriptUrl });
      } catch (e) {
        log.warn?.("[MODO-TESTE-MEMED]", e.message);
        return res.status(502).json({ ok: false, error: "A Memed de homologação não respondeu. Ela fica indisponível de 0h às 6h (seg-sex) e nos fins de semana." });
      }
    }));

    // ---- Interceptação das rotas das telas reais (somente ID negativo) ----
    app.get("/api/atendimento/status/:id", rotaId((r) => r.params.id, async (req, res, ctx) => {
      const atendimento = ctx.papel === "medico" ? formatarAtendimento(ctx.row) : formatarParaPaciente(ctx.row);
      return res.json({ ok: true, atendimento, fila: ctx.row.status === "aguardando" ? { posicao: 1, total: 1 } : null });
    }));

    app.get("/api/chat/:id", rotaId((r) => r.params.id, async (req, res, ctx) => {
      const campo = ctx.papel === "medico" ? "lido_medico_em" : "lido_paciente_em";
      const outro = ctx.papel === "medico" ? "paciente" : "medico";
      await pool.query(`UPDATE modo_teste_mensagens SET ${campo}=COALESCE(${campo},NOW()) WHERE atendimento_id=$1 AND autor=$2`, [ctx.idInterno, outro]);
      const { rows } = await pool.query(`SELECT * FROM modo_teste_mensagens WHERE atendimento_id=$1 ORDER BY criado_em ASC, id ASC`, [ctx.idInterno]);
      return res.json({ ok: true, mensagens: rows.map(formatarMensagem) });
    }));

    app.post("/api/chat/enviar", json, rotaId(corpo("atendimentoId"), async (req, res, ctx) => {
      const autor = req.body?.autor;
      if (!["paciente", "medico"].includes(autor)) return res.status(400).json({ ok: false, error: "autor deve ser paciente ou medico" });
      if (autor === "medico" && ctx.papel !== "medico") return negado(res);
      if (autor === "paciente" && ctx.papel !== "paciente") return negado(res);
      if (autor === "paciente" && ctx.row.status !== "assumido") return res.status(403).json({ ok: false, error: "Chat indisponivel para envio neste atendimento" });
      const txt = texto(req.body?.texto, 3000);
      if (!txt) return res.status(400).json({ ok: false, error: "Mensagem vazia" });
      const m = await inserirMensagem(ctx.idInterno, autor, txt, { reply_to_id: Number(req.body?.reply_to_id) || null });
      return res.json({ ok: true, mensagem: formatarMensagem(m) });
    }));

    app.post("/api/atendimento/prontuario", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      if (req.body?.prontuario === undefined) return res.status(400).json({ ok: false, error: "filaId e prontuario sao obrigatorios" });
      await pool.query(`UPDATE modo_teste_atendimentos SET prontuario=$2 WHERE id=$1`, [ctx.idInterno, texto(req.body.prontuario, 200000)]);
      return res.json({ ok: true });
    }));

    app.post("/api/atendimento/encerrar", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos SET status='encerrado', encerrado_em=NOW(), status_atendimento=$2, documentos_emitidos=$3
          WHERE id=$1 RETURNING *`,
        [ctx.idInterno, texto(req.body?.status || "Encerrado", 200), texto(req.body?.documentos_emitidos || "Nenhum", 500)]);
      return res.json({ ok: true, atendimento: formatarAtendimento(rows[0]) });
    }));

    app.post("/api/atendimento/reabrir", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      if (ctx.row.status !== "encerrado") return res.status(400).json({ ok: false, error: "Apenas atendimentos encerrados podem ser reabertos" });
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos SET status='assumido', encerrado_em=NULL, status_atendimento=NULL WHERE id=$1 RETURNING *`, [ctx.idInterno]);
      return res.json({ ok: true, atendimento: formatarAtendimento(rows[0]) });
    }));

    app.post("/api/atendimento/assumir", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      if (ctx.row.status === "triagem") return res.status(409).json({ ok: false, error: "Paciente fictício ainda na triagem." });
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos SET status='assumido', medico_id=$2, medico_nome=$3, assumido_em=COALESCE(assumido_em,NOW())
          WHERE id=$1 RETURNING *`, [ctx.idInterno, ctx.admin.id, ctx.admin.nome]);
      return res.json({ ok: true, atendimento: formatarAtendimento(rows[0]) });
    }));

    app.post("/api/atendimento/atualizar-paciente", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      const nome = texto(req.body?.nome, 160).replace(/\s+/g, " ");
      const cpf = String(req.body?.cpf || "").replace(/\D/g, "");
      const nasc = normalizarDataIso(req.body?.data_nascimento);
      if (nome.length < 3) return res.status(400).json({ ok: false, error: "Informe o nome completo do paciente." });
      if (!cpfValido(cpf)) return res.status(400).json({ ok: false, error: "CPF inválido." });
      if (!nasc) return res.status(400).json({ ok: false, error: "Data de nascimento inválida." });
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos SET nome=$2, cpf=$3, data_nascimento=$4 WHERE id=$1 RETURNING *`, [ctx.idInterno, nome, cpf, nasc]);
      return res.json({ ok: true, atendimento: formatarAtendimento(rows[0]) });
    }));

    app.post("/api/atendimento/meet", json, rotaId(corpo("filaId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      const link = texto(req.body?.meetLink, 500);
      if (!/^https:\/\//i.test(link)) return res.status(400).json({ ok: false, error: "Link inválido" });
      const { rows } = await pool.query(`UPDATE modo_teste_atendimentos SET meet_link=$2 WHERE id=$1 RETURNING meet_link`, [ctx.idInterno, link]);
      return res.json({ ok: true, meet_link: rows[0].meet_link });
    }));

    app.get("/api/atendimento/:id/memed-context", rotaId((r) => r.params.id, async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      const nasc = ctx.row.data_nascimento ? ctx.row.data_nascimento.split("-").reverse().join("/") : "";
      return res.json({ ok: true, modo_teste: true, data_nascimento: nasc, alergia_ids: [], alergias_nao_mapeadas: false });
    }));

    app.post("/api/memed/prescricao-chat", json, rotaId(corpo("atendimentoId"), async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      // Nada é baixado da Memed nem enviado a armazenamento externo: apenas registra no chat fictício.
      const pid = String(req.body?.prescriptionId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
      const marca = pid ? ` [ref. ${pid}]` : "";
      const { rows: ja } = await pool.query(
        `SELECT * FROM modo_teste_mensagens WHERE atendimento_id=$1 AND autor='medico' AND texto LIKE $2 LIMIT 1`,
        [ctx.idInterno, `%${marca || "Receita de demonstração"}%`]);
      if (pid && ja[0]) return res.json({ ok: true, reutilizado: true, modo_teste: true, mensagem: formatarMensagem(ja[0]) });
      const m = await inserirMensagem(ctx.idInterno, "medico",
        `📄 Receita de demonstração emitida no ambiente de homologação da Memed (sem validade jurídica).${marca}`);
      return res.json({ ok: true, modo_teste: true, mensagem: formatarMensagem(m) });
    }));

    app.post("/api/medico/atendimento/:id/link-paciente", rotaId((r) => r.params.id, async (req, res, ctx) => {
      if (!soMedico(res, ctx)) return;
      return res.json({ ok: true, link: linkPaciente(ctx.row) });
    }));

    // Lado paciente: triagem/modalidade/CPF/push.
    app.post("/api/atendimento/atualizar-triagem", json, rotaId(corpo("atendimentoId"), async (req, res, ctx) => {
      const triagem = texto(req.body?.triagem, 12000);
      if (!triagem) return res.status(400).json({ ok: false, error: "atendimentoId e triagem sao obrigatorios" });
      const { rows } = await pool.query(
        `UPDATE modo_teste_atendimentos
            SET triagem=$2, queixa=CASE WHEN COALESCE(queixa,'')='' THEN LEFT($2,4000) ELSE queixa END,
                status=CASE WHEN status='triagem' THEN 'aguardando' ELSE status END
          WHERE id=$1 RETURNING id`, [ctx.idInterno, triagem]);
      return res.json({ ok: true, atendimentoId: -Number(rows[0].id), modo_teste: true });
    }));

    app.post("/api/atendimento/atualizar-modalidade", json, rotaId(corpo("atendimentoId"), async (req, res, ctx) => {
      const tipo = req.body?.tipo;
      if (tipo !== "chat" && tipo !== "video") return res.status(400).json({ ok: false, error: "tipo deve ser 'chat' ou 'video'" });
      await pool.query(`UPDATE modo_teste_atendimentos SET tipo=$2 WHERE id=$1`, [ctx.idInterno, tipo]);
      return res.json({ ok: true });
    }));

    app.post("/api/atendimento/atualizar-cpf", json, rotaId(corpo("atendimentoId"), async (req, res) => res.json({ ok: true, modo_teste: true })));

    app.post("/api/web-push/chat-subscribe", json, rotaId(corpo("atendimentoId"), async (req, res) =>
      res.json({ ok: true, modo_teste: true, push: false })));

    // Barreira final: qualquer outra rota com ID negativo no caminho ou no corpo nunca chega às rotas reais.
    const ROTAS_CORPO = /^\/api\/(atendimento|chat|memed|web-push|medico\/atendimento|paciente|pagbank|efi|notify)\b/;
    app.use(async (req, res, next) => {
      const noCaminho = /\/-\d+(\/|$)/.test(req.path);
      let noCorpo = false;
      if (!noCaminho && req.method === "POST" && ROTAS_CORPO.test(req.path) && req.is("application/json")) {
        const erro = await new Promise((ok) => json(req, res, (e) => ok(e)));
        if (erro) return next(erro);
        noCorpo = [req.body?.atendimentoId, req.body?.filaId, req.body?.atendimento_id].some((v) => idInternoTeste(v) > 0);
      }
      if (!noCaminho && !noCorpo) return next();
      if (req.method === "OPTIONS") return next();
      cors(req, res);
      return res.status(404).json({ ok: false, modo_teste: true, error: "Recurso indisponível no Ambiente de Testes." });
    });
  }

  return { instalar, garantirSchema, adminDaRequisicao, tokenMemedHomologacao, linkPaciente, memedCfg };
}
