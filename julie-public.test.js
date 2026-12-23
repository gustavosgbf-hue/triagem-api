import test from "node:test";
import assert from "node:assert/strict";
import {publicJulieReply,createJuliePublicReception,JULIE_PUBLIC_LINKS,specialistIntent,specialistReply} from "./julie-public.js";

test("public menu uses genuine WhatsApp buttons and contains no test message or Render",()=>{
 const r=publicJulieReply("Oi");
 assert.equal(r.kind,"menu");
 assert.equal(r.interactive.type,"button");
 assert.deepEqual(r.interactive.action.buttons.map(x=>x.reply.title),["Iniciar consulta","Especialistas","Renovar receita"]);
 assert.doesNotMatch(JSON.stringify(r),/render|modo teste|simulado/i);
});
test("public services use approved-domain URL CTA and correct button routing",()=>{
 for(const [msg,kind,url] of [
  ["julie_app","app",JULIE_PUBLIC_LINKS.app],
  ["julie_site","site",JULIE_PUBLIC_LINKS.consultation],
  ["julie_renovacao","renewal",JULIE_PUBLIC_LINKS.renewal],
  ["Quero avaliar o app","review",JULIE_PUBLIC_LINKS.review]
 ]) {
  const x=publicJulieReply(msg);
  assert.equal(x.kind,kind,msg);
  assert.equal(x.interactive.type,"cta_url");
  assert.equal(x.interactive.action.parameters.url,url);
  assert.equal(new URL(url).hostname,"consultaja24h.com.br");
 }
 assert.equal(publicJulieReply("julie_consulta").interactive.action.buttons.length,3);
 const wa=publicJulieReply("julie_consulta",false,{whatsappEnabled:true});
 assert.equal(wa.interactive.action.buttons[2].reply.id,"julie_whatsapp");
 assert.doesNotMatch(publicJulieReply("oi",false,{greeted:true}).reply,/Sou a Julie/);
 assert.match(publicJulieReply("Quero falar com o doutor").reply,/já realizou ou gostaria/);
 assert.equal(publicJulieReply("julie_whatsapp").kind,"whatsapp_not_ready");
 const renewal=publicJulieReply("julie_renovacao");
 assert.match(renewal.reply,/R\$ 59,90/);
 assert.match(renewal.reply,/receita anterior/);
 assert.doesNotMatch(renewal.reply,/R\$ 49,90/);
 assert.doesNotMatch(publicJulieReply("julie_whatsapp").reply,/ger[ae]i pix|pix gerado/i);
});
test("safety and existing support outrank renewal sales",()=>{
 for(const msg of ["Paguei uma renovação e não chegou","Meu atendimento está atrasado","Pix pendente"]) {
   const r=publicJulieReply(msg);assert.equal(r.kind,"support");assert.equal(r.pause,true);
 }
 assert.equal(publicJulieReply("Quero renovar minha receita").kind,"renewal");
 const r=publicJulieReply("Estou pensando em suicídio");assert.equal(r.kind,"urgent");assert.equal(r.pause,true);
 assert.equal(publicJulieReply("Posologia do remédio?").kind,"medical");
 assert.equal(publicJulieReply("preciso falar com um atendente").kind,"human");
 assert.equal(publicJulieReply("olá",true).reply,null);
 assert.equal(publicJulieReply("MENU",true).kind,"menu");
});
test("opt-in is explicit and never promoted in greetings",()=>{
 assert.equal(publicJulieReply("quero receber novidades").kind,"consent_prompt");
 assert.match(publicJulieReply("quero receber novidades").reply,/AUTORIZO MENSAGENS/);
 assert.doesNotMatch(publicJulieReply("oi").reply,/AUTORIZO/);
});
test("specialties recognize abbreviations and avoid imaginary appointments",()=>{
 assert.equal(specialistIntent("Tem cardio hoje?"),"cardiologia");
 assert.equal(specialistIntent("O psiquiatra tem RQE?"),"psiquiatria");
 assert.equal(specialistIntent("Quais especialistas?"),"all");
 assert.equal(specialistIntent("julie_especialistas"),"all");
 const none=specialistReply([],"cardiologia");
 assert.match(none.reply,/Não encontrei/);
 assert.doesNotMatch(none.reply,/disponível agora/i);
 assert.equal(none.interactive.type,"button");
 assert.doesNotMatch(JSON.stringify(none),/https?:/);
 const fixture=[{nome_exibicao:"Dra. Teste",especialidade:"psiquiatria",crm:"1234",uf:"SP",rqe:"2345",valor_consulta:250,disponibilidade:[new Date(Date.now()+86400000).toISOString()]}];
 const x=specialistReply(fixture,"psiquiatria");
 assert.match(x.reply,/Dra. Teste/);
 assert.match(x.reply,/RQE 2345/);
 assert.doesNotMatch(specialistReply([{...fixture[0],rqe:null}],"psiquiatria").reply,/RQE não informado/i);
 assert.match(x.reply,/R\$\s+250,00/);
 assert.match(x.reply,/Próximos horários/);
 assert.doesNotMatch(x.reply,/está disponível agora/i);
 assert.ok(x.interactive.body.text.length<=1024);
});
test("public specialist search uses current DB snapshot, remembers context and respects pause",async()=>{
 const rows=new Map(),lookups=[],calls=[];
 const pool={async query(sql,p=[]) {
  calls.push(sql);
  if(sql.startsWith("INSERT INTO julie_public_reception(phone_key)")) {
   if(!rows.has(p[0])) rows.set(p[0],{paused:false,window_started_at:new Date(),reply_count:0,last_specialty:null});
  } else if(sql.startsWith("SELECT paused,")) return {rows:[rows.get(p[0])]};
  else if(sql.startsWith("UPDATE julie_public_reception")) {
    const row=rows.get(p[0]);row.paused=p[1];row.reply_count=p[2]?1:row.reply_count+1;
    if(p[2])row.window_started_at=new Date();
    if(p[4])row.last_specialty=null;
    else if(p[3])row.last_specialty=p[3];
  }
  return {rows:[],rowCount:1};
 }};
 const worker=createJuliePublicReception(pool,{lookupSpecialists:async specialty=>{lookups.push(specialty);return []}});
 assert.equal((await worker.handle("sender","julie_especialistas")).kind,"specialists");
 assert.equal(lookups[0],"all");
 assert.equal((await worker.handle("sender","Tem cardio?")).kind,"specialists");
 assert.equal(lookups[1],"cardiologia");
 assert.equal((await worker.handle("sender","Tem horário hoje?")).kind,"specialists");
 assert.equal(lookups[2],"cardiologia");
 assert.equal((await worker.handle("sender","E ele tem RQE?")).kind,"specialists");
 assert.equal(lookups[3],"cardiologia");
 assert.equal((await worker.handle("sender","preciso de ajuda com meu atendimento")).kind,"support");
 assert.equal((await worker.handle("sender","tem gastro?")).reply,null);
 assert.equal((await worker.handle("sender","MENU")).kind,"menu");
 assert.equal(rows.get("sender").last_specialty,null);
 for(let i=0;i<15;i++) await worker.handle("sender","app");
 assert.equal((await worker.handle("sender","app")).kind,"rate_limited");
 assert.equal(rows.get("sender").reply_count,20);
 assert.equal((await worker.handle("sender","Paguei e não chegou")).kind,"support");
 assert.equal(calls.some(s=>s.includes("ADD COLUMN IF NOT EXISTS last_specialty")),true);
});
test('smart renewal CTA is only available behind the rollout flag',()=>{
 const on=publicJulieReply('julie_renovacao',false,{smartRenewalEnabled:true});
 assert.equal(on.kind,'renewal');
 assert.equal(on.interactive.action.parameters.url,'https://consultaja24h.com.br/renovar/');
 assert.match(on.reply,/entr[e] na sua conta/i);
 const off=publicJulieReply('julie_renovacao');
 assert.equal(off.interactive.action.parameters.url,JULIE_PUBLIC_LINKS.renewal);
});
