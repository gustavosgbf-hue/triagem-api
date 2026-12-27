// Margem estimada após taxas e impostos (somente leitura, uso interno).
//
// Separa o que é confirmado do que é hipótese:
//   - repasse: o valor gravado em consulta_margem (o que foi de fato aplicado);
//   - taxa do meio de pagamento: a real quando gravada; senão, Stripe cartão
//     pela amostra conferida (3,99% + R$ 0,39 = R$ 2,38 em R$ 49,90 e R$ 2,78
//     em R$ 59,90) e Pix como faixa hipotética;
//   - imposto: o configurado quando houver; senão, faixa hipotética 13% a 16%.
// Nada é gravado e nada é enviado a terceiros.
import { classificarFaixaMedico, GANHOS_INICIO_DATA } from "./medico-ganhos.js";

export const PREMISSAS_PADRAO = Object.freeze({
  stripeCartao: { pontosBase: 399, fixaCentavos: 39, origem: "amostra_conferida" },
  pix: { minPontosBase: 99, maxPontosBase: 199, origem: "hipotese" },
  imposto: { minPontosBase: 1300, maxPontosBase: 1600, origem: "hipotese" }
});

const bp = (base, pontos) => Math.floor((base * pontos + 5000) / 10000);

// Faixa [min, max] de taxa em centavos e a origem.
export function faixaTaxa(row, p = PREMISSAS_PADRAO) {
  if (row.taxa_gateway_centavos !== null && row.taxa_gateway_centavos !== undefined) {
    const v = Number(row.taxa_gateway_centavos);
    return { min: v, max: v, origem: "confirmada" };
  }
  const bruto = Number(row.bruto_centavos) || 0;
  const g = String(row.gateway || "").toLowerCase();
  const m = String(row.metodo || "").toLowerCase();
  if (g === "stripe" && m === "cartao") {
    const v = bp(bruto, p.stripeCartao.pontosBase) + p.stripeCartao.fixaCentavos;
    return { min: v, max: v, origem: p.stripeCartao.origem };
  }
  if (m === "pix") {
    return { min: bp(bruto, p.pix.minPontosBase), max: bp(bruto, p.pix.maxPontosBase), origem: p.pix.origem };
  }
  // Meio desconhecido: usa a pior taxa conhecida como teto.
  const stripe = bp(bruto, p.stripeCartao.pontosBase) + p.stripeCartao.fixaCentavos;
  return { min: bp(bruto, p.pix.minPontosBase), max: stripe, origem: "desconhecida" };
}

export function faixaImposto(row, p = PREMISSAS_PADRAO) {
  if (row.imposto_centavos !== null && row.imposto_centavos !== undefined) {
    const v = Number(row.imposto_centavos);
    return { min: v, max: v, origem: "confirmada" };
  }
  const liquido = Math.max(0, (Number(row.bruto_centavos) || 0) - (Number(row.reembolso_centavos) || 0));
  return { min: bp(liquido, p.imposto.minPontosBase), max: bp(liquido, p.imposto.maxPontosBase), origem: p.imposto.origem };
}

// Grupo econômico da consulta: própria (admin), 55%, 70%, renovação ou sem médico.
export function grupoConsulta(row, adminEmail) {
  if (String(row.tipo || "").toLowerCase().startsWith("renovacao")) return "renovacao";
  if (!row.medico_email) return "sem_medico";
  const f = classificarFaixaMedico({ email: row.medico_email, nome: row.medico_nome, nome_exibicao: row.medico_nome_exibicao }, adminEmail);
  return f === "admin" ? "propria" : f === "reduzida" ? "repasse_55" : "repasse_70";
}

// Uma consulta -> margem estimada [pessimista, otimista] em centavos, ou null se sem repasse apurado.
export function estimarConsulta(row, p = PREMISSAS_PADRAO) {
  if (row.contribuicao_centavos === null || row.contribuicao_centavos === undefined) return null;
  const contrib = Number(row.contribuicao_centavos);
  const t = faixaTaxa(row, p);
  const i = faixaImposto(row, p);
  return {
    contribuicao: contrib,
    pessimista: contrib - t.max - i.max,
    otimista: contrib - t.min - i.min,
    taxaOrigem: t.origem,
    impostoOrigem: i.origem
  };
}

const vazio = () => ({ consultas: 0, estimaveis: 0, contribuicao: 0, pessimista: 0, otimista: 0, origens_taxa: {}, origens_imposto: {} });
const media = (s, n) => (n ? Math.round(s / n) : null);

