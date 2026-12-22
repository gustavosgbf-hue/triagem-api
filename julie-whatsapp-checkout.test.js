import test from "node:test";
import assert from "node:assert/strict";
import {createJulieWhatsappCheckout,validCpf,triagemWhatsapp} from "./julie-whatsapp-checkout.js";

function fakePool() {
 const data={session:null,fila:null,orders:[],messages:[],messageIds:new Set(),outbound:new Set(),sent:[]};
 const result=(rows=[])=>({rows,rowCount:rows.length});
 const pool={
  async query(q,p=[]) {
   const s=String(q).trim();
   if(s==="BEGIN"||s==="COMMIT"||s==="ROLLBACK"||s.startsWith("CREATE TABLE")||s.startsWith("ALTER TABLE"))return result();
   if(s.startsWith("SELECT * FROM julie_wa_sessions"))return result(data.session?[data.session]:[]);
   if(s.startsWith("INSERT INTO julie_wa_sessions")) {
    data.session={phone_key:p[0],recipient:p[1],stage:"name",patient_name:null,patient_cpf:null,complaint:null,atendimento_id:null,order_id:null,verified_at:null};
    return result([data.session]);
   }
   if(s.startsWith("UPDATE julie_wa_sessions SET stage=$2")) {
    data.session.stage=p[1];
    for(const m of s.matchAll(/(?:, |SET )(patient_name|patient_cpf|complaint)=\$(\d+)/g))
     data.session[m[1]]=p[Number(m[2])-1];
    return result([data.session]);
   }
   if(s.startsWith("UPDATE julie_wa_sessions SET stage='complaint',verified_at=")) {
    if(data.session.stage!=="verify_code")return result();
    data.session.stage="complaint";data.session.verified_at=new Date();return result([data.session]);
   }
   if(s.includes("SET stage='charging'")) {
    if(data.session.stage!=="confirm"||!(data.session.verified_at instanceof Date)||Date.now()-data.session.verified_at.getTime()>15*60000)return result();
    data.session.stage="charging";
    return result([data.session]);
   }
   if(s.startsWith("INSERT INTO fila_atendimentos")) {
    data.fila={id:1234,nome:p[0],tel:p[1],cpf:p[2],triagem:p[3],queixa:p[4],pagamento_status:"pendente",status:"pagamento_pendente"};
    return result([{id:data.fila.id}]);
   }
   if(s.startsWith("UPDATE julie_wa_sessions SET atendimento_id=")) {
    data.session.atendimento_id=p[1];return result([data.session]);
   }
   if(s.startsWith("UPDATE fila_atendimentos SET status='cancelado'")) {data.fila.status="cancelado";return result([data.fila]);}
   if(s.startsWith("UPDATE fila_atendimentos SET pagbank_order_id=")) {
    data.fila.pagbank_order_id=p[1];data.fila.pagbank_qr_text=p[2];data.fila.pagbank_qr_expira_em=p[3];
    return result([data.fila]);
   }
   if(s.includes("SET stage='awaiting_payment'")) {
    if(data.session.stage!=="charging")return result();
    data.session.stage="awaiting_payment";data.session.order_id=p[1];return result([data.session]);
   }
   if(s.includes("SET stage='payment_review'")) {
    if(data.session.stage!=="charging")return result();
    data.session.stage="payment_review";return result([data.session]);
   }
   if(s.startsWith("SELECT pagbank_qr_text"))return result(data.fila?[data.fila]:[]);
   if(s.includes("SET stage='paid'")) {
    if(!["charging","awaiting_payment"].includes(data.session.stage))return result();
    data.session.stage="paid";return result([data.session]);
   }
   if(s.startsWith("SELECT phone_key,recipient,stage,atendimento_id"))return result(data.session?.atendimento_id===p[0]?[data.session]:[]);
   if(s.includes("SET stage='closed'")) {
    if(!["paid","active"].includes(data.session.stage))return result();
    data.session.stage="closed";return result([data.session]);
   }
   if(s.startsWith("SELECT f.status FROM fila_atendimentos"))return result(data.fila?.pagamento_status==="confirmado"?[{status:data.fila.status}]:[]);
   if(s.startsWith("INSERT INTO julie_wa_message_ids")) {
    if(data.messageIds.has(p[0]))return result();
    data.messageIds.add(p[0]);return result([{provider_id:p[0]}]);
   }
   if(s.startsWith("INSERT INTO mensagens")) {data.messages.push(p[1]);return result([{id:data.messages.length}]);}
   if(s.startsWith("UPDATE julie_wa_sessions SET stage=$2")||s.includes("SET stage='active'"))return result();
   if(s.startsWith("INSERT INTO julie_wa_outbound")) {
    if(data.fila.status!=="assumido"||data.outbound.has(p[0]))return result();
    data.outbound.add(p[0]);return result([{message_id:p[0]}]);
   }
   if(s.startsWith("UPDATE julie_wa_outbound"))return result();
   if(s.startsWith("SELECT f.pagbank_qr_text FROM"))return result(data.session?.stage==="awaiting_payment"?[data.fila]:[]);
   throw Error("Unmocked SQL: "+s.slice(0,80));
  },
  async connect(){return {query:pool.query.bind(pool),release(){}};}
 };
 return {pool,data};
}
test("CPF and triage do not invent negative findings",()=>{
 assert.equal(validCpf("529.982.247-25"),true);
 assert.equal(validCpf("000.000.000-00"),false);
 assert.equal(validCpf("12345678900"),false);
 assert.match(triagemWhatsapp("Cefaleia há 2 dias"),/Alergias: Não informadas/);
 assert.doesNotMatch(triagemWhatsapp("Cefaleia"),/Alergias: Nega/);
});
test("feature flag OFF cannot create invoices or use the database",async()=>{
 const disabled=createJulieWhatsappCheckout({query(){throw Error("DB should not be used");}},{enabled:false});
 assert.equal(await disabled.handle("5511999999999","5511999999999","julie_whatsapp","wa1"),null);
 assert.equal(await disabled.onPaid(1234),null);
 assert.equal(await disabled.validQr(1234),null);
});
test("WhatsApp wizard creates a single Pix and relays confirmed care exactly once",async()=>{
 const {pool,data}=fakePool();
 const checkout=createJulieWhatsappCheckout(pool,{
  enabled:true,qrLink:id=>"https://example.test/qr/"+id,
  canBill:async()=>({ok:true}),canStart:()=>true,verifyIdentity:async()=>({ok:true}),
  createOrder:async args=>{data.orders.push(args);return {orderId:"OR_TEST_1",code:"000201010211PIX-CODE",expiresAt:new Date(Date.now()+1800000)};},
  sendMessage:async(to,body)=>{data.sent.push({to,body});}
 });
 const phone="5598991234567";
 assert.equal((await checkout.handle(phone,phone,"julie_whatsapp","m1")).kind,"wa_name");
 assert.equal((await checkout.handle(phone,phone,"Gus","m2")).kind,"wa_name");
 assert.equal((await checkout.handle(phone,phone,"Maria da Silva","m3")).kind,"wa_cpf");
 assert.equal((await checkout.handle(phone,phone,"00000000000","m4")).kind,"wa_cpf");
 assert.equal((await checkout.handle(phone,phone,"52998224725","m5")).kind,"wa_verify");
 assert.equal((await checkout.handle(phone,phone,"julie_wa_otp_whatsapp","m5a")).kind,"wa_verify_code");
 assert.equal((await checkout.handle(phone,phone,"123456","m5b")).kind,"wa_complaint");
 assert.equal((await checkout.handle(phone,phone,"Estou com dor de cabeça","m6")).kind,"wa_confirm");
 const pix=await checkout.handle(phone,phone,"julie_wa_confirm","m7");
 assert.equal(pix.kind,"wa_pix");
 assert.match(pix.reply,/PIX-CODE/);
 assert.match(pix.qrUrl,/1234/);
 assert.equal(data.orders.length,1);
 assert.equal(data.fila.pagamento_status,"pendente");
 assert.equal((await checkout.handle(phone,phone,"julie_wa_confirm","m8")).kind,"wa_pix");
 assert.equal(data.orders.length,1,"No double billing");
 data.fila.pagamento_status="confirmado";data.fila.status="aguardando";
 assert.match((await checkout.onPaid(1234)).body,/Pagamento confirmado/);
 assert.equal(await checkout.onPaid(1234),null);
 assert.equal((await checkout.handle(phone,phone,"Tenho alergia a dipirona","m9")).kind,"wa_message");
 assert.equal(data.messages.length,1);
 assert.equal((await checkout.handle(phone,phone,"Tenho alergia a dipirona","m9")).kind,"wa_duplicate");
 assert.equal(data.messages.length,1);
 data.fila.status="assumido";
 assert.equal(await checkout.relayDoctorMessage(1234,{id:101,texto:"Olá, como posso ajudar?"}),true);
 assert.equal(await checkout.relayDoctorMessage(1234,{id:101,texto:"Olá, como posso ajudar?"}),false);
 assert.equal(data.sent.length,1);
 assert.equal((await checkout.onClosed(1234)).recipient,phone);
 assert.equal(await checkout.onClosed(1234),null);
});
test("uncertain PagBank outcome cannot be retried into duplicate orders",async()=>{
 const {pool,data}=fakePool();
 const checkout=createJulieWhatsappCheckout(pool,{enabled:true,canBill:async()=>({ok:true}),canStart:()=>true,verifyIdentity:async()=>({ok:true}),createOrder:async args=>{data.orders.push(args);throw Error("provider_timeout");}});
 const phone="5598991234567";
 await checkout.handle(phone,phone,"julie_whatsapp","m1");
 await checkout.handle(phone,phone,"Maria da Silva","m2");
 await checkout.handle(phone,phone,"52998224725","m3");
 await checkout.handle(phone,phone,"julie_wa_otp_email","m3a");
 await checkout.handle(phone,phone,"123456","m3b");
 await checkout.handle(phone,phone,"Quero uma consulta","m4");
 assert.equal((await checkout.handle(phone,phone,"julie_wa_confirm","m5")).kind,"wa_payment_review");
 assert.equal((await checkout.handle(phone,phone,"julie_whatsapp","m6")).kind,"wa_payment_review");
 assert.equal(data.orders.length,1);
});

