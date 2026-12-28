import test from "node:test";
import assert from "node:assert/strict";
import {publicJulieReply,createJuliePublicReception,JULIE_PUBLIC_LINKS,specialistIntent,specialistReply,julieManualEchoes,JULIE_RECEPTION_IDLE_MS} from "./julie-public.js";

test("public menu uses genuine WhatsApp buttons and contains no test message or Render",()=>{
 const r=publicJulieReply("Oi");
 assert.equal(r.kind,"menu");
 assert.equal(r.interactive.type,"button");
 assert.deepEqual(r.interactive.action.buttons.map(x=>x.reply.title),["Iniciar consulta","Ver especialistas","Renovar receita"]);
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
 assert.equal(publicJulieReply("oi",false,{greeted:true}).reply,null);
 assert.match(publicJulieReply("Quero falar com o doutor").reply,/já realizou ou gostaria/);
 assert.equal(publicJulieReply("julie_whatsapp").kind,"whatsapp_not_ready");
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
   if(!rows.has(p[0])) rows.set(p[0],{paused:false,window_started_at:new Date(),reply_count:0,last_specialty:null,greeted:false,updated_at:new Date()});
  } else if(sql.startsWith("SELECT paused,")) return {rows:[rows.get(p[0])]};
  else if(sql.startsWith("UPDATE julie_public_reception SET updated_at")) { rows.get(p[0]).updated_at=new Date(); }
  else if(sql.startsWith("UPDATE julie_public_reception")) {
    const row=rows.get(p[0]);row.paused=p[1];row.updated_at=new Date();row.greeted=true;row.reply_count=p[2]?1:row.reply_count+1;
    if(p[2])row.window_started_at=new Date();
    if(p[3])row.last_specialty=p[3];
    else if(p[4])row.last_specialty=null;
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


test("unknown messages never repeat the menu after initial greeting",()=>{
 for(const message of ["É seguro?","Obrigada","Meu filho tem 15 anos e 130 kg. Pode tratar com caneta?","oi"]) {
   assert.equal(publicJulieReply(message,false,{greeted:true}).reply,null,message);
 }
 assert.equal(publicJulieReply("Mensagem nova").kind,"menu");
 assert.equal(publicJulieReply("MENU",true,{greeted:true}).kind,"menu");
 assert.equal(publicJulieReply("qual valor?",true,{greeted:true}).reply,null);
});
test("manual echo accepts only fresh direct staff messages from correct business",()=>{
 const now=Date.now(), norm=v=>String(v??"").replace(/\D/g,"");
 const base={field:"smb_message_echoes",value:{metadata:{phone_number_id:"42",display_phone_number:"5511999999999"},message_echoes:[{id:"wamid.synthetic",from:"5511999999999",to:"5511888888888",timestamp:String(Math.floor(now/1000)),type:"text"}]}};
 assert.equal(julieManualEchoes(base,"42",norm,now)[0].recipient,"5511888888888");
 assert.deepEqual(julieManualEchoes(base,"other",norm,now),[]);
 assert.deepEqual(julieManualEchoes({...base,field:"messages"},"42",norm,now),[]);
 assert.deepEqual(julieManualEchoes(base,"42",norm,now+600000),[]);
 const invalid=structuredClone(base);invalid.value.message_echoes[0].group_id="group";
 assert.deepEqual(julieManualEchoes(invalid,"42",norm,now),[]);
});
test("staff takeover is persisted per recipient and old echoes cannot overwrite newer menu control",async()=>{
 const calls=[];
 const worker=createJuliePublicReception({query:async(sql,p)=>{calls.push({sql,p});return {rows:[],rowCount:1};}});
 await worker.pauseForHuman("synthetic",123456);
 const q=calls.at(-1);
 assert.match(q.sql,/ON CONFLICT\(phone_key\) DO UPDATE SET paused=true,greeted=true/);
 assert.match(q.sql,/last_control_at < EXCLUDED.last_control_at/);
 assert.deepEqual(q.p,["synthetic",123456]);
});


test("receives again after 24h of inactivity, not at midnight or during silent interaction",async()=>{
 const row={paused:false,window_started_at:new Date(Date.now()-JULIE_RECEPTION_IDLE_MS-1000),reply_count:0,last_specialty:"cardiologia",greeted:true,updated_at:new Date(Date.now()-JULIE_RECEPTION_IDLE_MS+60000)};
 const calls=[];
 const pool={async query(sql,p=[]) {
   calls.push(sql);
   if(sql.startsWith("SELECT paused,")) return {rows:[row]};
   if(sql.startsWith("UPDATE julie_public_reception SET updated_at")) row.updated_at=new Date();
   else if(sql.startsWith("UPDATE julie_public_reception")) {
     row.updated_at=new Date();row.greeted=true;row.paused=p[1];
     if(p[3])row.last_specialty=p[3];else if(p[4])row.last_specialty=null;
   }
   return {rows:[],rowCount:1};
 }};
 const worker=createJuliePublicReception(pool);
 assert.equal((await worker.handle("synthetic","Olá")).reply,null);
 assert.ok(Date.now()-row.updated_at.getTime()<5000);
 assert.equal((await worker.handle("synthetic","Obrigada")).reply,null);
 row.updated_at=new Date(Date.now()-JULIE_RECEPTION_IDLE_MS-1000);
 const fresh=await worker.handle("synthetic","Olá");
 assert.equal(fresh.kind,"menu");
 assert.match(fresh.reply,/Sou a Julie/);
 assert.equal(row.last_specialty,null);
 assert.equal((await worker.handle("synthetic","Olá")).reply,null);
 row.paused=true;row.updated_at=new Date(Date.now()-2*JULIE_RECEPTION_IDLE_MS);
 assert.equal((await worker.handle("synthetic","Olá")).kind,"human_paused");
 assert.equal((await worker.handle("synthetic","MENU")).kind,"menu");
});

test("menu live lookup picks newly published area with no manual intent rule",async()=>{
 const row={paused:false,window_started_at:new Date(),reply_count:0,last_specialty:null,greeted:false,updated_at:new Date()};
 const pool={async query(sql,p=[]){
  if(sql.startsWith("SELECT paused,"))return {rows:[row]};
  if(sql.startsWith("UPDATE julie_public_reception SET updated_at"))row.updated_at=new Date();
  else if(sql.startsWith("UPDATE julie_public_reception")){row.paused=p[1];row.greeted=true;row.reply_count++;row.updated_at=new Date();if(p[3])row.last_specialty=p[3];else if(p[4])row.last_specialty=null;}
  return {rows:[],rowCount:1};
 }};
 let live=[{key:'psiquiatria',area:'Psiquiatria',name:'Dr. Fictício',agendavel:false,horarios:[]}];
 const worker=createJuliePublicReception(pool,{lookupSpecialists:async k=>k==='all'?live:live.filter(p=>p.key===k)});
 assert.doesNotMatch((await worker.handle("synthetic","julie_especialistas")).reply,/Hematologia/);
 live=[...live,{key:'hematologia',area:'Hematologia',name:'Dra. Fictícia Hema',specialty:'Hematologista',agendavel:false,horarios:[]}];
 assert.match((await worker.handle("synthetic","julie_especialistas")).reply,/Dra. Fictícia Hema/);
 assert.match((await worker.handle("synthetic","Hematologia")).reply,/Dra. Fictícia Hema/);
 assert.equal(row.last_specialty,'hematologia');
 await worker.handle("synthetic","preciso falar com um atendente");
 assert.equal((await worker.handle("synthetic","julie_especialistas")).reply,null);
});

test("reception answers home visits, renewal price and payment methods",()=>{
 assert.equal(publicJulieReply("Tem consulta domiciliar?").kind,"modalities");
 assert.match(publicJulieReply("qual valor da renovação?",false,{renewalPrice:69.90}).reply,/69,90/);
 assert.equal(publicJulieReply("aceita cartão?").kind,"payment_options");
 assert.equal(publicJulieReply("Tem consulta domiciliar?",true).reply,null);
});
