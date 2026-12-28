import test from "node:test";
import assert from "node:assert/strict";
import { faixaTaxa, faixaImposto, estimarConsulta, grupoConsulta, montarEstimativa } from "../margem-estimada.js";

const ADMIN = "admin@example.test";
const base = { bruto_centavos: 4990, reembolso_centavos: 0, taxa_gateway_centavos: null, imposto_centavos: null };

test("Stripe cartão bate com a amostra conferida", () => {
  assert.deepEqual(faixaTaxa({ ...base, gateway: "stripe", metodo: "cartao" }), { min: 238, max: 238, origem: "amostra_conferida" });
  assert.equal(faixaTaxa({ ...base, bruto_centavos: 5990, gateway: "stripe", metodo: "cartao" }).min, 278);
});

test("Pix e imposto saem como faixa hipotética; valor gravado prevalece", () => {
  assert.deepEqual(faixaTaxa({ ...base, gateway: "pagbank", metodo: "pix" }), { min: 49, max: 99, origem: "hipotese" });
  assert.deepEqual(faixaImposto(base), { min: 649, max: 798, origem: "hipotese" });
  assert.equal(faixaTaxa({ ...base, taxa_gateway_centavos: 60, metodo: "pix" }).origem, "confirmada");
  assert.equal(faixaImposto({ ...base, imposto_centavos: 500 }).max, 500);
});

test("consulta 55% no Pix e no cartão", () => {
  const pix = estimarConsulta({ ...base, gateway: "pagbank", metodo: "pix", contribuicao_centavos: 2245 });
  assert.equal(pix.otimista, 2245 - 49 - 649);
  assert.equal(pix.pessimista, 2245 - 99 - 798);
  const cartao = estimarConsulta({ ...base, gateway: "stripe", metodo: "cartao", contribuicao_centavos: 2245 });
  assert.equal(cartao.otimista, 2245 - 238 - 649);
  assert.equal(estimarConsulta({ ...base, contribuicao_centavos: null }), null);
});

test("grupos pela regra real de repasse", () => {
  assert.equal(grupoConsulta({ medico_email: ADMIN }, ADMIN), "propria");
  assert.equal(grupoConsulta({ medico_email: "x@y", medico_nome: "Mariana Queiroz Paiva" }, ADMIN), "repasse_55");
  assert.equal(grupoConsulta({ medico_email: "x@y", medico_nome: "Mariana Martins Castro" }, ADMIN), "repasse_70");
  assert.equal(grupoConsulta({ tipo: "renovacao_digital", medico_email: ADMIN }, ADMIN), "renovacao");
  assert.equal(grupoConsulta({}, ADMIN), "sem_medico");
});

test("agregação por canal e grupo, sem dados de paciente", () => {
  const rows = [
    { ...base, tem_click_google: true, gateway: "pagbank", metodo: "pix", contribuicao_centavos: 4990, medico_email: ADMIN },
    { ...base, tem_click_google: true, gateway: "stripe", metodo: "cartao", contribuicao_centavos: 2245, medico_email: "g@x", medico_nome: "Gabriel Bomfim" },
    { ...base, tem_click_google: false, gateway: "pagbank", metodo: "pix", contribuicao_centavos: null }
  ];
  const r = montarEstimativa(rows, { adminEmail: ADMIN });
  const g = r.canais.find(c => c.canal === "google");
  assert.equal(g.consultas, 2);
  assert.equal(g.estimaveis, 2);
  assert.ok(g.margem_media_pessimista_centavos <= g.margem_media_otimista_centavos);
  assert.equal(r.canais.find(c => c.canal === "outros").estimaveis, 0);
  assert.deepEqual(r.grupos.filter(x => x.canal === "google").map(x => x.grupo), ["propria", "repasse_55"]);
  assert.doesNotMatch(JSON.stringify(r), /Gabriel|g@x|admin@example/);
});

import { montarCoorte, montarCustos } from "../margem-estimada.js";

test("coorte: só conta janelas já completas e soma consultas posteriores", () => {
  const d = s => new Date(s).toISOString();
  const linha = (k, primeiro, pago, extra = {}) => ({ ...base, paciente_chave: k, primeiro_pagamento: d(primeiro), pagamento_confirmado_em: d(pago), gateway: "pagbank", metodo: "pix", contribuicao_centavos: 2245, tem_click_google: true, ...extra });
  const rows = [
    linha("a", "2026-09-01T12:00:00Z", "2026-09-01T12:00:00Z"),
    linha("a", "2026-09-01T12:00:00Z", "2026-09-20T12:00:00Z"),
    linha("a", "2026-09-01T12:00:00Z", "2026-11-15T12:00:00Z"),
    linha("b", "2026-12-20T12:00:00Z", "2026-12-20T12:00:00Z", { tem_click_google: false })
  ];
  const r = montarCoorte(rows, { agora: new Date("2026-12-26T12:00:00Z") });
  const g = r.find(c => c.canal === "google");
  assert.equal(g.pacientes_novos, 1);
  const [j30, j60, j90] = g.janelas;
  assert.equal(j30.pacientes_maduros, 1); assert.equal(j30.consultas_por_paciente, 2);
  assert.equal(j60.consultas_por_paciente, 2);
  assert.equal(j90.consultas_por_paciente, 3);
  assert.ok(j90.margem_acumulada_otimista_centavos > j30.margem_acumulada_otimista_centavos);
  const o = r.find(c => c.canal === "outros");
  assert.equal(o.janelas[0].pacientes_maduros, 0);
  assert.equal(o.janelas[0].margem_acumulada_otimista_centavos, null);
});

test("custos só com gasto completo no período", () => {
  const ok = montarCustos({ gastoCentavos: 350000, diasComGasto: 10, diasPeriodo: 10, comprasGoogle: 100, novosGoogle: 40, margemGoogle: { pessimista: 1900, otimista: 2100 } });
  assert.equal(ok.custo_por_compra_centavos, 3500);
  assert.equal(ok.custo_por_paciente_novo_centavos, 8750);
  assert.equal(ok.resultado_por_compra_pessimista_centavos, -1600);
  const parcial = montarCustos({ gastoCentavos: 100, diasComGasto: 5, diasPeriodo: 10, comprasGoogle: 10, novosGoogle: 1, margemGoogle: null });
  assert.equal(parcial.custo_por_compra_centavos, null);
  assert.equal(parcial.gasto_completo, false);
});

test("coorte usa o custo de aquisição da própria época", () => {
  const d = s => new Date(s).toISOString();
  const l = (k, p, pago) => ({ ...base, paciente_chave: k, primeiro_pagamento: d(p), pagamento_confirmado_em: d(pago), gateway: "pagbank", metodo: "pix", contribuicao_centavos: 2245, tem_click_google: true });
  const rows = [l("a", "2026-11-17T15:00:00Z", "2026-11-17T15:00:00Z"), l("b", "2026-11-18T15:00:00Z", "2026-11-18T15:00:00Z"), l("c", "2026-12-20T15:00:00Z", "2026-12-20T15:00:00Z")];
  const gastoPorDia = { "2026-11-17": 5000, "2026-11-18": 5000, "2026-12-20": 99999 };
  const g = montarCoorte(rows, { agora: new Date("2026-12-27T12:00:00Z"), gastoPorDia }).find(c => c.canal === "google");
  const j30 = g.janelas[0];
  assert.equal(j30.pacientes_maduros, 2);
  assert.equal(j30.aquisicao_ate, "2026-11-18");
  assert.equal(j30.custo_por_paciente_novo_mesmo_periodo_centavos, 5000);
});
