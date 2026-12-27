// Margem estimada após taxas e impostos (somente leitura, uso interno).
//
// Separa o que é confirmado do que é hipótese:
//   - repasse: o valor gravado em consulta_margem (o que foi de fato aplicado);
//   - taxa do meio de pagamento: a real quando gravada; senão, Stripe cartão
//     pela amostra conferida (3,99% + R$ 0,39 = R$ 2,38 em R$ 49,90 e R$ 2,78
//     em R$ 59,90) e Pix como faixa hipotética;
//   - imposto: o configurado quando houver; senão, faixa hipotética 13% a 16%.
// Nada é gravado e nada é enviado a terceiros.
import { classificarFaixaMedico } from "./medico-ganhos.js";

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
      return res.json({ ok: true, periodo: { de, ate }, ...montarEstimativa(rows, { adminEmail }) });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  });
}
