// Atribuição Meta: descriptografia do Install Referrer (Android), gasto diário por anúncio e cruzamento
// com pagamentos confirmados.
//
// Regras:
// - Não altera tabelas existentes. Grava só em duas tabelas próprias: meta_install_atribuicoes e meta_gasto_diario.
// - Não envia nada à Meta além de LER o relatório de gasto (Graph API /insights). Nenhum dado de paciente sai daqui.
// - A chave de descriptografia (META_INSTALL_REFERRER_KEY) nunca é registrada em log, resposta ou banco.
// - Idempotente: atribuição já decifrada (status 'ok') nunca é sobrescrita; o gasto é por (dia, anúncio) com upsert.
//
// Vocabulário da Meta no referrer: campaign_group = campanha, campaign = conjunto, adgroup = anúncio.

import crypto from "node:crypto";

const FUSO = "America/Fortaleza";
const FONTES_META = ["apps.facebook.com", "apps.instagram.com"];
const METODOS_TESTE = ["beta_test", "admin_manual", "isento_admin"];
const VERSAO = 1;
const META_ANDROID = "a.platform='android' AND a.utm_source = ANY($5::text[])";

/* ───────────── Descriptografia (pura, testável) ───────────── */

export function chaveValida(hex) {
  return typeof hex === "string" && /^[0-9a-fA-F]{64}$/.test(hex.trim());
}

// A Meta envia alguns IDs como inteiros JSON de 64 bits. Preserve os dígitos antes
// do JSON.parse, que arredondaria números maiores que Number.MAX_SAFE_INTEGER.
// O primeiro padrão consome strings completas (inclusive escapes), sem alterar
// texto de nomes; apenas valores numéricos dos campos de ID são convertidos.
function parseMetaJson(raw) {
  return JSON.parse(raw.replace(/"(?:\\.|[^"\\])*"(?:\s*:\s*\d+(?=\s*[,}]))?/g,
    token => token.replace(/^("(?:account_id|campaign_group_id|campaign_id|adgroup_id|ad_id|app)"\s*:\s*)(\d+)$/, '$1"$2"')));
}

export function extrairFonte(rawReferrer) {
  if (!rawReferrer || typeof rawReferrer !== "string") return { ok: false, motivo: "sem_referrer" };
  let params;
  try { params = new URLSearchParams(rawReferrer); } catch { return { ok: false, motivo: "referrer_invalido" }; }
  const utmSource = params.get("utm_source") || "";
  if (!FONTES_META.includes(utmSource)) return { ok: false, motivo: "nao_meta" };
  const conteudo = params.get("utm_content");
  if (!conteudo) return { ok: false, motivo: "sem_utm_content" };
  let json;
  try { json = parseMetaJson(conteudo); } catch { return { ok: false, motivo: "utm_content_invalido" }; }
  const data = json?.source?.data, nonce = json?.source?.nonce;
  if (!/^[0-9a-fA-F]+$/.test(data || "") || !/^[0-9a-fA-F]{24}$/.test(nonce || "")) return { ok: false, motivo: "sem_bloco_cifrado" };
  return { ok: true, rede: utmSource === "apps.instagram.com" ? "instagram" : "facebook", appId: json.app ? String(json.app) : null, clique_em: Number.isFinite(json.t) && Math.abs(json.t) < 8.64e12 ? new Date(json.t * 1000).toISOString() : null, data, nonce };
}

export function decifrar(dataHex, nonceHex, chaveHex) {
  const buf = Buffer.from(dataHex, "hex");
  if (buf.length <= 16) throw new Error("cifra_curta");
  const tag = buf.subarray(buf.length - 16), cifra = buf.subarray(0, buf.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(chaveHex.trim(), "hex"), Buffer.from(nonceHex, "hex"));
  d.setAuthTag(tag);
  return parseMetaJson(Buffer.concat([d.update(cifra), d.final()]).toString("utf8"));
}

const txt = (v, max = 300) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, max));

export function interpretarReferrer(rawReferrer, chaveHex) {
  const f = extrairFonte(rawReferrer);
  if (!f.ok) return { status: f.motivo === "nao_meta" ? "nao_meta" : "sem_dado", motivo: f.motivo };
  const base = { rede: f.rede, app_id: f.appId, clique_em: f.clique_em };
  if (!chaveValida(chaveHex)) return { status: "sem_chave", ...base };
  let p;
  try { p = decifrar(f.data, f.nonce, chaveHex); }
  catch { return { status: "falha", motivo: "nao_decifrou", ...base }; } // nunca expõe detalhe criptográfico
  return {
    status: "ok", ...base,
    account_id: txt(p.account_id, 40),
    campanha_id: txt(p.campaign_group_id, 40), campanha_nome: txt(p.campaign_group_name),
    conjunto_id: txt(p.campaign_id, 40), conjunto_nome: txt(p.campaign_name),
    anuncio_id: txt(p.adgroup_id ?? p.ad_id, 40), anuncio_nome: txt(p.adgroup_name),
    objetivo: txt(p.ad_objective_name, 60), plataforma_publicacao: txt(p.publisher_platform, 40),
    is_instagram: p.is_instagram === true || p.is_instagram === "true"
  };
}

