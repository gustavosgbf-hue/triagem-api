import {test} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {loadEligible} from './renovacao-inteligente.js';
import {preparePrivatePdf,privatePdfStorage} from './julie-renovacao-pdf.js';
const socket=process.env.CJ_RENEW_TEST_SOCKET;
test('disposable PostgreSQL: identity and real transaction lock prevent duplicate draft', {skip:!socket},async()=>{
 if(!/^\/tmp\/cj24-renew-pg\.[A-Za-z0-9]+$/.test(socket))throw Error('Requires disposable socket');
 const pool=new pg.Pool({host:socket,port:55439,database:'postgres',user:process.env.USER,max:4});
 try{
 await pool.query(`CREATE TEMP TABLE dummy (id int); CREATE TABLE fila_atendimentos(
 id serial primary key,nome text,tel text,tel_documentos text,cpf text,tipo text,triagem text,status text,pagamento_status text,queixa text,
 medicacoes text,email text,questionario jsonb,valor_cobrado_centavos int,conta_paciente_id int,anexos_urls jsonb,criado_em timestamptz default now(),
 reembolso_status text,renovacao_receita_pronta_em timestamptz,renovacao_receita_url text,data_nascimento text);
 INSERT INTO fila_atendimentos(cpf,tel,tipo,status,pagamento_status,conta_paciente_id,renovacao_receita_pronta_em,renovacao_receita_url,medicacoes,questionario)
 VALUES ('12345678901','11999999999','renovacao_digital','encerrado','confirmado',1,now(),'https://files.test/1.pdf','Synthetic A','{"tipo_receita":"azul"}'),
 ('12345678901','11999999999','renovacao_digital','encerrado','confirmado',null,now(),'https://files.test/2.pdf','Synthetic B','{}'),
 ('12345678901','11999999999','renovacao_digital','encerrado','confirmado',2,now(),'https://files.test/3.pdf','Synthetic X','{}');`);
 const owner={id:1,nome:'Synthetic',cpf:'12345678901',tel:'11999999999',legacy:false};
 assert.deepEqual((await loadEligible(pool,owner,null,'https://files.test')).map(x=>x.id),[1]);
 assert.equal((await loadEligible(pool,{...owner,legacy:true},null,'https://files.test')).length,2);
 const pdf=Buffer.from('%PDF-1.7\nsynthetic test\n%%EOF\n');let writes=0;
 const storage=privatePdfStorage({key:Buffer.alloc(32,8).toString('base64'),put:async()=>{writes++},get:async()=>null});
 const opts={secret:'fake',storage,fetchMedia:async()=>pdf};
 await Promise.all([preparePrivatePdf(pool,owner,{},opts),preparePrivatePdf(pool,owner,{},opts)]);
 assert.equal(writes,1);
 const r=await pool.query("SELECT count(*)::int n FROM fila_atendimentos WHERE status='pagamento_pendente'");
 assert.equal(r.rows[0].n,1);
 }finally{await pool.end()}
});
