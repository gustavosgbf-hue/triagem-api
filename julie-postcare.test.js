import test from "node:test";
import assert from "node:assert/strict";
import { createJuliePostcare, normalizeJuliePhone, isJulieOptOut, isJulieOptIn, julieMessageText } from "./julie-postcare.js";

function fakePool(consented = false) {
  const calls=[];
  const conn = { async query(sql,p){ calls.push({sql,p}); return {rowCount:1,rows:[]}; }, release(){} };
  return {
    calls,
    async query(sql,p){ calls.push({sql,p});
      if (sql.includes("SELECT 1 FROM julie_marketing_consent")) return {rowCount:consented?1:0, rows:consented?[{one:1}]:[]};
      if (sql.includes("WHERE cpf=$1")) return {rowCount:0,rows:[]};
      if (sql.includes("RETURNING q.id")) return {rowCount:0,rows:[]};
      return {rowCount:1,rows:[]};
    },
    async connect(){return conn;}
  };
}
const completed = {id:101, tel:"(98) 99134-4646", status:"encerrado", pagamento_status:"confirmado",
  origem_plataforma:"ios", tipo:"consulta",reembolso_status:null};

test("Brazilian WhatsApp mobile numbers group with and without ninth digit",()=>{
  assert.equal(normalizeJuliePhone("5598991344646"),"559891344646");
  assert.equal(normalizeJuliePhone("(98) 99134-4646"),"559891344646");
  assert.equal(normalizeJuliePhone("559891344646"),"559891344646");
  assert.equal(normalizeJuliePhone("malformed"),null);
});
test("optout recognizes button and text without false positives",()=>{
  for (const text of ["SAIR","Parar","STOP","Não receber mensagens","julie_optout"]) assert.equal(isJulieOptOut(text),true,text);
  for (const text of ["consulta","quero sair de casa","não quero agendar agora"]) assert.equal(isJulieOptOut(text),false,text);
  assert.equal(julieMessageText({type:"button",button:{text:"Não receber mensagens"}}),"Não receber mensagens");
  assert.equal(julieMessageText({type:"interactive", interactive:{type:"button_reply",button_reply:{id:"julie_optout"}}}),"julie_optout");
});
test("explicit WhatsApp optin requires precise affirmative message and saves evidence",async()=>{
  assert.equal(isJulieOptIn("AUTORIZO MENSAGENS DA CONSULTAJÁ24H SOBRE APLICATIVO E SERVIÇOS"),true);
  assert.equal(isJulieOptIn("julie_optin"),true);
  assert.equal(isJulieOptIn("sim"),false);
  const pool=fakePool(false);const worker=createJuliePostcare(pool);
  assert.equal(await worker.optIn("5598991344646","wamid-confirmed","1790000000"),true);
  const insert=pool.calls.find(c=>c.sql.includes("whatsapp_explicit_optin"));
  assert.deepEqual(insert.p,["559891344646","wamid-confirmed",new Date(1790000000*1000).toISOString()]);
});
test("no verified optin means no queued communications",async()=>{
  const pool=fakePool(false); const worker=createJuliePostcare(pool);
  const result=await worker.schedule(completed);
  assert.equal(result.queued,false);
  assert.equal(pool.calls.some(c=>c.sql.includes("INSERT INTO julie_followup_queue")),false);
});
test("with verified optin queues review in ten minutes and services in three days, no API send",async()=>{
  const pool=fakePool(true);const worker=createJuliePostcare(pool);
  const result=await worker.schedule(completed);
  assert.equal(result.queued,true);
  const insert=pool.calls.find(c=>c.sql.includes("INSERT INTO julie_followup_queue"));
  assert.match(insert.sql,/interval '10 minutes'/);
  assert.match(insert.sql,/interval '3 days'/);
  assert.match(insert.sql,/ON CONFLICT\(atendimento_id,event_kind\) DO NOTHING/);
  assert.deepEqual(insert.p,["101","559891344646","review_app"]);
});
test("web patients get install, not review",async()=>{
  const pool=fakePool(true);const worker=createJuliePostcare(pool);
  await worker.schedule({...completed,origem_plataforma:"web"});
  assert.equal(pool.calls.find(c=>c.sql.includes("INSERT INTO julie_followup_queue")).p[2],"install_app");
});
test("cancelled, refunded, unpaid, unrecognized platform and undelivered renewal never queue",async()=>{
  for (const modified of [
    {status:"cancelado"},{pagamento_status:"pendente"},{reembolso_status:"concluido"},
    {reembolso_status:"manual_pendente"},{tipo:"renovacao_digital"},
    {origem_plataforma:"unknown"}
  ]) {
    const pool=fakePool(true);
    const res=await createJuliePostcare(pool).schedule({...completed,...modified});
    assert.equal(res.queued,false,JSON.stringify(modified));
  }
});
test("optout persists and suppresses pending and ready jobs in one transaction",async()=>{
  const pool=fakePool(true);const worker=createJuliePostcare(pool);
  assert.equal(await worker.optOut("5598991344646","wamid-test","1790000001"),true);
  assert.equal(pool.calls.some(c=>c.sql==="BEGIN"),true);
  assert.equal(pool.calls.some(c=>c.sql.includes("UPDATE julie_followup_queue SET status='suppressed'")),true);
  assert.equal(pool.calls.some(c=>c.sql==="COMMIT"),true);
});
test("scanner updates only DB status and has no outbound calls",async()=>{
  const pool=fakePool(true);const worker=createJuliePostcare(pool);
  const result=await worker.scan();
  assert.equal(result.processed,0);
  const q=pool.calls.find(c=>c.sql.includes("WITH due AS"));
  assert.match(q.sql,/status='pending'/);
  assert.match(q.sql,/status=CASE WHEN due.block_reason IS NULL THEN 'ready' ELSE 'suppressed' END/);
});
