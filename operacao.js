// Painel de Operação (admin, somente leitura).
// Não cria nem altera tabelas. Não devolve dados de pacientes: só contagens, tempos e valores agregados,
// e o nome dos médicos (profissionais da plataforma).
//
// Fusos: pagamento_confirmado_em é timestamptz; criado_em e assumido_em são gravados sem fuso, em UTC.
// Todos os agrupamentos por dia, hora e dia da semana usam America/Fortaleza.

export const FUSO_OPERACAO = "America/Fortaleza";
const METODOS_TESTE = ["beta_test", "admin_manual"];

const diaIso = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: FUSO_OPERACAO });
const somaDias = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const difDias = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function normalizarPeriodo(q = {}, hoje = diaIso()) {
  let ate = ISO.test(q.ate || "") ? q.ate : hoje;
  let de = ISO.test(q.de || "") ? q.de : somaDias(ate, -29);
  if (de > ate) [de, ate] = [ate, de];
  if (difDias(de, ate) > 365) de = somaDias(ate, -365);
  const dias = difDias(de, ate) + 1;
  const ateAnt = somaDias(de, -1), deAnt = somaDias(ateAnt, -(dias - 1));
  const granularidade = ["dia", "semana", "mes"].includes(q.granularidade) ? q.granularidade : (dias > 120 ? "mes" : dias > 45 ? "semana" : "dia");
  return { de, ate, dias, deAnt, ateAnt, granularidade };
}

export function balde(dia, granularidade) {
  if (granularidade === "mes") return dia.slice(0, 7);
  if (granularidade === "semana") {
    const d = new Date(Date.parse(dia + "T12:00:00Z"));
    const dow = (d.getUTCDay() + 6) % 7; // segunda = 0
    return somaDias(dia, -dow);
  }
  return dia;
}

