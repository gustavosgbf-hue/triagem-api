import test from "node:test";
import assert from "node:assert/strict";
import {createJulieIdentityOtp} from "./julie-identity-otp.js";
import {createHash} from "node:crypto";
const cp="52998224725",phone="5598991234567";
function fixture({email="paciente@example.com",tel=phone,rows=1,otpEnv={}}={}) {
 const state={otp:null,sent:[],out:[],email,tel};
 const result=(rows=[])=>({rows,rowCount:rows.length});
 const pool={async query(sql,p=[]) {
  const s=String(sql).trim();
  if(s.startsWith("CREATE TABLE"))return result();
  if(s.startsWith("SELECT id,cpf,tel,email FROM pacientes"))return result(rows?[{id:1,cpf:cp,tel:state.tel,email:state.email}]:[]);
  if(s.startsWith("INSERT INTO julie_wa_otp")) {
   const now=new Date();
   if(state.otp&&state.otp.window>new Date(now-600000)&&state.otp.sends>=4)return result();
   state.otp={phone_key:p[0],cpf:p[1],challenge_id:p[2],code_hash:p[3],expires_at:new Date(now.getTime()+300000),attempts:0,sends:(state.otp?.sends||0)+1,window:state.otp?.window||now};
   return result([state.otp]);
  }
  if(s.startsWith("SELECT challenge_id,code_hash"))return result(state.otp?[state.otp]:[]);
  if(s.startsWith("UPDATE julie_wa_otp SET attempts")){state.otp.attempts++;return result();}
  if(s.startsWith("UPDATE julie_wa_otp SET verified_at")) {
   if(!state.otp||state.otp.challenge_id!==p[1]||state.otp.attempts>=6||state.otp.expires_at<new Date())return result();
   state.otp.expires_at=new Date(0);return result([state.otp]);
  }
  if(s.startsWith("DELETE FROM julie_wa_otp")){if(state.otp?.challenge_id===p[1])state.otp=null;return result();}
  throw Error("Unexpected SQL "+s.slice(0,70));
 }};
 const verify=createJulieIdentityOtp(pool,{
  otpEnv,
  sendWhatsApp:async({codigo})=>state.sent.push(codigo),
  sendEmail:async(email,code)=>{state.out.push(email);state.sent.push(code);}
 });
 return {verify,state};
}
test("Julie OTP rejects unregistered CPF, wrong number and unavailable WhatsApp channel",async()=>{
 const f=fixture({rows:0});
 assert.equal((await f.verify({action:"send",phone,recipient:phone,cpf:cp,channel:"email"})).ok,false);
 const bad=fixture({tel:"5598990000000"});
 assert.equal((await bad.verify({action:"send",phone,recipient:phone,cpf:cp,channel:"email"})).ok,false);
 const good=fixture();
 assert.equal((await good.verify({action:"send",phone,recipient:phone,cpf:cp,channel:"whatsapp"})).ok,false);
 assert.equal(good.state.sent.length,0);
});
test("Julie OTP email fallback uses only registered address; six attempts and one-time code",async()=>{
 const {verify,state}=fixture();
 const args={phone,recipient:phone,cpf:cp};
 assert.equal((await verify({...args,action:"send",channel:"email"})).ok,true);
 assert.deepEqual(state.out,["paciente@example.com"]);
 assert.equal((await verify({...args,action:"check",code:"000000"})).ok,false);
 const code=state.sent[0];
 assert.equal((await verify({...args,action:"check",code})).ok,true);
 assert.equal((await verify({...args,action:"check",code})).ok,false);
});
test("Julie OTP sends by WhatsApp only when its own approved channel is enabled",async()=>{
 const otpEnv={WHATSAPP_TOKEN:"example",WHATSAPP_PHONE_NUMBER_ID:"julie-sender",WHATSAPP_OTP_ATIVO:"1",WHATSAPP_OTP_TEMPLATE:"cj24_codigo_verificacao"};
 const {verify,state}=fixture({otpEnv});
 assert.equal((await verify({action:"send",phone,recipient:phone,cpf:cp,channel:"whatsapp"})).ok,true);
 assert.equal(state.sent.length,1);
 assert.equal(state.sent[0].length,6);
 assert.ok([...state.sent[0]].every(ch=>ch>='0'&&ch<='9'));
 assert.equal(state.out.length,0);
});
test("Julie OTP limits sending to four requests in ten minutes",async()=>{
 const {verify,state}=fixture();
 const args={action:"send",phone,recipient:phone,cpf:cp,channel:"email"};
 for(let i=0;i<4;i++)assert.equal((await verify(args)).ok,true);
 assert.equal((await verify(args)).ok,false);
 assert.equal(state.sent.length,4);
});
test("Julie OTP refuses email fallback without a registered address",async()=>{
 const {verify,state}=fixture({email:null});
 assert.equal((await verify({action:"send",phone,recipient:phone,cpf:cp,channel:"email"})).ok,false);
 assert.equal(state.sent.length,0);
});
