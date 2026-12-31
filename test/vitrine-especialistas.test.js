import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {montarVitrineEspecialistas,consultarVitrineEspecialistas,registrarVitrineEspecialistas,chaveVitrine} from '../vitrine-especialistas.js';
import {registerSolicitacoesEspecialistas} from '../especialista-solicitacoes.js';
import {specialistReply} from '../julie-public.js';
const config=r=>({chatCentavos:11990,videoCentavos:r.v4_config?.videoCentavos||19990});
const medico=(extra={})=>({id:100,nome_exibicao:'Dra. Exemplo Pediatra',especialidade:'Pediatria',crm:'999999',uf:'MA',rqe:'123456',ativo:true,visivel:true,v4_rqe_verificado_em:new Date(),acesso_criado:false,v4_config:{},disponibilidade:[],...extra});
test('one directory preserves published fixed cards, new verified visible profile and ignores legacy/unapproved',()=>{
 const initial=montarVitrineEspecialistas([],{config});
 assert.equal(initial.length,5);assert.deepEqual(initial.map(p=>p.initials),['JM','MF','AS','MS','JC']);
 assert.equal(initial.find(p=>p.initials==='MF').prices.video,'R$ 270,00');
 assert(initial.every(p=>!p.agendavel&&p.horarios.length===0&&!p.id));
 const newRows=[medico(),medico({id:101,crm:'777',nome_exibicao:'Não publicou',visivel:false}),medico({id:102,crm:'888',nome_exibicao:'Sem RQE verificado',v4_rqe_verificado_em:null}),medico({id:103,crm:'889',nome_exibicao:'Inativo',ativo:false})];
 const current=montarVitrineEspecialistas(newRows,{config});
 assert.equal(current.length,6);assert(current.some(p=>p.name==='Dra. Exemplo Pediatra'));
 assert.equal(current.at(-1).key,'pediatria');assert.equal(current.at(-1).area,'Pediatria');assert(!current.at(-1).agendavel);
 assert.match(specialistReply(current,'all').reply,/Dra\. Exemplo Pediatra/);assert.match(specialistReply(current,'all').reply,/Pediatria/);
 assert.match(specialistReply([current.at(-1)],'pediatria').reply,/Sem horários abertos agora/);
 assert.equal(chaveVitrine('Medicina de Família e Comunidade'),'medicina-de-familia-e-comunidade');
});
test('verified existing fixed identity replaces seed; only explicit despublication suppresses it',()=>{
 const row=medico({id:11,nome_exibicao:'Dra. Mariana J. Franco',crm:'236748',uf:'SP',rqe:'136829',especialidade:'Endocrinologia'});
 const merged=montarVitrineEspecialistas([row],{config});
 assert.equal(merged.length,5);assert.equal(merged.filter(p=>p.name.includes('Mariana')).length,1);
 // Cadastro em andamento (sem publicar ainda) mantém o card fixo; só o "No site" desligado de propósito oculta.
 const emAndamento=montarVitrineEspecialistas([{...row,visivel:false}],{config});assert.equal(emAndamento.length,5);assert(emAndamento.some(p=>p.name.includes('Mariana')&&!p.agendavel));
 const hidden=montarVitrineEspecialistas([{...row,visivel:false,v4_config:{ocultoNoSite:true}}],{config});assert.equal(hidden.length,4);assert(!hidden.some(p=>p.name.includes('Mariana')));
 const notVerified=montarVitrineEspecialistas([{...row,v4_rqe_verificado_em:null,visivel:false}],{config});assert.equal(notVerified.length,5);
});
test('only supported, verified active credentialed profile gets live chat id; video-only never appears as chat',()=>{
 const future=new Date(Date.now()+86400000).toISOString();
 const r=medico({especialidade:'Psiquiatria',nome_exibicao:'Dr. Teste',acesso_criado:true});
 const slots=new Map([[r.id,[future]]]);
 const p=montarVitrineEspecialistas([r],{config,canBook:true,slots}).at(-1);
 assert.equal(p.agendavel,true);assert.deepEqual(p.modalidades,[{id:'chat',valor_centavos:11990}]);assert.equal(p.id,r.id);assert.equal(p.horarios[0],future);
 const v=montarVitrineEspecialistas([{...r,especialidade:'Cardiologia',v4_config:{somenteVideoAgendado:true,videoCentavos:29990}}],{config,canBook:true,slots}).at(-1);
 assert.equal(v.agendavel,false);assert(!v.id);assert(!v.prices.chat);assert.deepEqual(v.modalidades,[{id:'video',valor_centavos:29990}]);assert.deepEqual(v.horarios,[]);
 const no=montarVitrineEspecialistas([r],{config,canBook:false,slots}).at(-1);assert(no.agendavel===false&&!no.id&&!no.horarios.length);
});
test('Cirurgia Geral is absent until verified, visible and onboarded; never opens payment',()=>{
 const r=medico({especialidade:'cirurgia-geral',nome_exibicao:'Dra. Fictícia Cirurgia',acesso_criado:true,v4_config:{onboardingConcluidoEm:new Date().toISOString()}});
 const slots=new Map([[r.id,[new Date(Date.now()+86400000).toISOString()]]]);
 const opts={config,canBook:true,slots};
 for(const patch of [{visivel:false},{ativo:false},{v4_rqe_verificado_em:null},{acesso_criado:false},{v4_config:{}}]){
  assert.equal(montarVitrineEspecialistas([{...r,...patch}],opts).length,5);
 }
 const p=montarVitrineEspecialistas([r],opts).at(-1);
 assert.equal(p.key,'cirurgia-geral');assert.equal(p.area,'Cirurgia Geral');
 assert.equal(p.specialty,'Cirurgia Geral');assert.equal(p.name,r.nome_exibicao);
 assert(!p.agendavel&&!p.id&&!p.horarios.length);
 assert.match(specialistReply([p],'all').reply,/Cirurgia Geral/);
});
test('catalog projection excludes internal fields, and Julie long menu remains within WhatsApp limit',()=>{
 const r=medico({email:'secret@example.invalid',cpf_medico:'11111111111',v4_config:{privateToken:'secret'},foto_url:'https://untrusted.invalid/a.png'});
 const p=montarVitrineEspecialistas([r],{config}).at(-1),json=JSON.stringify(p);
 assert(!json.includes('secret'));assert(!json.includes('11111111111'));assert(!json.includes('untrusted.invalid'));
 const profiles=Array.from({length:80},(_,i)=>({...p,name:'Profissional fictício '+i,area:'Especialidade '+i,key:'especialidade-'+i}));
 const msg=specialistReply(profiles,'all');assert(msg.interactive.body.text.length<=1024);assert.match(msg.reply,/cons[ul]+taja24h\.com\.br/);
});
const conn=process.env.VITRINE_TEST_DB;
test('local PostgreSQL: one publish updates API and Julie, only published new specialties accept interest, no notification external',{skip:!conn},async()=>{
 const pool=new pg.Pool({connectionString:conn});let server;
 try{
  await pool.query("CREATE TABLE especialistas(id integer primary key,nome_exibicao text,especialidade text,crm text,rqe text,uf text,bio text,foto_url text,v4_config jsonb,ativo boolean,visivel boolean,v4_rqe_verificado_em timestamptz,senha_hash text,disponibilidade jsonb)");
  // Migrate an existing database with the historical enum.
  await pool.query("CREATE TABLE solicitacoes_especialistas(id uuid primary key,especialidade text NOT NULL CHECK(especialidade IN ('endocrinologia','psiquiatria','ginecologia','ortopedia')),modalidade text,nome text,contato text,preferencia text,consentimento boolean,status text default 'pendente',notificacao_status text default 'pendente',created_at timestamptz default now(),updated_at timestamptz default now())");
  const lookup=()=>consultarVitrineEspecialistas(pool,{config});
  const app=express();app.use(express.json());
  registrarVitrineEspecialistas(app,{lookup});
  const api=registerSolicitacoesEspecialistas(app,{pool,checkAdmin:(_r,s)=>s.sendStatus(403),env:{},validarEspecialidade:async (key,modalidade)=>(await lookup()).some(p=>p.key===key&&(!p.modalidades.length||p.modalidades.some(m=>m.id===modalidade))),limiter:(_r,_s,n)=>n()});
  await api.ensureSchema();
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
  const url='http://127.0.0.1:'+server.address().port;
  const get=()=>fetch(url+'/api/especialistas/vitrine').then(r=>r.json());
  assert.equal((await get()).especialistas.length,5);
  const body={request_id:randomUUID(),especialidade:'pediatria',modalidade:'video',nome:'Pessoa Fictícia',contato:'teste@example.invalid',preferencia:'manha',consentimento:true};
  const post=b=>fetch(url+'/api/especialistas/solicitacoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  assert.equal((await post(body)).status,400);
  await pool.query("INSERT INTO especialistas(id,nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,v4_rqe_verificado_em,v4_config) VALUES (1,'Dra. Fictícia Pediatria','Pediatria','12345','12346','MA',true,true,now(),'{}')");
  const live=(await get()).especialistas;assert.equal(live.length,6);assert.match(specialistReply(live,'all').reply,/Dra\. Fictícia Pediatria/);
  assert.equal((await post(body)).status,200);
  await pool.query("UPDATE especialistas SET v4_config=$1::jsonb WHERE id=1",[JSON.stringify({somenteVideoAgendado:true,videoCentavos:29990})]);
  assert.equal((await post({...body,request_id:randomUUID(),modalidade:'chat'})).status,400);
  assert.equal((await post({...body,request_id:randomUUID(),modalidade:'video'})).status,200);
  await pool.query("UPDATE especialistas SET visivel=false WHERE id=1");
  const hidden=(await get()).especialistas;assert.equal(hidden.length,5);assert(!specialistReply(hidden,'all').reply.includes('Dra. Fictícia Pediatria'));
  assert.equal((await post({...body,request_id:randomUUID()})).status,400);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();}
});
