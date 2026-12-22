import test from "node:test";
import assert from "node:assert/strict";
import {isJulieDispatchEligible,createJulieTemplateDispatcher,hasJulieBrandedTemplateLinks} from "./julie-postcare-dispatch.js";

const branded=[{type:"BODY",text:"Aviso"},{type:"BUTTONS",buttons:[
  {type:"URL",text:"Abrir",url:"https://consultaja24h.com.br/avaliar/"},
  {type:"QUICK_REPLY",text:"Não receber"}
]}];
test("public marketing templates require branded static URL buttons",()=>{
  assert.equal(hasJulieBrandedTemplateLinks(branded),true);
  for(const components of [
    [{type:"BUTTONS",buttons:[{type:"URL",url:"https://triagem-api.onrender.com/avaliar"}]}],
    [{type:"BUTTONS",buttons:[{type:"URL",url:"https://consultaja24h.com.br.evil.com/baixar"}]}],
    [{type:"BUTTONS",buttons:[{type:"QUICK_REPLY",text:"Sair"}]}],
    [{type:"BUTTONS",buttons:[{type:"URL",url:"https://consultaja24h.com.br/especialistas/"}]}],
    [],null
  ]) assert.equal(hasJulieBrandedTemplateLinks(components),false);
});
test("approved older templates with Render links never dispatch",async()=>{
  const events=[];
  const pool={async query(sql){events.push(sql);return sql.includes("SELECT q.id")?{rows:[ready],rowCount:1}:{rows:[],rowCount:0}}};
  const sender=createJulieTemplateDispatcher(pool,{enabled:true,token:"fake",phoneId:"phone",accountId:"account",fetchFn:async(url)=>{
    events.push(url);return {ok:true,async json(){return {data:[{
      name:"julie_avaliacao_app",language:"pt_BR",status:"APPROVED",
      components:[{type:"BUTTONS",buttons:[{type:"URL",url:"https://triagem-api.onrender.com/avaliar"}]}]
    }]}}};
  }});
  assert.equal((await sender.dispatch()).processed,0);
  assert.equal(events.some(x=>x.endsWith?.("/messages")),false);
  assert.equal(events.some(x=>x.includes("INSERT INTO julie_outbound_log")),false);
});

const ready={id:1,phone_key:"559891344646",event_kind:"review_app",status:"ready",allowed:true,
 evidence_ref:"wamid-positive",consult_status:"encerrado",payment_status:"confirmado",
 refund_status:null,consult_type:"consulta"};
test("outbound eligibility requires verified consent and paid completed care",()=>{
  assert.equal(isJulieDispatchEligible(ready),true);
  for(const invalid of [
    {status:"pending"},{allowed:false},{evidence_ref:null},
    {consult_status:"assumido"},{payment_status:"pendente"},{refund_status:"concluido"},
    {consult_type:"renovacao_fisica"},{event_kind:"unknown"}
  ]) assert.equal(isJulieDispatchEligible({...ready,...invalid}),false,JSON.stringify(invalid));
});
test("dispatcher is inert unless configured and approved",async()=>{
  let called=false;
  const pool={query:async()=>{called=true;return {rows:[],rowCount:0}}};
  const sender=createJulieTemplateDispatcher(pool,{enabled:false,token:"x",phoneId:"id",accountId:"waba"});
  assert.equal(sender.configured,false);
  assert.deepEqual(await sender.dispatch(),{disabled:true,processed:0});
  assert.equal(called,false);
});
test("pending templates cannot send even with a queued, consented invitation",async()=>{
  const calls=[];
  const pool={async query(sql){calls.push(sql);if(sql.includes("SELECT q.id"))return {rows:[ready],rowCount:1};return {rows:[],rowCount:0}}};
  const requested=[];
  const sender=createJulieTemplateDispatcher(pool,{
    enabled:true,token:"fake",phoneId:"sender",accountId:"account",
    fetchFn:async(url)=>{requested.push(url);return {ok:true,async json(){return {data:[{name:"julie_avaliacao_app",language:"pt_BR",status:"PENDING"}]}}}}
  });
  const result=await sender.dispatch();
  assert.equal(result.processed,0);
  assert.equal(requested.length,1);
  assert.equal(requested[0].includes("/message_templates"),true);
  assert.equal(requested.some(x=>x.endsWith("/messages")),false);
  assert.equal(calls.some(x=>x.includes("INSERT INTO julie_outbound_log")),false);
});
test("approved and opted-in messages are claimed once, sent only as a template",async()=>{
  const calls=[];const urls=[];let alreadyClaimed=false;
  const pool={async query(sql,p){calls.push({sql,p});
    if(sql.includes("SELECT q.id"))return {rows:[ready],rowCount:1};
    if(sql.includes("INSERT INTO julie_outbound_log")){
      if(alreadyClaimed)return {rows:[],rowCount:0};
      alreadyClaimed=true;return {rows:[{queue_id:1}],rowCount:1};
    }
    return {rows:[],rowCount:1};
  }};
  const sender=createJulieTemplateDispatcher(pool,{
    enabled:true,token:"fake",phoneId:"sender",accountId:"account",
    fetchFn:async(url,options)=>{
      urls.push({url,options});
      return url.includes("/message_templates")
        ? {ok:true,async json(){return {data:[{name:"julie_avaliacao_app",language:"pt_BR",status:"APPROVED",components:branded}]}}}
        : {ok:true,async json(){return {messages:[{id:"wamid.sent"}]}}};
    }
  });
  assert.equal((await sender.dispatch()).processed,1);
  assert.equal((await sender.dispatch()).processed,0);
  const sent=urls.find(x=>x.url.endsWith("/messages"));
  assert.ok(sent);
  const body=JSON.parse(sent.options.body);
  assert.equal(body.type,"template");
  assert.equal(body.template.name,"julie_avaliacao_app");
  assert.equal(body.to,"559891344646");
  assert.equal(body.text,undefined);
  assert.equal(calls.some(x=>x.sql.includes("UPDATE julie_outbound_log")),true);
});
