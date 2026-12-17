// Autorização da rota atualizar-triagem. Dados fictícios.
import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { criarAcessoAtendimento, hashChave } from "../acesso-atendimento.js";

const SEG = "segredo-de-teste-ficticio";
const so = (v) => String(v || "").replace(/\D/g, "");

function cenario() {
  const atendimentos = {
    101: { id: 101, status: "triagem", medico_id: null, criado_em: new Date(), cpf: "529.982.247-25", pagador_cpf: null, tel: "(98) 99999-0001", conta_paciente_id: null, acesso_hashes: [hashChave("chave-do-101-ficticia-aaaaaaaaaaaa")] },
    102: { id: 102, status: "triagem", medico_id: null, criado_em: new Date(), cpf: "111.444.777-35", pagador_cpf: "529.982.247-25", tel: "98999990001", conta_paciente_id: null, acesso_hashes: [hashChave("chave-do-102-ficticia-bbbbbbbbbbbb")] },
  };
  const pacientes = { 7: { id: 7, cpf: "52998224725", tel: "98999990001" }, 8: { id: 8, cpf: "39053344705", tel: "11988887777" } };
  const pool = {
    async query(sql, params = []) {
      if (/ALTER TABLE/.test(sql)) return { rows: [] };
      if (/SELECT id, status, medico_id, acesso_hashes/.test(sql)) {
        const a = atendimentos[params[0]]; return { rows: a ? [a] : [] };
      }
      if (/JOIN pacientes p/.test(sql)) {
        const a = atendimentos[params[0]], p = pacientes[params[1]];
        const ok = a && p && (a.conta_paciente_id === p.id || (so(a.cpf) === so(p.cpf) || so(a.pagador_cpf) === so(p.cpf)) && so(a.tel).slice(-11) === so(p.tel).slice(-11));
        return { rows: ok ? [{ id: a.id }] : [] };
      }
      if (/RIGHT\(regexp_replace/.test(sql)) {
        const a = atendimentos[params[0]];
        const ok = a && (so(a.cpf) === params[1] || so(a.pagador_cpf) === params[1]) && so(a.tel).slice(-10) === params[2];
        return { rows: ok ? [{ "?column?": 1 }] : [] };
      }
      if (/medicos/.test(sql)) return { rows: [] };
      throw new Error("consulta inesperada: " + sql.slice(0, 60));
    },
  };
  return criarAcessoAtendimento({ pool, segredo: SEG });
}
const req = (h = {}) => ({ headers: h, socket: {} });

test("chave do próprio atendimento libera", async () => {
  const r = await cenario().autorizarTriagem(req({ "x-atendimento-chave": "chave-do-101-ficticia-aaaaaaaaaaaa" }), 101, {});
  assert.deepEqual([r.ok, r.papel], [true, "chave"]);
});

test("chave de outro atendimento não libera", async () => {
  const r = await cenario().autorizarTriagem(req({ "x-atendimento-chave": "chave-do-102-ficticia-bbbbbbbbbbbb" }), 101, {});
  assert.equal(r.ok, false);
});

test("só o id, sem chave, sessão ou dados: negado", async () => {
  const r = await cenario().autorizarTriagem(req(), 101, {});
  assert.equal(r.ok, false);
});

test("atacante com id e CPF de outra pessoa: negado", async () => {
  const r = await cenario().autorizarTriagem(req(), 101, { cpf: "39053344705", tel: "98999990001" });
  assert.equal(r.ok, false);
});

test("CPF certo e celular errado: negado", async () => {
  const r = await cenario().autorizarTriagem(req(), 101, { cpf: "52998224725", tel: "98911112222" });
  assert.equal(r.ok, false);
});

test("app antigo: CPF e celular do atendimento liberam só em modo compatível", async () => {
  const r = await cenario().autorizarTriagem(req(), 101, { cpf: "529.982.247-25", tel: "+55 98 99999-0001" });
  assert.deepEqual([r.ok, r.papel], [true, "compat"]);
});

test("consulta para terceiro: CPF do pagador também confere", async () => {
  const r = await cenario().autorizarTriagem(req(), 102, { cpf: "52998224725", tel: "98999990001" });
  assert.deepEqual([r.ok, r.papel], [true, "compat"]);
});

test("paciente logado dono libera; logado de outra conta não", async () => {
  const dono = jwt.sign({ tipo: "paciente", id: 7 }, SEG);
  const outro = jwt.sign({ tipo: "paciente", id: 8 }, SEG);
  const a = await cenario().autorizarTriagem(req({ authorization: "Bearer " + dono }), 101, {});
  const b = await cenario().autorizarTriagem(req({ authorization: "Bearer " + outro }), 101, {});
  assert.deepEqual([a.ok, a.papel], [true, "paciente"]);
  assert.equal(b.ok, false);
});

test("token forjado com outro segredo: negado", async () => {
  const falso = jwt.sign({ tipo: "paciente", id: 7 }, "segredo-errado");
  const r = await cenario().autorizarTriagem(req({ authorization: "Bearer " + falso }), 101, {});
  assert.equal(r.ok, false);
});

test("atendimento inexistente é sinalizado", async () => {
  const r = await cenario().autorizarTriagem(req(), 999, { cpf: "52998224725", tel: "98999990001" });
  assert.equal(r.inexistente, true);
});

// ── Chat e anexos do app: login do paciente ou chave do próprio atendimento ──
import { pacienteOuChave } from "../acesso-atendimento.js";

function rodar(mw, req) {
  return new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ next: false, code: this.code, body: b }); } };
    mw(req, res, () => resolve({ next: true, req }));
  });
}
const reqChat = (id, h = {}) => ({ params: { id: String(id) }, headers: h, socket: {}, path: `/api/paciente/atendimento/${id}/chat-v2` });

test("chat: chave do atendimento libera só aquele atendimento", async () => {
  const mw = pacienteOuChave(cenario(), { segredo: SEG });
  const ok = await rodar(mw, reqChat(101, { "x-atendimento-chave": "chave-do-101-ficticia-aaaaaaaaaaaa" }));
  assert.equal(ok.next, true);
  assert.equal(ok.req.chaveAtendimentoId, 101);
  assert.equal(ok.req.pacienteId, undefined, "chave não vira login");
  const outro = await rodar(mw, reqChat(102, { "x-atendimento-chave": "chave-do-101-ficticia-aaaaaaaaaaaa" }));
  assert.deepEqual([outro.next, outro.code], [false, 401]);
});

test("chat: sem credencial ou com token inválido, 401", async () => {
  const mw = pacienteOuChave(cenario(), { segredo: SEG });
  assert.equal((await rodar(mw, reqChat(101))).code, 401);
  assert.equal((await rodar(mw, reqChat(101, { authorization: "Bearer " + jwt.sign({ tipo: "paciente", id: 7 }, "outro") }))).code, 401);
  assert.equal((await rodar(mw, reqChat(101, { authorization: "Bearer " + jwt.sign({ tipo: "medico", id: 1, email: "a@b.c" }, SEG) }))).code, 401);
});

test("chat: login do paciente continua funcionando", async () => {
  const mw = pacienteOuChave(cenario(), { segredo: SEG });
  const r = await rodar(mw, reqChat(101, { authorization: "Bearer " + jwt.sign({ tipo: "paciente", id: 7 }, SEG) }));
  assert.equal(r.next, true);
  assert.equal(r.req.pacienteId, 7);
});
