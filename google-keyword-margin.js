// Auditoria econômica interna, somente leitura. Consulta Google por datas,
// cruza GCLID dentro do banco e retorna APENAS agregados administrativos.
// Nenhuma compra, margem, identificador de paciente ou GCLID vai para Google.
const DAY = 86400000;
const MAX_DAYS = 30;
const MIN_SAMPLE = 5;
const MAX_CLICKS = 20000;
const TTL = 20 * 60 * 1000;
const FUSO = "America/Fortaleza";
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const asDate = (d, zone) => new Intl.DateTimeFormat("en-CA",{timeZone:zone}).format(d);
const shift = (d,n) => new Date(Date.parse(d+"T12:00:00Z")+n*DAY).toISOString().slice(0,10);
const id = v => /^\d{1,30}$/.test(String(v ?? "")) ? String(v) : null;
const money = v => Math.round(Number(v || 0)/10000);
const number = n => Number(n || 0);
const scopeKey = (level,c,g,k) => JSON.stringify([level,c,g??null,k??null]);

export function periodForKeywordMargin(days, now = new Date(), zone=FUSO) {
  const n = Number(days ?? 30);
  if(!Number.isInteger(n)||n<7||n>MAX_DAYS) throw Error("periodo_invalido");
  // Janela madura: sete dias completos (inclui dia do clique) para pagamento.
  const ate = shift(asDate(now,zone),-7);
  return { de: shift(ate,-n+1),ate,dias:n,janela_pagamento_dias:7 };
}
export function clickReportQuery(day) {
  if(!ISO.test(day)) throw Error("data_invalida");
  return "SELECT segments.date, campaign.id, ad_group.id, click_view.gclid, click_view.keyword FROM click_view WHERE segments.date = '"+day+"' LIMIT 20001";
}
export function costReportQuery(level,{de,ate}) {
  if(!ISO.test(de)||!ISO.test(ate))throw Error("data_invalida");
  const metrics = ", metrics.cost_micros, metrics.clicks, metrics.conversions";
  const fields = {
    campanha:["campaign.id, campaign.name","campaign"],
    grupo:["campaign.id, campaign.name, ad_group.id, ad_group.name","ad_group"],
    palavra:["campaign.id, campaign.name, ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type","keyword_view"]
  }[level];
  if(!fields)throw Error("nivel_invalido");
  return "SELECT "+fields[0]+metrics+" FROM "+fields[1]+" WHERE segments.date BETWEEN '"+de+"' AND '"+ate+"'";
}
export function mapClicks(rows) {
  const map=new Map(),conflicts=new Set();let invalid=0;
  for (const r of rows) {
    const gclid=String(r?.clickView?.gclid??r?.click_view?.gclid??"");
    const dia=r?.segments?.date;
    const campaignId=id(r?.campaign?.id),groupId=id(r?.adGroup?.id??r?.ad_group?.id);
    if(!gclid||gclid.length>512||!ISO.test(dia||"")||!campaignId){invalid++;continue}
    if(conflicts.has(gclid))continue;
    const kw=String(r?.clickView?.keyword??r?.click_view?.keyword??"");
    const match=kw.match(/\/adGroupCriteria\/(\d+)~(\d+)$/);
    const keywordId=match&&match[1]===groupId?id(match[2]):null;
    const cur={gclid,dia,campaign_id:campaignId,group_id:groupId,keyword_id:keywordId};
    const old=map.get(gclid);
    if(old&&JSON.stringify(old)!==JSON.stringify(cur)){map.delete(gclid);conflicts.add(gclid);continue;}
    map.set(gclid,cur);
  }
  const clicks=[...map.values()];
  return {clicks,invalid,conflicts:conflicts.size,sem_palavra:clicks.filter(c=>!c.keyword_id).length};
}

