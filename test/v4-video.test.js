import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { criarVideoEspecialista, motivoBloqueioVideo } from "../v4-video.js";

const base = { id: 7, especialista_id: 10, especialista_nome: "Dr. Augusto", paciente_id: 42, paciente_nome: "Ana", pagamento_status: "confirmado", status: "agendada", modalidade: "video", horario_agendado: new Date().toISOString(), v4_solicitacao_id: "x" };
const regras = { videoLiberado: () => true, janelaOk: () => true };

test("regras de bloqueio", () => {
  assert.equal(motivoBloqueioVideo(base, regras), null);
  assert.equal(motivoBloqueioVideo(null, regras), "nao_encontrada");
  assert.equal(motivoBloqueioVideo(base, { ...regras, videoLiberado: () => false }), "video_desligado");
  assert.equal(motivoBloqueioVideo({ ...base, pagamento_status: "pendente" }, regras), "pagamento_pendente");
  assert.equal(motivoBloqueioVideo({ ...base, status: "encerrada" }, regras), "encerrada");
  assert.equal(motivoBloqueioVideo({ ...base, modalidade: "chat" }, regras), "modalidade_chat");
  assert.equal(motivoBloqueioVideo(base, { ...regras, janelaOk: () => false }), "fora_do_horario");
});

function ambiente(ag) {
  const convites = new Map(), msgs = [], salas = new Set();
  const pool = { query: async (sql, p = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/FROM v4_video_convites/.test(sql)) { const c = convites.get(p[0]); return { rows: c ? [c] : [] }; }
    if (/INSERT INTO v4_video_convites/.test(sql)) { convites.set(p[0], { status: p[1], seq: p[2], expira: p[3] }); return { rows: [] }; }
    if (/INSERT INTO consulta_mensagens/.test(sql)) { msgs.push(p); return { rows: [] }; }
    if (/FROM agendamentos_especialistas WHERE id=\$1 AND especialista_id=\$2/.test(sql)) return { rows: ag.id === p[0] && ag.especialista_id === p[1] ? [ag] : [] };
    if (/FROM agendamentos_especialistas WHERE id=\$1 AND paciente_id=\$2/.test(sql)) return { rows: ag.id === p[0] && ag.paciente_id === p[1] ? [ag] : [] };
    throw new Error("SQL inesperado: " + sql);
  } };
  const daily = { configurado: true, garantirSala: async (n) => { salas.add(n); return { url: "https://x.daily.co/" + n, config: { exp: 9e9 } }; }, criarToken: async (o) => ({ token: "tok-" + o.idUsuario + "-" + o.dono }), excluirSala: async (n) => salas.delete(n) };
  const authEspecialista = (req, res, next) => { const id = Number(req.get("x-esp")); if (!id) return res.status(401).json({ ok: false }); req.especialistaId = id; next(); };
  const authPaciente = (req, res, next) => { const id = Number(req.get("x-pac")); if (!id) return res.status(401).json({ ok: false }); req.pacienteId = id; next(); };
  const mk = () => { const app = express(); app.use(express.json()); criarVideoEspecialista({ pool, daily, authEspecialista, authPaciente, ...regras, log: { log() {}, error() {} } }).instalar(app); return app; };
  return { mk, msgs, salas };
}
async function ouvir(app) { const s = app.listen(0); await new Promise((r) => s.once("listening", r)); return { s, url: `http://127.0.0.1:${s.address().port}` }; }

test("fluxo completo entre duas instâncias e controle de acesso", async () => {
  const { mk, msgs, salas } = ambiente({ ...base });
  const a = await ouvir(mk()), b = await ouvir(mk());
  const E = { "x-esp": "10", "Content-Type": "application/json" }, P = { "x-pac": "42", "Content-Type": "application/json" };
  try {
    const sem = await fetch(`${b.url}/api/paciente/consulta/7/video/entrar`, { method: "POST", headers: P });
    assert.equal(sem.status, 409, "paciente não entra sem convite");
    const outroMed = await fetch(`${a.url}/api/especialista/v4/consulta/7/video/convite`, { method: "POST", headers: { "x-esp": "11" } });
    assert.equal(outroMed.status, 404, "outro especialista não chama");
    const outroPac = await fetch(`${b.url}/api/paciente/consulta/7/video/estado`, { headers: { "x-pac": "99" } });
    assert.equal(outroPac.status, 404, "outro paciente não vê");
    const conv = await (await fetch(`${a.url}/api/especialista/v4/consulta/7/video/convite`, { method: "POST", headers: E })).json();
    assert.equal(conv.status, "chamando"); assert.ok(conv.token.endsWith("true"));
    const est = await (await fetch(`${b.url}/api/paciente/consulta/7/video/estado`, { headers: P })).json();
    assert.equal(est.status, "chamando", "convite feito numa instância aparece na outra");
    const ac = await (await fetch(`${b.url}/api/paciente/consulta/7/video/responder`, { method: "POST", headers: P, body: JSON.stringify({ aceitar: true }) })).json();
    assert.equal(ac.status, "em_chamada"); assert.ok(ac.token.endsWith("false"));
    const rec = await fetch(`${a.url}/api/paciente/consulta/7/video/entrar`, { method: "POST", headers: P });
    assert.equal(rec.status, 200, "reconexão durante a chamada");
    const fim = await (await fetch(`${a.url}/api/especialista/v4/consulta/7/video/encerrar`, { method: "POST", headers: E })).json();
    assert.equal(fim.status, "encerrado"); assert.equal(salas.size, 0);
    const depois = await fetch(`${b.url}/api/paciente/consulta/7/video/entrar`, { method: "POST", headers: P });
    assert.equal(depois.status, 409);
    assert.ok(msgs.some((m) => /Videochamada solicitada/.test(m[1])) && msgs.some((m) => /encerrada/.test(m[1])));
  } finally { a.s.close(); b.s.close(); }
});

test("consulta por chat não abre vídeo para nenhum dos dois", async () => {
  const { mk } = ambiente({ ...base, modalidade: "chat" });
  const a = await ouvir(mk());
  try {
    const r = await fetch(`${a.url}/api/especialista/v4/consulta/7/video/convite`, { method: "POST", headers: { "x-esp": "10" } });
    assert.equal(r.status, 409); assert.equal((await r.json()).code, "modalidade_chat");
    const e = await (await fetch(`${a.url}/api/paciente/consulta/7/video/estado`, { headers: { "x-pac": "42" } })).json();
    assert.equal(e.disponivel, false); assert.equal(e.status, "inativo");
  } finally { a.s.close(); }
});
