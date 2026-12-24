import test from 'node:test';import assert from 'node:assert/strict';import express from 'express';import pg from 'pg';
import {registrarSandboxAdminV4} from '../v4-admin-sandbox.js';
import {previewSandboxModalidades} from '../v4-sandbox-modalidades.js';
import {previewAssistenteAgenda} from '../v4-assistente-agenda.js';
import {registrarAgendaRealV4} from '../v4-agenda-real.js';
const ROOT='/api/admin/especialistas/v4/sandbox';
function fixtureApp(pool,enabled=()=>true,previewAssistente){
 const app=express();app.use(express.json());
 const checkAdmin=(req,res,next)=>{
  if(req.get('authorization')==='Bearer owner-token')req.adminMedico={email:'gustavosgbf@gmail.com'};
  else if(req.get('authorization')==='Bearer other-token')req.adminMedico={email:'medico@example.invalid'};
  else if(req.get('authorization')!=='Bearer password-fallback')return res.sendStatus(403);
  next();
 };
 registrarSandboxAdminV4(app,{pool,checkAdmin,enabled,previewAssistente});
 return app;
}
test('no public, other-doctor, password, or disabled sandbox access',async()=>{
 const app=fixtureApp({query:()=>{throw Error('must not query database')}});
 const server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
 try{
  const url='http://127.0.0.1:'+server.address().port+ROOT+'/agenda';
  for(const headers of [{},{Authorization:'Bearer other-token'},{'x-admin-password':'test'},{Authorization:'Bearer password-fallback'},{Authorization:'Bearer owner-token','x-admin-password':'test'}]){
   assert.equal((await fetch(url,{headers})).status,403);
  }
  assert.equal((await fetch(url+'?senha=test',{headers:{Authorization:'Bearer owner-token'}})).status,403);
 }finally{await new Promise(r=>server.close(r));}
});
test('isolated DB: same actual calendar engine for doctor and owner; sandbox cannot alter real schedules or create appointments',{skip:!process.env.V4_SANDBOX_TEST_DB},async()=>{
 const pool=new pg.Pool({connectionString:process.env.V4_SANDBOX_TEST_DB});let server;
 const now=Date.now(),start=new Date(Math.ceil(now/1800000)*1800000+2*86400000).toISOString(),end=new Date(+new Date(start)+3600000).toISOString();
 const day=new Date(+new Date(start)-3*3600000).toISOString().slice(0,10);
 const start2=new Date(+new Date(start)+7*86400000).toISOString();
 try{
  await pool.query("CREATE TABLE especialistas(id integer primary key,ativo boolean,disponibilidade jsonb,v4_config jsonb,v4_rqe_verificado_em timestamptz)");
  await pool.query("CREATE TABLE agendamentos_especialistas(id integer primary key)");
  await pool.query("INSERT INTO especialistas VALUES(1,true,'[]','{}',now())");
  // Simulate production migration from the previous one-row sandbox; preserve chat slots.
  await pool.query("CREATE TABLE v4_admin_sandbox(id SMALLINT PRIMARY KEY CHECK(id=1), disponibilidade JSONB NOT NULL DEFAULT '[]',dias_bloqueados JSONB NOT NULL DEFAULT '[]',preferencias JSONB NOT NULL DEFAULT '{\"email\":true,\"whatsapp\":false,\"push\":false}',atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("INSERT INTO v4_admin_sandbox(id,disponibilidade) VALUES(1,$1::jsonb)",[JSON.stringify([start])]);
  const previewAssistente=opts=>previewAssistenteAgenda({...opts,interpretar:async()=>({acao:'adicionar',data:day,inicio:'09:00',fim:'10:00'})});
  const previewSandbox=opts=>previewSandboxModalidades({...opts,interpretar:async()=>({acao:'adicionar',periodos:[{data:day,modalidade:'chat',inicio:'09:00',fim:'10:00'}]})});
  const app=fixtureApp(pool,()=>true,previewSandbox);registrarAgendaRealV4(app,{pool,previewAssistente,authEspecialista:(req,res,next)=>{if(req.get('authorization')!=='Bearer fixture-doctor')return res.sendStatus(401);req.especialistaId=1;next();},enabled:()=>true});
  server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));});
  const base='http://127.0.0.1:'+server.address().port;
  const req=async(path,body,token='owner-token')=>{const r=await fetch(base+path,{method:body===undefined?'GET':'PATCH',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,d:await r.json().catch(()=>({}))}};
  const ap=ROOT+'/agenda',np=ROOT+'/notificacoes',real='/api/especialista/v4/agenda';
  const migrated=(await req(ap)).d;assert.equal(migrated.disponibilidade.length,1);assert.deepEqual(migrated.disponibilidade_video,[]);
  assert.equal((await req(ap,{acao:'resetar'})).status,200);
  assert.deepEqual((await req(ap)).d.disponibilidade,[]);
  const preview=async(path,token)=>{const r=await fetch(base+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({texto:'abra o horário das nove às dez',data:day})});return {status:r.status,d:await r.json().catch(()=>({}))}};
  assert.equal((await preview(ROOT+'/assistente','other-token')).status,403);
  const a=await preview(ROOT+'/assistente','owner-token'),b=await preview(real+'/assistente','fixture-doctor');
  assert.equal(a.status,200);assert.deepEqual(a.d.horarios,b.d.horarios);assert.equal(a.d.horarios.length,2);assert.deepEqual((await req(ap)).d.disponibilidade,[]);assert.deepEqual((await req(real,undefined,'fixture-doctor')).d.disponibilidade,[]);
  assert.equal((await req(np)).d.disponiveis.whatsapp,false);
  assert.equal((await req(ap,{acao:'adicionar',horarios:[start,end]})).status,200);
  const realAdd=await req(real,{acao:'adicionar',horarios:[start,end]},'fixture-doctor');assert.equal(realAdd.status,200);
  assert.deepEqual((await req(ap)).d.disponibilidade,realAdd.d.disponibilidade);
  const before=(await pool.query('SELECT disponibilidade,v4_config FROM especialistas WHERE id=1')).rows[0];
  const calls=await Promise.all(Array.from({length:30},()=>req(ap,{acao:'repetir_dia',data:day})));
  assert(calls.every(r=>r.status===200));
  let state=(await req(ap)).d;assert.equal(state.disponibilidade.length,4);assert(state.disponibilidade.some(s=>new Date(s.iso).toISOString()===start2));
  assert.equal((await req(ap,{acao:'bloquear_dia',data:day})).status,200);
  state=(await req(ap)).d;assert.deepEqual(state.dias_bloqueados,[day]);assert.equal(state.disponibilidade.length,4);
  assert.equal((await req(ap,{acao:'adicionar',horarios:[start]})).status,400);
  assert.equal((await req(ap,{acao:'desbloquear_dia',data:day})).status,200);
  assert.deepEqual((await req(ap)).d.dias_bloqueados,[]);
  assert.equal((await req(ap,{acao:'adicionar',horarios:[new Date(now+100*86400000).toISOString()]})).status,400);
  assert.equal((await req(ap,{acao:'adicionar',horarios:Array(49).fill(start)})).status,400);
  assert.equal((await req(ap,{acao:'resetar',horarios:[start]})).status,400);
  assert.equal((await req(np,{email:false,whatsapp:true,push:true})).status,200);
  assert.deepEqual((await req(np)).d.preferencias,{email:false,whatsapp:true,push:true});
  assert.deepEqual((await req(np)).d.disponiveis,{email:false,whatsapp:false,push:false});
  assert.equal((await req(np,{whatsapp:'true'})).status,400);
  assert.equal((await req(ap,{acao:'resetar'})).status,200);
  assert.deepEqual((await req(ap)).d.disponibilidade,[]);
  assert.equal((await req(np)).d.preferencias.email,false);
  assert.deepEqual((await pool.query('SELECT disponibilidade,v4_config FROM especialistas WHERE id=1')).rows[0],before);
  assert.equal(Number((await pool.query('SELECT count(*) FROM agendamentos_especialistas')).rows[0].count),0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM v4_admin_sandbox')).rows[0].count),1);
  const batch={acao:'adicionar_lote',grupos:[{modalidade:'video',horarios:[start,end]},{modalidade:'chat',horarios:[start2]}]};
  const concurrent=await Promise.all(Array.from({length:30},()=>req(ap,batch)));assert(concurrent.every(x=>x.status===200));
  const state2=(await req(ap)).d;assert.equal(state2.disponibilidade.length,1);assert.equal(state2.disponibilidade_video.length,2);
  const nowPreview=await fetch(base+ROOT+'/imediato',{method:'POST',headers:{Authorization:'Bearer owner-token','Content-Type':'application/json'},body:JSON.stringify({texto:'chat agora por duas horas'})});assert.equal(nowPreview.status,200);const nowData=await nowPreview.json();
  assert.deepEqual((await req(ap)).d.imediato,{});
  assert.equal((await req(ap,{acao:'imediato',modalidade:'chat',ate:nowData.ate})).status,200);
  assert.equal((await req(ap)).d.imediato.chat,nowData.ate);
  assert.equal((await req(ap,{acao:'encerrar_imediato',modalidade:'chat'})).status,200);
  assert.deepEqual((await req(ap)).d.imediato,{});
  const recurPreview=await fetch(base+ROOT+'/recorrencia',{method:'POST',headers:{Authorization:'Bearer owner-token','Content-Type':'application/json'},body:JSON.stringify({texto:'a cada 15 dias por 30 dias',data:day})});assert.equal(recurPreview.status,200);const recur=await recurPreview.json();
  assert.deepEqual((await req(ap)).d.disponibilidade,state2.disponibilidade);
  const recBody={acao:'adicionar_recorrencia',grupos:recur.grupos};assert.equal((await req(ap,recBody)).status,200);
  const first=(await req(ap)).d;assert.equal((await req(ap,recBody)).status,200);assert.deepEqual((await req(ap)).d.disponibilidade_video,first.disponibilidade_video);
  await req(ap,{acao:'resetar'});await req(ap,batch);

  assert.equal((await req(ap,{acao:'adicionar_lote',grupos:[{modalidade:'chat',horarios:[start]},{modalidade:'video',horarios:['invalid']}]})).status,400);
  assert.deepEqual((await req(ap)).d.disponibilidade,state2.disponibilidade);
  assert.deepEqual((await pool.query('SELECT disponibilidade,v4_config FROM especialistas WHERE id=1')).rows[0],before);
  assert.equal((await req(ap,{acao:'resetar'})).d.disponibilidade_video.length,0);
  await assert.rejects(pool.query("INSERT INTO v4_admin_sandbox(id) VALUES(2)"),{code:'23514'});
  await assert.rejects(pool.query("UPDATE v4_admin_sandbox SET disponibilidade=$1::jsonb WHERE id=1",[JSON.stringify(Array(2001).fill(start))]),{code:'23514'});
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();}
});