// First paid transaction per Google click only. If same click is reused in
// a subsequent purchase it is not a new attributed conversion; this report
// measures initial transaction economics, not lifetime value.
// The join result does not include IDs, doctors, patient attributes or click IDs.
export const AGGREGATE_SQL = `
WITH clicks AS (
  SELECT * FROM jsonb_to_recordset($1::jsonb)
    AS c(gclid text,dia date,campaign_id text,group_id text,keyword_id text)
), first_paid AS (
  SELECT DISTINCT ON (c.gclid)
    c.dia,c.campaign_id,c.group_id,c.keyword_id,
    f.id,f.pagamento_confirmado_em
  FROM clicks c JOIN fila_atendimentos f ON f.ads_gclid=c.gclid
  WHERE f.pagamento_confirmado_em IS NOT NULL
  ORDER BY c.gclid,f.pagamento_confirmado_em,f.id
), base AS (
  SELECT p.campaign_id,p.group_id,p.keyword_id,
    m.contribuicao_centavos::numeric AS contrib,m.bruto_centavos::numeric AS bruto,
    GREATEST(0,m.bruto_centavos-m.reembolso_centavos)::numeric AS liquido,
    m.completo,m.taxa_gateway_centavos,m.imposto_centavos,m.gateway,m.metodo,
    CASE WHEN m.contribuicao_centavos IS NOT NULL AND m.repasse_centavos IS NOT NULL
      AND m.encerrado_em IS NOT NULL AND COALESCE(m.pendencias,'') NOT LIKE '%repasse_estimado%'
      THEN true ELSE false END AS apta
  FROM first_paid p LEFT JOIN consulta_margem m ON m.atendimento_id=p.id
  WHERE p.pagamento_confirmado_em>=(p.dia::timestamp AT TIME ZONE $2)
    AND p.pagamento_confirmado_em<((p.dia+7)::timestamp AT TIME ZONE $2)
), costs AS (
  SELECT *,
    CASE WHEN taxa_gateway_centavos IS NOT NULL THEN taxa_gateway_centavos
      WHEN gateway='stripe' AND metodo='cartao' THEN round(bruto*0.0399)+39
      WHEN metodo='pix' THEN round(bruto*0.0099) ELSE NULL END AS taxa_min,
    CASE WHEN taxa_gateway_centavos IS NOT NULL THEN taxa_gateway_centavos
      WHEN gateway='stripe' AND metodo='cartao' THEN round(bruto*0.0399)+39
      WHEN metodo='pix' THEN round(bruto*0.0199) ELSE NULL END AS taxa_max,
    COALESCE(imposto_centavos,round(liquido*0.13)) AS imposto_min,
    COALESCE(imposto_centavos,round(liquido*0.16)) AS imposto_max
  FROM base
), margins AS (
  SELECT *,CASE WHEN apta THEN contrib-taxa_max-imposto_max END AS margem_min,
      CASE WHEN apta THEN contrib-taxa_min-imposto_min END AS margem_max
  FROM costs
)
SELECT CASE WHEN GROUPING(group_id)=1 THEN 'campanha'
           WHEN GROUPING(keyword_id)=1 THEN 'grupo' ELSE 'palavra' END AS nivel,
  campaign_id,group_id,keyword_id,count(*)::int AS pagamentos,
  count(margem_min)::int AS estimaveis,
  count(*) FILTER (WHERE completo AND apta AND margem_min IS NOT NULL)::int AS confirmadas,
  sum(margem_min)::bigint AS margem_min,sum(margem_max)::bigint AS margem_max
FROM margins
GROUP BY GROUPING SETS ((campaign_id),(campaign_id,group_id),(campaign_id,group_id,keyword_id))
`;

function normalizeCost(level,row) {
  const c=id(row?.campaign?.id),g=level==="campanha"?null:id(row?.adGroup?.id??row?.ad_group?.id);
  const crit=row?.adGroupCriterion??row?.ad_group_criterion;
  const k=level==="palavra"?id(crit?.criterionId??crit?.criterion_id):null;
  if(!c||(level!=="campanha"&&!g)||(level==="palavra"&&!k))return null;
  return { nivel:level,campaign_id:c,group_id:g,keyword_id:k,
    campanha:String(row?.campaign?.name??c).slice(0,200),
    grupo:g?String(row?.adGroup?.name??row?.ad_group?.name??g).slice(0,200):null,
    palavra:k?String(crit?.keyword?.text??k).slice(0,100):null,
    tipo_correspondencia:k?String(crit?.keyword?.matchType??crit?.keyword?.match_type??"").slice(0,20):null,
    gasto_micros:number(row?.metrics?.costMicros??row?.metrics?.cost_micros),
    cliques:number(row?.metrics?.clicks),conversoes_google:number(row?.metrics?.conversions) };
}