/* ───────────── Esquema próprio (não toca tabelas existentes) ───────────── */

const SQL_ESQUEMA = `
CREATE TABLE IF NOT EXISTS meta_install_atribuicoes (
  install_id text PRIMARY KEY,
  status text NOT NULL,
  motivo text,
  rede text, app_id text, clique_em timestamptz,
  account_id text, campanha_id text, campanha_nome text, conjunto_id text, conjunto_nome text,
  anuncio_id text, anuncio_nome text, objetivo text, plataforma_publicacao text, is_instagram boolean,
  versao int NOT NULL DEFAULT ${VERSAO},
  tentativas int NOT NULL DEFAULT 1,
  processado_em timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_meta_install_atrib_campanha ON meta_install_atribuicoes(campanha_id);
CREATE TABLE IF NOT EXISTS meta_gasto_diario (
  dia date NOT NULL,
  conta_id text NOT NULL,
  anuncio_id text NOT NULL,
  campanha_id text, campanha_nome text, conjunto_id text, conjunto_nome text, anuncio_nome text, objetivo text,
  gasto_centavos bigint NOT NULL DEFAULT 0, impressoes bigint, cliques bigint, instalacoes numeric,
  atualizado_em timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dia, conta_id, anuncio_id)
);
CREATE INDEX IF NOT EXISTS idx_meta_gasto_campanha ON meta_gasto_diario(campanha_id, dia);
CREATE TABLE IF NOT EXISTS meta_gasto_cobertura (
  conta_id text NOT NULL, dia date NOT NULL, atualizado_em timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conta_id,dia)
);`;

export async function garantirEsquema(pool) { await pool.query(SQL_ESQUEMA); }

/* ───────────── Processamento das instalações ───────────── */

// dry=true: não grava nada, só conta o que aconteceria (para validar a chave em produção sem efeito colateral).
export async function processarInstalacoes(pool, { chave = process.env.META_INSTALL_REFERRER_KEY, dry = false, reprocessarFalhas = true, limite = 2000 } = {}) {
  if (!dry) await garantirEsquema(pool);
  const temTabela = dry ? (await pool.query(`SELECT to_regclass('public.meta_install_atribuicoes') IS NOT NULL t`)).rows[0].t : true;
  const { rows } = await pool.query(
    `SELECT a.install_id, a.raw_referrer
       FROM app_attributions a
       ${temTabela ? "LEFT JOIN meta_install_atribuicoes m ON m.install_id = a.install_id" : ""}
      WHERE a.platform='android' AND a.utm_source = ANY($1::text[])
        ${temTabela ? `AND (m.install_id IS NULL OR (m.status <> 'ok' AND ${reprocessarFalhas ? "TRUE" : "m.status = 'sem_chave'"}))` : ""}
      ORDER BY a.captured_at DESC
      LIMIT $2`, [FONTES_META, limite]);
  const contagem = { candidatas: rows.length, ok: 0, sem_chave: 0, falha: 0, sem_dado: 0, nao_meta: 0, gravadas: 0 };
  for (const r of rows) {
    const x = interpretarReferrer(r.raw_referrer, chave);
    contagem[x.status] = (contagem[x.status] || 0) + 1;
    if (dry) continue;
    // Nunca sobrescreve uma atribuição já decifrada.
    const { rowCount } = await pool.query(
      `INSERT INTO meta_install_atribuicoes (install_id,status,motivo,rede,app_id,clique_em,account_id,campanha_id,campanha_nome,conjunto_id,conjunto_nome,anuncio_id,anuncio_nome,objetivo,plataforma_publicacao,is_instagram,versao)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (install_id) DO UPDATE SET
         status=EXCLUDED.status, motivo=EXCLUDED.motivo, rede=EXCLUDED.rede, app_id=EXCLUDED.app_id, clique_em=EXCLUDED.clique_em,
         account_id=EXCLUDED.account_id, campanha_id=EXCLUDED.campanha_id, campanha_nome=EXCLUDED.campanha_nome,
         conjunto_id=EXCLUDED.conjunto_id, conjunto_nome=EXCLUDED.conjunto_nome, anuncio_id=EXCLUDED.anuncio_id, anuncio_nome=EXCLUDED.anuncio_nome,
         objetivo=EXCLUDED.objetivo, plataforma_publicacao=EXCLUDED.plataforma_publicacao, is_instagram=EXCLUDED.is_instagram,
         versao=EXCLUDED.versao, tentativas=meta_install_atribuicoes.tentativas+1, processado_em=NOW()
       WHERE meta_install_atribuicoes.status <> 'ok'`,
      [r.install_id, x.status, x.motivo || null, x.rede || null, x.app_id || null, x.clique_em || null, x.account_id || null,
        x.campanha_id || null, x.campanha_nome || null, x.conjunto_id || null, x.conjunto_nome || null, x.anuncio_id || null, x.anuncio_nome || null,
        x.objetivo || null, x.plataforma_publicacao || null, x.is_instagram ?? null, VERSAO]);
    contagem.gravadas += rowCount;
  }
  return contagem;
}

