import {test} from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {criarGateReviewEspecialistas} from '../review-especialistas.js';
const secret='test-only-not-production';
const account={id:42,nome:'Apple Review Patient',tel:'98900000000'};
async function run({enabled='1', row=account, tipo='paciente', token=true, dbError=false}={}){
 let status=200, passed=false, queried=0;
 const gate=criarGateReviewEspecialistas({env:{ESPECIALISTAS_REVIEW_ENABLED:enabled,JWT_SECRET:secret,APP_REVIEW_PATIENT_ID:'42'},poolFn:()=>({query:async(sql,params)=>{queried++; assert.match(sql,/^SELECT/);assert.deepEqual(params,[42]);if(dbError)throw Error();return {rows:row?[row]:[]};}})});
 const req={headers:{authorization:token?'Bearer '+jwt.sign({id:42,tipo},secret):''}};
 const res={set(){},status(v){status=v;return this},json(){return this}};
 await gate(req,res,()=>{passed=true});
 return {status,passed,queried};
}
test('feature disabled by default; no DB lookup',async()=>assert.deepEqual(await run({enabled:''}),{status:404,passed:false,queried:0}));
test('requires patient JWT',async()=>{assert.equal((await run({token:false})).status,401);assert.equal((await run({tipo:'medico'})).status,401)});
test('other patients denied; display name changes do not affect authorization',async()=>{assert.equal((await run({row:{...account,tel:'98911111111'}})).status,403);assert.equal((await run({row:{...account,nome:'Review Patient'}})).passed,true);assert.equal((await run({row:null})).status,403)});
test('Review only, DB failure fails closed',async()=>{assert.equal((await run()).passed,true);assert.equal((await run({dbError:true})).status,503)});

test('dedicated video routes reject non-Review even with correct test key',async()=>{
 const {default:express}=await import('express');
 const {criarRotasVideoTeste}=await import('../video-teste.js');
 const oldFlag=process.env.ESPECIALISTAS_REVIEW_ENABLED,oldSecret=process.env.JWT_SECRET,oldId=process.env.APP_REVIEW_PATIENT_ID;
 process.env.ESPECIALISTAS_REVIEW_ENABLED='1';process.env.JWT_SECRET=secret;process.env.APP_REVIEW_PATIENT_ID='42';
 const row={id:3,nome:'Fictício',chave:'fake-key',admin_medico_id:9};
 const poolFn=()=>({query:async(sql,params=[])=>{if(/modo_teste_video_convites/.test(sql))return {rows:[]};const [id]=params;return ({rows:sql.includes('FROM pacientes')?([42,7].includes(id)?[{...account,id}]:[]):id===3?[row]:[]})}});
 const app=express();
 criarRotasVideoTeste({poolFn,daily:{configurado:false},modoTeste:{adminDaRequisicao:async()=>null}}).instalar(app);
 const srv=app.listen(0);await new Promise(r=>srv.once('listening',r));
 const base='http://127.0.0.1:'+srv.address().port+'/api/paciente/especialistas/review';
 const header=(id,key='fake-key')=>({Authorization:'Bearer '+jwt.sign({id,tipo:'paciente'},secret),'X-Teste-Chave':key});
 try{
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{headers:header(42)})).status,200);
  assert.equal((await fetch(base+'/video/-3/estado',{headers:header(7)})).status,403);
  assert.equal((await fetch(base+'/video/-3/estado',{headers:header(42,'wrong')})).status,401);
  assert.equal((await fetch(base+'/video/3/estado',{headers:header(42)})).status,404);
  assert.equal((await fetch(base+'/video/-3/estado',{headers:header(42)})).status,200);
  assert.equal((await fetch(base+'/video/-3/entrar',{method:'POST',headers:header(7)})).status,403);
  assert.equal((await fetch(base+'/video/-3/responder',{method:'POST',headers:header(7)})).status,403);
 } finally{
   srv.close();if(oldId===undefined)delete process.env.APP_REVIEW_PATIENT_ID;else process.env.APP_REVIEW_PATIENT_ID=oldId;if(oldFlag===undefined)delete process.env.ESPECIALISTAS_REVIEW_ENABLED;else process.env.ESPECIALISTAS_REVIEW_ENABLED=oldFlag;
   if(oldSecret===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=oldSecret;
 }
});