export function montarRelatorioMargemGoogle({ costs, observations, period, mapInfo, zone }) {
  const om=new Map(observations.map(r=>[scopeKey(r.nivel,r.campaign_id,r.group_id,r.keyword_id),r]));
  const merged=new Map();
  for (const [level,rows] of Object.entries(costs)) for (const row of rows) {
    const c=normalizeCost(level,row);if(!c)continue;
    const key=scopeKey(c.nivel,c.campaign_id,c.group_id,c.keyword_id),old=merged.get(key);
    if(old){old.gasto_micros+=c.gasto_micros;old.cliques+=c.cliques;old.conversoes_google+=c.conversoes_google;}else merged.set(key,c);
  }
  const output={campanha:[],grupo:[],palavra:[]};
  let semGasto=0;
  for(const [key,r] of merged){
    const o=om.get(key);const n=number(o?.pagamentos),est=number(o?.estimaveis),confirmed=number(o?.confirmadas),cost=money(r.gasto_micros);
    const safe=n>=MIN_SAMPLE;
    const enough=safe&&est===n&&o?.margem_min!=null&&o?.margem_max!=null;
    const min=safe&&est>=MIN_SAMPLE&&o?.margem_min!=null?number(o.margem_min):null;
    const max=safe&&est>=MIN_SAMPLE&&o?.margem_max!=null?number(o.margem_max):null;
    const {gasto_micros,...publicRow}=r;
    output[r.nivel].push({...publicRow,gasto_centavos:cost,
      pagamentos_atribuidos:n===0?0:safe?n:null,
      amostra_insuficiente:n<MIN_SAMPLE,
      estimaveis:safe&&est>=MIN_SAMPLE?est:null,
      confirmadas:safe&&confirmed>=MIN_SAMPLE?confirmed:null,
      custo_por_pagamento_centavos:safe?Math.round(cost/n):null,
      margem_min_centavos:min,margem_max_centavos:max,
      resultado_min_centavos:enough?min-cost:null,resultado_max_centavos:enough?max-cost:null,
      leitura:!n?"sem_pagamento_atribuido":!safe?"amostra_insuficiente":!enough?"margem_parcial":"resultado_observado_estimado"
    });
  }
  for(const [key,o] of om)if(o.nivel==="campanha"&&!merged.has(key))semGasto+=number(o.pagamentos);
  for(const rows of Object.values(output))rows.sort((a,b)=>b.gasto_centavos-a.gasto_centavos);
  const totals=observations.filter(r=>r.nivel==="campanha");
  const totalPaid=totals.reduce((s,r)=>s+number(r.pagamentos),0);
  const totalEst=totals.reduce((s,r)=>s+number(r.estimaveis),0);
  return {ok:true,periodo:period,fuso_conta:zone,gerado_em:new Date().toISOString(),
    cobertura:{cliques_distintos:mapInfo.clicks.length,cliques_sem_palavra:mapInfo.sem_palavra,cliques_conflitantes:mapInfo.conflicts,
      cliques_invalidos:mapInfo.invalid,pagamentos_atribuidos:totalPaid>=MIN_SAMPLE?totalPaid:null,pagamentos_estimaveis:totalEst>=MIN_SAMPLE?totalEst:null,pagamentos_sem_gasto_correspondente:semGasto>=MIN_SAMPLE?semGasto:semGasto===0?0:null},
    niveis:output,
    notas:[
      "Período por data do clique, sete dias completos para pagamento; primeira compra por GCLID. Não é LTV e não mede todos os pacientes.",
      "Conversões do Google são a contagem da plataforma, separada das compras vinculadas internamente. Cobertura parcial: GBRAID/WBRAID, cliques não reportados e pagamentos após sete dias ficam de fora.",
      "Palavra-chave é a palavra cadastrada que correspondeu ao clique, não o texto pesquisado pelo paciente.",
      "Margem estimada: repasse e contribuição gravados; taxas reais quando houver, Stripe 3,99% + R$0,39 (amostra) e Pix 0,99–1,99% (hipótese); imposto 13–16% do líquido de estorno (hipótese quando não configurado). Meios desconhecidos não recebem valor inventado.",
      "Resultado observado = margem estimada dos pagamentos identificados menos todo gasto do grupo. Não é lucro contábil nem prova causal. Grupos abaixo de cinco pagamentos ou com margem incompleta não têm resultado exibido; não use para negativar automaticamente."
    ]};
}

