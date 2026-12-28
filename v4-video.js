// Vídeo nas consultas de especialista (agendamentos_especialistas), imediatas ou agendadas.
// Regras:
//  - Só consulta paga, na modalidade vídeo (paga antes ou por upgrade), dentro do horário liberado
//    e com o vídeo de especialistas habilitado no servidor.
//  - Só o especialista da consulta chama; só o paciente dono da consulta aceita e entra.
//  - Estado do convite no banco (o servidor roda em várias instâncias).
//  - Sala Daily privada, no máximo 2 pessoas, sem gravação, tokens curtos.
import { criarDailyCliente, nomeSala } from "./daily-video.js";

export const CONVITE_MS = 60_000;
const ENCERRADAS = ["encerrada", "encerrado", "cancelada", "cancelado"];

export function motivoBloqueioVideo(ag, { videoLiberado, janelaOk }) {
  if (!ag) return "nao_encontrada";
  if (!videoLiberado()) return "video_desligado";
  if (ag.pagamento_status !== "confirmado") return "pagamento_pendente";
  if (ENCERRADAS.includes(String(ag.status || "").toLowerCase())) return "encerrada";
  if (ag.modalidade !== "video") return "modalidade_chat";
  if (!janelaOk(ag)) return "fora_do_horario";
  return null;
}

const MENSAGEM_BLOQUEIO = {
  nao_encontrada: "Consulta não encontrada.",
  video_desligado: "Vídeo ainda não liberado.",
  pagamento_pendente: "Consulta sem pagamento confirmado.",
  encerrada: "Consulta encerrada.",
  modalidade_chat: "Esta consulta é por chat. O vídeo libera depois do upgrade.",
  fora_do_horario: "O vídeo fica disponível no horário da consulta.",
};