export function montarEstimativa(rows, { adminEmail, premissas = PREMISSAS_PADRAO } = {}) {
  const grupos = {};
  const canais = {};
  for (const row of rows) {
    const canal = row.tem_click_google ? "google" : "outros";
    const grupo = grupoConsulta(row, adminEmail);
    const chave = `${canal}|${grupo}`;
    const alvos = [grupos[chave] ||= Object.assign(vazio(), { canal, grupo }), canais[canal] ||= Object.assign(vazio(), { canal })];
    const e = estimarConsulta(row, premissas);
    for (const a of alvos) {
      a.consultas++;
      if (!e) continue;
      a.estimaveis++;
      a.contribuicao += e.contribuicao;
      a.pessimista += e.pessimista;
      a.otimista += e.otimista;
      a.origens_taxa[e.taxaOrigem] = (a.origens_taxa[e.taxaOrigem] || 0) + 1;
      a.origens_imposto[e.impostoOrigem] = (a.origens_imposto[e.impostoOrigem] || 0) + 1;
    }
  }
  const fechar = a => ({
    ...a,
    contribuicao_media_centavos: media(a.contribuicao, a.estimaveis),
    margem_media_pessimista_centavos: media(a.pessimista, a.estimaveis),
    margem_media_otimista_centavos: media(a.otimista, a.estimaveis)
  });
  const ordem = ["propria", "repasse_55", "repasse_70", "renovacao", "sem_medico"];
  return {
    canais: Object.values(canais).map(fechar),
    grupos: Object.values(grupos).map(fechar).sort((a, b) => a.canal.localeCompare(b.canal) || ordem.indexOf(a.grupo) - ordem.indexOf(b.grupo)),
    premissas: [
      "Repasse: valor efetivamente aplicado em cada consulta (confirmado).",
      "Stripe cartão: 3,99% + R$ 0,39, conferido em 61 pagamentos (R$ 2,38 em R$ 49,90).",
      "Pix: faixa de 0,99% a 1,99% do valor pago. Hipótese, sem extrato conferido.",
      "Imposto: faixa de 13% a 16% da receita. Hipótese, alíquota a confirmar com a contabilidade.",
      "Pessimista usa as maiores taxas e alíquotas; otimista, as menores. Não é meta de CPA."
    ]
  };
}

// Coorte de pacientes novos: margem acumulada em 30, 60 e 90 dias desde a
// primeira compra. Só entra em cada janela quem já completou aquele prazo.
// A chave do paciente (CPF) é usada só para agrupar e nunca sai daqui.
export const JANELAS_DIAS = [30, 60, 90];

// gastoPorDia: { 'AAAA-MM-DD': centavos } (dia de Fortaleza). Com ele, cada janela
// ganha o custo por paciente novo das MESMAS datas de aquisição dos seus pacientes.
const diaFortaleza = d => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Fortaleza" }).format(d);

