import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chaveValida, extrairFonte, decifrar, interpretarReferrer, linhasInsights, plataformaCampanha, montarRelatorio, processarInstalacoes, sincronizarGasto, cruzamento } from "../meta-atribuicao.js";

// Chave e referrer sintéticos no formato exato da Meta (AES-256-GCM, hex, tag de 16 bytes ao fim da cifra).
const CHAVE = crypto.randomBytes(32).toString("hex");
function referrerMeta(payload, { chave = CHAVE, rede = "facebook" } = {}) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", Buffer.from(chave, "hex"), nonce);
  const cifra = Buffer.concat([c.update(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8"), c.final(), c.getAuthTag()]);
  const conteudo = JSON.stringify({ app: 936397675417976, t: 1791596558, source: { data: cifra.toString("hex"), nonce: nonce.toString("hex") } });
  const src = rede === "instagram" ? "apps.instagram.com" : "apps.facebook.com";
  return `utm_source=${src}&utm_campaign=${rede === "instagram" ? "ig4a" : "fb4a"}&utm_content=${encodeURIComponent(conteudo)}`;
}
const PAYLOAD = (n) => ({ ad_id: `9${n}`, adgroup_id: `9${n}`, adgroup_name: `Anúncio ${n}`, campaign_id: `8${n}`, campaign_name: `Conjunto ${n}`, campaign_group_id: `7${n}`, campaign_group_name: `CJ24 | Android | Campanha ${n}`, account_id: "703986242804196", ad_objective_name: "APP_INSTALLS", is_instagram: false, publisher_platform: "facebook" });

test("chave: só 64 caracteres hex", () => {
  assert.equal(chaveValida(CHAVE), true);
  assert.equal(chaveValida(""), false); assert.equal(chaveValida(undefined), false); assert.equal(chaveValida("zz".repeat(32)), false);
});

test("descriptografa referrer da Meta e mapeia campanha, conjunto e anúncio", () => {
  const r = interpretarReferrer(referrerMeta(PAYLOAD(1)), CHAVE);
  assert.equal(r.status, "ok"); assert.equal(r.rede, "facebook");
  assert.equal(r.campanha_id, "71"); assert.equal(r.campanha_nome, "CJ24 | Android | Campanha 1");
  assert.equal(r.conjunto_id, "81"); assert.equal(r.anuncio_id, "91"); assert.equal(r.anuncio_nome, "Anúncio 1");
});

test("IDs inteiros reais de 64 bits conservam precisão e adgroup_id identifica o anúncio", () => {
  const raw = '{"account_id":703986242804196,"campaign_group_id":120250115407740353,"campaign_id":120250115407750353,"ad_id":120250174771030353,"adgroup_id":120250174762060353,"adgroup_name":"Anúncio \\"ad_id\\":123"}';
  const r = interpretarReferrer(referrerMeta(raw), CHAVE);
  assert.equal(r.status, "ok");
  assert.equal(r.account_id, "703986242804196");
  assert.equal(r.campanha_id, "120250115407740353");
  assert.equal(r.conjunto_id, "120250115407750353");
  assert.equal(r.anuncio_id, "120250174762060353");
  assert.equal(r.anuncio_nome, 'Anúncio "ad_id":123');
  const fallback = interpretarReferrer(referrerMeta('{"ad_id":120250174771030353}'), CHAVE);
  assert.equal(fallback.anuncio_id, "120250174771030353");
});

test("chave errada: status falha sem expor detalhe nem a chave", () => {
  const outra = crypto.randomBytes(32).toString("hex");
  const r = interpretarReferrer(referrerMeta(PAYLOAD(2)), outra);
  assert.equal(r.status, "falha"); assert.equal(r.motivo, "nao_decifrou");
  assert.ok(!JSON.stringify(r).includes(outra) && !JSON.stringify(r).includes(CHAVE));
  assert.throws(() => decifrar("00".repeat(10), "00".repeat(12), CHAVE));
});

test("sem chave, sem bloco cifrado e referrer não Meta", () => {
  assert.equal(interpretarReferrer(referrerMeta(PAYLOAD(3)), undefined).status, "sem_chave");
  assert.equal(interpretarReferrer("utm_source=google-play&utm_medium=organic", CHAVE).status, "nao_meta");
  assert.equal(interpretarReferrer("utm_source=apps.facebook.com&utm_campaign=fb4a", CHAVE).status, "sem_dado");
  assert.equal(extrairFonte(null).ok, false);
});

test("gasto: linhas de insights por anúncio e instalações", () => {
  const l = linhasInsights([{ date_start: "2026-12-20", campaign_id: "1", campaign_name: "CJ24 | Android", adset_id: "2", ad_id: "3", ad_name: "A", spend: "12.34", impressions: "100", clicks: "5", actions: [{ action_type: "mobile_app_install", value: "4" }] }, { date_start: "x", ad_id: "9" }], "703986242804196");
  assert.equal(l.length, 1); assert.equal(l[0].gasto_centavos, 1234); assert.equal(l[0].instalacoes, 4);
});

test("plataforma da campanha", () => {
  assert.equal(plataformaCampanha("CJ24 | App iOS | Instalacoes"), "ios");
  assert.equal(plataformaCampanha("CJ24 | Android | Instalações"), "android");
  assert.equal(plataformaCampanha("Qualquer", "", new Set(["55"]), "55"), "android");
  assert.equal(plataformaCampanha("CJ24 | Reels | Links"), "web");
});

test("relatório: CAC e fatias somam o total da plataforma", () => {
  const r = montarRelatorio({
    android: [{ campanha_id: "71", campanha_nome: "A", instalacoes: 10, iniciaram: 2, pag: { novos: 1, recorrentes: 1, renovacoes: 0, novos_todos: 1, receita_centavos: 9980, pagamentos: 2 } }],
    web: [{ nivel: "comprovada", campanha: "x", novos: 2, recorrentes: 0, renovacoes: 0, novos_todos: 2, receita_centavos: 9980, pagamentos: 2 }],
    totais: [{ plataforma: "android", novos: 5, recorrentes: 3, renovacoes: 0, novos_todos: 5, receita_centavos: 40000, pagamentos: 8 }, { plataforma: "web", novos: 10, recorrentes: 0, renovacoes: 0, novos_todos: 10, receita_centavos: 50000, pagamentos: 10 }],
    gasto: [{ campanha_id: "71", campanha_nome: "CJ24 | Android", objetivo: "APP_INSTALLS", gasto_centavos: 30000 }, { campanha_id: "99", campanha_nome: "CJ24 | Reels", gasto_centavos: 20000 }],
    tabelas: { a: true, g: true }, diasGasto: 24
  }, { de: "2026-12-01", ate: "2026-12-24" });
  const a = r.plataformas.android;
  assert.equal(a.comprovada.novos_todos, 1); assert.equal(a.desconhecida.novos_todos, 4); assert.equal(a.gasto_meta_centavos, 30000); assert.equal(a.cac_comprovado_centavos, 30000);
  assert.equal(r.plataformas.web.cac_comprovado_centavos, 10000);
  assert.equal(r.campanhas[0].cac_novo_centavos, 30000);
});

// ── Integração com Postgres local (PGTEST_URL), nunca o banco de produção ──
const URL = process.env.PGTEST_URL;
test("integração: idempotente, não sobrescreve atribuição decifrada, gasto sem duplicar", { skip: !URL }, async () => {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: URL });
  try {
    await pool.query(`DROP TABLE IF EXISTS meta_install_atribuicoes, meta_gasto_diario, meta_gasto_cobertura, app_attribution_events, app_attributions, fila_atendimentos, marketing_touchpoints`);
    await pool.query(`CREATE TABLE app_attributions (install_id text PRIMARY KEY, utm_source text, raw_referrer text, captured_at timestamptz DEFAULT NOW(), platform text NOT NULL DEFAULT 'android');
      CREATE TABLE app_attribution_events (install_id text, atendimento_id bigint, event_name text, captured_at timestamptz DEFAULT NOW());
      CREATE TABLE fila_atendimentos (id serial PRIMARY KEY, app_install_id text, tipo text DEFAULT 'chat', customer_type text, origem_plataforma text, pagamento_confirmado_em timestamptz, pagamento_metodo text, pagamento_status text DEFAULT 'confirmado', reembolso_status text, reembolso_valor_centavos int, valor_recebido_centavos int, valor_cobrado_centavos int, ads_utm jsonb, ads_fbclid text, ads_referrer text);
      CREATE TABLE marketing_touchpoints (atendimento_id bigint, utm_source text, utm_medium text, utm_campaign text, fbclid text, referrer text);`);
    await pool.query(`INSERT INTO app_attributions (install_id,utm_source,raw_referrer,captured_at) VALUES ('i1','apps.facebook.com',$1,NOW()),('i2','apps.instagram.com',$2,NOW()),('i3','google-play','utm_source=google-play&utm_medium=organic',NOW()),('i4','apps.facebook.com','utm_source=apps.facebook.com&utm_campaign=fb4a',NOW())`,
      [referrerMeta(PAYLOAD(1)), referrerMeta(PAYLOAD(2), { rede: "instagram" })]);
    await pool.query(`INSERT INTO fila_atendimentos (app_install_id,customer_type,origem_plataforma,pagamento_confirmado_em,valor_recebido_centavos) VALUES ('i1','new','android',NOW(),4990),('i1','returning','android',NOW(),4990),('i3','new','android',NOW(),4990)`);

    await pool.query(`INSERT INTO app_attributions (install_id,utm_source,raw_referrer,captured_at) VALUES ('old','apps.facebook.com','utm_source=apps.facebook.com',NOW()-interval '10 days')`);
    await pool.query(`INSERT INTO fila_atendimentos(app_install_id,customer_type,origem_plataforma,pagamento_confirmado_em,valor_recebido_centavos,ads_utm,pagamento_metodo,reembolso_status) VALUES
      ('i2','new','web',NOW(),4990,'{"utm_medium":"paid_social","utm_source":"facebook"}','pix',NULL),
      ('old','new','android',NOW()-interval '10 days',4990,NULL,'pix',NULL),
      ('i2','new','android',NOW(),4990,NULL,'beta_test',NULL),
      ('i2','new','android',NOW(),4990,NULL,'pix','concluido'),
      ('i2','new','android',NOW(),0,NULL,'pix',NULL)`);
    await pool.query(`INSERT INTO app_attribution_events(install_id,atendimento_id,event_name,captured_at) SELECT app_install_id,id,'attendance_started',NOW() FROM fila_atendimentos WHERE app_install_id='i1';
      INSERT INTO app_attribution_events(install_id,atendimento_id,event_name,captured_at) SELECT app_install_id,id,'attendance_started',NOW()-interval '10 days' FROM fila_atendimentos WHERE app_install_id='old'`);
    const seco = await processarInstalacoes(pool, { chave: CHAVE, dry: true });
    assert.equal(seco.candidatas, 4); assert.equal(seco.ok, 2); assert.equal(seco.sem_dado, 2); assert.equal(seco.gravadas, 0);
    assert.equal((await pool.query(`SELECT to_regclass('public.meta_install_atribuicoes') IS NULL x`)).rows[0].x, true, "dry não cria nada");

    const r1 = await processarInstalacoes(pool, { chave: CHAVE });
    assert.equal(r1.ok, 2); assert.equal(r1.gravadas, 4);
    const r2 = await processarInstalacoes(pool, { chave: CHAVE });
    assert.equal(r2.ok, 0, "decifradas não voltam à fila"); assert.equal(r2.candidatas, 2, "só a sem dado é reprocessada");

    const errada = crypto.randomBytes(32).toString("hex");
    await pool.query(`DELETE FROM meta_install_atribuicoes WHERE install_id='i4'`);
    await processarInstalacoes(pool, { chave: errada });
    const ok = (await pool.query(`SELECT install_id, status, campanha_id FROM meta_install_atribuicoes WHERE status='ok' ORDER BY 1`)).rows;
    assert.deepEqual(ok.map(x => x.campanha_id), ["71", "72"], "atribuição decifrada preservada mesmo com chave errada");

    const hoje = (await pool.query(`SELECT (NOW() AT TIME ZONE 'America/Fortaleza')::date::text d`)).rows[0].d;
    const cruz = await cruzamento(pool, { de: hoje, ate: hoje });
    const c71 = cruz.android.find(c => c.campanha_id === "71");
    assert.equal(c71.pag.novos, 1); assert.equal(c71.pag.recorrentes, 1); assert.equal(Number(c71.pag.receita_centavos), 9980);
    assert.equal(c71.iniciaram,1, "dois eventos da mesma instalação contam uma vez");
    assert.equal(cruz.android.find(c=>c.campanha_id==="nao_decifrada").iniciaram,0,"início de coorte anterior não entra");
    assert.equal(cruz.android.find(c=>c.campanha_id==="72").pag.pagamentos,1,"pagamento web atribuído ao Android, testes e estornos excluídos");
    assert.equal(cruz.web.length,0,"sem dupla contagem web");
    const rel=montarRelatorio(cruz,{de:hoje,ate:hoje});
    assert.equal(rel.plataformas.android.total.pagamentos,4);
    assert.equal(rel.plataformas.android.desconhecida.pagamentos,1);
    assert.equal(rel.superficies_pagamento.find(x=>x.plataforma==="web").pagamentos,1);
    assert.equal(rel.anuncios.find(x=>x.anuncio_id==="92").pagamentos,1);
    assert.equal(rel.plataformas.android.cac_comprovado_centavos,null);

    const fake = async () => ({ ok: true, json: async () => ({ data: [{ date_start: "2026-12-20", campaign_id: "71", campaign_name: "CJ24 | Android", adset_id: "81", ad_id: "91", spend: "10.00", impressions: "1", clicks: "1" }] }) });
    await sincronizarGasto(pool, { de: "2026-12-20", ate: "2026-12-20", token: "x", fetchImpl: fake });
    await sincronizarGasto(pool, { de: "2026-12-20", ate: "2026-12-20", token: "x", fetchImpl: fake });
    assert.equal((await pool.query(`SELECT COUNT(*)::int n, SUM(gasto_centavos)::int g FROM meta_gasto_diario`)).rows[0].n, 1, "sem duplicar");
    assert.equal((await sincronizarGasto(pool, { de: "2026-12-20", ate: "2026-12-20", token: "" })).motivo, "sem_token");
    const comGasto = await cruzamento(pool,{de:"2026-12-20",ate:"2026-12-20"});
    assert.equal(comGasto.diasGasto,1,"dia histórico sincronizado");
    const incompleto = await cruzamento(pool,{de:"2026-12-19",ate:"2026-12-20"});
    assert.equal(montarRelatorio(incompleto,{de:"2026-12-19",ate:"2026-12-20"}).situacao.gasto_completo,false);
  } finally { await pool.end(); }
});

