import test from "node:test";
import assert from "node:assert/strict";
import { validMemedShareUrl, renewalEligible, renewalDeliveryText, createJulieMemedRenewal } from "./julie-memed-renewal.js";
const valid = "https://assistant.memed.com.br/p/U8eUOJ";
test("accept only Memed patient share links, not internal PDF or lookalike", () => {
  assert.equal(validMemedShareUrl(valid), true);
  for (const value of [
    "https://assistant.memed.com.br.evil.test/p/U8eUOJ",
    "https://api.memed.com.br/prescricoes/123/url-document/full",
    "https://assistant.memed.com.br/p/123?q=token",
    "http://assistant.memed.com.br/p/U8eUOJ",
    "https://assistant.memed.com.br/p/",
    "https://assistant.memed.com.br/p/U8eUOJ#frag"
  ]) assert.equal(validMemedShareUrl(value), false, value);
  assert.match(renewalDeliveryText(valid), /últimos 4 dígitos/);
});
test("requires paid renewal without refund", () => {
  const at = {tipo:"renovacao_digital",pagamento_status:"confirmado",status:"encerrado",reembolso_status:null,tel:"5598991234567",memed_share_url:valid};
  assert.equal(renewalEligible(at),true);
  for (const bad of [{tipo:"consulta"},{pagamento_status:"pendente"},{reembolso_status:"concluido"},{tel:""},{memed_share_url:"https://x.test"}]) {
    assert.equal(renewalEligible({...at,...bad}),false);
  }
});
function fakePool() {
 const logs=[], sent=[];
 const at={id:11,tipo:"renovacao_digital",pagamento_status:"confirmado",status:"encerrado",reembolso_status:null,tel:"5598991234567"};
 let stage="pending";
 return {logs,sent,async query(sql,p=[]) {
   logs.push({sql,p});
   if (sql.includes("SELECT id,tipo,pagamento_status")) return {rows:[at],rowCount:1};
   if (sql.includes("INSERT INTO julie_memed_renewal_delivery")) return {rows:[{atendimento_id:11}],rowCount:1};
   if (sql.includes("FROM julie_memed_renewal_delivery d")) return {rows:stage==="pending"?[{...at,atendimento_id:11,memed_share_url:valid}]:[]};
   if (sql.includes("SET status=$2,claimed_at")) {if(stage!=="pending")return {rowCount:0}; stage="claimed";return {rowCount:1};}
   return {rowCount:1,rows:[]};
 }, async send(to,body){sent.push({to,body});return "wamid-"+sent.length;}};
}
test("register and disabled dispatch never send outbound",async()=>{
 const p=fakePool(), worker=createJulieMemedRenewal(p,{send:p.send});
 assert.deepEqual(await worker.register({atendimentoId:11,shareUrl:valid}),{registered:true});
 assert.deepEqual(await worker.dispatch(),{disabled:true,processed:0});
 assert.equal(p.sent.length,0);
});
test("enabled pilot sends receipt then immediately review once",async()=>{
 const p=fakePool(), worker=createJulieMemedRenewal(p,{enabled:true,send:p.send});
 await worker.dispatch();
 assert.equal(p.sent.length,2);
 assert.match(p.sent[0].body,/assistant\.memed\.com\.br/);
 assert.match(p.sent[1].body,/consultaja24h\.com\.br\/avaliar/);
 await worker.dispatch();
 assert.equal(p.sent.length,2);
});
test("ambiguous provider response never sends review or retries",async()=>{
 const p=fakePool();let count=0;
 const worker=createJulieMemedRenewal(p,{enabled:true,send:async()=>{count++;throw Error("timeout");}});
 await worker.dispatch();await worker.dispatch();
 assert.equal(count,1);
 assert.equal(p.logs.some(x=>x.sql.includes("status='ambiguous'")),true);
});
