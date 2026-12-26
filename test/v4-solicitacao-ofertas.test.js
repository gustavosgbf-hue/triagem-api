import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import pg from 'pg';
import {filtrarBloqueiosV4} from '../v4-agenda-real.js';
import {migrarLimiteDisponibilidadeEspecialista} from '../agenda-slots.js';
import {registrarOfertasEspecialistas,migrarOfertas,ofertaReservaAtiva,estadoOferta,especialidadeOfertaV4,MAX_OFERTAS_POR_SOLICITACAO} from '../v4-solicitacao-ofertas.js';
const conn=process.env.V4_OFERTAS_TEST_DB;
test('eligibility maps only supported verified specialties',()=>{
 assert.equal(especialidadeOfertaV4('Ginecologia e Obstetrícia'),'ginecologia');
 assert.equal(especialidadeOfertaV4('Endocrinologia e Metabologia'),'endocrinologia');
 assert.equal(especialidadeOfertaV4('Psiquiatria'),'psiquiatria');
 assert.equal(especialidadeOfertaV4('Ortopedia e Traumatologia'),'ortopedia');
 assert.equal(especialidadeOfertaV4('Clínica Médica'),null);
});
test('estado da oferta: expiração jamais equivale a confirmação ou libera pagamento incerto',()=>{
  const a={status:'pendente',pagamento_status:'pendente',v4_oferta_expira_em:new Date(1000),v4_oferta_checkout_ate:new Date(2000)};
  assert.equal(estadoOferta(a,500),'ofertada');assert.equal(estadoOferta(a,1001),'expirada');
  assert.equal(estadoOferta({...a,v4_oferta_meio:'pix'},2500),'reconciliar');
  assert.equal(estadoOferta({...a,pagamento_status:'confirmado'},2500),'confirmada');
});
test('PostgreSQL isolado: aceite, entrega, reserva concorrente, Pix, Stripe e vínculo', {skip:!conn}, async t=>{
 const pool=new pg.Pool({connectionString:conn});
 const slot=new Date(Math.floor(Date.now()/60000)*60000+3*3600000).toISOString(), slot2=new Date(Math.floor(Date.now()/60000)*60000+4*3600000).toISOString();
 const reqId=randomUUID(), phoneId=randomUUID(), otherId=randomUUID(), gynId=randomUUID(), targetId=randomUUID();
 let sent=[],calls=[],paid=new Set(),enabled=true,server;
 try {
 await pool.query("CREATE TABLE especialistas(id serial primary key,nome_exibicao text,especialidade text,crm text,rqe text,uf text,ativo boolean,visivel boolean,disponibilidade jsonb,v4_config jsonb,v4_rqe_verificado_em timestamptz,senha_hash text);CREATE TABLE solicitacoes_especialistas(id uuid primary key,nome text,contato text,especialidade text,modalidade text,preferencia text,especialista_id integer,status text default 'pendente',created_at timestamptz default now());CREATE TABLE pacientes(id serial primary key,nome text,email text unique,senha_hash text,cpf text,tel text);CREATE TABLE agendamentos_especialistas(id serial primary key,especialista_id integer,especialista_nome text,especialidade text,paciente_nome text,paciente_email text,paciente_tel text,paciente_cpf text,horario_agendado timestamp,valor_cobrado numeric(10,2),modalidade text,v4_preco_config jsonb,pagamento_status text default 'pendente',status text default 'pendente',pagamento_metodo text,paciente_id integer,criado_em timestamp default now(),pagbank_order_id text,stripe_checkout_session_id text)");
 await migrarOfertas(pool);
 await migrarLimiteDisponibilidadeEspecialista(pool);await migrarLimiteDisponibilidadeEspecialista(pool);
 await pool.query("INSERT INTO especialistas(nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,disponibilidade,v4_config) VALUES ('Teste médico','Psiquiatria','123','456','MA',true,true,$1,$2),('Não autorizado','Psiquiatria','456','','MA',true,true,$1,$2)",[JSON.stringify([slot,slot2]),JSON.stringify({chatCentavos:11990,videoCentavos:19990,repassePercentual:70})]);
 await pool.query("UPDATE especialistas SET visivel=false,v4_rqe_verificado_em=NOW(),senha_hash='ficticio' WHERE id=1");
 // The SQL constraint is independent of application validation.
 await assert.rejects(pool.query('UPDATE especialistas SET disponibilidade=$1::jsonb WHERE id=1',[JSON.stringify(Array(2001).fill(slot))]),{code:'23514'});
 await assert.rejects(pool.query('UPDATE especialistas SET disponibilidade=$1::jsonb WHERE id=1',[JSON.stringify([{iso:slot,extra:'x'.repeat(256001)}])]),{code:'23514'});
 await assert.rejects(pool.query("UPDATE especialistas SET disponibilidade='{}'::jsonb WHERE id=1"),{code:'23514'});

 await pool.query("INSERT INTO especialistas(nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,senha_hash) VALUES ('Teste GO','Ginecologia e Obstetrícia','789','789','SP',true,false,$1,$2,NOW(),'ficticio')",[JSON.stringify([slot,slot2]),JSON.stringify({chatCentavos:11990,videoCentavos:19990,repassePercentual:70})]);
 await pool.query("INSERT INTO solicitacoes_especialistas (id,nome,contato,especialidade,modalidade,preferencia) VALUES ($1,'Pessoa fictícia','teste@example.invalid','psiquiatria','chat','noite'),($2,'Outra fictícia','+5598999999999','psiquiatria','chat','noite'),($3,'Terceira fictícia','outra@example.invalid','psiquiatria','chat','noite')",[reqId,phoneId,otherId]);
 await pool.query("INSERT INTO solicitacoes_especialistas(id,nome,contato,especialidade,modalidade,preferencia) VALUES($1,'Outra pessoa','go@example.invalid','ginecologia','chat','tarde')",[gynId]);
 await pool.query("INSERT INTO especialistas(nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,senha_hash) VALUES ('Segundo psiquiatra','psiquiatria','333','444','MA',true,true,$1,$2,NOW(),'ficticio')",[JSON.stringify([slot]),JSON.stringify({chatCentavos:11990,videoCentavos:19990,repassePercentual:70})]);
 await pool.query("INSERT INTO solicitacoes_especialistas(id,nome,contato,especialidade,modalidade,preferencia,especialista_id) VALUES($1,'Destino fictício','target@example.invalid','psiquiatria','chat','tarde',4)",[targetId]);
 const conflict=async(db,m,id,h,exclude=null)=>{assert.equal(m,'especialistas');const {rows}=await db.query("SELECT id FROM agendamentos_especialistas WHERE especialista_id=$1 AND horario_agendado BETWEEN ($2::timestamp-interval '29 minutes') AND ($2::timestamp+interval '29 minutes') AND ($3::int IS NULL OR id<>$3) AND status NOT IN ('cancelado','cancelada') AND "+ofertaReservaAtiva,[id,h,exclude]);return rows[0];};
 const reserve=async(m,id,h,fn)=>{const db=await pool.connect();try{await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(72402,$1::int)',[id]);if(await conflict(db,m,id,h)){await db.query('ROLLBACK');return{conflito:true};}const row=await fn(db);await db.query('COMMIT');return{row};}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}};
 const app=express();app.use(express.json());
 const api=registrarOfertasEspecialistas(app,{
 pool,authEspecialista:(req,res,next)=>{if(!req.headers['x-test-doc'])return res.sendStatus(401);req.especialistaId=Number(req.headers['x-test-doc']);next();},checkAdmin:(req,res,next)=>req.headers['x-test-admin']==='ok'?next():res.sendStatus(403),secret:'secret-testing-only',reservarSlotAtomico:reserve,slots:m=>filtrarBloqueiosV4(m.disponibilidade,m.v4_config),ocupados:async(m,ini,fim)=>{const r=await pool.query("SELECT horario_agendado FROM agendamentos_especialistas WHERE especialista_id=$1 AND status NOT IN ('cancelado','cancelada') AND "+ofertaReservaAtiva,[m.id]);return r.rows.map(x=>x.horario_agendado)},duracaoMin:30,conflito:conflict,config:m=>m.v4_config,preco:c=>c.chatCentavos,
 sendMail:async o=>{sent.push(o);return true;},gateway:{ready:()=>true,create:async a=>{calls.push([a.id,a.v4_oferta_meio]);return{id:'fake-'+a.id,code:a.v4_oferta_meio==='pix'?'FAKE-PIX':'https://checkout.stripe.com/fake'};},status:async a=>({paid:paid.has(a.id)})},confirmar:async a=>{await pool.query("UPDATE agendamentos_especialistas SET pagamento_status='confirmado',status='confirmado' WHERE id=$1 AND pagamento_status='pendente'",[a.id]);},enabled:()=>enabled,limiter:(req,res,next)=>next()});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const http=async(path,body,headers={})=>{const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});return{status:r.status,d:await r.json().catch(()=>({}))};};
 const doc={'x-test-doc':'1'}, admin={'x-test-admin':'ok'}, list='/api/especialista/v4/solicitacoes', adm='/api/admin/especialistas/v4/ofertas', base='/api/especialistas/v4/oferta/';
 assert.equal((await http(list)).status,401);assert.equal((await http(list,undefined,{'x-test-doc':'2'})).status,403);
 assert.equal((await http(adm)).status,403);
 await pool.query("UPDATE especialistas SET v4_config=v4_config||$1::jsonb WHERE id=1",[JSON.stringify({somenteVideoAgendado:true,videoCentavos:29990})]);
 const bloqueado=await http(list,undefined,doc);
 assert.equal(bloqueado.status,200);assert.deepEqual(bloqueado.d.solicitacoes,[]);assert.equal(bloqueado.d.somente_video_agendado,true);
 assert.equal((await http(list+'/'+reqId+'/aceitar',{horario:slot},doc)).status,403);
 assert.equal(Number((await pool.query('SELECT count(*) FROM agendamentos_especialistas')).rows[0].count),0);assert.equal(sent.length,0);assert.equal(calls.length,0);
 await pool.query("UPDATE especialistas SET v4_config=v4_config||$1::jsonb WHERE id=1",[JSON.stringify({somenteVideoAgendado:false})]);

 const l=await http(list,undefined,doc);assert.equal(l.d.solicitacoes.length,3);assert.equal(l.d.slots.length,2);assert(!JSON.stringify(l.d).includes('example.invalid'));
 const target=await http(list,undefined,{'x-test-doc':'4'});assert(target.d.solicitacoes.some(s=>s.id===targetId));assert(!l.d.solicitacoes.some(s=>s.id===targetId));
 assert.equal((await http(list+'/'+targetId+'/aceitar',{horario:slot},doc)).status,404);
 const day=new Date(+new Date(slot)-3*3600000).toISOString().slice(0,10);
 await pool.query("UPDATE especialistas SET v4_config=v4_config||$1::jsonb WHERE id=4",[JSON.stringify({agenda_dias_bloqueados:[day]})]);
 assert.equal((await http(list,undefined,{'x-test-doc':'4'})).d.slots.length,0);
 assert.equal((await http(list+'/'+targetId+'/aceitar',{horario:slot},{'x-test-doc':'4'})).status,409);
 const g=await http(list,undefined,{'x-test-doc':'3'});assert.equal(g.d.solicitacoes.length,1);assert.equal(g.d.solicitacoes[0].id,gynId);
 assert.equal((await http(list+'/'+gynId+'/aceitar',{horario:slot},doc)).status,404);
 const offer=await http(list+'/'+reqId+'/aceitar',{horario:slot},doc);assert.equal(offer.status,200);assert.equal(sent.length,2);
 assert.equal((await http(list+'/'+otherId+'/aceitar',{horario:slot},doc)).status,409);
 const a=await http(adm,undefined,admin);const token=a.d.ofertas[0].link.split('#')[1];
 assert.equal((await http(base+'consultar',{token:'fake'})).status,404);
 const peek=await http(base+'consultar',{token});assert.equal(peek.d.estado,'ofertada');assert.equal(peek.d.valor_centavos,11990);assert(!JSON.stringify(peek.d).includes('example.invalid'));
 const cpf='52998224725'; // widely used synthetic validation number, no external requests
 assert.equal((await http(base+'checkout',{token,email:'wrong@example.invalid',cpf,metodo:'pix'})).status,403);
 const pay=await http(base+'checkout',{token,email:'teste@example.invalid',cpf,metodo:'pix'});assert.equal(pay.status,200);assert.equal(pay.d.codigo,'FAKE-PIX');
 const again=await http(base+'checkout',{token,email:'teste@example.invalid',cpf,metodo:'pix'});assert.equal(again.status,200);assert.equal(calls.length,1);
 assert.equal((await http(base+'checkout',{token,email:'teste@example.invalid',cpf,metodo:'cartao'})).status,409);
 assert.equal((await http(base+'consultar',{token})).d.estado,'aguardando_pagamento');
 const row=(await pool.query('SELECT id,paciente_id,v4_preco_config FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1',[reqId])).rows[0];assert(row.paciente_id);assert.equal(row.v4_preco_config.repassePercentual,70);
 paid.add(row.id);assert.equal((await http(base+'consultar',{token})).d.estado,'confirmada');
 const phone=await http(list+'/'+phoneId+'/aceitar',{horario:slot2},doc);assert.equal(phone.status,200);assert.equal(phone.d.avisos.paciente,'manual');assert.equal(sent.length,3);
 const b=(await http(adm,undefined,admin)).d.ofertas.find(x=>x.solicitacao_id===phoneId);const token2=b.link.split('#')[1];
 assert.equal((await http(base+'checkout',{token:token2,email:'phone@example.invalid',cpf,metodo:'cartao'})).d.codigo,'https://checkout.stripe.com/fake');
 const p=(await pool.query('SELECT id FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1',[phoneId])).rows[0];paid.add(p.id);await api.reconciliar();assert.equal((await http(base+'consultar',{token:token2})).d.estado,'confirmada');
 // Real concurrent HTTP calls against isolated Postgres: only one row can survive.
 const gpath=list+'/'+gynId+'/aceitar',gdoc={'x-test-doc':'3'};
 const r20=await Promise.all(Array.from({length:20},()=>http(gpath,{horario:slot},gdoc)));
 assert.equal(r20.filter(x=>x.status===200).length,1);
 const count=async()=>Number((await pool.query('SELECT count(*) FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1',[gynId])).rows[0].count);
 assert.equal(await count(),1);
 for(let i=1;i<MAX_OFERTAS_POR_SOLICITACAO;i++){
   await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_expira_em=NOW()-INTERVAL '1 minute' WHERE v4_solicitacao_id=$1",[gynId]);
   assert.equal((await http(gpath,{horario:slot},gdoc)).status,200);
 }
 await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_expira_em=NOW()-INTERVAL '1 minute' WHERE v4_solicitacao_id=$1",[gynId]);
 assert.equal((await http(gpath,{horario:slot},gdoc)).status,409);
 assert.equal(await count(),MAX_OFERTAS_POR_SOLICITACAO);
 enabled=false;assert.equal((await http(list,undefined,doc)).status,404);
 }finally{if(server)await new Promise(r=>server.close(r));await pool.end();}
});