export function percentil(valores, p) {
  const v = valores.filter(x => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * p, lo = Math.floor(pos), hi = Math.ceil(pos);
  return Math.round((v[lo] + (v[hi] - v[lo]) * (pos - lo)) * 10) / 10;
}

const vazio = () => ({
  consultas: 0, novos: 0, recorrentes: 0, cliente_desconhecido: 0,
  renovacoes: 0, renov_novos: 0, renov_recorrentes: 0,
  receita_centavos: 0, repasse_centavos: 0, taxa_centavos: 0, margem_antes_impostos_centavos: 0, com_margem: 0,
  sem_aceite: 0, cancelados: 0, sem_resposta: 0, reembolsos_registrados: 0,
  _aceite: [], _aceite_renov: [], _receita_pronta: []
});

function acumular(acc, r) {
  if (r.modalidade === "renovacao") {
    acc.renovacoes++;
    if (r.cliente === "new") acc.renov_novos++; else if (r.cliente === "returning") acc.renov_recorrentes++;
    if (r.aceite_min !== null) acc._aceite_renov.push(r.aceite_min);
    if (r.receita_pronta_min !== null) acc._receita_pronta.push(r.receita_pronta_min);
  } else {
    acc.consultas++;
    if (r.cliente === "new") acc.novos++; else if (r.cliente === "returning") acc.recorrentes++; else acc.cliente_desconhecido++;
    if (r.aceite_min !== null) acc._aceite.push(r.aceite_min);
  }
  acc.receita_centavos += r.receita_centavos || 0;
  if (r.tem_margem) {
    acc.com_margem++;
    acc.repasse_centavos += r.repasse_centavos || 0;
    acc.taxa_centavos += r.taxa_centavos || 0;
    acc.margem_antes_impostos_centavos += r.margem_antes_impostos_centavos || 0;
  }
  if (r.sem_aceite) acc.sem_aceite++;
  if (r.cancelado) acc.cancelados++;
  if (r.sem_resposta) acc.sem_resposta++;
  if (r.reembolso) acc.reembolsos_registrados++;
  return acc;
}

function fechar(acc) {
  const { _aceite, _aceite_renov, _receita_pronta, ...resto } = acc;
  return {
    ...resto,
    aceite_p50_min: percentil(_aceite, 0.5), aceite_p90_min: percentil(_aceite, 0.9),
    aceite_ate_5min_pct: _aceite.length ? Math.round(1000 * _aceite.filter(x => x <= 5).length / _aceite.length) / 10 : null,
    renov_aceite_p50_min: percentil(_aceite_renov, 0.5), renov_aceite_p90_min: percentil(_aceite_renov, 0.9),
    renov_receita_pronta_p50_min: percentil(_receita_pronta, 0.5), renov_receita_pronta_p90_min: percentil(_receita_pronta, 0.9)
  };
}

// Agregação pura (testável sem banco).
export function agregar({ linhas, checkouts, periodo }) {
  const { de, ate, deAnt, ateAnt, granularidade } = periodo;
  const atual = linhas.filter(r => r.dia >= de && r.dia <= ate);
  const anterior = linhas.filter(r => r.dia >= deAnt && r.dia <= ateAnt);

  const series = new Map();
  for (let d = de; d <= ate; d = somaDias(d, 1)) { const b = balde(d, granularidade); if (!series.has(b)) series.set(b, vazio()); }
  for (const r of atual) {
    const b = balde(r.dia, granularidade);
    if (!series.has(b)) series.set(b, vazio());
    acumular(series.get(b), r);
  }
  const ck = new Map();
  for (const c of checkouts) {
    if (c.dia < de || c.dia > ate) continue;
    const b = balde(c.dia, granularidade);
    const x = ck.get(b) || { checkouts: 0, checkouts_pagos: 0 };
    x.checkouts += c.checkouts; x.checkouts_pagos += c.pagos; ck.set(b, x);
  }
  // Período parcial: o balde (semana ou mês) não cabe inteiro no intervalo pedido.
  const diasNoBalde = new Map();
  for (let d = de; d <= ate; d = somaDias(d, 1)) { const b = balde(d, granularidade); diasNoBalde.set(b, (diasNoBalde.get(b) || 0) + 1); }
  const tamanho = b => granularidade === "dia" ? 1 : granularidade === "semana" ? 7 : new Date(Date.UTC(+b.slice(0, 4), +b.slice(5, 7), 0)).getUTCDate();
  const serie = [...series.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([periodo, acc]) => ({ periodo, parcial: (diasNoBalde.get(periodo) || 0) < tamanho(periodo), ...fechar(acc), ...(ck.get(periodo) || { checkouts: 0, checkouts_pagos: 0 }) }));

  const tot = (rows, de0, ate0) => {
    const f = fechar(rows.reduce(acumular, vazio()));
    const c = checkouts.filter(x => x.dia >= de0 && x.dia <= ate0).reduce((a, x) => ({ checkouts: a.checkouts + x.checkouts, checkouts_pagos: a.checkouts_pagos + x.pagos }), { checkouts: 0, checkouts_pagos: 0 });
    return { ...f, ...c, conversao_checkout_pct: c.checkouts ? Math.round(1000 * c.checkouts_pagos / c.checkouts) / 10 : null };
  };

  // Por médico: consultas (sem renovação) e renovações em separado. Agrupado por medico_id.
  const pm = new Map();
  for (const r of atual) {
    const k = r.medico_id ?? "sem_medico";
    const x = pm.get(k) || { medico_id: r.medico_id, consultas: 0, renovacoes: 0, novos: 0, receita_centavos: 0, repasse_centavos: 0, margem_antes_impostos_centavos: 0, com_margem: 0, _aceite: [] };
    if (r.modalidade === "renovacao") x.renovacoes++; else { x.consultas++; if (r.cliente === "new") x.novos++; if (r.aceite_min !== null) x._aceite.push(r.aceite_min); }
    x.receita_centavos += r.receita_centavos || 0;
    if (r.tem_margem) { x.com_margem++; x.repasse_centavos += r.repasse_centavos || 0; x.margem_antes_impostos_centavos += r.margem_antes_impostos_centavos || 0; }
    pm.set(k, x);
  }
  const totalConsultas = atual.filter(r => r.modalidade !== "renovacao").length;
  const por_medico = [...pm.values()].map(({ _aceite, ...x }) => ({
    ...x, participacao_pct: totalConsultas ? Math.round(1000 * x.consultas / totalConsultas) / 10 : 0,
    aceite_p50_min: percentil(_aceite, 0.5)
  })).sort((a, b) => b.consultas - a.consultas || b.renovacoes - a.renovacoes);

  // Concentração (informativa): participação do maior médico e índice HHI das consultas.
  const parts = por_medico.filter(m => m.medico_id !== null).map(m => m.consultas / (totalConsultas || 1));
  const concentracao = { maior_participacao_pct: parts.length ? Math.round(1000 * Math.max(...parts)) / 10 : null, hhi: Math.round(parts.reduce((a, p) => a + p * p, 0) * 10000), medicos_ativos: parts.filter(p => p > 0).length };

  const por_modalidade = {};
  for (const r of atual) { por_modalidade[r.modalidade] = acumular(por_modalidade[r.modalidade] || vazio(), r); }
  for (const k of Object.keys(por_modalidade)) por_modalidade[k] = fechar(por_modalidade[k]);

  const hora_semana = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const r of atual) if (r.modalidade !== "renovacao") hora_semana[r.dow][r.hora]++;

  return { periodo, serie, total: tot(atual, de, ate), anterior: tot(anterior, deAnt, ateAnt), por_medico, concentracao, por_modalidade, hora_semana };
}

