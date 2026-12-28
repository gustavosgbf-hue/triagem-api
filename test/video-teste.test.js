import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { criarDailyCliente, nomeSala, limparNomeUsuario } from "../daily-video.js";
import { criarRotasVideoTeste } from "../video-teste.js";

const KEY = "chave-secreta-de-teste-123";
function fakeDaily() {
  const salas = new Map(); const chamadas = [];
  const fetchImpl = async (url, opt) => {
    chamadas.push({ url, opt });
    assert.equal(opt.headers.Authorization, `Bearer ${KEY}`);
    const u = new URL(url); const p = u.pathname.replace("/v1", ""); const body = opt.body ? JSON.parse(opt.body) : null;
    const resp = (status, json) => ({ ok: status < 300, status, json: async () => json });
    if (opt.method === "POST" && p === "/rooms") { assert.equal(body.privacy, "private"); assert.ok(!("enable_recording" in body.properties)); const s = { name: body.name, url: `https://x.daily.co/${body.name}`, config: body.properties }; salas.set(body.name, s); return resp(200, s); }
    if (opt.method === "GET" && p.startsWith("/rooms/")) { const s = salas.get(decodeURIComponent(p.slice(7))); return s ? resp(200, s) : resp(404, { error: "not-found" }); }
    if (opt.method === "DELETE" && p.startsWith("/rooms/")) { const n = decodeURIComponent(p.slice(7)); return salas.delete(n) ? resp(200, { deleted: true }) : resp(404, {}); }
    if (opt.method === "POST" && p === "/meeting-tokens") { assert.ok(body.properties.room_name); assert.ok(body.properties.exp); return resp(200, { token: "tok-" + body.properties.user_id + "-" + body.properties.is_owner }); }
    return resp(500, {});
  };
  return { salas, chamadas, fetchImpl };
}

test("nomeSala e limpeza de nome", () => {
  assert.equal(nomeSala("cj24-teste", -7), "cj24-teste-7");
  assert.throws(() => nomeSala("x", 0));
  assert.equal(limparNomeUsuario("<b>Ana</b>"), "bAna/b");
});

test("sem API key não chama a Daily", async () => {
  const d = criarDailyCliente({ apiKey: "", fetchImpl: () => { throw new Error("não deveria chamar"); } });
  assert.equal(d.configurado, false);
  await assert.rejects(() => d.criarSala("a"), /não configurada/);
});

test("token expira junto com a sala e erro não vaza a key", async () => {
  const f = fakeDaily();
  const d = criarDailyCliente({ apiKey: KEY, fetchImpl: f.fetchImpl, agora: () => 1_000_000_000 });
  const sala = await d.garantirSala("cj24-teste-1", { minutos: 30 });
  const t = await d.criarToken({ sala: sala.name, nomeUsuario: "Ana", idUsuario: "p1", expSala: sala.config.exp });
  assert.equal(t.exp, sala.config.exp);
  const ruim = criarDailyCliente({ apiKey: KEY, fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ info: "boom" }) }) });
  await assert.rejects(() => ruim.criarSala("z"), (e) => !String(e.message).includes(KEY));
});

async function servidor({ admin, row }) {
  const f = fakeDaily();
  const daily = criarDailyCliente({ apiKey: KEY, fetchImpl: f.fetchImpl });
  const modoTeste = { adminDaRequisicao: async (req) => (req.get("authorization") === "Bearer admin" ? admin : null) };
  // Banco falso: atendimento fictício + tabela de convites (compartilhada entre "instâncias").
  const convites = new Map();
  const poolFn = () => ({ query: async (sql, params = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/FROM modo_teste_video_convites/.test(sql)) { const c = convites.get(params[0]); return { rows: c ? [c] : [] }; }
    if (/INSERT INTO modo_teste_video_convites/.test(sql)) { convites.set(params[0], { status: params[1], seq: params[2], expira: params[3] }); return { rows: [] }; }
    const [id] = params; return { rows: id === row.id ? [row] : [] };
  } });
  const app = express();
  criarRotasVideoTeste({ poolFn, daily, modoTeste, log: { log() {}, error() {} } }).instalar(app);
  // Segunda instância do servidor, com o mesmo banco: o convite precisa valer nas duas.
  const app2 = express(); app2.use(express.json());
  criarRotasVideoTeste({ poolFn, daily, modoTeste, log: { log() {}, error() {} } }).instalar(app2);
  const srv = app.listen(0); await new Promise((r) => srv.once("listening", r));
  const srv2 = app2.listen(0); await new Promise((r) => srv2.once("listening", r));
  srv.on("close", () => srv2.close());
  return { base: `http://127.0.0.1:${srv.address().port}`, base2: `http://127.0.0.1:${srv2.address().port}`, srv, f };
}

