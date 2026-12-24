import test from 'node:test';import assert from 'node:assert/strict';
import express from 'express';import pg from 'pg';import jwt from 'jsonwebtoken';import {randomUUID} from 'node:crypto';
import {validarArquivoV4,migrarAnexosV4,inserirAnexoV4,anexosV4Assinados,registrarAnexosV4} from '../v4-anexos-privados.js';
const arquivo={buffer:Buffer.from('%PDF-1.4\nsynthetic test')};
test('V4 allows actual PDF bytes, rejects mismatched content and oversized',()=>{
 assert.equal(validarArquivoV4(arquivo).mime,'application/pdf');assert.equal(validarArquivoV4({buffer:Buffer.from('<html>bad</html>')}),null);assert.equal(validarArquivoV4({buffer:Buffer.alloc(10*1024*1024+1)}),null);
});
const conn=process.env.V4_ANEXOS_TEST_DB;
test('V4 isolated DB attachment is private, signed, scoped and revocable', {skip:!conn},async()=>{
 const pool=new pg.Pool({connectionString:conn});let server;
 const secret='v4-test-secret-not-for-production',ref=randomUUID();
 try{
  await pool.query("CREATE TABLE agendamentos_especialistas(id serial primary key,v4_solicitacao_id uuid,pagamento_status text,status text); CREATE TABLE consulta_mensagens(id serial primary key,agendamento_id integer,autor text,texto text,arquivo_url text,agendamento_type text,created_at timestamp default now())");
  await pool.query("INSERT INTO agendamentos_especialistas(v4_solicitacao_id,pagamento_status,status) VALUES($1,'confirmado','confirmado'),($1,'pendente','pendente'),(NULL,'confirmado','confirmado')",[ref]);
  await migrarAnexosV4(pool);
  await assert.rejects(inserirAnexoV4(pool,{agendamentoId:2,autor:'paciente',arquivo}),e=>e.status===409);
  await assert.rejects(inserirAnexoV4(pool,{agendamentoId:3,autor:'especialista',arquivo}),e=>e.status===409);
  const m=await inserirAnexoV4(pool,{agendamentoId:1,autor:'paciente',arquivo,texto:'teste'});
  assert.match(m.arquivo_url,/^v4priv:/);assert(!m.arquivo_url.includes('http'));
  const app=express();registrarAnexosV4(app,{pool,secret});
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const b='http://127.0.0.1:'+server.address().port;
  const [signed]=anexosV4Assinados([m],1,secret,b);
  assert.equal(signed.arquivo_tipo,'pdf');
  const res=await fetch(signed.arquivo_url);assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'private, no-store');assert.deepEqual(Buffer.from(await res.arrayBuffer()),arquivo.buffer);
  assert.equal((await fetch(b+'/api/especialistas/v4/arquivo/invalid')).status,403);
  const wrong=anexosV4Assinados([m],2,secret,b)[0];assert.equal((await fetch(wrong.arquivo_url)).status,404);
  const exp=jwt.sign({tipo:'v4-anexo',agendamentoId:1,arquivoId:m.arquivo_url.slice(7,-4),ext:'pdf'},secret,{expiresIn:-1});assert.equal((await fetch(b+'/api/especialistas/v4/arquivo/'+exp)).status,403);
  await pool.query("UPDATE agendamentos_especialistas SET status='cancelado' WHERE id=1");
  assert.equal((await fetch(signed.arquivo_url)).status,404);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();}
});
