import test from "node:test";
import assert from "node:assert/strict";
import { classificarCac, cacJanela, avaliarRegua } from "../cac-regua.js";

test("faixas da régua de CAC", () => {
  assert.equal(classificarCac(30).decisao, "Forte potencial de expansão");
  assert.equal(classificarCac(35).decisao, "Escalar gradualmente");
  assert.equal(classificarCac(44.99).decisao, "Escalar gradualmente");
  assert.equal(classificarCac(45).decisao, "Manter e otimizar");
  assert.equal(classificarCac(54).decisao, "Manter e otimizar");
  assert.equal(classificarCac(54.01).decisao, "Aquisição deficitária em 120 dias");
  assert.equal(classificarCac(59).decisao, "Aquisição deficitária em 120 dias");
  assert.equal(classificarCac(59.01).decisao, "Reduzir custos");
  assert.equal(classificarCac(null), null);
});

test("CAC da janela é gasto total / novos, não média de diários", () => {
  // dia 1: 300/10 = 30; dia 2: 300/2 = 150; média aritmética seria 90, a régua usa 600/12 = 50
  assert.equal(cacJanela(600, 12), 50);
  assert.equal(cacJanela(300, 0), null);
});

test("faixa só é confirmada quando as duas janelas coincidem", () => {
  assert.equal(avaliarRegua({ gasto: 2300, novos: 46 }, { gasto: 2400, novos: 47 }).confirmada, true);
  assert.equal(avaliarRegua({ gasto: 2300, novos: 46 }, { gasto: 2400, novos: 40 }).confirmada, false);
});