export function montarCoorte(rows, { agora = new Date(), premissas = PREMISSAS_PADRAO, gastoPorDia = null } = {}) {
  const porPaciente = new Map();
  for (const r of rows) {
    const k = String(r.paciente_chave || "");
    if (!k) continue;
    if (!porPaciente.has(k)) porPaciente.set(k, { primeiro: new Date(r.primeiro_pagamento), linhas: [] });
    porPaciente.get(k).linhas.push(r);
  }
  const canais = {};
  for (const { primeiro, linhas } of porPaciente.values()) {
    const inicial = linhas.find(l => new Date(l.pagamento_confirmado_em).getTime() === primeiro.getTime());
    if (!inicial) continue; // primeira compra ainda sem margem apurada
    const canal = inicial.tem_click_google ? "google" : "outros";
    const c = canais[canal] ||= { canal, pacientes: 0, primeira: { n: 0, pessimista: 0, otimista: 0 }, dias: new Set(), janelas: Object.fromEntries(JANELAS_DIAS.map(d => [d, { pacientes: 0, consultas: 0, pessimista: 0, otimista: 0, ultimoDia: null }])) };
    c.pacientes++;
    const dia0 = diaFortaleza(primeiro);
    c.dias.add(dia0);
    const e0 = estimarConsulta(inicial, premissas);
    if (e0) { c.primeira.n++; c.primeira.pessimista += e0.pessimista; c.primeira.otimista += e0.otimista; }
    for (const d of JANELAS_DIAS) {
      const fim = primeiro.getTime() + d * 864e5;
      if (fim > agora.getTime()) continue;
      const j = c.janelas[d];
      j.pacientes++;
      if (!j.ultimoDia || dia0 > j.ultimoDia) j.ultimoDia = dia0;
      for (const l of linhas) {
        if (new Date(l.pagamento_confirmado_em).getTime() >= fim) continue;
        const e = estimarConsulta(l, premissas);
        if (!e) continue;
        j.consultas++; j.pessimista += e.pessimista; j.otimista += e.otimista;
      }
    }
  }
  const somaGasto = (ate) => {
    if (!gastoPorDia) return null;
    let t = 0; for (const [dia, v] of Object.entries(gastoPorDia)) if (dia <= ate) t += Number(v) || 0;
    return t;
  };
  const custoAte = (c, ate, n) => {
    if (c.canal !== "google" || !gastoPorDia || !n || !ate) return null;
    return Math.round(somaGasto(ate) / n);
  };
  return Object.values(canais).map(c => ({
    canal: c.canal,
    pacientes_novos: c.pacientes,
    primeira_compra_pessimista_centavos: media(c.primeira.pessimista, c.primeira.n),
    primeira_compra_otimista_centavos: media(c.primeira.otimista, c.primeira.n),
    custo_por_paciente_novo_mesmo_periodo_centavos: custoAte(c, [...c.dias].sort().pop(), c.pacientes),
    janelas: JANELAS_DIAS.map(d => {
      const j = c.janelas[d];
      return {
        dias: d,
        pacientes_maduros: j.pacientes,
        consultas_por_paciente: j.pacientes ? Math.round((j.consultas / j.pacientes) * 100) / 100 : null,
        margem_acumulada_pessimista_centavos: media(j.pessimista, j.pacientes),
        margem_acumulada_otimista_centavos: media(j.otimista, j.pacientes),
        aquisicao_ate: j.ultimoDia,
        custo_por_paciente_novo_mesmo_periodo_centavos: custoAte(c, j.ultimoDia, j.pacientes)
      };
    })
  }));
}

// Custo por compra e por paciente novo do Google, a partir do gasto diário gravado.
export function montarCustos({ gastoCentavos, diasComGasto, diasPeriodo, comprasGoogle, novosGoogle, margemGoogle }) {
  const completo = diasComGasto >= diasPeriodo;
  const porCompra = completo && comprasGoogle ? Math.round(gastoCentavos / comprasGoogle) : null;
  const porNovo = completo && novosGoogle ? Math.round(gastoCentavos / novosGoogle) : null;
  return {
    gasto_google_centavos: gastoCentavos,
    dias_com_gasto: diasComGasto,
    dias_periodo: diasPeriodo,
    gasto_completo: completo,
    compras_google: comprasGoogle,
    pacientes_novos_google: novosGoogle,
    custo_por_compra_centavos: porCompra,
    custo_por_paciente_novo_centavos: porNovo,
    resultado_por_compra_pessimista_centavos: porCompra === null || margemGoogle?.pessimista == null ? null : margemGoogle.pessimista - porCompra,
    resultado_por_compra_otimista_centavos: porCompra === null || margemGoogle?.otimista == null ? null : margemGoogle.otimista - porCompra
  };
}

const hojeFortaleza = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Fortaleza" }).format(new Date());

const DATA = /^\d{4}-\d{2}-\d{2}$/;

