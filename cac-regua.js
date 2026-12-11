// Régua de custo por paciente novo do Google (CAC). Só informativa: nada aqui altera orçamento ou lances.
// CAC da janela = gasto total da janela / pacientes novos com clique do Google na janela (não média de CACs diários).
export const REGUA_CAC = Object.freeze({
  alvo: 45,            // CAC desejado
  teto_equilibrio: 54, // margem estimada por paciente do Google em 120 dias
  orcamento_ref: 350,  // orçamento diário de referência
  janela_dias: 7,
});

// Limites: abaixo de 35 | 35 a <45 | 45 a 54 | >54 a 59 | acima de 59.
const FAIXAS = [
  { ate: 35, inclusivo: false, cor: "verde", faixa: "Abaixo de R$ 35", decisao: "Forte potencial de expansão" },
  { ate: 45, inclusivo: false, cor: "verde", faixa: "R$ 35–45", decisao: "Escalar gradualmente" },
  { ate: 54, inclusivo: true, cor: "amarelo", faixa: "R$ 45–54", decisao: "Manter e otimizar" },
  { ate: 59, inclusivo: true, cor: "laranja", faixa: "R$ 54–59", decisao: "Aquisição deficitária em 120 dias" },
  { ate: Infinity, inclusivo: true, cor: "vermelho", faixa: "Acima de R$ 59", decisao: "Reduzir custos" },
];

export function classificarCac(cac) {
  if (cac === null || cac === undefined || !Number.isFinite(cac)) return null;
  const f = FAIXAS.find(x => (x.inclusivo ? cac <= x.ate : cac < x.ate));
  return { cor: f.cor, faixa: f.faixa, decisao: f.decisao };
}

export function cacJanela(gasto, novos) {
  const g = Number(gasto) || 0, n = Number(novos) || 0;
  return n > 0 ? Math.round((g / n) * 100) / 100 : null;
}

// Decide se a faixa está confirmada: mesma faixa na janela atual e na anterior (7 dias cada).
export function avaliarRegua(atual, anterior) {
  const cacA = cacJanela(atual.gasto, atual.novos), cacB = cacJanela(anterior.gasto, anterior.novos);
  const fa = classificarCac(cacA), fb = classificarCac(cacB);
  return {
    atual: { ...atual, cac: cacA, faixa: fa },
    anterior: { ...anterior, cac: cacB, faixa: fb },
    confirmada: !!(fa && fb && fa.faixa === fb.faixa),
  };
}
