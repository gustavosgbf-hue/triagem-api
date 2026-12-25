import test from "node:test";
import assert from "node:assert/strict";
import { agregar, normalizarPeriodo, balde, percentil } from "../operacao.js";

const L = (o) => ({ hora: 10, dow: 0, modalidade: "chat", cliente: "new", medico_id: 1, aceite_min: 2, receita_pronta_min: null, receita_centavos: 4990, tem_margem: true, repasse_centavos: 2745, taxa_centavos: 238, margem_antes_impostos_centavos: 2007, sem_aceite: false, cancelado: false, sem_resposta: false, reembolso: false, ...o });

test("período: padrão 30 dias, anterior do mesmo tamanho, limite de 1 ano", () => {
  const p = normalizarPeriodo({}, "2026-12-25");
  assert.equal(p.de, "2026-11-26"); assert.equal(p.ate, "2026-12-25"); assert.equal(p.dias, 30);
  assert.equal(p.ateAnt, "2026-11-25"); assert.equal(p.deAnt, "2026-10-27");
  assert.equal(normalizarPeriodo({ de: "2020-01-01", ate: "2026-12-25" }).dias, 366);
  assert.equal(normalizarPeriodo({ de: "x';drop", ate: "2026-12-25" }, "2026-12-25").de, "2026-11-26");
});

test("baldes: semana começa na segunda, mês por AAAA-MM", () => {
  assert.equal(balde("2026-12-25", "semana"), "2026-12-21");
  assert.equal(balde("2026-12-21", "semana"), "2026-12-21");
  assert.equal(balde("2026-12-25", "mes"), "2026-12");
});

test("percentil", () => {
  assert.equal(percentil([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(percentil([], 0.5), null);
});

test("agregação: renovação separada, por médico agrupado por id, totais consistentes", () => {
  const periodo = normalizarPeriodo({ de: "2026-12-01", ate: "2026-12-02", granularidade: "dia" });
  const linhas = [
    L({ dia: "2026-12-01" }), L({ dia: "2026-12-01", cliente: "returning", medico_id: 2, aceite_min: 10 }),
    L({ dia: "2026-12-02", modalidade: "renovacao", medico_id: 1, receita_centavos: 5990, aceite_min: 30 }),
    L({ dia: "2026-11-30" }) // período anterior
  ];
  const r = agregar({ linhas, checkouts: [{ dia: "2026-12-01", checkouts: 4, pagos: 2 }], periodo });
  assert.equal(r.total.consultas, 2); assert.equal(r.total.novos, 1); assert.equal(r.total.recorrentes, 1);
  assert.equal(r.total.renovacoes, 1); assert.equal(r.anterior.consultas, 1);
  assert.equal(r.serie.length, 2); assert.equal(r.serie.reduce((a, x) => a + x.consultas, 0), 2);
  assert.equal(r.total.conversao_checkout_pct, 50);
  const m1 = r.por_medico.find(m => m.medico_id === 1);
  assert.equal(m1.consultas, 1); assert.equal(m1.renovacoes, 1); assert.equal(m1.participacao_pct, 50);
  assert.equal(r.total.aceite_p50_min, 6); assert.equal(r.total.renov_aceite_p50_min, 30);
  assert.equal(r.hora_semana.flat().reduce((a, b) => a + b, 0), 2);
});

test("semana parcial é marcada", () => {
  const periodo = normalizarPeriodo({ de: "2026-11-24", ate: "2026-12-23", granularidade: "semana" });
  const r = agregar({ linhas: [], checkouts: [], periodo });
  assert.equal(r.serie[0].parcial, true); assert.equal(r.serie[1].parcial, false); assert.equal(r.serie.at(-1).parcial, true);
});