test("segurança: rotas exigem admin e o status nunca devolve chave ou token", async () => {
  const { registrarRotasMetaAtribuicao } = await import("../meta-atribuicao.js");
  const rotas = {};
  const app = { get: (p, ...h) => (rotas["GET " + p] = h), post: (p, ...h) => (rotas["POST " + p] = h) };
  const checkAdmin = (req, res, next) => (req.admin ? next() : res.status(403).json({ ok: false }));
  const pool = { query: async (sql) => /to_regclass/.test(sql) ? { rows: [{ a: false, g: false }] } : { rows: [{ n: 285 }] } };
  const logs = []; const log = { log: (...a) => logs.push(JSON.stringify(a)), warn: (...a) => logs.push(JSON.stringify(a)), error: (...a) => logs.push(JSON.stringify(a)) };
  const segredo = CHAVE, token = "EAAG_token_de_teste_123";
  process.env.META_INSTALL_REFERRER_KEY = segredo; process.env.META_ADS_READ_TOKEN = token;
  try {
    registrarRotasMetaAtribuicao(app, { pool, checkAdmin, log, agendar: false });
    assert.equal(Object.keys(rotas).length, 4);
    const chamar = async (rota, req) => { let status = 200, corpo; const res = { status(s) { status = s; return this; }, json(b) { corpo = b; return this; }, set() {} };
      const [mw, h] = rotas[rota]; let passou = false; mw(req, res, () => (passou = true)); if (passou) await h(req, res); return { status, corpo }; };
    for (const r of Object.keys(rotas)) assert.equal((await chamar(r, { query: {} })).status, 403, r);
    const st = await chamar("GET /api/admin/meta/atribuicao/status", { admin: true, query: {} });
    assert.equal(st.corpo.chave_configurada, true); assert.equal(st.corpo.chave_formato_valido, true);
    const txtSt = JSON.stringify(st.corpo) + logs.join("");
    assert.ok(!txtSt.includes(segredo) && !txtSt.includes(token));
  } finally { delete process.env.META_INSTALL_REFERRER_KEY; delete process.env.META_ADS_READ_TOKEN; }
});
