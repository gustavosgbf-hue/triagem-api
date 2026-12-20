// Testes do Ambiente de Testes (modo-teste.js).
// Unidade: sempre. Integração (isolamento real em Postgres): defina TEST_DATABASE_URL
// apontando para um banco DESCARTÁVEL (as tabelas são recriadas).
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import pg from "pg";
import {
  cpfValido, idInternoTeste, normalizarDataIso, formatarParaPaciente, criarModoTeste,
  cpfFicticioPrescritor, PACIENTE_EXEMPLO, MEMED_HOMOLOG_API_URL,
} from "../modo-teste.js";

test("CPF do paciente exemplo 019.158.990-01 tem dígitos verificadores válidos", () => {
  assert.equal(PACIENTE_EXEMPLO.cpf, "01915899001");
  assert.equal(cpfValido("019.158.990-01"), true);
  assert.equal(cpfValido("019.158.990-02"), false);
  assert.equal(cpfValido("111.111.111-11"), false);
  assert.equal(cpfValido("123"), false);
});

test("somente IDs negativos são tratados como teste", () => {
  assert.equal(idInternoTeste("-17"), 17);
  assert.equal(idInternoTeste(-3), 3);
  for (const v of ["17", 17, "0", "-0", "", null, undefined, "-1a", "-1.5", "1-2", "-", "abc"]) {
    assert.equal(idInternoTeste(v), 0, `valor ${v}`);
  }
});

test("datas de nascimento", () => {
  assert.equal(normalizarDataIso("14/05/1990"), "1990-05-14");
  assert.equal(normalizarDataIso("1990-05-14"), "1990-05-14");
  assert.equal(normalizarDataIso("31/02/1990"), "");
  assert.equal(normalizarDataIso("01/01/2999"), "");
});

test("resposta ao paciente não inclui dados clínicos nem a chave", () => {
  const p = formatarParaPaciente({ id: 5, nome: "X", cpf: "1", status: "aguardando", prontuario: "segredo", chave: "k", queixa: "q" });
  assert.equal(p.id, -5);
  assert.equal(p.pagamento_status, "isento_admin");
  assert.equal("prontuario" in p, false);
  assert.equal("chave" in p, false);
  assert.equal("queixa" in p, false);
});

test("CPF fictício do prescritor de homologação é válido e determinístico", () => {
  const c = cpfFicticioPrescritor(1);
  assert.equal(cpfValido(c), true);
  assert.equal(cpfFicticioPrescritor(1), c);
});

test("recusa configuração com Memed de produção", () => {
  assert.throws(() => criarModoTeste({ pool: {}, memed: { apiUrl: "https://api.memed.com.br/v1" } }));
  assert.throws(() => criarModoTeste({ pool: {}, memed: { scriptUrl: "https://partners.memed.com.br/integration.js" } }));
});

