import test from 'node:test';import assert from 'node:assert/strict';import pg from 'pg';import express from 'express';
import {registerSolicitacoesEspecialistas} from '../especialista-solicitacoes.js';import {randomUUID} from 'node:crypto';
import {fotoPublicaV4,perfilPublicoV4,registrarCatalogoV4,validarDestinoV4} from '../v4-catalogo.js';
const fixture={id:1,especialidade:'Endocrinologia e Metabologia',nome_exibicao:'Profissional fictício',crm:'123',rqe:'456',uf:'MA',foto_url:'https://arquivos.consultaja24h.com.br/especialistas/1_123456.webp',bio:'Texto',email:'nunca@example.invalid',senha_hash:'redacted'};
const config=()=>({chatCentavos:11990});
test('catalog projects only public fields, verifies modality and first-party image',()=>{
 const p=perfilPublicoV4(fixture,config);assert.equal(p.especialidade,'endocrinologia');assert.deepEqual(p.modalidades,[{id:'chat',valor_centavos:11990}]);
 assert(!JSON.stringify(p).includes('example.invalid'));assert.equal(p.foto_url,fixture.foto_url);
 assert.equal(fotoPublicaV4('https://evil.test/especialistas/1_123456.webp',1),null);
 assert.equal(fotoPublicaV4('https://arquivos.consultaja24h.com.br/especialistas/2_123456.webp',1),null);
 assert.equal(perfilPublicoV4({...fixture,rqe:''},config),null);
 assert.equal(perfilPublicoV4({...fixture,v4_config:{somenteVideoAgendado:true}},config),null);
});
test('PostgreSQL isolated: public catalog excludes hidden/unverified/legacy and rejects mismatched targets', {skip:!process.env.V4_CATALOGO_TEST_DB},async()=>{
 const pool=new pg.Pool({connectionString:process.env.V4_CATALOGO_TEST_DB});let srv,enabled=true;
 try{
  await pool.query("CREATE TABLE especialistas(id integer primary key,nome_exibicao text,especialidade text,crm text,rqe text,uf text,bio text,foto_url text,v4_config jsonb,ativo boolean,visivel boolean,v4_rqe_verificado_em timestamptz,senha_hash text)");
  await pool.query("INSERT INTO especialistas(id,nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,v4_rqe_verificado_em,senha_hash) VALUES (1,'Teste','Psiquiatria','1','2','MA',true,true,now(),'x'),(2,'Oculto','Psiquiatria','2','3','MA',true,false,now(),'x'),(3,'Legado','Psiquiatria','3','4','MA',true,true,null,'x'),(4,'Sem credencial','Psiquiatria','4','5','MA',true,true,now(),null),(5,'Inativo','Psiquiatria','5','6','MA',false,true,now(),'x')");
  const app=express(),opts={pool,enabled:()=>enabled,config};app.use(express.json());registrarCatalogoV4(app,opts);
  const notices=[];const reqApi=registerSolicitacoesEspecialistas(app,{pool,checkAdmin:(_r,res)=>res.sendStatus(403),env:{},limiter:(_r,_s,n)=>n(),validarDestino:d=>validarDestinoV4(pool,d,opts),onNew:data=>notices.push(data)});
  await reqApi.ensureSchema();await reqApi.ensureSchema();
  srv=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
  const get=()=>fetch('http://127.0.0.1:'+srv.address().port+'/api/especialistas/v4/catalogo').then(r=>r.json());
  assert.deepEqual((await get()).especialistas.map(r=>r.id),[1]);
  await pool.query("UPDATE especialistas SET v4_config=$1::jsonb WHERE id=1",[JSON.stringify({somenteVideoAgendado:true})]);
  assert.deepEqual((await get()).especialistas,[]);
  assert.equal(await validarDestinoV4(pool,{especialista_id:1,especialidade:'psiquiatria',modalidade:'chat'},opts),false);
  await pool.query("UPDATE especialistas SET v4_config='{}'::jsonb WHERE id=1");

  const valid=(id,especialidade='psiquiatria',modalidade='chat')=>validarDestinoV4(pool,{especialista_id:id,especialidade,modalidade},opts);
  assert.equal(await valid(1),true);for(const id of [2,3,4,5,999])assert.equal(await valid(id),false);
  assert.equal(await valid(1,'ginecologia'),false);assert.equal(await valid(1,'psiquiatria','video'),false);
  const request={request_id:randomUUID(),especialidade:'psiquiatria',modalidade:'chat',preferencia:'manha',nome:'Pessoa Fictícia',contato:'ficticio@example.invalid',consentimento:true,especialista_id:1};
  const post=b=>fetch('http://127.0.0.1:'+srv.address().port+'/api/especialistas/solicitacoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  assert.equal((await post({...request,especialista_id:2})).status,409);
  assert.equal((await post(request)).status,200);assert.equal((await post(request)).status,200);
  const {especialista_id,...withoutTarget}=request;assert.equal((await post(withoutTarget)).status,409);
  assert.equal(notices.length,1);assert.equal(notices[0].especialista_id,1);
  assert.equal((await pool.query('SELECT especialista_id FROM solicitacoes_especialistas WHERE id=$1',[request.request_id])).rows[0].especialista_id,1);
  enabled=false;assert.deepEqual((await get()).especialistas,[]);assert.equal(await valid(1),false);
 }finally{if(srv)await new Promise(r=>srv.close(r));await pool.end();}
});
