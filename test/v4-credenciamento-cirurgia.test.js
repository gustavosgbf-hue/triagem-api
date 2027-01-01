import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pg from 'pg';
import {registrarCredenciamentoV4,termoComercial} from '../v4-credenciamento.js';
import {especialidadeOfertaV4} from '../v4-solicitacao-ofertas.js';
import {configurarModalidades} from '../v4-modalidades.js';
const config=()=>configurarModalidades({chatCentavos:11990,videoCentavos:19990,chatImediatoCentavos:12990,videoImediatoCentavos:21990,repassePercentual:70});
test('Cirurgia Geral has a human label in commercial terms but no public booking route',()=>{
 const t=termoComercial({config:config(),especialidade:'cirurgia-geral',modalidades:['chat','video']});
 assert.match(t.conteudo,/Especialidade: Cirurgia Geral/);
 assert.match(t.conteudo,/70%/);
 assert.equal(especialidadeOfertaV4('cirurgia-geral'),null);
});
const conn=process.env.CIRURGIA_TEST_DB;
test('isolated credentials: validates CFM, creates hidden profile, sends one mocked invitation', {skip:!conn},async()=>{
 const pool=new pg.Pool({connectionString:conn});let server;const sent=[];
 try{
  await pool.query(`CREATE TABLE medicos(id serial primary key,email text);
 CREATE TABLE especialistas(id serial primary key,nome text,nome_exibicao text,email text,especialidade text,crm text,uf text,rqe text,bio text,foto_url text,valor_consulta numeric,ativo boolean,visivel boolean,v4_config jsonb,disponibilidade jsonb,senha_hash text,v4_rqe_verificado_em timestamptz,v4_convite_criado_em timestamptz,precisa_trocar_senha boolean,senha_reset_hash text,senha_reset_expira_em timestamptz,senha_reset_solicitado_em timestamptz,senha_reset_tentativas integer);`);
 const app=express();app.use(express.json());
 registrarCredenciamentoV4(app,{pool,config,checkAdmin:(q,r,n)=>q.get('x-test-admin')==='ok'?n():r.sendStatus(403),authEspecialista:(_q,r)=>r.sendStatus(403),sendMail:async msg=>{sent.push(msg);return true}});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
 const path='http://127.0.0.1:'+server.address().port+'/api/admin/especialistas/v4/credenciamento';
 const b={nome:'Médica Fictícia Cirurgia',tratamento:'dra',email:'cirurgia@example.invalid',especialidade:'cirurgia-geral',crm:'12345',uf:'MG',rqe:'67890',confirmado_cfm:true,contrato_modo:'externo',contrato_assinado_em:'2026-12-30T19:36:35Z',modalidades:['chat','video'],concluir:true};
 const post=(patch={},auth=true)=>fetch(path,{method:'POST',headers:{'content-type':'application/json',...(auth?{'x-test-admin':'ok'}:{})},body:JSON.stringify({...b,...patch})});
 assert.equal((await post({},false)).status,403);
 assert.equal((await post({confirmado_cfm:false})).status,400);
 assert.equal(sent.length,0);
 const result=await post();assert.equal(result.status,200);
 const data=await result.json();assert.equal(data.convite.enviado,true);assert.equal(data.especialista.especialidade,'cirurgia-geral');
 assert.equal(sent.length,1);assert.equal(sent[0].to,b.email);
 const row=(await pool.query('SELECT * FROM especialistas')).rows[0];
 assert.equal(row.visivel,false);assert.equal(row.senha_hash,null);assert.deepEqual(row.disponibilidade,[]);
 assert.equal(row.v4_config.contratoConfirmadoEm,b.contrato_assinado_em);assert.ok(row.v4_rqe_verificado_em);
 assert.equal((await post()).status,409);assert.equal(sent.length,1);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end()}
});

test('edit keeps working when the same doctor is also a generalist; new profile with a generalist e-mail is blocked', {skip:!conn},async()=>{
 const pool=new pg.Pool({connectionString:conn});let server;const sent=[];
 try{
  await pool.query('DROP TABLE IF EXISTS medicos, especialistas CASCADE');
  await pool.query(`CREATE TABLE medicos(id serial primary key,email text);
 CREATE TABLE especialistas(id serial primary key,nome text,nome_exibicao text,email text,especialidade text,crm text,uf text,rqe text,bio text,foto_url text,valor_consulta numeric,ativo boolean,visivel boolean,v4_config jsonb,disponibilidade jsonb,senha_hash text,v4_rqe_verificado_em timestamptz,v4_convite_criado_em timestamptz,precisa_trocar_senha boolean,senha_reset_hash text,senha_reset_expira_em timestamptz,senha_reset_solicitado_em timestamptz,senha_reset_tentativas integer);`);
 const app=express();app.use(express.json());
 registrarCredenciamentoV4(app,{pool,config,checkAdmin:(q,r,n)=>q.get('x-test-admin')==='ok'?n():r.sendStatus(403),authEspecialista:(_q,r)=>r.sendStatus(403),sendMail:async msg=>{sent.push(msg);return true}});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
 const path='http://127.0.0.1:'+server.address().port+'/api/admin/especialistas/v4/credenciamento';
 const b={nome:'Médica Fictícia Cirurgia',tratamento:'dra',email:'cirurgia@example.invalid',especialidade:'cirurgia-geral',crm:'12345',uf:'MG',rqe:'67890',confirmado_cfm:true,contrato_modo:'externo',contrato_assinado_em:'2026-12-30T19:36:35Z',modalidades:['chat','video'],concluir:true};
 const post=(patch={})=>fetch(path,{method:'POST',headers:{'content-type':'application/json','x-test-admin':'ok'},body:JSON.stringify({...b,...patch})});
 const criado=await (await post()).json();const id=criado.especialista.id;
 // Depois o mesmo médico passa a atender também como generalista, com o mesmo e-mail.
 await pool.query('INSERT INTO medicos(email) VALUES ($1)',[b.email]);
 const edit=await post({id,bio:'Texto revisado.'});
 assert.equal(edit.status,200);
 assert.equal((await pool.query('SELECT bio FROM especialistas WHERE id=$1',[id])).rows[0].bio,'Texto revisado.');
 // Trocar para o e-mail de outro generalista continua bloqueado.
 await pool.query('INSERT INTO medicos(email) VALUES ($1)',['outro@example.invalid']);
 const troca=await post({id,email:'outro@example.invalid'});
 assert.equal(troca.status,409);assert.match((await troca.json()).error,/generalista/);
 // Cadastro novo com e-mail de generalista continua bloqueado.
 const novo=await post({email:'outro@example.invalid',crm:'99999'});
 assert.equal(novo.status,409);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.query('DROP TABLE IF EXISTS medicos, especialistas CASCADE').catch(()=>{});await pool.end()}
});
