/* First-party, optional campaign attribution. No click IDs, search terms or
 * identifiers from advertising platforms beyond non-personal resource IDs. */
const ID = /^[1-9][0-9]{0,18}$/;
const KEYWORD = /^kwd-([1-9][0-9]{0,18})$/;
export function validateAttribution(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'ad_group_id,campaign_id,consent,keyword_id,source'
      || value.consent !== true || value.source !== 'google_ads'
      || typeof value.campaign_id !== 'string' || !ID.test(value.campaign_id)
      || typeof value.ad_group_id !== 'string' || !ID.test(value.ad_group_id)
      || typeof value.keyword_id !== 'string' || !KEYWORD.test(value.keyword_id)) return null;
  return {source:'google_ads',campaign_id:value.campaign_id,ad_group_id:value.ad_group_id,keyword_id:value.keyword_id,consent:true};
}

const date = /^\d{4}-\d{2}-\d{2}$/;
function validDate(s) {
  return typeof s==='string' && date.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10)===s;
}
export function validateReportQuery(query) {
  const {campaign_id,start,end}=query;
  if (Object.keys(query).some(k=>!['campaign_id','start','end'].includes(k))
      || typeof campaign_id !== 'string' || !ID.test(campaign_id) || !validDate(start) || !validDate(end)
      || Date.parse(end)<Date.parse(start) || (Date.parse(end)-Date.parse(start))/86400000>=90) return null;
  return {campaign_id,start,end};
}

// Link the immutable solicitation UUID from the existing offer flow. Count no
// more than one paid booking per request. Never return UUIDs or clinical data.
export const REPORT_SQL = `WITH pedidos AS (
  SELECT id, ads_attribution->>'ad_group_id' AS grupo, ads_attribution->>'keyword_id' AS palavra
    FROM solicitacoes_especialistas
    WHERE ads_attribution->>'source'='google_ads'
      AND ads_attribution->>'campaign_id'=$1
      AND created_at >= ($2::date::timestamp AT TIME ZONE 'America/Fortaleza')
      AND created_at < (($3::date+1)::timestamp AT TIME ZONE 'America/Fortaleza')
), pagos AS (
  SELECT DISTINCT ON (a.v4_solicitacao_id) a.v4_solicitacao_id,
    round(a.valor_cobrado*100)::bigint AS bruto
  FROM agendamentos_especialistas a JOIN pedidos p ON p.id=a.v4_solicitacao_id
  WHERE a.pagamento_status='confirmado' AND a.pagamento_confirmado_em IS NOT NULL
    AND a.status NOT IN ('cancelado','cancelada')
  ORDER BY a.v4_solicitacao_id,a.pagamento_confirmado_em,a.id
), agregados AS (
  SELECT 'campanha' AS nivel, NULL::text AS grupo, NULL::text AS palavra,
    count(*)::int AS solicitacoes,count(g.v4_solicitacao_id)::int AS pagos,
    COALESCE(sum(g.bruto),0)::bigint AS bruto_centavos
  FROM pedidos p LEFT JOIN pagos g ON p.id=g.v4_solicitacao_id
  UNION ALL
  SELECT 'palavra' AS nivel,p.grupo,p.palavra,count(*)::int,count(g.v4_solicitacao_id)::int,
    COALESCE(sum(g.bruto),0)::bigint
  FROM pedidos p LEFT JOIN pagos g ON p.id=g.v4_solicitacao_id
  GROUP BY p.grupo,p.palavra HAVING count(*)>=5
), gasto AS (
  SELECT count(*)::int AS dias_com_dados,COALESCE(sum(custo_centavos),0)::bigint AS gasto_centavos
  FROM marketing_gasto_diario WHERE canal='google_ads' AND campanha_id=$1 AND dia BETWEEN $2::date AND $3::date
)
SELECT a.*,CASE WHEN a.nivel='campanha' AND g.dias_com_dados>0 THEN g.gasto_centavos ELSE NULL END AS gasto_centavos
FROM agregados a CROSS JOIN gasto g ORDER BY nivel,grupo,palavra`;

export function registerAttributionReport(app, {pool, headerOnlyAdmin, noStore, ensureSchema, unavailable}) {
  app.get('/api/admin/especialistas/atribuicao',noStore,headerOnlyAdmin,async(req,res)=>{
    const q=validateReportQuery(req.query);
    if(!q) return res.status(400).json({ok:false,error:'Campanha numérica e período de até 90 dias são obrigatórios.'});
    try {
      await ensureSchema();
      const {rows}=await pool.query(REPORT_SQL,[q.campaign_id,q.start,q.end]);
      return res.json({ok:true,campaign_id:q.campaign_id,start:q.start,end:q.end,
        criterio:'Coorte de solicitações consentidas por data de entrada; pagamentos confirmados até agora, não cancelados; gasto da campanha no período; palavra suprimida abaixo de 5 solicitações; valor bruto não equivale a lucro.',
        agregados:rows});
    } catch { return unavailable(res); }
  });
}
