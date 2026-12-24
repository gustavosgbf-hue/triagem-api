import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import bcrypt from 'bcrypt';
import pg from 'pg';
import {registrarOnboardingEspecialistaV4} from '../v4-onboarding-especialista.js';
import {registrarRotasRecuperacaoEspecialista,hashTokenReset} from '../especialista-senha-reset.js';
import {permissoesPainelV4} from '../painel-unificado-acesso.js';
const conn=process.env.V4_CONVITE_TEST_DB;
test('PostgreSQL isolado: convite, senha própria, permissões e perfil oculto', {skip:!conn},async()=>{
 const pool=new pg.Pool({connectionString:conn}); let server, sent=[];
 try{
 await pool.query("CREATE TABLE medicos(id serial primary key, email text, crm text, uf text);CREATE TABLE especialistas(id serial primary key,nome text,nome_exibicao text,email text,crm text,uf text,rqe text,especialidade text,valor_consulta numeric,ativo boolean,visivel boolean,disponibilidade jsonb,v4_config jsonb,precisa_trocar_senha boolean,senha_hash text,senha_reset_hash text,senha_reset_expira_em timestamptz,senha_reset_solicitado_em timestamptz,senha_reset_tentativas integer default 0,senha_alterada_em timestamptz)");
 const app=express();app.use(express.json());
 const env={ESPECIALISTAS_V4_ONBOARDING_LIBERADO:'0'};
 registrarOnboardingEspecialistaV4(app,{pool,env,medicoBloqueado:()=>false,checkAdmin:(req,res,next)=>req.get('x-test-admin')==='ok'?next():res.sendStatus(403),sendMail:async o=>{sent.push(o);return true;}});
 registrarRotasRecuperacaoEspecialista(app,{pool,hashSenha:s=>bcrypt.hash(s,4),enviarEmail:async()=>{},log:{log(){},error(){}}});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
 const base='http://127.0.0.1:'+server.address().port;
 const post=async(path,body,admin=true)=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(admin?{'x-test-admin':'ok'}:{})},body:JSON.stringify(body)});return{status:r.status,data:await r.json().catch(()=>({}))};};
 const path='/api/admin/especialistas/v4-convidar', b={nome:'Médico Fictício',nome_exibicao:'Dr Teste',email:'medico@example.invalid',crm:'12345',uf:'MA',rqe:'1234',especialidade:'Psiquiatria',confirmado_cfm:true,contrato_assinado:true};
 assert.equal((await post(path,b)).status,503);env.ESPECIALISTAS_V4_ONBOARDING_LIBERADO='1';
 assert.equal((await post(path,b,false)).status,403);
 assert.equal((await post(path,{...b,contrato_assinado:false})).status,400);
 const created=await post(path,b);assert.equal(created.status,200);assert.equal(created.data.convite,'enviado');assert.equal(sent.length,1);assert.equal(sent[0].to,b.email);
 assert(!JSON.stringify(created).includes('token'));
 const token=sent[0].html.match(/#token=([A-Za-z0-9_-]{43})/)[1];
 let row=(await pool.query('SELECT * FROM especialistas')).rows[0];
 assert.equal(row.senha_reset_hash,hashTokenReset(token));assert.equal(row.senha_hash,null);assert.equal(row.visivel,false);assert.equal(row.ativo,true);assert.equal(row.valor_consulta,'119.9');assert.deepEqual(row.disponibilidade,[]);
 assert.equal((await post(path,b)).status,429);
 const senha='SenhaFicticia!123';
 assert.equal((await post('/api/especialista/redefinir-senha',{token,novaSenha:senha,confirmarSenha:senha},false)).status,200);
 assert.equal((await post('/api/especialista/redefinir-senha',{token,novaSenha:senha,confirmarSenha:senha},false)).status,400);
 row=(await pool.query('SELECT * FROM especialistas')).rows[0];assert(await bcrypt.compare(senha,row.senha_hash));assert.equal(row.senha_reset_hash,null);
 assert.deepEqual(permissoesPainelV4({med:null,esp:row,senhaMed:false,senhaEsp:true}),{generalista:false,especialista:true});
 assert.equal((await post(path,b)).status,409);assert.equal((await pool.query('SELECT count(*) FROM especialistas')).rows[0].count,'1');assert.equal(sent.length,1);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();}
});
