// Vídeo Daily SOMENTE no Ambiente de Testes (atendimentos fictícios de modo_teste_atendimentos).
// Não toca em fila_atendimentos, agendamentos, pagamentos, notificações ou repasses.
// Rotas: /api/admin/modo-teste/video/*  (médico = conta administradora; paciente = chave do atendimento fictício)
import express from "express";
import { criarGateReviewEspecialistas } from "./review-especialistas.js";
import pg from "pg";
import { criarModoTeste, idInternoTeste, chavesIguais, ORIGENS_PERMITIDAS } from "./modo-teste.js";
import { criarDailyCliente, nomeSala } from "./daily-video.js";

const { Pool } = pg;
let pool = null;
const getPool = () => (pool ||= new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 }));

export function criarRotasVideoTeste({ poolFn = getPool, daily = criarDailyCliente(), modoTeste = null, log = console } = {}) {
  const mt = () => (modoTeste ||= criarModoTeste({ pool: poolFn() }));
  const janela = new Map();
  // Estado do convite de vídeo no banco: o servidor roda em mais de uma instância,
  // então memória local fazia o convite do médico não chegar ao paciente.
  const CONVITE_MS = 60_000;
  let tabela = null;
  const garantirTabela = () => (tabela ||= poolFn().query(`CREATE TABLE IF NOT EXISTS modo_teste_video_convites (
      atendimento_id BIGINT PRIMARY KEY, status TEXT NOT NULL, seq INT NOT NULL DEFAULT 0,
      expira TIMESTAMPTZ, atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`).catch((e) => { tabela = null; throw e; }));
  async function estadoDe(id) {
    await garantirTabela();
    const { rows } = await poolFn().query(`SELECT status, seq, expira FROM modo_teste_video_convites WHERE atendimento_id=$1`, [id]);
    const r = rows[0];
    const c = r ? { status: r.status, seq: Number(r.seq), expira: r.expira ? new Date(r.expira).getTime() : null } : { status: "inativo", seq: 0, expira: null };
    if (c.status === "chamando" && c.expira && Date.now() > c.expira) { c.status = "sem_resposta"; await salvar(id, c); }
    return c;
  }
  async function salvar(id, c) {
    await garantirTabela();
    await poolFn().query(`INSERT INTO modo_teste_video_convites (atendimento_id, status, seq, expira, atualizado_em)
      VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (atendimento_id) DO UPDATE SET status=EXCLUDED.status, seq=EXCLUDED.seq, expira=EXCLUDED.expira, atualizado_em=NOW()`,
      [id, c.status, c.seq, c.expira ? new Date(c.expira) : null]);
  }
  async function msgChat(idInterno, autor, txt) {
    try { await poolFn().query(`INSERT INTO modo_teste_mensagens (atendimento_id, autor, texto) VALUES ($1,$2,$3)`, [idInterno, autor, txt]); }
    catch (e) { log.error("[VIDEO-TESTE] chat:", e.message); }
  }
  async function quem(req, row) {
    if (req.reviewEspecialistas) return chavesIguais(req.get("x-teste-chave") || "",row.chave) ? { papel:"paciente", nome:row.nome, uid: "pac-teste-"+row.id } : null;
    const admin = await mt().adminDaRequisicao(req);
    if (admin && Number(row.admin_medico_id) === Number(admin.id)) return { papel: "medico", nome: admin.nome || "Médico", uid: `med-${admin.id}` };
    if (chavesIguais(req.get("x-teste-chave") || "", row.chave)) return { papel: "paciente", nome: row.nome, uid: `pac-teste-${row.id}` };
    return null;
  }
  async function tokenPara(row, q) {
    const sala = await daily.garantirSala(nomeSala("cj24-teste", row.id));
    const { token, exp } = await daily.criarToken({ sala: sala.name, nomeUsuario: q.nome, idUsuario: q.uid, dono: q.papel === "medico", expSala: sala.config?.exp });
    return { url: sala.url, token, exp };
  }
  function limite(req) {
    const k = req.ip || "x"; const agora = Date.now();
    const arr = (janela.get(k) || []).filter((t) => agora - t < 10 * 60_000);
    arr.push(agora); janela.set(k, arr);
    return arr.length > 40;
  }
  function cors(req, res) {
    const o = req.get("origin");
    if (o && ORIGENS_PERMITIDAS.has(o)) { res.set("Access-Control-Allow-Origin", o); res.vary("Origin"); }
    res.set("Cache-Control", "no-store, private, max-age=0");
    res.set("X-Modo-Teste", "1");
  }
  async function carregar(id) {
    const interno = idInternoTeste(id);
    if (!interno) return null;
    const { rows } = await poolFn().query(
      `SELECT id, nome, chave, admin_medico_id, medico_nome, status FROM modo_teste_atendimentos WHERE id=$1`, [interno]);
    return rows[0] || null;
  }

  function instalar(app) {
    if (app.locals.__videoTesteInstalado) return;
    app.locals.__videoTesteInstalado = true;
    const json = express.json({ limit: "16kb" });
    const review = criarGateReviewEspecialistas({poolFn});
    const prefix = "/api/paciente/especialistas/review";
    app.get(prefix, review, (req,res) => res.json({ok:true, enabled:true}));
    app.use(prefix + "/video",review);

    app.options("/api/admin/modo-teste/video/*", (req, res) => {
      cors(req, res);
      res.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Teste-Chave");
      res.set("Access-Control-Max-Age", "600");
      res.sendStatus(204);
    });

    app.get("/api/admin/modo-teste/video/diagnostico", async (req, res) => {
      cors(req, res);
      try {
        const admin = await mt().adminDaRequisicao(req);
        if (!admin) return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        if (!daily.configurado) return res.json({ ok: true, configurado: false });
        return res.json({ ok: true, configurado: true, ...(await daily.diagnostico()) });
      } catch (e) { log.error("[VIDEO-TESTE] diagnostico:", e.message); return res.status(502).json({ ok: false, error: "Falha ao consultar a Daily." }); }
    });

    app.post(["/api/admin/modo-teste/video/:id/entrar", prefix + "/video/:id/entrar"], json, async (req, res) => {
      cors(req, res);
      if (limite(req)) return res.status(429).json({ ok: false, error: "Muitas tentativas. Aguarde alguns minutos." });
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const q = await quem(req, row);
        if (!q) return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        if (!daily.configurado) return res.status(503).json({ ok: false, error: "Vídeo ainda não configurado no servidor." });
        // Paciente só entra depois de aceitar o convite do médico (ou para reconectar numa chamada ativa).
        if (q.papel === "paciente" && (await estadoDe(row.id)).status !== "em_chamada") return res.status(409).json({ ok: false, code: "SEM_CONVITE", error: "Aguarde o convite de vídeo do médico." });
        const t = await tokenPara(row, q);
        log.log(`[VIDEO-TESTE] ${q.papel} entrou na sala cj24-teste-${row.id}`);
        return res.json({ ok: true, papel: q.papel, ...t, nome_atendimento: row.nome });
      } catch (e) { log.error("[VIDEO-TESTE] entrar:", e.message); return res.status(e.status === 503 ? 503 : 502).json({ ok: false, error: "Não foi possível abrir a sala de vídeo." }); }
    });

    app.get(["/api/admin/modo-teste/video/:id/estado", prefix + "/video/:id/estado"], async (req, res) => {
      cors(req, res);
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const q = await quem(req, row);
        if (!q) return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        const c = await estadoDe(row.id);
        return res.json({ ok: true, papel: q.papel, status: c.status, seq: c.seq, expira: c.expira || null, medico: row.medico_nome || null });
      } catch (e) { log.error("[VIDEO-TESTE] estado:", e.message); return res.status(502).json({ ok: false, error: "Falha ao consultar o estado." }); }
    });

    app.post("/api/admin/modo-teste/video/:id/convite", async (req, res) => {
      cors(req, res);
      if (limite(req)) return res.status(429).json({ ok: false, error: "Muitas tentativas. Aguarde alguns minutos." });
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const q = await quem(req, row);
        if (!q || q.papel !== "medico") return res.status(401).json({ ok: false, error: "Só o médico inicia a videochamada." });
        if (!daily.configurado) return res.status(503).json({ ok: false, error: "Vídeo ainda não configurado no servidor." });
        const atual = await estadoDe(row.id);
        const c = { status: "chamando", seq: atual.seq + 1, expira: Date.now() + CONVITE_MS };
        await salvar(row.id, c);
        const t = await tokenPara(row, q);
        await msgChat(row.id, "medico", "📹 Videochamada solicitada pelo médico. Toque em Aceitar para entrar.");
        return res.json({ ok: true, status: c.status, seq: c.seq, expira: c.expira, ...t });
      } catch (e) { log.error("[VIDEO-TESTE] convite:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível iniciar a videochamada." }); }
    });

    app.post(["/api/admin/modo-teste/video/:id/responder", prefix + "/video/:id/responder"], json, async (req, res) => {
      cors(req, res);
      if (limite(req)) return res.status(429).json({ ok: false, error: "Muitas tentativas. Aguarde alguns minutos." });
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const q = await quem(req, row);
        if (!q || q.papel !== "paciente") return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        const c = await estadoDe(row.id);
        if (c.status !== "chamando") return res.status(409).json({ ok: false, status: c.status, error: "Não há convite de vídeo pendente." });
        if (req.body?.aceitar !== true) {
          c.status = "recusado"; await salvar(row.id, c);
          await msgChat(row.id, "paciente", "Prefiro continuar pelo chat.");
          return res.json({ ok: true, status: c.status });
        }
        c.status = "em_chamada"; c.expira = null; await salvar(row.id, c);
        const t = await tokenPara(row, q);
        return res.json({ ok: true, status: c.status, papel: "paciente", ...t });
      } catch (e) { log.error("[VIDEO-TESTE] responder:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível entrar na videochamada." }); }
    });

    app.post("/api/admin/modo-teste/video/:id/encerrar-video", async (req, res) => {
      cors(req, res);
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const q = await quem(req, row);
        if (!q || q.papel !== "medico") return res.status(401).json({ ok: false, error: "Só o médico encerra o vídeo." });
        await daily.excluirSala(nomeSala("cj24-teste", row.id));
        const c = await estadoDe(row.id); c.status = "encerrado"; c.expira = null; await salvar(row.id, c);
        await msgChat(row.id, "medico", "Videochamada encerrada. A consulta continua por aqui, pelo chat.");
        return res.json({ ok: true, status: c.status });
      } catch (e) { log.error("[VIDEO-TESTE] encerrar-video:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível encerrar o vídeo." }); }
    });

    app.delete("/api/admin/modo-teste/video/:id", async (req, res) => {
      cors(req, res);
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const admin = await mt().adminDaRequisicao(req);
        if (!admin || Number(row.admin_medico_id) !== Number(admin.id)) return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        const removida = await daily.excluirSala(nomeSala("cj24-teste", row.id));
        log.log(`[VIDEO-TESTE] sala cj24-teste-${row.id} encerrada`);
        return res.json({ ok: true, removida });
      } catch (e) { log.error("[VIDEO-TESTE] encerrar:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível encerrar a sala." }); }
    });
  }
  return { instalar };
}