/* ───────────── Gasto Meta (somente leitura na Graph API) ───────────── */

export function linhasInsights(dados, contaId) {
  return (dados || []).map(r => {
    const inst = (r.actions || []).find(a => a.action_type === "mobile_app_install" || a.action_type === "app_install");
    return {
      dia: r.date_start, conta_id: String(contaId), anuncio_id: String(r.ad_id),
      campanha_id: txt(r.campaign_id, 40), campanha_nome: txt(r.campaign_name), conjunto_id: txt(r.adset_id, 40), conjunto_nome: txt(r.adset_name),
      anuncio_nome: txt(r.ad_name), objetivo: txt(r.objective, 60),
      gasto_centavos: Math.round(Number(r.spend || 0) * 100), impressoes: Number(r.impressions || 0), cliques: Number(r.clicks || 0),
      instalacoes: inst ? Number(inst.value) : null
    };
  }).filter(l => /^\d{4}-\d{2}-\d{2}$/.test(l.dia) && l.anuncio_id && l.anuncio_id !== "undefined");
}

export async function sincronizarGasto(pool, { de, ate, dry = false, token = process.env.META_ADS_READ_TOKEN, conta = process.env.META_AD_ACCOUNT_ID || "703986242804196", versao = process.env.META_GRAPH_API_VERSION || "v23.0", fetchImpl = fetch } = {}) {
  if (!token) return { ok: false, motivo: "sem_token" };
  const campos = "date_start,campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,objective,spend,impressions,clicks,actions";
  let url = `https://graph.facebook.com/${versao}/act_${encodeURIComponent(conta)}/insights?level=ad&time_increment=1&limit=500&fields=${campos}&time_range=${encodeURIComponent(JSON.stringify({ since: de, until: ate }))}`;
  const linhas = [];
  for (let paginas = 0; url && paginas < 50; paginas++) {
    if (new URL(url).origin !== "https://graph.facebook.com") return { ok: false, motivo: "paginacao_invalida" };
    const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, motivo: "meta_recusou", status: r.status, codigo: j?.error?.code ?? null }; // sem mensagem crua (pode conter dados da conta)
    if (!Array.isArray(j.data)) return { ok: false, motivo: "resposta_invalida" };
    linhas.push(...linhasInsights(j.data, conta));
    url = j?.paging?.next || null;
  }
  if (url) return { ok: false, motivo: "paginacao_incompleta" };
  if (dry) return { ok: true, dry: true, linhas: linhas.length, gasto_centavos: linhas.reduce((a, l) => a + l.gasto_centavos, 0) };
  await garantirEsquema(pool);
  for (const l of linhas) {
    await pool.query(
      `INSERT INTO meta_gasto_diario (dia,conta_id,anuncio_id,campanha_id,campanha_nome,conjunto_id,conjunto_nome,anuncio_nome,objetivo,gasto_centavos,impressoes,cliques,instalacoes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (dia,conta_id,anuncio_id) DO UPDATE SET campanha_id=EXCLUDED.campanha_id, campanha_nome=EXCLUDED.campanha_nome,
         conjunto_id=EXCLUDED.conjunto_id, conjunto_nome=EXCLUDED.conjunto_nome, anuncio_nome=EXCLUDED.anuncio_nome, objetivo=EXCLUDED.objetivo,
         gasto_centavos=EXCLUDED.gasto_centavos, impressoes=EXCLUDED.impressoes, cliques=EXCLUDED.cliques, instalacoes=EXCLUDED.instalacoes, atualizado_em=NOW()`,
      [l.dia, l.conta_id, l.anuncio_id, l.campanha_id, l.campanha_nome, l.conjunto_id, l.conjunto_nome, l.anuncio_nome, l.objetivo, l.gasto_centavos, l.impressoes, l.cliques, l.instalacoes]);
  }
  // Only a fully fetched historical day counts as covered, including days without ads.
  await pool.query(`INSERT INTO meta_gasto_cobertura(conta_id,dia)
      SELECT $1,d::date FROM generate_series($2::date, LEAST($3::date,(NOW() AT TIME ZONE 'America/Fortaleza')::date-1),interval '1 day') d
      ON CONFLICT (conta_id,dia) DO UPDATE SET atualizado_em=NOW()`,[String(conta),de,ate]);
  return { ok: true, linhas: linhas.length, gasto_centavos: linhas.reduce((a, l) => a + l.gasto_centavos, 0) };
}