async function readAggregates(pool,clicks,zone) {
  if(!clicks.length)return [];
  const client=await pool.connect();
  try{
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout='10s'");
    const {rows}=await client.query(AGGREGATE_SQL,[JSON.stringify(clicks),zone]);
    await client.query("ROLLBACK");
    return rows;
  }catch(e){try{await client.query("ROLLBACK")}catch{}throw Error("cruzamento_interno_indisponivel")}
  finally{client.release()}
}

export function createKeywordMarginReport({pool,queryGoogle,now=()=>new Date()}) {
  let cache=null,busy=null;
  async function generate(days){
    // Conta e fuso vêm da API de leitura; nenhum dado de paciente vai na consulta.
    const signal=AbortSignal.timeout(25000);
    const ask=q=>queryGoogle(q,{signal});
    let tzRows;
    try{tzRows=await ask("SELECT customer.time_zone FROM customer LIMIT 1")}catch{throw Error("google_relatorios_indisponiveis")}
    const zone=String(tzRows[0]?.customer?.timeZone??tzRows[0]?.customer?.time_zone??"");
    if(!zone||!/^America\/[A-Za-z_]+(?:\/[A-Za-z_]+)?$/.test(zone))throw Error("fuso_conta_nao_confirmado");
    const period=periodForKeywordMargin(days,now(),zone);
    const dates=Array.from({length:period.dias},(_,i)=>shift(period.de,i));
    let all=[],costs={};
    try{
      for(let i=0;i<dates.length;i+=4){
        const batch=await Promise.all(dates.slice(i,i+4).map(d=>ask(clickReportQuery(d))));
        for(const rows of batch){all.push(...rows);if(all.length>MAX_CLICKS)throw Error("volume_cliques_excessivo")}
      }
      const levels=["campanha","grupo","palavra"];
      const rows=await Promise.all(levels.map(l=>ask(costReportQuery(l,period))));
      costs=Object.fromEntries(levels.map((l,i)=>[l,rows[i]]));
    }catch(e){throw Error(e?.message==="volume_cliques_excessivo"?"volume_cliques_excessivo":"clickview_ou_custos_indisponiveis")}
    const mapInfo=mapClicks(all); all=[]; // nunca guardar identificadores fora da memória da solicitação
    if(!mapInfo.clicks.length&&costs.campanha.some(r=>number(r?.metrics?.clicks)>0))throw Error("clickview_sem_identificadores");
    const observations=await readAggregates(pool,mapInfo.clicks,zone);
    return montarRelatorioMargemGoogle({costs,observations,period,mapInfo,zone});
  }
  return async function report(days=30){
    const n=Number(days);if(!Number.isInteger(n)||n<7||n>MAX_DAYS)throw Error("periodo_invalido");
    if(cache?.days===n&&Date.now()-cache.time<TTL)return cache.data;
    if(busy){if(busy.days===n)return busy.promise;throw Error("relatorio_em_andamento")}
    const promise=generate(n).then(data=>{cache={days:n,time:Date.now(),data};return data}).finally(()=>{busy=null});
    busy={days:n,promise};
    return promise;
  };
}

export function registrarRotaMargemGooglePalavras(app,{pool,checkAdmin,consultarGoogleAds}){
  const report=createKeywordMarginReport({pool,queryGoogle:consultarGoogleAds});
  app.get("/api/admin/financeiro/google-palavras",checkAdmin,async(req,res)=>{
    res.set("Cache-Control","no-store");
    try{return res.json(await report(req.query?.dias??30))}
    catch(e){
      const known=["periodo_invalido","google_relatorios_indisponiveis","fuso_conta_nao_confirmado","volume_cliques_excessivo","clickview_ou_custos_indisponiveis","clickview_sem_identificadores","cruzamento_interno_indisponivel","relatorio_em_andamento"];
      const error=known.includes(e?.message)?e.message:"relatorio_indisponivel";
      return res.status(error==="periodo_invalido"?400:error==="relatorio_em_andamento"?409:503).json({ok:false,error});
    }
  });
}
