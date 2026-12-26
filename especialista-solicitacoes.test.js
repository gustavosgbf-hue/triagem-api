import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { registerSolicitacoesEspecialistas, validateRequest } from './especialista-solicitacoes.js';
const id='1d9abc23-1234-4abc-89ab-123456789abc';
const body={request_id:id,especialidade:'psiquiatria',modalidade:'chat',nome:'Pessoa Teste',contato:'teste@example.invalid',preferencia:'manha',consentimento:true};
test('strict validation; no free clinical data',()=>{
  assert.ok(validateRequest(body));
  assert.equal(validateRequest({...body,especialidade:'ginecologia'}).especialidade,'ginecologia');
  assert.equal(validateRequest({...body,especialidade:'ortopedia'}).especialidade,'ortopedia');
  assert.equal(validateRequest({...body,especialidade:'cardiologia'}),null);
  assert.equal(validateRequest({...body,contato:'(98) 99999-1234'}).contato, '+5598999991234');
  for (const invalid of [{nome:'<script>'},{nome:'\n'},{contato:'invalid'},{consentimento:false},{preferencia:'segunda'},{modalidade:'presencial'},{request_id:'bad'},{sintoma:'bad'}]) assert.equal(validateRequest({...body,...invalid}),null);
});
async function fixture({failure=false,dbFailure=false}={}) {
  const rows=new Map(), sent=[];
  const pool={async query(sql,args) {
    if(dbFailure) throw Error('db unavailable');
    if(sql.startsWith('CREATE')||sql.includes('CREATE TABLE')) return {rows:[]};
    if(sql.includes('INSERT INTO')) {
      if(rows.has(args[0])) return {rows:[]};
      const [id,especialidade,modalidade,nome,contato,preferencia,especialista_id]=args;
      const row={id,especialidade,modalidade,nome,contato,preferencia,especialista_id,status:'pendente',notificacao_status:'pendente'};
      rows.set(id,row); return {rows:[{id}]};
    }
    if(sql.includes('SELECT id FROM')) {
      const [id,...values]=args; const r=rows.get(id);
      return {rows:r && values.every((v,i)=>v===r[['especialidade','modalidade','nome','contato','preferencia','especialista_id'][i]])?[{id}]:[]};
    }
    if(sql.includes('SET notificacao_status')) { rows.get(args[0]).notificacao_status=args[1]; return {rows:[]}; }
    if(sql.includes('WHERE status <>')) return {rows:[...rows.values()].filter(r=>r.status!=='encerrada')};
    if(sql.includes('SET status=')) {const r=rows.get(args[0]); if(!r) return {rows:[]}; r.status=args[1]; return {rows:[r]};}
    throw Error('unexpected SQL');
  }};
  const app=express(); app.use(express.json());
  registerSolicitacoesEspecialistas(app,{pool,validarDestino:async d=>d.especialista_id===7&&d.especialidade==='psiquiatria'&&d.modalidade==='chat',checkAdmin:(req,res,next)=>req.get('x-admin-password')==='test'?next():res.sendStatus(403),env:{RESEND_API_KEY:'mock'},fetchImpl:async (url,opt)=>{
    sent.push(JSON.parse(opt.body)); return {ok:!failure,json:async()=>({id:'email-test'})};
  }});
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.on('listening',r));
  const url='http://127.0.0.1:'+server.address().port;
  const req=(path,options={})=>fetch(url+path, options);
  const post=(data)=>req('/api/especialistas/solicitacoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  return {rows,sent,req,post,close:()=>server.close()};
}
test('durable insert, private notification, duplicate and conflict, admin gate and lifecycle',async()=>{
  const f=await fixture(); try {
    const r=await f.post(body); assert.equal(r.status,200); assert.deepEqual(await r.json(),{ok:true,id,status:'pendente'});
    assert.equal(f.rows.get(id).notificacao_status,'enviada');
    assert.equal(f.sent.length,1); assert.ok(!JSON.stringify(f.sent[0]).includes(body.contato)); assert.ok(!JSON.stringify(f.sent[0]).includes(body.especialidade)); assert.ok(!JSON.stringify(f.sent[0]).includes(body.nome));
    assert.equal((await f.post(body)).status,200); assert.equal(f.sent.length,1);
    assert.equal((await f.post({...body,nome:'Outra Pessoa'})).status,409);
    assert.equal((await f.req('/api/especialistas/solicitacoes')).status,404);
    const path='/api/admin/especialistas/solicitacoes';
    assert.equal((await f.req(path)).status,403);
    assert.equal((await f.req(path+'?senha=test')).status,403);
    const h={'x-admin-password':'test','Content-Type':'application/json'};
    assert.equal((await (await f.req(path,{headers:h})).json()).solicitacoes.length,1);
    assert.equal((await f.req(path+'/'+id,{method:'PATCH',headers:h,body:JSON.stringify({status:'encerrada'})})).status,200);
    assert.equal((await (await f.req(path,{headers:h})).json()).solicitacoes.length,0);
    assert.equal((await f.post({...body,sintoma:'not accepted'})).status,400);
  } finally { f.close(); }
});
test('email failure remains recorded; repeated submission never sends another email',async()=>{
  const f=await fixture({failure:true}); try {
    assert.equal((await f.post(body)).status,200);
    assert.equal(f.rows.get(id).notificacao_status,'falha');
    assert.equal((await f.post(body)).status,200);
    assert.equal(f.sent.length,1);
  } finally { f.close(); }
});
test('DB error never returns success or sends',async()=>{
  const f=await fixture({dbFailure:true}); try {
    assert.equal((await f.post(body)).status,503); assert.equal(f.sent.length,0);
  } finally {f.close();}
});

test('gynaecology request uses the same no-payment flow and private admin alert',async()=>{
  const f=await fixture();try {
    const r=await f.post({...body,especialidade:'ginecologia'});
    assert.equal(r.status,200);
    assert.equal(f.rows.get(id).especialidade,'ginecologia');
    assert.equal(f.rows.get(id).status,'pendente');
    assert.equal(f.sent.length,1);
    assert.ok(!JSON.stringify(f.sent[0]).includes('ginecologia'));
  } finally {f.close();}
});

test('dedicated doctor is validated, included in idempotent retries and cannot silently change',async()=>{
 const f=await fixture();try{
  assert.equal((await f.post({...body,especialista_id:8})).status,409);
  assert.equal((await f.post({...body,especialista_id:7,modalidade:'video'})).status,409);
  assert.equal((await f.post({...body,especialista_id:7})).status,200);
  assert.equal(f.rows.get(id).especialista_id,7);
  assert.equal((await f.post({...body,especialista_id:7})).status,200);
  assert.equal((await f.post(body)).status,409);assert.equal(f.sent.length,1);
 }finally{f.close();}
});

test('orthopaedics uses the existing no-payment interest flow',async()=>{
 const f=await fixture();try{
  const r=await f.post({...body,especialidade:'ortopedia'});assert.equal(r.status,200);
  assert.equal(f.rows.get(id).especialidade,'ortopedia');assert.equal(f.rows.get(id).status,'pendente');
  assert.equal(f.sent.length,1);assert.ok(!JSON.stringify(f.sent[0]).includes('ortopedia'));
  assert.equal((await f.post({...body,especialidade:'ortopedia'})).status,200);assert.equal(f.sent.length,1);
 }finally{f.close()}
});