test("médico, paciente com chave e acesso negado", async () => {
  const row = { id: 3, nome: "Mariana Exemplo", chave: "k-abc-123", admin_medico_id: 9, status: "aguardando" };
  const { base, base2, srv, f } = await servidor({ admin: { id: 9, nome: "Dr. Teste" }, row });
  try {
    const med = await (await fetch(`${base}/api/admin/modo-teste/video/-3/entrar`, { method: "POST", headers: { Authorization: "Bearer admin" } })).json();
    assert.equal(med.papel, "medico"); assert.ok(med.token.endsWith("true")); assert.ok(!JSON.stringify(med).includes(KEY));
    const sem = await fetch(`${base}/api/admin/modo-teste/video/-3/entrar`, { method: "POST", headers: { "X-Teste-Chave": "k-abc-123" } });
    assert.equal(sem.status, 409, "paciente não entra sem convite aceito");
    const P = { "X-Teste-Chave": "k-abc-123", "Content-Type": "application/json" };
    const naoPac = await fetch(`${base}/api/admin/modo-teste/video/-3/convite`, { method: "POST", headers: P });
    assert.equal(naoPac.status, 401, "paciente não inicia vídeo");
    const conv = await (await fetch(`${base}/api/admin/modo-teste/video/-3/convite`, { method: "POST", headers: { Authorization: "Bearer admin" } })).json();
    assert.equal(conv.status, "chamando");
    const est = await (await fetch(`${base2}/api/admin/modo-teste/video/-3/estado`, { headers: P })).json();
    assert.equal(est.status, "chamando", "convite feito numa instância aparece na outra"); assert.equal(est.papel, "paciente");
    const pac = await (await fetch(`${base}/api/admin/modo-teste/video/-3/responder`, { method: "POST", headers: P, body: JSON.stringify({ aceitar: true }) })).json();
    assert.equal(pac.papel, "paciente"); assert.ok(pac.token.endsWith("false"));
    const rec = await (await fetch(`${base}/api/admin/modo-teste/video/-3/entrar`, { method: "POST", headers: P })).json();
    assert.equal(rec.papel, "paciente", "reconexão durante a chamada");
    const fim = await (await fetch(`${base}/api/admin/modo-teste/video/-3/encerrar-video`, { method: "POST", headers: { Authorization: "Bearer admin" } })).json();
    assert.equal(fim.status, "encerrado");
    const depois = await fetch(`${base}/api/admin/modo-teste/video/-3/entrar`, { method: "POST", headers: P });
    assert.equal(depois.status, 409, "após encerrar, paciente precisa de novo convite");
    await fetch(`${base}/api/admin/modo-teste/video/-3/convite`, { method: "POST", headers: { Authorization: "Bearer admin" } });
    const recusa = await (await fetch(`${base}/api/admin/modo-teste/video/-3/responder`, { method: "POST", headers: P, body: JSON.stringify({ aceitar: false }) })).json();
    assert.equal(recusa.status, "recusado");
        const neg = await fetch(`${base}/api/admin/modo-teste/video/-3/entrar`, { method: "POST", headers: { "X-Teste-Chave": "errada" } });
    assert.equal(neg.status, 401);
    const pos = await fetch(`${base}/api/admin/modo-teste/video/3/entrar`, { method: "POST", headers: { Authorization: "Bearer admin" } });
    assert.equal(pos.status, 404, "IDs positivos (atendimentos reais) nunca são aceitos");
    const del = await (await fetch(`${base}/api/admin/modo-teste/video/-3`, { method: "DELETE", headers: { Authorization: "Bearer admin" } })).json();
    assert.equal(f.salas.size, 0);
  } finally { srv.close(); }
});
