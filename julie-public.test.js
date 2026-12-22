import test from "node:test";
import assert from "node:assert/strict";
import {publicJulieReply,createJuliePublicReception,JULIE_PUBLIC_LINKS} from "./julie-public.js";

test("public first contact sends real app and consultation links without fake billing",()=>{
  const x=publicJulieReply("Olá");
  assert.equal(x.kind,"menu");assert.match(x.reply,/Oi!/);
  assert.ok(x.reply.includes(JULIE_PUBLIC_LINKS.app));
  assert.ok(x.reply.includes(JULIE_PUBLIC_LINKS.consultation));
  assert.doesNotMatch(x.reply,/simulado|modo teste/i);
});
test("simple natural language routes to actual services",()=>{
  const cases=[
    ["Quero renovar minha receita", "renewal", JULIE_PUBLIC_LINKS.renewal],
    ["Quero consultar agora, quanto custa?", "consultation",JULIE_PUBLIC_LINKS.app],
    ["Tenho iPhone, quero baixar o aplicativo", "app",JULIE_PUBLIC_LINKS.app],
    ["Quero consultar com psiquiatra", "specialists",JULIE_PUBLIC_LINKS.specialists],
    ["Quero avaliar o app", "review",JULIE_PUBLIC_LINKS.review],
    ["Paguei e ainda não recebi minha receita","support","equipe"],
    ["Olá, preciso de ajuda com meu atendimento","support","equipe"],
    ["Preciso falar com um atendente","human","equipe"],
  ];
  for(const [input,kind,fragment] of cases) {
    const x=publicJulieReply(input);
    assert.equal(x.kind,kind,input);
    assert.ok(x.reply.includes(fragment),input);
  }
});
test("safety escalation and physician handoff are safe and nonclinical",()=>{
  const urgent=publicJulieReply("Estou com dor no peito agora");
  assert.equal(urgent.kind,"urgent");
  assert.equal(urgent.pause,true);
  assert.match(urgent.reply,/192/);
  const clinical=publicJulieReply("Qual dosagem do medicamento?");
  assert.equal(clinical.kind,"medical");
  assert.doesNotMatch(clinical.reply,/mg|comprimidos/);
  const paused=publicJulieReply("olá",true);
  assert.equal(paused.kind,"human_paused");
  assert.equal(paused.reply,null);
  assert.equal(publicJulieReply("MENU",true).pause,false);
});
test("consent prompt requires explicit authorization and no forceful marketing",()=>{
  const x=publicJulieReply("quero receber novidades");
  assert.equal(x.kind,"consent_prompt");
  assert.match(x.reply,/AUTORIZO MENSAGENS/);
  assert.match(x.reply,/PARAR/);
  assert.doesNotMatch(publicJulieReply("oi").reply,/AUTORIZO/);
});
test("public-only classifier does not expose account data or run simulated payments",()=>{
  for(const input of ["paguei", "reembolso", "minha receita ainda não chegou", "Pix pendente"]) {
    const x=publicJulieReply(input);
    assert.equal(x.kind,"support");
    assert.equal(x.pause,true);
    assert.doesNotMatch(x.reply,/pagamento confirmado|CPF|senha|simula/i);
  }
});
test("per-number persistent human pause and bounded replies",async()=>{
  const rows=new Map();const calls=[];
  const pool={async query(sql,p=[]) {
    calls.push(sql);
    if(sql.startsWith("INSERT INTO julie_public_reception(phone_key)")) {
      if(!rows.has(p[0]))rows.set(p[0],{paused:false,window_started_at:new Date(),reply_count:0});
    } else if(sql.startsWith("SELECT paused,"))return {rows:[rows.get(p[0])]};
    else if(sql.startsWith("UPDATE julie_public_reception")) {
      const row=rows.get(p[0]);row.paused=p[1];row.reply_count=p[2]?1:row.reply_count+1;
      if(p[2])row.window_started_at=new Date();
    }
    return {rows:[],rowCount:1};
  }};
  const worker=createJuliePublicReception(pool);
  assert.equal((await worker.handle("559891344646","preciso de ajuda com meu atendimento")).kind,"support");
  assert.equal((await worker.handle("559891344646","e aí")).reply,null);
  assert.equal((await worker.handle("559891344646","MENU")).kind,"menu");
  for(let i=0;i<6;i++)await worker.handle("559891344646","app");
  assert.equal((await worker.handle("559891344646","app")).kind,"rate_limited");
  assert.equal(rows.get("559891344646").reply_count,8);
  assert.equal(calls.some(x=>x.includes("CREATE TABLE IF NOT EXISTS")),true);
});