const DB = process.env.TEST_DATABASE_URL;
test("integração: isolamento, autorização e fluxo completo", { skip: !DB && "TEST_DATABASE_URL ausente" }, async (t) => {
  const SECRET = "segredo-teste";
  const ADMIN = "gustavosgbf@gmail.com";
  const pool = new pg.Pool({ connectionString: DB });
  const sqls = [];
  const queryOriginal = pool.query.bind(pool);
  pool.query = (sql, params) => { sqls.push(typeof sql === "string" ? sql : sql.text); return queryOriginal(sql, params); };

  await queryOriginal(`DROP TABLE IF EXISTS modo_teste_mensagens, modo_teste_atendimentos, medicos, fila_atendimentos, mensagens CASCADE`);
  await queryOriginal(`CREATE TABLE medicos (id SERIAL PRIMARY KEY, nome TEXT, email TEXT, crm TEXT, uf TEXT, ativo BOOLEAN, cpf_medico TEXT)`);
  await queryOriginal(`INSERT INTO medicos (nome,email,crm,uf,ativo,cpf_medico) VALUES ('Gustavo Admin',$1,'12345','MA',true,'99988877766'),('Outro Médico','outro@x.com','999','SP',true,null)`, [ADMIN]);
  await queryOriginal(`CREATE TABLE fila_atendimentos (id SERIAL PRIMARY KEY, nome TEXT, status TEXT, medico_id INT, prontuario TEXT)`);
  await queryOriginal(`CREATE TABLE mensagens (id SERIAL PRIMARY KEY, atendimento_id INT, texto TEXT)`);
  await queryOriginal(`INSERT INTO fila_atendimentos (nome,status) VALUES ('Paciente Real','aguardando')`);

  const fetchChamadas = [];
  const fetchFalso = async (url, opts = {}) => {
    fetchChamadas.push({ url, body: opts.body });
    if (!opts.method) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 201, json: async () => ({ data: { attributes: { token: "tok-homolog" } } }) };
  };
  const mt = criarModoTeste({ pool, jwtSecret: SECRET, fetchImpl: fetchFalso, log: { log() {}, warn() {}, error() {} } });

  const app = express();
  mt.instalar(app);
  // Rotas "reais" simuladas: registram qualquer requisição que vazar.
  const vazamentos = [];
  app.use(express.json());
  app.all("*", (req, res) => { vazamentos.push(`${req.method} ${req.path}`); res.json({ real: true }); });

  const srv = app.listen(0);
  t.after(async () => { srv.close(); await pool.end(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tokAdmin = jwt.sign({ id: 1, nome: "Gustavo Admin", email: ADMIN, crm: "12345" }, SECRET);
  const tokOutro = jwt.sign({ id: 2, nome: "Outro", email: "outro@x.com", crm: "999" }, SECRET);
  const tokFalsoAdmin = jwt.sign({ id: 2, nome: "Outro", email: ADMIN, crm: "999" }, SECRET); // e-mail forjado, id de outro médico
  const tokAssinaturaErrada = jwt.sign({ id: 1, email: ADMIN, crm: "1" }, "outra-chave");
  const tokPaciente = jwt.sign({ id: 1, tipo: "paciente" }, SECRET);

  async function api(metodo, caminho, { token, chave, body } = {}) {
    const headers = { "Content-Type": "application/json", Origin: "https://painel.consultaja24h.com.br" };
    if (token) headers.Authorization = "Bearer " + token;
    if (chave) headers["X-Atendimento-Chave"] = chave;
    const r = await fetch(base + caminho, { method: metodo, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})), headers: r.headers };
  }

  // Autorização das rotas administrativas.
  for (const tk of [undefined, tokOutro, tokFalsoAdmin, tokAssinaturaErrada, tokPaciente]) {
    const r = await api("GET", "/api/admin/modo-teste/atendimentos", { token: tk });
    assert.equal(r.status, 403);
  }

  // Criação com validação de CPF.
  let r = await api("POST", "/api/admin/modo-teste/atendimentos", { token: tokAdmin, body: { ...PACIENTE_EXEMPLO, cpf: "01915899002" } });
  assert.equal(r.status, 400);
  r = await api("POST", "/api/admin/modo-teste/atendimentos", { token: tokAdmin, body: PACIENTE_EXEMPLO });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://painel.consultaja24h.com.br");
  const at = r.body.atendimento;
  assert.ok(at.id < 0);
  assert.equal(at.status, "aguardando");
  const chave = new URL(at.link_paciente).hash.replace("#k=", "");
  assert.ok(chave.length >= 30);
  assert.match(at.link_paciente, /^https:\/\/consultaja24h\.com\.br\/atendimento\/\?consulta=-\d+&cj_teste=1#k=/);

  // Outro médico não acessa nada do atendimento fictício.
  for (const [m, c, b] of [["GET", `/api/atendimento/status/${at.id}`], ["GET", `/api/chat/${at.id}`],
    ["POST", "/api/chat/enviar", { atendimentoId: at.id, autor: "medico", texto: "x" }],
    ["POST", "/api/atendimento/prontuario", { filaId: at.id, prontuario: "x" }],
    ["POST", "/api/atendimento/encerrar", { filaId: at.id }]]) {
    r = await api(m, c, { token: tokOutro, body: b });
    assert.equal(r.status, 401, `${m} ${c}`);
  }
  // Chave errada e chave correta.
  r = await api("GET", `/api/atendimento/status/${at.id}`, { chave: "x".repeat(32) });
  assert.equal(r.status, 401);
  r = await api("GET", `/api/atendimento/status/${at.id}`, { chave });
  assert.equal(r.status, 200);
  assert.equal(r.body.atendimento.status, "aguardando");
  assert.equal(r.body.atendimento.prontuario, undefined);
  // Paciente não age como médico.
  r = await api("POST", "/api/atendimento/encerrar", { chave, body: { filaId: at.id } });
  assert.equal(r.status, 401);
  r = await api("POST", "/api/chat/enviar", { chave, body: { atendimentoId: at.id, autor: "medico", texto: "x" } });
  assert.equal(r.status, 401);
  // Paciente só envia depois de assumido.
  r = await api("POST", "/api/chat/enviar", { chave, body: { atendimentoId: at.id, autor: "paciente", texto: "oi" } });
  assert.equal(r.status, 403);

  // Fluxo médico.
  r = await api("POST", `/api/admin/modo-teste/atendimentos/${at.id}/assumir`, { token: tokAdmin });
  assert.equal(r.body.atendimento.status, "assumido");
  assert.equal(r.body.atendimento.medico_id, 1);
  r = await api("GET", `/api/atendimento/status/${at.id}`, { token: tokAdmin });
  assert.equal(r.body.atendimento.cpf, "01915899001");
  assert.equal(r.body.atendimento.pagamento_status, "isento_admin");
  r = await api("POST", "/api/chat/enviar", { token: tokAdmin, body: { atendimentoId: at.id, autor: "medico", autorId: 1, texto: "Olá, sou o médico." } });
  assert.equal(r.status, 200);
  r = await api("POST", "/api/chat/enviar", { chave, body: { atendimentoId: at.id, autor: "paciente", texto: "Olá doutor" } });
  assert.equal(r.status, 200);
  r = await api("GET", `/api/chat/${at.id}`, { token: tokAdmin });
  assert.deepEqual(r.body.mensagens.map((m) => m.autor), ["medico", "paciente"]);
  assert.ok(r.body.mensagens.every((m) => m.atendimento_id === at.id));
  r = await api("POST", "/api/atendimento/prontuario", { token: tokAdmin, body: { filaId: at.id, prontuario: "HDA: teste" } });
  assert.equal(r.body.ok, true);
  r = await api("GET", `/api/atendimento/${at.id}/memed-context`, { token: tokAdmin });
  assert.equal(r.body.data_nascimento, "14/05/1990");
  r = await api("POST", "/api/memed/prescricao-chat", { token: tokAdmin, body: { atendimentoId: at.id, prescriptionId: "abc123" } });
  assert.equal(r.body.ok, true);
  r = await api("POST", "/api/memed/prescricao-chat", { token: tokAdmin, body: { atendimentoId: at.id, prescriptionId: "abc123" } });
  assert.equal(r.body.reutilizado, true);
  r = await api("POST", `/api/medico/atendimento/${at.id}/link-paciente`, { token: tokAdmin });
  assert.equal(r.body.link, at.link_paciente);
  r = await api("POST", "/api/atendimento/atualizar-paciente", { token: tokAdmin, body: { filaId: at.id, nome: "Nome Editado", cpf: "01915899001", data_nascimento: "14/05/1990" } });
  assert.equal(r.body.atendimento.nome, "Nome Editado");
  r = await api("POST", "/api/atendimento/encerrar", { token: tokAdmin, body: { filaId: at.id, status: "Atendido", documentos_emitidos: "Receita" } });
  assert.equal(r.body.atendimento.status, "encerrado");
  r = await api("GET", `/api/atendimento/status/${at.id}`, { chave });
  assert.equal(r.body.atendimento.status, "encerrado");

  // Memed: somente homologação, prescritor fictício (sem CPF real do médico).
  r = await api("GET", "/api/admin/modo-teste/memed/token", { token: tokAdmin });
  assert.equal(r.body.token, "tok-homolog");
  assert.equal(r.body.ambiente, "homologacao");
  assert.ok(fetchChamadas.length >= 1);
  for (const c of fetchChamadas) {
    assert.ok(c.url.startsWith(MEMED_HOMOLOG_API_URL), c.url);
    assert.ok(!String(c.body || "").includes("99988877766"), "CPF real enviado à Memed");
  }

  // Reiniciar e excluir.
  r = await api("POST", `/api/admin/modo-teste/atendimentos/${at.id}/reiniciar`, { token: tokAdmin });
  assert.equal(r.body.atendimento.status, "aguardando");
  r = await api("GET", `/api/chat/${at.id}`, { token: tokAdmin });
  assert.equal(r.body.mensagens.length, 0);
  r = await api("POST", "/api/admin/modo-teste/atendimentos", { token: tokAdmin, body: { ...PACIENTE_EXEMPLO, inicio: "triagem", queixa: "" } });
  const at2 = r.body.atendimento;
  assert.equal(at2.status, "triagem");
  const chave2 = new URL(at2.link_paciente).hash.replace("#k=", "");
  r = await api("POST", `/api/admin/modo-teste/atendimentos/${at2.id}/assumir`, { token: tokAdmin });
  assert.equal(r.status, 409);
  r = await api("POST", "/api/atendimento/atualizar-modalidade", { chave: chave2, body: { atendimentoId: at2.id, tipo: "chat" } });
  assert.equal(r.body.ok, true);
  r = await api("POST", "/api/atendimento/atualizar-triagem", { chave: chave2, body: { atendimentoId: at2.id, triagem: "Queixa: dor" } });
  assert.equal(r.body.atendimentoId, at2.id);
  r = await api("GET", `/api/atendimento/status/${at2.id}`, { chave: chave2 });
  assert.equal(r.body.atendimento.status, "aguardando");
  // A chave de um atendimento não abre outro.
  r = await api("GET", `/api/chat/${at2.id}`, { chave });
  assert.equal(r.status, 401);
  r = await api("DELETE", `/api/admin/modo-teste/atendimentos/${at.id}`, { token: tokAdmin });
  assert.equal(r.body.ok, true);
  r = await api("GET", `/api/atendimento/status/${at.id}`, { token: tokAdmin });
  assert.equal(r.status, 404);

  // Barreira: rotas sem tratamento específico com ID negativo nunca chegam às rotas reais.
  r = await api("POST", "/api/chat/upload", { token: tokAdmin, body: { atendimentoId: at2.id } });
  assert.equal(r.status, 404);
  r = await api("GET", `/api/qualquer/${at2.id}/coisa`, { token: tokAdmin });
  assert.equal(r.status, 404);
  r = await api("POST", "/api/notify", { body: { atendimentoId: at2.id } });
  assert.equal(r.status, 404);
  assert.deepEqual(vazamentos, []);

  // IDs positivos seguem para as rotas reais sem interferência.
  r = await api("GET", "/api/atendimento/status/1", { token: tokAdmin });
  assert.equal(r.body.real, true);
  r = await api("POST", "/api/chat/enviar", { token: tokAdmin, body: { atendimentoId: 1, autor: "medico", texto: "x" } });
  assert.equal(r.body.real, true);
  assert.deepEqual(vazamentos, ["GET /api/atendimento/status/1", "POST /api/chat/enviar"]);

  // Nenhuma tabela real foi tocada: só modo_teste_* e leitura de medicos.
  for (const sql of sqls) {
    const s = sql.replace(/modo_teste_\w+/g, "");
    assert.ok(!/\b(fila_atendimentos|mensagens|pacientes|pagamentos|repasses|agendamentos)\b/i.test(s), sql);
    if (/\bmedicos\b/.test(s)) assert.match(s.trim(), /^SELECT/i);
  }
  const { rows } = await queryOriginal(`SELECT (SELECT COUNT(*) FROM fila_atendimentos)::int f, (SELECT COUNT(*) FROM mensagens)::int m, (SELECT prontuario FROM fila_atendimentos WHERE id=1) p`);
  assert.deepEqual(rows[0], { f: 1, m: 0, p: null });
});

test("protótipo V4 exige admin autenticado e não fica disponível para outros médicos", async (t) => {
  const secret = "jwt-unit-test";
  const email = "admin@example.test";
  const pool = { query: async (sql, params) => ({ rows: /SELECT id, nome, email/.test(sql) && params[0] === 1 ? [{ id: 1, email }] : [] }) };
  const app = express();
  criarModoTeste({pool, jwtSecret: secret, adminEmail: email, log: {log(){}, error(){}}}).instalar(app);
  const srv = app.listen(0);
  t.after(() => srv.close());
  const url = "http://127.0.0.1:" + srv.address().port + "/api/admin/modo-teste/especialistas-v4";
  const token = (id, mail) => jwt.sign({id, email:mail, crm:"123"}, secret);
  for (const tk of ["", token(2, "other@example.test"), token(2, email)]) {
    const r = await fetch(url, {headers: tk ? {Authorization:"Bearer " + tk}: {}});
    assert.equal(r.status, 403);
    assert.equal((await r.json()).html, undefined);
  }
  const r = await fetch(url, {headers:{Authorization:"Bearer " + token(1,email)}});
  assert.equal(r.status, 200);
  assert.match(r.headers.get("cache-control"), /no-store/);
  assert.match((await r.json()).html, /Protótipo V4/);
});