/* ───────────── Cruzamento com pagamentos ───────────── */

// Plataforma da campanha: pelas instalações decifradas (Android) ou pelo nome/objetivo.
export function plataformaCampanha(nome = "", objetivo = "", idsAndroid = new Set(), id = "") {
  if (id && idsAndroid.has(String(id))) return "android";
  const n = String(nome).toLowerCase();
  if (/android/.test(n)) return "android";
  if (/\bios\b|iphone|app ios/.test(n)) return "ios";
  if (/app_install|app_promotion/i.test(objetivo) || /instala/.test(n)) return "app_desconhecido";
  return "web";
}

export async function cruzamento(pool, { de, ate }) {
  const temAtrib = (await pool.query(`SELECT to_regclass('public.meta_install_atribuicoes') IS NOT NULL a, to_regclass('public.meta_gasto_diario') IS NOT NULL g, to_regclass('public.meta_gasto_cobertura') IS NOT NULL c`)).rows[0];
  const P = [de, ate, FUSO, METODOS_TESTE, FONTES_META], P4 = P.slice(0, 4);
  const PAG = `COALESCE(f.pagamento_metodo,'') <> ALL($4::text[]) AND f.pagamento_status = 'confirmado' AND COALESCE(f.reembolso_status,'') <> 'concluido' AND f.pagamento_confirmado_em IS NOT NULL
               AND (COALESCE(f.valor_recebido_centavos,f.valor_cobrado_centavos,0)-CASE WHEN f.reembolso_status='parcial_concluido' THEN COALESCE(f.reembolso_valor_centavos,0) ELSE 0 END)>0
               AND (f.pagamento_confirmado_em AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date`;
  const VALOR = `GREATEST(0,COALESCE(f.valor_recebido_centavos, f.valor_cobrado_centavos, 0)-CASE WHEN f.reembolso_status='parcial_concluido' THEN COALESCE(f.reembolso_valor_centavos,0) ELSE 0 END)`;
  const AGG = `COUNT(*) FILTER (WHERE f.customer_type='new' AND f.tipo NOT LIKE 'renovacao%')::int novos,
               COUNT(*) FILTER (WHERE f.customer_type='returning' AND f.tipo NOT LIKE 'renovacao%')::int recorrentes,
               COUNT(*) FILTER (WHERE f.tipo LIKE 'renovacao%')::int renovacoes,
               COUNT(*) FILTER (WHERE f.customer_type='new')::int novos_todos,
               COALESCE(SUM(${VALOR}),0)::bigint receita_centavos, COUNT(*)::int pagamentos`;

  // Android comprovado: instalação com referrer de anúncio Meta, ligada ao pagamento pelo install_id.
  const sqlAndroid = (porAnuncio = false) => `WITH inst AS (
       SELECT a.install_id, a.captured_at,
              ${temAtrib.a ? "COALESCE(m.campanha_id,'nao_decifrada') campanha_id, COALESCE(m.campanha_nome,'Meta (campanha ainda não decifrada)') campanha_nome" : "'nao_decifrada'::text campanha_id, 'Meta (campanha ainda não decifrada)'::text campanha_nome"}
              ${porAnuncio ? (temAtrib.a ? ",m.anuncio_id,m.anuncio_nome" : ",NULL::text anuncio_id,NULL::text anuncio_nome") : ""}
         FROM app_attributions a ${temAtrib.a ? "LEFT JOIN meta_install_atribuicoes m ON m.install_id=a.install_id AND m.status='ok'" : ""}
        WHERE ${META_ANDROID}),
     pg AS (SELECT f.app_install_id, f.customer_type, f.tipo, ${VALOR} v FROM fila_atendimentos f WHERE ${PAG} AND f.app_install_id IN (SELECT install_id FROM inst)),
     ini AS (SELECT DISTINCT e.install_id FROM app_attribution_events e JOIN inst i ON i.install_id=e.install_id JOIN fila_atendimentos f ON f.id=e.atendimento_id WHERE e.event_name='attendance_started' AND e.captured_at>=i.captured_at AND (e.captured_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date AND COALESCE(f.pagamento_metodo,'') <> ALL($4::text[]) AND COALESCE(f.pagamento_status,'') <> 'isento_admin')
     SELECT i.campanha_id, MAX(i.campanha_nome) campanha_nome,
            ${porAnuncio ? "i.anuncio_id,MAX(i.anuncio_nome) anuncio_nome," : ""}
            COUNT(DISTINCT i.install_id) FILTER (WHERE (i.captured_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date)::int instalacoes,
            COUNT(DISTINCT i.install_id) FILTER (WHERE ini.install_id IS NOT NULL AND (i.captured_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date)::int iniciaram,
            json_build_object(
              'novos', COUNT(pg.*) FILTER (WHERE pg.customer_type='new' AND pg.tipo NOT LIKE 'renovacao%'),
              'recorrentes', COUNT(pg.*) FILTER (WHERE pg.customer_type='returning' AND pg.tipo NOT LIKE 'renovacao%'),
              'renovacoes', COUNT(pg.*) FILTER (WHERE pg.tipo LIKE 'renovacao%'),
              'novos_todos', COUNT(pg.*) FILTER (WHERE pg.customer_type='new'),
              'receita_centavos', COALESCE(SUM(pg.v),0),
              'pagamentos', COUNT(pg.*)) pag
       FROM inst i LEFT JOIN ini ON ini.install_id=i.install_id LEFT JOIN pg ON pg.app_install_id=i.install_id
      GROUP BY i.campanha_id ${porAnuncio ? ",i.anuncio_id" : ""} ORDER BY instalacoes DESC`;
  const android = await pool.query(sqlAndroid(), P);
  const anuncios = await pool.query(sqlAndroid(true), P);

  // Web: comprovada = marcação de anúncio pago da Meta; provável = fbclid/referrer Meta sem marca de orgânico; orgânico Instagram separado.
  const web = await pool.query(
    `WITH tp AS (SELECT atendimento_id,
        bool_or(lower(COALESCE(utm_medium,'')) IN ('paid_social','paid','cpc','ads') AND (lower(COALESCE(utm_source,'')) ~ '(facebook|^fb|instagram|^ig|meta)' OR NULLIF(fbclid,'') IS NOT NULL)) pago,
        bool_or(lower(COALESCE(utm_medium,'')) IN ('social','bio') AND lower(COALESCE(utm_source,'')) ~ '(facebook|^fb|instagram|^ig|meta)') organico,
        bool_or(NULLIF(fbclid,'') IS NOT NULL OR lower(COALESCE(utm_source,'')) ~ '(facebook|^fb|instagram|^ig|meta)' OR lower(COALESCE(referrer,'')) ~ '(facebook|instagram)') meta,
        CASE WHEN COUNT(DISTINCT NULLIF(utm_campaign,'')) FILTER (WHERE lower(COALESCE(utm_medium,'')) IN ('paid_social','paid','cpc','ads') AND (lower(COALESCE(utm_source,'')) ~ '(facebook|^fb|instagram|^ig|meta)' OR NULLIF(fbclid,'') IS NOT NULL)) = 1 THEN MAX(NULLIF(utm_campaign,'')) FILTER (WHERE lower(COALESCE(utm_medium,'')) IN ('paid_social','paid','cpc','ads') AND (lower(COALESCE(utm_source,'')) ~ '(facebook|^fb|instagram|^ig|meta)' OR NULLIF(fbclid,'') IS NOT NULL)) END campanha FROM marketing_touchpoints GROUP BY 1),
      c AS (SELECT f.*, CASE
          WHEN (lower(COALESCE(f.ads_utm->>'utm_medium','')) IN ('paid_social','paid','cpc','ads') AND (lower(COALESCE(f.ads_utm->>'utm_source','')) ~ '(facebook|^fb|instagram|^ig|meta)' OR NULLIF(f.ads_fbclid,'') IS NOT NULL)) OR tp.pago THEN 'comprovada'
          WHEN (lower(COALESCE(f.ads_utm->>'utm_medium','')) IN ('social','bio') AND lower(COALESCE(f.ads_utm->>'utm_source','')) ~ '(facebook|^fb|instagram|^ig|meta)') OR tp.organico THEN 'organico_instagram'
          WHEN NULLIF(f.ads_fbclid,'') IS NOT NULL OR lower(COALESCE(f.ads_utm->>'utm_source','')) ~ '(facebook|^fb|instagram|^ig|meta)' OR lower(COALESCE(f.ads_referrer,'')) ~ '(facebook|instagram)' OR tp.meta THEN 'provavel'
        END nivel, COALESCE(CASE WHEN lower(COALESCE(f.ads_utm->>'utm_medium','')) IN ('paid_social','paid','cpc','ads') AND (lower(COALESCE(f.ads_utm->>'utm_source','')) ~ '(facebook|^fb|instagram|^ig|meta)' OR NULLIF(f.ads_fbclid,'') IS NOT NULL) THEN NULLIF(f.ads_utm->>'utm_campaign','') END, tp.campanha) campanha
        FROM fila_atendimentos f LEFT JOIN tp ON tp.atendimento_id=f.id
       WHERE ${PAG} AND COALESCE(f.origem_plataforma,'web') NOT IN ('android','ios','app_desconhecido')
         AND NOT EXISTS (SELECT 1 FROM app_attributions a WHERE a.install_id=f.app_install_id AND ${META_ANDROID}))
     SELECT nivel, COALESCE(campanha,'(sem campanha)') campanha, ${AGG} FROM c f WHERE nivel IS NOT NULL GROUP BY 1,2 ORDER BY 1,3 DESC`, P);

  // Plataforma de aquisição: vínculo Meta Android tem precedência sobre a superfície do pagamento.
  // Isso garante partições disjuntas mesmo quando uma instalação leva a um checkout web.
  const totais = await pool.query(
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM app_attributions a WHERE a.install_id=f.app_install_id AND ${META_ANDROID}) THEN 'android' WHEN f.origem_plataforma IN ('android','ios') THEN f.origem_plataforma WHEN f.origem_plataforma='app_desconhecido' THEN 'app_desconhecido' ELSE 'web' END plataforma, ${AGG}
       FROM fila_atendimentos f WHERE ${PAG} GROUP BY 1`, P);

  const superficies = (await pool.query(`SELECT COALESCE(f.origem_plataforma,'web') plataforma,${AGG} FROM fila_atendimentos f WHERE ${PAG} GROUP BY 1`,P4)).rows;
  let gasto = [], gastoAnuncios = [], diasGasto = 0;
  if (temAtrib.g) {
    gasto = (await pool.query(
      `SELECT campanha_id, MAX(campanha_nome) campanha_nome, MAX(objetivo) objetivo, SUM(gasto_centavos)::bigint gasto_centavos, SUM(instalacoes) instalacoes_meta
         FROM meta_gasto_diario WHERE conta_id=$3 AND dia BETWEEN $1::date AND $2::date GROUP BY 1`, [de, ate,process.env.META_AD_ACCOUNT_ID || "703986242804196"])).rows;
    gastoAnuncios = (await pool.query(`SELECT anuncio_id,MAX(anuncio_nome) anuncio_nome,MAX(campanha_id) campanha_id,SUM(gasto_centavos)::bigint gasto_centavos FROM meta_gasto_diario WHERE conta_id=$3 AND dia BETWEEN $1::date AND $2::date GROUP BY 1`,[de,ate,process.env.META_AD_ACCOUNT_ID || "703986242804196"])).rows;
    diasGasto = temAtrib.c ? Number((await pool.query(`SELECT COUNT(DISTINCT dia)::int n FROM meta_gasto_cobertura WHERE conta_id=$3 AND dia BETWEEN $1::date AND $2::date`,[de,ate,process.env.META_AD_ACCOUNT_ID || '703986242804196'])).rows[0].n) : 0;
  }
  return { android: android.rows, web: web.rows, totais: totais.rows, superficies, anuncios: anuncios.rows, gastoAnuncios, gasto, tabelas: temAtrib, diasGasto };
}

export function montarRelatorio({ android, web, totais, gasto, tabelas, superficies = [], anuncios = [], gastoAnuncios = [], diasGasto = 0 }, periodo) {
  const zero = { novos: 0, recorrentes: 0, renovacoes: 0, novos_todos: 0, receita_centavos: 0, pagamentos: 0 };
  const soma = (a, b) => Object.fromEntries(Object.keys(zero).map(k => [k, Number(a[k] || 0) + Number(b[k] || 0)]));
  const idsAndroid = new Set(android.map(c => c.campanha_id).filter(id => id !== "nao_decifrada"));
  const gastoPorCampanha = new Map(gasto.map(g => [String(g.campanha_id), g]));
  const gastoPlat = { android: 0, ios: 0, web: 0, app_desconhecido: 0 };
  for (const g of gasto) gastoPlat[plataformaCampanha(g.campanha_nome, g.objetivo, idsAndroid, g.campanha_id)] += Number(g.gasto_centavos);
  const diasPeriodo = (Date.parse(periodo.ate)-Date.parse(periodo.de))/86400000+1;
  // Conservador: se faltam dias de gasto, não apresentar um custo enganoso.
  const gastoCompleto = !!tabelas.g && diasGasto === diasPeriodo;
  const cac = (g, n) => (gastoCompleto && g > 0 && n > 0 ? Math.round(g / n) : null);

  const campanhas = [];
  for (const c of android) {
    const p = { ...zero, ...(c.pag || {}) };
    const g = gastoPorCampanha.get(String(c.campanha_id));
    campanhas.push({ plataforma: "android", nivel: "comprovada", campanha_id: c.campanha_id, campanha: c.campanha_nome, instalacoes: c.instalacoes, iniciaram_atendimento: c.iniciaram, ...p, gasto_centavos: g ? Number(g.gasto_centavos) : null, cac_novo_centavos: g ? cac(Number(g.gasto_centavos), p.novos_todos) : null });
  }
  for (const w of web) {
    const g = w.nivel === 'comprovada' && /^\d{6,}$/.test(w.campanha) ? gastoPorCampanha.get(w.campanha) : null;
    campanhas.push({ plataforma: "web", nivel: w.nivel, campanha_id: g ? w.campanha : null, campanha: g?.campanha_nome || w.campanha, ...zero, ...w, gasto_centavos: g ? Number(g.gasto_centavos) : null, cac_novo_centavos: g ? cac(Number(g.gasto_centavos), w.novos_todos) : null });
  }
  const somar = (plat, nivel) => campanhas.filter(c => c.plataforma === plat && c.nivel === nivel).reduce(soma, zero);
  const tot = Object.fromEntries(totais.map(t => [t.plataforma, { ...zero, ...t }]));
  const linha = (plat) => {
    const comp = somar(plat, "comprovada"), prov = somar(plat, "provavel"), org = somar(plat, "organico_instagram");
    const total = tot[plat] || zero;
    const desconhecida = Object.fromEntries(Object.keys(zero).map(k => [k, Number(total[k]) - comp[k] - prov[k] - org[k]]));
    return { comprovada: comp, provavel: prov, organico_instagram: org, desconhecida, total, gasto_meta_centavos: gastoPlat[plat] ?? 0, cac_comprovado_centavos: cac(gastoPlat[plat], comp.novos_todos) };
  };
  return {
    periodo,
    plataformas: { android: linha("android"), ios: linha("ios"), web: linha("web"), app_desconhecido: linha("app_desconhecido") },
    superficies_pagamento: superficies,
    campanhas,
    anuncios: anuncios.map(a => {
      const g = a.anuncio_id ? gastoAnuncios.find(g => String(g.anuncio_id) === String(a.anuncio_id)) : null;
      return { campanha_id:a.campanha_id, campanha:a.campanha_nome, anuncio_id:a.anuncio_id, anuncio:a.anuncio_nome || "Anúncio ainda não identificado", instalacoes:a.instalacoes, iniciaram_atendimento:a.iniciaram, ...zero, ...a.pag, gasto_centavos:g ? Number(g.gasto_centavos):null, cac_novo_centavos:g ? cac(Number(g.gasto_centavos),a.pag.novos_todos):null };
    }),
    gasto_sem_vinculo: gasto.filter(g => !campanhas.some(c => String(c.campanha_id) === String(g.campanha_id))).map(g => ({ campanha_id: g.campanha_id, campanha: g.campanha_nome, plataforma: plataformaCampanha(g.campanha_nome, g.objetivo, idsAndroid, g.campanha_id), gasto_centavos: Number(g.gasto_centavos), instalacoes_meta: g.instalacoes_meta === null ? null : Number(g.instalacoes_meta) })),
    situacao: { atribuicoes_decifradas: android.some(a=>a.campanha_id!=="nao_decifrada"), gasto_registrado: gasto.length > 0 || diasGasto > 0, gasto_completo: gastoCompleto, dias_gasto: diasGasto, dias_periodo: diasPeriodo },
    metodologia: [
      "Android comprovado: instalação cujo referrer da Play Store traz o bloco de anúncio da Meta, ligada ao pagamento pelo identificador da instalação.",
      "Web comprovada: pagamento com marcação de anúncio pago da Meta (utm_medium paid_social, paid ou cpc). Provável: fbclid ou referrer da Meta sem marcação de anúncio; o fbclid também aparece em cliques orgânicos.",
      "Meta orgânico (link da bio e perfil) aparece separado e não entra no CAC.",
      "iOS: sem atribuição por pessoa. Sem permissão de rastreamento, só há indício por comparação de períodos.",
      "Pagamentos novos e recorrentes seguem a classificação do backend (não são pessoas únicas). Receita líquida de reembolsos registrados, não de taxas.",
      "Plataforma de aquisição: vínculo Meta Android tem precedência; superfície de pagamento é informada separadamente. Cada pagamento entra uma única vez.",
      "Instalações e inícios pertencem à coorte do período; pagamentos são pelo dia de confirmação, inclusive instalações anteriores.",
      "Custo por pagamento novo atribuído = gasto registrado / pagamentos novos comprovados no período; não é CAC incremental nem de coorte. Indisponível se faltam dias de gasto."
    ]
  };
}

/* ───────────── Rotas admin e rotinas ───────────── */

export function registrarRotasMetaAtribuicao(app, { pool, checkAdmin, log = console, agendar = true }) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const hoje = () => new Date().toLocaleDateString("en-CA", { timeZone: FUSO });
  const faixaValida = (de, ate) => iso.test(de) && iso.test(ate) && Number.isFinite(Date.parse(de)) && Number.isFinite(Date.parse(ate)) && de <= ate && Date.parse(ate)-Date.parse(de) <= 365*864e5 && new Date(Date.parse(de)).toISOString().slice(0,10) === de && new Date(Date.parse(ate)).toISOString().slice(0,10) === ate;
  const menos = (d, n) => new Date(Date.parse(d + "T12:00:00Z") - n * 864e5).toISOString().slice(0, 10);

  // Situação: só booleanos e contagens. Nunca devolve a chave nem o token.
  app.get("/api/admin/meta/atribuicao/status", checkAdmin, async (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const k = process.env.META_INSTALL_REFERRER_KEY;
      const t = await pool.query(`SELECT to_regclass('public.meta_install_atribuicoes') IS NOT NULL a, to_regclass('public.meta_gasto_diario') IS NOT NULL g`);
      const cont = t.rows[0].a ? (await pool.query(`SELECT status, COUNT(*)::int n FROM meta_install_atribuicoes GROUP BY 1`)).rows : [];
      const inst = (await pool.query(`SELECT COUNT(*)::int n FROM app_attributions WHERE utm_source = ANY($1::text[])`, [FONTES_META])).rows[0].n;
      return res.json({ ok: true, chave_configurada: !!k, chave_formato_valido: chaveValida(k), token_gasto_configurado: !!process.env.META_ADS_READ_TOKEN, instalacoes_meta: inst, atribuicoes: cont, tabelas: t.rows[0] });
    } catch { return res.status(500).json({ ok: false, error: "falha_status" }); }
  });

  // Processa instalações. ?dry=1 não grava nada.
  app.post("/api/admin/meta/atribuicao/processar", checkAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const dry = String(req.query.dry ?? "1") !== "0";
      const r = await processarInstalacoes(pool, { dry });
      log.log?.("[META-ATRIB] processamento", { dry, ...r });
      return res.json({ ok: true, dry, ...r });
    } catch { return res.status(500).json({ ok: false, error: "falha_processar" }); }
  });

  app.post("/api/admin/meta/gasto/sincronizar", checkAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const ate = iso.test(req.query.ate || "") ? req.query.ate : hoje();
      const de = iso.test(req.query.de || "") ? req.query.de : menos(ate, 6);
      if (!faixaValida(de,ate)) return res.status(400).json({ok:false,error:"periodo_invalido"});
      const dry = String(req.query.dry ?? "1") !== "0";
      const r = await sincronizarGasto(pool, { de, ate, dry });
      log.log?.("[META-GASTO] sincronização", { de, ate, dry, ok: r.ok, linhas: r.linhas ?? 0, motivo: r.motivo ?? null });
      return res.status(r.ok ? 200 : 502).json(r);
    } catch { return res.status(500).json({ ok: false, error: "falha_gasto" }); }
  });

  app.get("/api/admin/meta/aquisicao", checkAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const ate = iso.test(req.query.ate || "") ? req.query.ate : hoje();
      const de = iso.test(req.query.de || "") ? req.query.de : menos(ate, 29);
      if (!faixaValida(de,ate)) return res.status(400).json({ok:false,error:"periodo_invalido"});
      const dados = await cruzamento(pool, { de, ate });
      return res.json({ ok: true, ...montarRelatorio(dados, { de, ate }) });
    } catch { log.error?.("[META-AQUISICAO] falha de consulta"); return res.status(500).json({ ok: false, error: "falha_aquisicao" }); }
  });

  // Rotinas automáticas: só rodam com o segredo correspondente configurado e META_ATRIB_AUTO="1" explicitamente.
  if (agendar && process.env.META_ATRIB_AUTO === "1") {
    const instalar = async () => {
      if (!chaveValida(process.env.META_INSTALL_REFERRER_KEY)) return;
      try { const r = await processarInstalacoes(pool, { dry: false }); if (r.candidatas) log.log?.("[META-ATRIB] automático", r); }
      catch { log.warn?.("[META-ATRIB] falha automática"); }
    };
    const gastar = async () => {
      if (!process.env.META_ADS_READ_TOKEN) return;
      const ate = hoje();
      try { const r = await sincronizarGasto(pool, { de: menos(ate, 6), ate, dry: false }); log.log?.("[META-GASTO] automático", { ok: r.ok, linhas: r.linhas ?? 0, motivo: r.motivo ?? null }); }
      catch { log.warn?.("[META-GASTO] falha automática"); }
    };
    setTimeout(instalar, 60_000).unref?.(); setInterval(instalar, 60 * 60_000).unref?.();
    setTimeout(gastar, 120_000).unref?.(); setInterval(gastar, 6 * 60 * 60_000).unref?.();
  }
}
