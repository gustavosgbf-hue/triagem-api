import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {installSmartRenewal,renewalHistorySql} from './julie-smart-renewal.js';
const secret='test-only-secret';
async function run({enabled=true,token}={}) {
 let handler,queries=0,status=200,body;
 installSmartRenewal({get(path,fn){if(path.endsWith('/history'))handler=fn;},post(){}},{async query(sql,args){queries++;assert.deepEqual(args,[42]);return {rows:[{id:1,completed_at:'2026-12-01',cpf:'private'}]};}},{enabled,secret});
 const res={set(){},status(n){status=n;return this;},sendStatus(n){status=n;return this;},json(v){body=v;return this;}};
 await handler({headers:{authorization:token?'Bearer '+token:''}},res);
 return {queries,status,body};
}
test('disabled and unauthenticated never query',async()=>{
 assert.equal((await run({enabled:false})).status,404);
 assert.equal((await run()).queries,0);
 assert.equal((await run()).status,401);
});
test('wrong role cannot read',async()=>{
 assert.equal((await run({token:jwt.sign({id:42,tipo:'medico'},secret,{expiresIn:60})})).queries,0);
});
test('authenticated response only contains minimal metadata',async()=>{
 const r=await run({token:jwt.sign({id:42,tipo:'paciente'},secret,{expiresIn:60})});
 assert.equal(r.status,200);assert.equal(r.queries,1);
 assert.deepEqual(r.body,{ok:true,pedidos:[{id:1,completed_at:'2026-12-01'}],valorCentavos:5990});
 assert.match(renewalHistorySql,/f.conta_paciente_id=p.id/);
 assert.match(renewalHistorySql,/f.conta_paciente_id IS NULL/);
 assert.match(renewalHistorySql,/RIGHT\(regexp_replace\(f.tel/);
});

function fixture({source=true,active=[],document='https://documents.example/renovacao/9/old.pdf'}={}){
 const routes=new Map(),calls=[],writes=[];
 let released=false;
 const patient={id:42,tipo:'paciente'};
 const db={release(){released=true;},async query(sql,args=[]){
  calls.push({sql,args});
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK'||sql.includes('pg_advisory_xact_lock'))return {rows:[]};
  if(sql.includes('FROM fila_atendimentos f JOIN pacientes p'))return {rows:source?[{
   id:9,medicacoes:'Medicação original',anexos_urls:document?{receita_anterior:document}:{},
   nome:'Pessoa exemplo',tel:'98999999999',cpf:'12345678909',email:'example@example.com',
   patient_id:42,patient_name:'Pessoa exemplo',patient_phone:'98999999999',
   patient_email:'example@example.com',patient_cpf:'12345678909',data_nascimento:'01/01/1990'
  }]:[]};
  if(sql.includes('SELECT id,questionario'))return {rows:active};
  if(sql.includes('INSERT INTO fila_atendimentos')){writes.push(args);return {rows:[{id:501}]};}
  throw Error('Unexpected query: '+sql.slice(0,70));
 }};
 const pool={connect:async()=>db,query:async(sql,args)=>{calls.push({sql,args});if(sql.includes('history'))throw Error('bad');return {rows:[]};}};
 installSmartRenewal({get:(path,fn)=>routes.set('GET '+path,fn),post:(path,fn)=>routes.set('POST '+path,fn)},pool,{enabled:true,secret,priceCentavos:5990,documentBase:"https://documents.example"});
 function req(body={},params={}){return {headers:{authorization:'Bearer '+jwt.sign(patient,secret,{expiresIn:60})},body,params};}
 async function call(path,request){
  let status=200,body;
  const res={set(){return this;},status(n){status=n;return this;},sendStatus(n){status=n;return this;},json(data){body=data;return this;}};
  await routes.get(path)(request,res);
  return {status,body};
 }
 return {req,call,calls,writes,get released(){return released;}};
}
const validDraft={sourceId:9,changed:false,healthChanged:false,medicamentos:'Medicação atual, dose confirmada',observacoes:'',reuseDocument:true,agreeEvaluation:true};
test('smart renewal: source ownership and no previous disclosure to other users',async()=>{
 const f=fixture({source:false});
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(r.status,404);assert.equal(f.writes.length,0);assert.equal(f.released,true);
});
test('smart renewal: authenticated draft, patient identity from DB only, optional prior Rx',async()=>{
 const f=fixture();
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(r.status,200);assert.equal(r.body.atendimentoId,501);
 assert.equal(r.body.requiresUpload,false);assert.equal(f.writes.length,1);
 const args=f.writes[0];
 assert.equal(args[2],'12345678909');assert.equal(args[9],42);
 assert.deepEqual(JSON.parse(args[10]),{receita_anterior:'https://documents.example/renovacao/9/old.pdf'});
 assert.equal(JSON.parse(args[7]).origem_pedido,'smart_renewal');
 assert.ok(f.calls.some(x=>x.sql.includes('pg_advisory_xact_lock')));assert.equal(f.released,true);
});
test('smart renewal: changes always require a new attachment',async()=>{
 const f=fixture();
 const payload={...validDraft,changed:true,observacoes:'Alterações relatadas'};
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(payload));
 assert.equal(r.status,200);assert.equal(r.body.requiresUpload,true);
 assert.deepEqual(JSON.parse(f.writes[0][10]),{});
});
test('smart renewal: repeat click returns previous draft instead of creating another',async()=>{
 const f=fixture({active:[{id:333,questionario:{origem_pedido:'smart_renewal',pedido_origem_id:9},document_attached:true}]});
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(r.body.atendimentoId,333);assert.equal(r.body.reused,true);
 assert.equal(r.body.requiresUpload,false);assert.equal(f.writes.length,0);
});
test('smart renewal: another active renewal blocks a second payment',async()=>{
 const f=fixture({active:[{id:777,questionario:{origem_pedido:'regular'}}]});
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(r.status,409);assert.equal(f.writes.length,0);
});
test('smart renewal: invalid health details, no changes and no document allowed',async()=>{
 const f=fixture({document:''});
 const bad=await f.call('POST /api/paciente/smart-renewal/draft',f.req({...validDraft,healthChanged:true,observacoes:''}));
 assert.equal(bad.status,400);assert.equal(f.calls.length,0);
 const good=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(good.body.requiresUpload,true);
});
test('smart renewal: expired or doctor tokens cannot create a draft',async()=>{
 const f=fixture();
 const expired=f.req(validDraft);expired.headers.authorization='Bearer '+jwt.sign({id:42,tipo:'paciente'},secret,{expiresIn:-5});
 const wrong=f.req(validDraft);wrong.headers.authorization='Bearer '+jwt.sign({id:42,tipo:'medico'},secret,{expiresIn:60});
 assert.equal((await f.call('POST /api/paciente/smart-renewal/draft',expired)).status,401);
 assert.equal((await f.call('POST /api/paciente/smart-renewal/draft',wrong)).status,401);
 assert.equal(f.calls.length,0);
});

test('smart renewal: document from external host is not reused',async()=>{
 const f=fixture({document:'https://untrusted.example/renovacao/9/old.pdf'});
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req(validDraft));
 assert.equal(r.status,200);assert.equal(r.body.requiresUpload,true);
 assert.deepEqual(JSON.parse(f.writes[0][10]),{});
});
test('smart renewal: no draft without explicit medical evaluation acknowledgement',async()=>{
 const f=fixture();
 const r=await f.call('POST /api/paciente/smart-renewal/draft',f.req({...validDraft,agreeEvaluation:false}));
 assert.equal(r.status,400);assert.equal(f.calls.length,0);
});
