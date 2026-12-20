// Vídeo Daily SOMENTE no Ambiente de Testes (atendimentos fictícios de modo_teste_atendimentos).
// Não toca em fila_atendimentos, agendamentos, pagamentos, notificações ou repasses.
// Rotas: /api/admin/modo-teste/video/*  (médico = conta administradora; paciente = chave do atendimento fictício)
import express from "express";
import pg from "pg";
import { criarModoTeste, idInternoTeste, chavesIguais, ORIGENS_PERMITIDAS } from "./modo-teste.js";
import { criarDailyCliente, nomeSala } from "./daily-video.js";

const { Pool } = pg;
let pool = null;
const getPool = () => (pool ||= new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 }));

export function criarRotasVideoTeste({ poolFn = getPool, daily = criarDailyCliente(), modoTeste = null, log = console } = {}) {
  const mt = () => (modoTeste ||= criarModoTeste({ pool: poolFn() }));
  const janela = new Map();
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

    app.options("/api/admin/modo-teste/video/*", (req, res) => {
      cors(req, res);
      res.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Teste-Chave");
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

    app.post("/api/admin/modo-teste/video/:id/entrar", json, async (req, res) => {
      cors(req, res);
      if (limite(req)) return res.status(429).json({ ok: false, error: "Muitas tentativas. Aguarde alguns minutos." });
      try {
        const row = await carregar(req.params.id);
        if (!row) return res.status(404).json({ ok: false, error: "Atendimento de teste não encontrado" });
        const admin = await mt().adminDaRequisicao(req);
        let papel = null, nome = "", idUsuario = "";
        if (admin && Number(row.admin_medico_id) === Number(admin.id)) { papel = "medico"; nome = admin.nome || "Médico"; idUsuario = `med-${admin.id}`; }
        else if (chavesIguais(req.get("x-teste-chave") || "", row.chave)) { papel = "paciente"; nome = row.nome; idUsuario = `pac-teste-${row.id}`; }
        if (!papel) return res.status(401).json({ ok: false, error: "Acesso restrito ao Ambiente de Testes." });
        if (!daily.configurado) return res.status(503).json({ ok: false, error: "Vídeo ainda não configurado no servidor." });
        const sala = await daily.garantirSala(nomeSala("cj24-teste", row.id));
        const { token, exp } = await daily.criarToken({ sala: sala.name, nomeUsuario: nome, idUsuario, dono: papel === "medico", expSala: sala.config?.exp });
        log.log(`[VIDEO-TESTE] ${papel} entrou na sala ${sala.name}`);
        return res.json({ ok: true, papel, url: sala.url, token, exp, nome_atendimento: row.nome });
      } catch (e) { log.error("[VIDEO-TESTE] entrar:", e.message); return res.status(e.status === 503 ? 503 : 502).json({ ok: false, error: "Não foi possível abrir a sala de vídeo." }); }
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