export function criarVideoEspecialista({ pool, daily = criarDailyCliente(), authEspecialista, authPaciente, videoLiberado, janelaOk, log = console }) {
  let tabela = null;
  const garantir = () => (tabela ||= pool.query(`CREATE TABLE IF NOT EXISTS v4_video_convites (
      agendamento_id BIGINT PRIMARY KEY, status TEXT NOT NULL, seq INT NOT NULL DEFAULT 0,
      expira TIMESTAMPTZ, atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())`).catch((e) => { tabela = null; throw e; }));

  async function estado(id) {
    await garantir();
    const { rows } = await pool.query(`SELECT status, seq, expira FROM v4_video_convites WHERE agendamento_id=$1`, [id]);
    const r = rows[0];
    const c = r ? { status: r.status, seq: Number(r.seq), expira: r.expira ? new Date(r.expira).getTime() : null } : { status: "inativo", seq: 0, expira: null };
    if (c.status === "chamando" && c.expira && Date.now() > c.expira) { c.status = "sem_resposta"; await salvar(id, c); }
    return c;
  }
  async function salvar(id, c) {
    await garantir();
    await pool.query(`INSERT INTO v4_video_convites (agendamento_id, status, seq, expira, atualizado_em) VALUES ($1,$2,$3,$4,NOW())
      ON CONFLICT (agendamento_id) DO UPDATE SET status=EXCLUDED.status, seq=EXCLUDED.seq, expira=EXCLUDED.expira, atualizado_em=NOW()`,
      [id, c.status, c.seq, c.expira ? new Date(c.expira) : null]);
  }
  async function aviso(id, texto) {
    try { await pool.query(`INSERT INTO consulta_mensagens (agendamento_id, autor, texto, agendamento_type) VALUES ($1,'especialista',$2,'especialista')`, [id, texto]); }
    catch (e) { log.error("[V4-VIDEO] aviso:", e.message); }
  }
  const CAMPOS = `id, especialista_id, especialista_nome, paciente_id, paciente_nome, pagamento_status, status, modalidade, horario_agendado, v4_solicitacao_id`;
  async function daEspecialista(id, especialistaId) {
    const { rows } = await pool.query(`SELECT ${CAMPOS} FROM agendamentos_especialistas WHERE id=$1 AND especialista_id=$2 LIMIT 1`, [id, especialistaId]);
    return rows[0] || null;
  }
  async function doPaciente(id, pacienteId) {
    const { rows } = await pool.query(`SELECT ${CAMPOS} FROM agendamentos_especialistas WHERE id=$1 AND paciente_id=$2 LIMIT 1`, [id, pacienteId]);
    return rows[0] || null;
  }
  async function token(ag, papel) {
    const sala = nomeSala("cj24-esp", ag.id);
    const room = await daily.garantirSala(sala, { minutos: 180 });
    const nome = papel === "especialista" ? (ag.especialista_nome || "Especialista") : (ag.paciente_nome || "Paciente");
    const t = await daily.criarToken({ sala, nomeUsuario: nome, idUsuario: papel + "-" + ag.id, dono: papel === "especialista", minutos: 120, expSala: room?.config?.exp });
    return { url: room.url, token: t.token };
  }
  const idOk = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : 0; };
  const negar = (res, motivo, http = 409) => res.status(motivo === "nao_encontrada" ? 404 : http).json({ ok: false, code: motivo, error: MENSAGEM_BLOQUEIO[motivo] || "Indisponível." });
  const regras = { videoLiberado, janelaOk };
  const semCache = (res) => res.set("Cache-Control", "no-store");

  function instalar(app) {
    // Especialista
    app.get("/api/especialista/v4/consulta/:id/video/estado", authEspecialista, async (req, res) => {
      semCache(res);
      try {
        const ag = await daEspecialista(idOk(req.params.id), req.especialistaId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo === "nao_encontrada") return negar(res, motivo);
        const c = await estado(ag.id);
        return res.json({ ok: true, disponivel: !motivo, motivo, status: c.status, seq: c.seq });
      } catch (e) { log.error("[V4-VIDEO] estado esp:", e.message); return res.status(502).json({ ok: false, error: "Falha ao consultar o vídeo." }); }
    });
    app.post("/api/especialista/v4/consulta/:id/video/convite", authEspecialista, async (req, res) => {
      semCache(res);
      try {
        const ag = await daEspecialista(idOk(req.params.id), req.especialistaId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo) return negar(res, motivo);
        if (!daily.configurado) return res.status(503).json({ ok: false, error: "Vídeo indisponível no servidor." });
        const atual = await estado(ag.id);
        const c = { status: "chamando", seq: atual.seq + 1, expira: Date.now() + CONVITE_MS };
        await salvar(ag.id, c);
        const t = await token(ag, "especialista");
        await aviso(ag.id, "📹 Videochamada solicitada pelo médico.");
        log.log(`[V4-VIDEO] convite consulta #${ag.id}`);
        return res.json({ ok: true, status: c.status, seq: c.seq, ...t });
      } catch (e) { log.error("[V4-VIDEO] convite:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível iniciar o vídeo." }); }
    });
    app.post("/api/especialista/v4/consulta/:id/video/entrar", authEspecialista, async (req, res) => {
      semCache(res);
      try {
        const ag = await daEspecialista(idOk(req.params.id), req.especialistaId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo) return negar(res, motivo);
        return res.json({ ok: true, ...(await token(ag, "especialista")) });
      } catch (e) { log.error("[V4-VIDEO] entrar esp:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível abrir a sala." }); }
    });
    app.post("/api/especialista/v4/consulta/:id/video/encerrar", authEspecialista, async (req, res) => {
      semCache(res);
      try {
        const ag = await daEspecialista(idOk(req.params.id), req.especialistaId);
        if (!ag) return negar(res, "nao_encontrada");
        try { await daily.excluirSala(nomeSala("cj24-esp", ag.id)); } catch (_) {}
        const c = await estado(ag.id);
        await salvar(ag.id, { status: "encerrado", seq: c.seq, expira: null });
        await aviso(ag.id, "Videochamada encerrada. A consulta continua por aqui, pelo chat.");
        return res.json({ ok: true, status: "encerrado" });
      } catch (e) { log.error("[V4-VIDEO] encerrar:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível encerrar o vídeo." }); }
    });
    // Paciente
    app.get("/api/paciente/consulta/:id/video/estado", authPaciente, async (req, res) => {
      semCache(res);
      try {
        const ag = await doPaciente(idOk(req.params.id), req.pacienteId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo === "nao_encontrada") return negar(res, motivo);
        const c = await estado(ag.id);
        return res.json({ ok: true, disponivel: !motivo, status: motivo ? "inativo" : c.status, seq: c.seq, medico: ag.especialista_nome || null });
      } catch (e) { log.error("[V4-VIDEO] estado pac:", e.message); return res.status(502).json({ ok: false, error: "Falha ao consultar o vídeo." }); }
    });
    app.post("/api/paciente/consulta/:id/video/responder", authPaciente, async (req, res) => {
      semCache(res);
      try {
        const ag = await doPaciente(idOk(req.params.id), req.pacienteId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo) return negar(res, motivo);
        const c = await estado(ag.id);
        if (c.status !== "chamando") return res.status(409).json({ ok: false, status: c.status, error: "Não há convite de vídeo pendente." });
        if (req.body?.aceitar !== true) {
          await salvar(ag.id, { ...c, status: "recusado", expira: null });
          try { await pool.query(`INSERT INTO consulta_mensagens (agendamento_id, autor, texto, agendamento_type) VALUES ($1,'paciente',$2,'especialista')`, [ag.id, "Prefiro continuar pelo chat."]); } catch (_) {}
          return res.json({ ok: true, status: "recusado" });
        }
        await salvar(ag.id, { ...c, status: "em_chamada", expira: null });
        return res.json({ ok: true, status: "em_chamada", ...(await token(ag, "paciente")) });
      } catch (e) { log.error("[V4-VIDEO] responder:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível entrar no vídeo." }); }
    });
    app.post("/api/paciente/consulta/:id/video/entrar", authPaciente, async (req, res) => {
      semCache(res);
      try {
        const ag = await doPaciente(idOk(req.params.id), req.pacienteId);
        const motivo = motivoBloqueioVideo(ag, regras);
        if (motivo) return negar(res, motivo);
        if ((await estado(ag.id)).status !== "em_chamada") return res.status(409).json({ ok: false, code: "SEM_CONVITE", error: "Aguarde o convite do médico." });
        return res.json({ ok: true, ...(await token(ag, "paciente")) });
      } catch (e) { log.error("[V4-VIDEO] entrar pac:", e.message); return res.status(502).json({ ok: false, error: "Não foi possível entrar no vídeo." }); }
    });
  }
  return { instalar, estado };
}