export function registrarRotasOperacao(app, { pool, checkAdmin, log = console }) {
  app.get("/api/admin/operacao", checkAdmin, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const periodo = normalizarPeriodo(req.query);
      const { rows: linhas } = await pool.query(
        `SELECT to_char((f.pagamento_confirmado_em AT TIME ZONE $3)::date,'YYYY-MM-DD') dia,
                EXTRACT(HOUR FROM f.pagamento_confirmado_em AT TIME ZONE $3)::int hora,
                ((EXTRACT(ISODOW FROM f.pagamento_confirmado_em AT TIME ZONE $3)::int) - 1) dow,
                CASE WHEN f.tipo LIKE 'renovacao%' THEN 'renovacao' WHEN f.tipo IN ('chat','video') THEN f.tipo ELSE 'outro' END modalidade,
                CASE WHEN f.customer_type IN ('new','returning') THEN f.customer_type ELSE 'desconhecido' END cliente,
                f.medico_id,
                CASE WHEN f.assumido_em IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM ((f.assumido_em AT TIME ZONE 'UTC') - f.pagamento_confirmado_em))/60)::numeric,1)::float END aceite_min,
                CASE WHEN f.renovacao_receita_pronta_em IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (f.renovacao_receita_pronta_em - f.pagamento_confirmado_em))/60)::numeric,1)::float END receita_pronta_min,
                COALESCE(cm.bruto_centavos, f.valor_recebido_centavos, f.valor_cobrado_centavos, 0) - COALESCE(cm.reembolso_centavos,0) receita_centavos,
                cm.atendimento_id IS NOT NULL AND cm.margem_centavos IS NOT NULL tem_margem,
                cm.repasse_centavos, cm.taxa_gateway_centavos taxa_centavos,
                cm.margem_centavos + COALESCE(cm.imposto_centavos,0) margem_antes_impostos_centavos,
                (f.assumido_em IS NULL AND f.pagamento_confirmado_em < NOW() - INTERVAL '30 minutes') sem_aceite,
                COALESCE(f.status_atendimento,'') ILIKE '%cancel%' cancelado,
                COALESCE(f.status_atendimento,'') ILIKE '%sem resposta%' sem_resposta,
                f.reembolso_status IS NOT NULL reembolso
           FROM fila_atendimentos f
           LEFT JOIN consulta_margem cm ON cm.atendimento_id = f.id
          WHERE f.pagamento_confirmado_em IS NOT NULL
            AND COALESCE(f.pagamento_metodo,'') <> ALL($4::text[])
            AND COALESCE(f.pagamento_status,'') <> 'isento_admin'
            AND (f.pagamento_confirmado_em AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date`,
        [periodo.deAnt, periodo.ate, FUSO_OPERACAO, METODOS_TESTE]);
      const [{ rows: checkouts }, { rows: medicos }, esp] = await Promise.all([
        pool.query(
          `SELECT to_char(((criado_em AT TIME ZONE 'UTC') AT TIME ZONE $3)::date,'YYYY-MM-DD') dia,
                  COUNT(*)::int checkouts, COUNT(*) FILTER (WHERE pagamento_confirmado_em IS NOT NULL)::int pagos
             FROM fila_atendimentos
            WHERE COALESCE(pagamento_metodo,'') <> ALL($4::text[]) AND COALESCE(pagamento_status,'') <> 'isento_admin'
              AND ((criado_em AT TIME ZONE 'UTC') AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
            GROUP BY 1`, [periodo.deAnt, periodo.ate, FUSO_OPERACAO, METODOS_TESTE]),
        pool.query(`SELECT id, nome FROM medicos`),
        pool.query(
          `SELECT COUNT(*)::int solicitados,
                  COUNT(*) FILTER (WHERE pagamento_confirmado_em IS NOT NULL)::int pagos,
                  COALESCE(SUM(COALESCE(v4_total_pago_centavos, ROUND(valor_cobrado*100)::int)) FILTER (WHERE pagamento_confirmado_em IS NOT NULL),0)::bigint receita_centavos
             FROM agendamentos_especialistas
            WHERE ((criado_em AT TIME ZONE 'UTC') AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date`,
          [periodo.de, periodo.ate, FUSO_OPERACAO]).catch(() => ({ rows: [null] }))
      ]);
      const r = agregar({ linhas, checkouts, periodo });
      const nomes = new Map(medicos.map(m => [m.id, m.nome]));
      r.por_medico = r.por_medico.map(m => ({ ...m, nome: m.medico_id === null ? "Sem médico atribuído" : (nomes.get(m.medico_id) || `Médico ${m.medico_id}`) }));
      const esp0 = esp.rows[0];
      return res.json({
        ok: true, ...r,
        especialistas: esp0 ? { ...esp0, receita_centavos: Number(esp0.receita_centavos), integrado: false, nota: "Agendamentos V4 em tabela própria. Detalhamento por especialista entra quando o fluxo V4 estiver em produção." } : null,
        avisos: [
          "Margem exibida antes dos impostos: a configuração tributária da margem ainda não está completa.",
          "Reembolsos: o sistema ainda não registra estornos feitos no gateway; o número mostrado conta só os registrados.",
          "Pacientes novos e recorrentes seguem a classificação do backend (primeiro pagamento por CPF ou telefone).",
          "Concentração por médico é informativa: o atendimento é sob demanda e cada médico assume consultas conforme chegam.",
          "Pagamentos e consultas contam pela data do pagamento. A conversão do checkout conta pela data de início do atendimento. Por isso os totais diferem: quem iniciou antes do período e pagou dentro dele entra só nos pagamentos; quem iniciou no período e pagou depois entra só na conversão. Registros antigos retomados, pagos dias ou semanas depois de abertos, também entram assim.",
          "Aceite: minutos entre o pagamento confirmado e o médico assumir. Renovações ficam fora do gráfico de consultas. Em dias com poucas consultas, dois ou três pagamentos de madrugada já elevam o P90; use a visão semanal para tendência."
        ]
      });
    } catch (e) {
      log.error?.("[OPERACAO]", e.message);
      return res.status(500).json({ ok: false, error: "falha_operacao" });
    }
  });
}