export function registrarRotaMargemEstimada(app, { pool, checkAdmin, adminEmail, garantirTabela }) {
  app.get("/api/admin/margem/estimativa", checkAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const de = String(req.query.de || "");
      const ate = String(req.query.ate || "");
      if (!DATA.test(de) || !DATA.test(ate) || de > ate) return res.status(400).json({ ok: false, error: "periodo_invalido" });
      if (garantirTabela) await garantirTabela();
      const { rows } = await pool.query(
        `SELECT cm.tem_click_google, cm.gateway, cm.metodo, cm.bruto_centavos, cm.reembolso_centavos,
                cm.taxa_gateway_centavos, cm.imposto_centavos, cm.contribuicao_centavos,
                f.tipo, m.email AS medico_email, m.nome AS medico_nome, m.nome_exibicao AS medico_nome_exibicao
           FROM consulta_margem cm
           JOIN fila_atendimentos f ON f.id = cm.atendimento_id
           LEFT JOIN medicos m ON m.id = f.medico_id
          WHERE cm.encerrado_em >= ($1::date::timestamp AT TIME ZONE 'America/Fortaleza')
            AND cm.encerrado_em <  (($2::date + 1)::timestamp AT TIME ZONE 'America/Fortaleza')`,
        [de, ate]
      );
      const est = montarEstimativa(rows, { adminEmail });
      // Pacientes cuja primeira compra (histórico todo) caiu no período, com as consultas dos 90 dias seguintes.
      const coorteQ = await pool.query(
        `WITH primeiros AS (
           SELECT regexp_replace(cpf, '\\D', '', 'g') AS k, MIN(pagamento_confirmado_em) AS primeiro
             FROM fila_atendimentos
            WHERE pagamento_status = 'confirmado' AND pagamento_confirmado_em IS NOT NULL
              AND length(regexp_replace(COALESCE(cpf, ''), '\\D', '', 'g')) = 11
            GROUP BY 1)
         SELECT md5(p.k) AS paciente_chave, p.primeiro AS primeiro_pagamento, f.pagamento_confirmado_em, f.tipo,
                cm.tem_click_google, cm.gateway, cm.metodo, cm.bruto_centavos, cm.reembolso_centavos,
                cm.taxa_gateway_centavos, cm.imposto_centavos, cm.contribuicao_centavos
           FROM primeiros p
           JOIN fila_atendimentos f ON regexp_replace(COALESCE(f.cpf, ''), '\\D', '', 'g') = p.k
           JOIN consulta_margem cm ON cm.atendimento_id = f.id
          WHERE p.primeiro >= ($1::date::timestamp AT TIME ZONE 'America/Fortaleza')
            AND p.primeiro <  (($2::date + 1)::timestamp AT TIME ZONE 'America/Fortaleza')
            AND f.pagamento_status = 'confirmado'
            AND f.pagamento_confirmado_em < p.primeiro + INTERVAL '90 days'`,
        [GANHOS_INICIO_DATA, hojeFortaleza()]
      );
      // A coorte não depende do período escolhido: usa todos os pacientes novos desde o início da apuração,
      // e cada janela usa o gasto do Google das mesmas datas de aquisição.
      const gastoDiaQ = await pool.query(
        `SELECT to_char(dia, 'YYYY-MM-DD') AS dia, SUM(custo_centavos)::bigint AS c
           FROM marketing_gasto_diario WHERE canal = 'google_ads' AND dia >= $1::date GROUP BY 1`,
        [GANHOS_INICIO_DATA]
      );
      const gastoPorDia = Object.fromEntries(gastoDiaQ.rows.map(r => [r.dia, Number(r.c)]));
      const coorte = montarCoorte(coorteQ.rows, { gastoPorDia });
      const gastoQ = await pool.query(
        `SELECT COALESCE(SUM(custo_centavos), 0)::bigint AS gasto, COUNT(DISTINCT dia)::int AS dias
           FROM marketing_gasto_diario
          WHERE canal = 'google_ads' AND dia >= $1::date AND dia <= $2::date`,
        [de, ate]
      );
      const novosQ = await pool.query(
        `WITH primeiros AS (
           SELECT DISTINCT ON (regexp_replace(cpf, '\\D', '', 'g')) id, pagamento_confirmado_em
             FROM fila_atendimentos
            WHERE pagamento_status = 'confirmado' AND pagamento_confirmado_em IS NOT NULL
              AND length(regexp_replace(COALESCE(cpf, ''), '\\D', '', 'g')) = 11
            ORDER BY regexp_replace(cpf, '\\D', '', 'g'), pagamento_confirmado_em)
         SELECT COUNT(*)::int AS n
           FROM primeiros p JOIN consulta_margem cm ON cm.atendimento_id = p.id
          WHERE cm.tem_click_google
            AND p.pagamento_confirmado_em >= ($1::date::timestamp AT TIME ZONE 'America/Fortaleza')
            AND p.pagamento_confirmado_em <  (($2::date + 1)::timestamp AT TIME ZONE 'America/Fortaleza')`,
        [de, ate]
      );
      const diasPeriodo = Math.round((Date.parse(ate) - Date.parse(de)) / 864e5) + 1;
      const g = est.canais.find(c => c.canal === "google");
      const custos = montarCustos({
        gastoCentavos: Number(gastoQ.rows[0]?.gasto || 0),
        diasComGasto: Number(gastoQ.rows[0]?.dias || 0),
        diasPeriodo,
        comprasGoogle: g ? g.consultas : 0,
        novosGoogle: Number(novosQ.rows[0]?.n || 0),
        margemGoogle: g ? { pessimista: g.margem_media_pessimista_centavos, otimista: g.margem_media_otimista_centavos } : null
      });
      return res.json({ ok: true, periodo: { de, ate }, ...est, custos, coorte, coorte_desde: GANHOS_INICIO_DATA });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  });
}