test("no payment without clinic eligibility guard",async()=>{
 const {pool,data}=fakePool();
 const checkout=createJulieWhatsappCheckout(pool,{enabled:true,canStart:()=>true,verifyIdentity:async()=>({ok:true}),createOrder:async()=>{throw Error("must_not_call_provider");}});
 const phone="5598991234567";
 await checkout.handle(phone,phone,"julie_whatsapp","m1");
 await checkout.handle(phone,phone,"Maria da Silva","m2");
 await checkout.handle(phone,phone,"52998224725","m3");
 await checkout.handle(phone,phone,"julie_wa_otp_email","m3a");
 await checkout.handle(phone,phone,"123456","m3b");
 await checkout.handle(phone,phone,"Preciso de avaliação","m4");
 assert.equal((await checkout.handle(phone,phone,"julie_wa_confirm","m5")).kind,"wa_blocked");
 assert.equal(data.fila.status,"cancelado");
 assert.equal(data.session.stage,"closed");
 assert.equal(data.orders.length,0);
});

test("WhatsApp OTP failure falls back automatically to the registered-email channel before any charge",async()=>{
 const {pool,data}=fakePool();
 const calls=[];
 const checkout=createJulieWhatsappCheckout(pool,{
  enabled:true,canStart:()=>true,
  verifyIdentity:async ({action,channel})=>{
   calls.push(action+":"+channel);
   return {ok:action==="check"||channel==="email"};
  },
  createOrder:async()=>{throw Error("billing_must_not_start_before_verification");}
 });
 const phone="5598991234567";
 await checkout.handle(phone,phone,"julie_whatsapp","m1");
 await checkout.handle(phone,phone,"Maria da Silva","m2");
 await checkout.handle(phone,phone,"52998224725","m3");
 const result=await checkout.handle(phone,phone,"julie_wa_otp_whatsapp","m4");
 assert.equal(result.kind,"wa_verify_code");
 assert.match(result.reply,/e-mail cadastrado/);
 assert.deepEqual(calls,["send:whatsapp","send:email"]);
 assert.equal(data.fila,null);
 assert.equal((await checkout.handle(phone,phone,"123456","m5")).kind,"wa_complaint");
});
test("pilot whitelist prevents starting even when feature is globally enabled",async()=>{
 const checkout=createJulieWhatsappCheckout({query(){throw Error("no DB on unapproved sender");}},{enabled:true,canStart:()=>false,createOrder:async()=>{throw Error("no billing");}});
 assert.equal(await checkout.handle("559811111111","559811111111","julie_whatsapp","msg-pilot"),null);
});
