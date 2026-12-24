import test from 'node:test';import assert from 'node:assert/strict';import {alterarAgendaAtual,alterarAgendaComBloqueios,filtrarBloqueiosV4,preferenciasV4,avisarConfirmacaoMedicoV4} from '../v4-agenda-real.js';
test('explicit weekly copy is idempotent and never expands beyond one destination day',()=>{
 const agora=Date.parse('2026-12-24T08:00:00-03:00');
 const original=['2026-12-25T09:00:00-03:00','2026-12-25T10:00:00-03:00'];
 let r=alterarAgendaAtual(original,{acao:'repetir_dia',data:'2026-12-25'},agora);assert.equal(r.slots.length,4);
 for(let i=0;i<1000;i++){r=alterarAgendaAtual(r.slots,{acao:'repetir_dia',data:'2026-12-25'},agora);assert.equal(r.slots.length,4);}
 assert.equal(alterarAgendaAtual(r.slots,{acao:'fechar_dia',data:'2026-12-25'},agora).slots.length,2);
 assert.equal(alterarAgendaAtual([], {acao:'adicionar',horarios:['2027-12-25T09:00:00-03:00']},agora).ok,false);
 assert.equal(alterarAgendaAtual([], {acao:'adicionar',horarios:Array(49).fill(original[0])},agora).ok,false);
});

import express from 'express';import pg from 'pg';import {registrarAgendaRealV4} from '../v4-agenda-real.js';import {migrarLimiteDisponibilidadeEspecialista} from '../agenda-slots.js';
test('isolated PostgreSQL: simultaneous weekly clicks update one record without doubling slots', {skip:!process.env.V4_AGENDA_TEST_DB},async()=>{
 const pool=new pg.Pool({connectionString:process.env.V4_AGENDA_TEST_DB});let server;
 try{
 const src=new Date(Math.floor(Date.now()/60000)*60000+2*86400000).toISOString();
 const day=new Date(+new Date(src)-3*3600000).toISOString().slice(0,10);
 await pool.query('CREATE TABLE especialistas(id serial primary key,ativo boolean,disponibilidade jsonb,v4_config jsonb,v4_rqe_verificado_em timestamptz)');
 await migrarLimiteDisponibilidadeEspecialista(pool);await pool.query('INSERT INTO especialistas(ativo,disponibilidade,v4_rqe_verificado_em) VALUES(true,$1,NOW())',[JSON.stringify([src])]);
 const app=express();app.use(express.json());registrarAgendaRealV4(app,{pool,authEspecialista:(req,res,next)=>{if(req.headers['x-fixture']!=='ok')return res.sendStatus(401);req.especialistaId=1;next()},enabled:()=>true});
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});const link='http://127.0.0.1:'+server.address().port+'/api/especialista/v4/agenda';
 const req=auth=>fetch(link,{method:'PATCH',headers:{'Content-Type':'application/json',...(auth?{'x-fixture':'ok'}:{})},body:JSON.stringify({acao:'repetir_dia',data:day})});
 assert.equal((await req(false)).status,401);const results=await Promise.all(Array.from({length:20},()=>req(true)));assert(results.every(r=>r.status===200));
 assert.equal((await pool.query('SELECT count(*)::int AS n,jsonb_array_length(max(disponibilidade::text)::jsonb) AS slots FROM especialistas')).rows[0].n,1);
 const r=(await pool.query('SELECT disponibilidade FROM especialistas WHERE id=1')).rows[0];assert.equal(r.disponibilidade.length,2);
 const edit=(path,body)=>fetch('http://127.0.0.1:'+server.address().port+path,{method:'PATCH',headers:{'Content-Type':'application/json','x-fixture':'ok'},body:JSON.stringify(body)});
 const prefs='/api/especialista/v4/notificacoes',agenda='/api/especialista/v4/agenda';
 const parallel=await Promise.all([edit(agenda,{acao:'bloquear_dia',data:day}),edit(prefs,{email:false}),edit(prefs,{whatsapp:true})]);
 assert(parallel.every(x=>x.status===200));const state=(await pool.query('SELECT disponibilidade,v4_config FROM especialistas WHERE id=1')).rows[0];
 assert.equal(state.disponibilidade.length,2);assert.deepEqual(state.v4_config.agenda_dias_bloqueados,[day]);assert.deepEqual(preferenciasV4(state.v4_config),{email:false,whatsapp:true,push:false});
 assert.equal(filtrarBloqueiosV4(state.disponibilidade,state.v4_config).length,1);
 const un=await edit(agenda,{acao:'desbloquear_dia',data:day});assert.equal(un.status,200);assert.deepEqual((await un.json()).dias_bloqueados,[]);
 assert.equal((await edit(prefs,{email:'true'})).status,400);

 }finally{if(server)await new Promise(resolve=>server.close(resolve));await pool.end();}
});


test('blocked date retains authored appointments, repeated blocks cannot grow JSON, unlock restores availability',()=>{
 const now=Date.parse('2026-12-24T08:00:00-03:00'), slots=['2026-12-25T09:00:00-03:00'];
 let cfg={},r;
 for(let i=0;i<1000;i++){r=alterarAgendaComBloqueios(slots,cfg,{acao:'bloquear_dia',data:'2026-12-25'},now);assert(r.ok);cfg={agenda_dias_bloqueados:r.dias_bloqueados};}
 assert.equal(r.slots.length,1);assert.deepEqual(r.dias_bloqueados,['2026-12-25']);assert.equal(filtrarBloqueiosV4(r.slots,cfg,now).length,0);
 assert.equal(alterarAgendaComBloqueios(slots,cfg,{acao:'adicionar',horarios:slots},now).ok,false);
 r=alterarAgendaComBloqueios(slots,cfg,{acao:'desbloquear_dia',data:'2026-12-25'},now);
 assert.equal(filtrarBloqueiosV4(r.slots,{agenda_dias_bloqueados:r.dias_bloqueados},now).length,1);
});

test('V4 doctor confirmation respects email preference and does not expose patient identity',async()=>{
 const messages=[],send=async o=>{messages.push(o);return true;};
 const a={id:42,especialista_email:'doctor@example.invalid',paciente_nome:'Pessoa Fictícia',horario_agendado:'2026-12-25T15:00:00-03:00',modalidade:'chat',especialista_config:{notificacoes_v4:{email:false}}};
 assert.equal(await avisarConfirmacaoMedicoV4(a,send),false);
 assert.equal(messages.length,0);
 assert.equal(await avisarConfirmacaoMedicoV4({...a,especialista_config:{}},send),true);
 assert.equal(messages.length,1);assert(!JSON.stringify(messages[0]).includes('Pessoa Fictícia'));assert.equal(messages[0].key,'confirmacao-v4-medico-42');
});
