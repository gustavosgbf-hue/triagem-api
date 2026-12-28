import test from "node:test";
import assert from "node:assert/strict";
import {periodForKeywordMargin,clickReportQuery,costReportQuery,mapClicks,montarRelatorioMargemGoogle,createKeywordMarginReport,registrarRotaMargemGooglePalavras,AGGREGATE_SQL} from "../google-keyword-margin.js";
const day="2026-12-20";
const p=periodForKeywordMargin(30,new Date("2026-12-27T06:00:00Z"));
const row=(gclid="fake_click",kw="5",group="2")=>({segments:{date:day},campaign:{id:"1"},adGroup:{id:group},clickView:{gclid,keyword:"customers/10/adGroupCriteria/"+group+"~"+kw}});
const cost=(clicks=10)=>({campaign:{id:"1",name:"Campanha A"},adGroup:{id:"2",name:"Grupo A"},adGroupCriterion:{criterionId:"5",keyword:{text:"médico online",matchType:"PHRASE"}},metrics:{costMicros:100000000,clicks,conversions:3.25}});
const obs=(n=5,est=n)=>({nivel:"palavra",campaign_id:"1",group_id:"2",keyword_id:"5",pagamentos:n,estimaveis:est,confirmadas:0,margem_min:5000,margem_max:7000});

test("30 dias de clique e sete dias maduros, sem datas arbitrárias",()=>{
 assert.deepEqual(p,{de:"2026-11-21",ate:"2026-12-20",dias:30,janela_pagamento_dias:7});
 assert.throws(()=>periodForKeywordMargin(31),/periodo_invalido/);
 assert.throws(()=>clickReportQuery("'OR 1=1"),/data_invalida/);
 assert.match(clickReportQuery(day),/WHERE segments.date = '2026-12-20'/);
 assert.match(costReportQuery("palavra",p),/FROM keyword_view WHERE segments.date BETWEEN/);
});
test("deduplica clique igual e descarta associações conflitantes; sem palavras não vira palavra inventada",()=>{
 const m=mapClicks([row(),row(),row("conflict"),row("conflict","7"),{...row("no_keyword"),clickView:{gclid:"no_keyword"}}]);
 assert.equal(m.clicks.length,2);assert.equal(m.conflicts,1);assert.equal(m.sem_palavra,1);
});
test("conversões Google e compras atribuídas distintas, valor e resultado em centavos",()=>{
 const m=montarRelatorioMargemGoogle({costs:{palavra:[cost()]},observations:[obs()],period:p,mapInfo:mapClicks([row()]),zone:"America/Fortaleza"});
 const r=m.niveis.palavra[0];assert.equal(r.conversoes_google,3.25);assert.equal(r.pagamentos_atribuidos,5);
 assert.equal(r.gasto_centavos,10000);assert.equal(r.resultado_min_centavos,-5000);assert.equal(r.resultado_max_centavos,-3000);
 assert.equal(r.custo_por_pagamento_centavos,2000);assert.equal(JSON.stringify(m).includes("fake_click"),false);
});
test("amostra pequena e margem incompleta jamais têm resultado publicado",()=>{
 const mk=o=>montarRelatorioMargemGoogle({costs:{palavra:[cost()]},observations:[o],period:p,mapInfo:mapClicks([row()]),zone:"America/Fortaleza"}).niveis.palavra[0];
 const small=mk(obs(4));assert.equal(small.pagamentos_atribuidos,null);assert.equal(small.margem_min_centavos,null);assert.equal(small.resultado_min_centavos,null);
 const partial=mk(obs(7,5));assert.equal(partial.estimaveis,5);assert.equal(partial.resultado_min_centavos,null);assert.equal(partial.leitura,"margem_parcial");
 const none=mk(obs(0,0));assert.equal(none.pagamentos_atribuidos,0);assert.equal(none.resultado_min_centavos,null);assert.equal(none.leitura,"sem_pagamento_atribuido");
});
test("custo de todos os cliques somado sem confundir palavras duplicadas",()=>{
 const m=montarRelatorioMargemGoogle({costs:{palavra:[cost(),cost(20)]},observations:[obs()],period:p,mapInfo:mapClicks([row()]),zone:"America/Fortaleza"});
 assert.equal(m.niveis.palavra.length,1);assert.equal(m.niveis.palavra[0].gasto_centavos,20000);assert.equal(m.niveis.palavra[0].cliques,30);
});
test("fluxo Google -> banco somente leitura -> agregados. Datas apenas, nunca envia GCLID",async()=>{
 const requests=[],sqls=[];let released=false;
 const pool={connect:async()=>({query:async(q,args)=>{sqls.push({q,args});if(q===AGGREGATE_SQL)return {rows:[obs()]};return {rows:[]};},release:()=>{released=true}})};
 const queryGoogle=async q=>{requests.push(q);if(q.includes("customer.time_zone"))return [{customer:{timeZone:"America/Fortaleza"}}];if(q.includes("FROM click_view"))return q.includes(day)?[row("PRIVATE_SYNTHETIC_GCLID")]:[];if(q.includes("FROM keyword_view"))return [cost()];return [cost()]};
 const report=createKeywordMarginReport({pool,queryGoogle,now:()=>new Date("2026-12-27T06:00:00Z")});
 const result=await report(7);
 assert.equal(result.ok,true);assert.equal(requests.length,11);
 assert.equal(requests.some(q=>q.includes("PRIVATE_SYNTHETIC_GCLID")),false);
 assert.equal(sqls[0].q,"BEGIN READ ONLY");assert.equal(sqls.at(-1).q,"ROLLBACK");assert.ok(released);
 assert.match(sqls.find(x=>x.q===AGGREGATE_SQL).args[0],/PRIVATE_SYNTHETIC_GCLID/);
 assert.equal(JSON.stringify(result).includes("PRIVATE_SYNTHETIC_GCLID"),false);
 assert.equal((await report(7)),result);assert.equal(requests.length,11);
});
test("não chama banco nem sugere zero conversões se ClickView não retorna IDs",async()=>{
 const pool={connect:()=>{throw Error("unexpected database")}};
 const queryGoogle=async q=>q.includes("customer.time_zone")?[{customer:{timeZone:"America/Fortaleza"}}]:q.includes("FROM click_view")?[]:[cost()];
 await assert.rejects(createKeywordMarginReport({pool,queryGoogle})(7),/clickview_sem_identificadores/);
});
test("rota protegida por middleware admin, erro sanitizado e cache no-store",async()=>{
 let captured;const app={get:(...args)=>{captured=args}};const admin=()=>{};
 registrarRotaMargemGooglePalavras(app,{pool:{},checkAdmin:admin,consultarGoogleAds:async()=>{throw Error("SECRET click identifier")}});
 assert.equal(captured[0],"/api/admin/financeiro/google-palavras");assert.equal(captured[1],admin);
 let status,data,header;const res={set:(...a)=>header=a,status:n=>(status=n,res),json:v=>(data=v,res)};
 await captured[2]({query:{dias:7}},res);
 assert.deepEqual(header,["Cache-Control","no-store"]);assert.equal(status,503);assert.deepEqual(data,{ok:false,error:"google_relatorios_indisponiveis"});
});
