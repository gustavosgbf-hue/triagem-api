import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import pg from 'pg';
import {registrarOfertasEspecialistas,migrarOfertas,ofertaReservaAtiva} from '../v4-solicitacao-ofertas.js';

// Banco isolado e descartável (mesma variável dos testes de oferta). Nenhuma rede externa.
const conn=process.env.V4_OFERTAS_TEST_DB;

test('Landing /especialistas: agenda real, reserva direta, concorrência e pagamento', {skip:!conn}, async()=>{
  const pool=new pg.Pool({connectionString:conn});
  const base=Math.floor(Date.now()/60000)*60000;
  const s1=new Date(base+3*3600000).toISOString(), s2=new Date(base+5*3600000).toISOString(), cedo=new Date(base+20*60000).toISOString();
  let direta=false,ready=true,sent=[],calls=[],paid=new Set(),server;
  try{
    await pool.query('DROP SCHEMA IF EXISTS agp CASCADE; CREATE SCHEMA agp; SET search_path TO agp');
    const db=new pg.Pool({connectionString:conn,options:'-c search_path=agp'});
    await db.query("CREATE TABLE especialistas(id serial primary key,nome_exibicao text,especialidade text,crm text,rqe text,uf text,ativo boolean,visivel boolean,disponibilidade jsonb,v4_config jsonb,v4_rqe_verificado_em timestamptz,senha_hash text,foto_url text,bio text);CREATE TABLE solicitacoes_especialistas(id uuid primary key,nome text,contato text,especialidade text,modalidade text,preferencia text,consentimento boolean,especialista_id integer,status text default 'pendente',created_at timestamptz default now(),updated_at timestamptz default now());CREATE TABLE pacientes(id serial primary key,nome text,email text unique,senha_hash text,cpf text,tel text);CREATE TABLE agendamentos_especialistas(id serial primary key,especialista_id integer,especialista_nome text,especialidade text,paciente_nome text,paciente_email text,paciente_tel text,paciente_cpf text,horario_agendado timestamp,valor_cobrado numeric(10,2),modalidade text,v4_preco_config jsonb,pagamento_status text default 'pendente',status text default 'pendente',pagamento_metodo text,paciente_id integer,criado_em timestamp default now(),pagbank_order_id text,stripe_checkout_session_id text)");
    await migrarOfertas(db);
    const cfg=JSON.stringify({chatCentavos:11990,videoCentavos:19990,repassePercentual:70});
    // 1: psiquiatra publicado; 2: oculto no site; 3: sem credencial criada.
    await db.query("INSERT INTO especialistas(nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,senha_hash) VALUES ('Psiquiatra teste','Psiquiatria','111','222','MA',true,true,$1,$2,NOW(),'x'),('Oculto','Psiquiatria','333','444','MA',true,false,$1,$2,NOW(),'x'),('Sem acesso','Psiquiatria','555','666','MA',true,true,$1,$2,NOW(),NULL)",[JSON.stringify([cedo,s1,s2]),cfg]);
    const conflict=async(c,m,id,h,ex=null)=>{const {rows}=await c.query("SELECT id FROM agendamentos_especialistas WHERE especialista_id=$1 AND horario_agendado BETWEEN ($2::timestamp-interval '29 minutes') AND ($2::timestamp+interval '29 minutes') AND ($3::int IS NULL OR id<>$3) AND status NOT IN ('cancelado','cancelada') AND "+ofertaReservaAtiva,[id,h,ex]);return rows[0];};
    const reserve=async(m,id,h,fn)=>{const c=await db.connect();try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(72402,$1::int)',[id]);if(await conflict(c,m,id,h)){await c.query('ROLLBACK');return{conflito:true};}const row=await fn(c);await c.query('COMMIT');return{row};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
    const app=express();app.use(express.json());
    registrarOfertasEspecialistas(app,{pool:db,authEspecialista:(q,r)=>r.sendStatus(401),checkAdmin:(q,r)=>r.sendStatus(403),secret:'segredo-de-teste',reservarSlotAtomico:reserve,
      slots:m=>m.disponibilidade,ocupados:async m=>(await db.query("SELECT horario_agendado FROM agendamentos_especialistas WHERE especialista_id=$1 AND status NOT IN ('cancelado','cancelada') AND "+ofertaReservaAtiva,[m.id])).rows.map(x=>x.horario_agendado),
      duracaoMin:30,conflito:conflict,config:m=>m.v4_config,preco:c=>c.chatCentavos,sendMail:async o=>{sent.push(o);return true;},
      gateway:{ready:()=>ready,create:async a=>{calls.push([a.id,a.v4_oferta_meio]);return{id:'fake-'+a.id,code:a.v4_oferta_meio==='pix'?'FAKE-PIX':'https://checkout.stripe.com/fake'};},status:async a=>({paid:paid.has(a.id)})},
      confirmar:async a=>{await db.query("UPDATE agendamentos_especialistas SET pagamento_status='confirmado',status='confirmado' WHERE id=$1 AND pagamento_status='pendente'",[a.id]);},
      enabled:()=>true,reservaDireta:()=>direta,limiter:(q,r,n)=>n()});
    server=await new Promise(res=>{const s=app.listen(0,'127.0.0.1',()=>res(s));});
    const http=async(path,body)=>{const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});return{status:r.status,d:await r.json().catch(()=>({}))};};
    const pessoa=(extra={})=>({especialista_id:1,horario:s1,nome:'Pessoa Fictícia',contato:'teste@example.invalid',consentimento:true,request_id:randomUUID(),...extra});

    // Flag desligada: nada fica público.
    assert.equal((await http('/api/especialistas/v4/agenda/1')).status,404);
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',pessoa())).status,404);
    direta=true;

    // Agenda só com horários reais, ≥40 min e livres; sem dados pessoais.
    const ag=await http('/api/especialistas/v4/agenda/1');
    assert.equal(ag.status,200);assert.deepEqual(ag.d.horarios,[s1,s2]);assert.equal(ag.d.valor_centavos,11990);assert.deepEqual(ag.d.metodos_disponiveis,['pix','cartao']);
    assert.equal((await http('/api/especialistas/v4/agenda/2')).status,404);
    assert.equal((await http('/api/especialistas/v4/agenda/3')).status,403);
    assert.equal((await http('/api/especialistas/v4/agenda/abc')).status,404);

    // Validações: consentimento, horário inventado, horário cedo demais.
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',pessoa({consentimento:false}))).status,400);
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',pessoa({horario:new Date(base+6*3600000).toISOString()}))).status,409);
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',pessoa({horario:cedo}))).status,400);

    // Duas pessoas no mesmo horário ao mesmo tempo: só uma reserva.
    const A=pessoa(),B=pessoa({nome:'Outra Pessoa',contato:'+55 98 99999-0000'});
    const [ra,rb]=await Promise.all([http('/api/especialistas/v4/agenda/reservar',A),http('/api/especialistas/v4/agenda/reservar',B)]);
    const ok=[ra,rb].filter(r=>r.status===200),conflito=[ra,rb].filter(r=>r.status===409);
    assert.equal(ok.length,1);assert.equal(conflito.length,1);
    const vencedor=ra.status===200?A:B,res=ok[0].d;
    assert.equal(res.estado,'reservada');assert(res.oferta_token);
    assert(+new Date(res.expira_em)-Date.now()<=15*60000+5000,'reserva segura 15 minutos');
    assert.equal(sent.length,1);assert(!JSON.stringify(sent[0]).includes('example.invalid'),'aviso admin sem dados pessoais');

    // Horário some da agenda pública; repetição do mesmo envio devolve a mesma reserva.
    assert.deepEqual((await http('/api/especialistas/v4/agenda/1')).d.horarios,[s2]);
    const rep=await http('/api/especialistas/v4/agenda/reservar',vencedor);
    assert.equal(rep.status,200);assert.equal(rep.d.oferta_token,res.oferta_token);
    // Mesmo protocolo com outra pessoa é recusado.
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',{...vencedor,nome:'Intrusa Teste'})).status,409);
    const solic=(await db.query('SELECT count(*)::int n FROM solicitacoes_especialistas')).rows[0].n;

    // Checkout V4 existente (Pix e cartão de teste) a partir do token da landing.
    const tok=res.oferta_token,cpf='52998224725';
    const email=vencedor.contato.includes('@')?vencedor.contato:'tel@example.invalid';
    const pagar=await http('/api/especialistas/v4/oferta/checkout',{token:tok,email,cpf,metodo:'cartao'});
    assert.equal(pagar.status,200);assert.equal(pagar.d.codigo,'https://checkout.stripe.com/fake');
    assert.equal((await http('/api/especialistas/v4/oferta/checkout',{token:tok,email,cpf,metodo:'cartao'})).status,200);
    assert.equal(calls.length,1,'sem cobrança duplicada');
    const row=(await db.query('SELECT id,valor_cobrado,modalidade FROM agendamentos_especialistas WHERE status<>$1',['cancelado'])).rows[0];
    assert.equal(Number(row.valor_cobrado),119.9);assert.equal(row.modalidade,'chat');
    paid.add(row.id);
    assert.equal((await http('/api/especialistas/v4/oferta/consultar',{token:tok})).d.estado,'confirmada');
    // Reenvio depois do pagamento não cria nada novo.
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',vencedor)).d.estado,'confirmada');
    assert.equal((await db.query('SELECT count(*)::int n FROM solicitacoes_especialistas')).rows[0].n,solic);

    // Segundo horário com Pix de teste.
    const C=pessoa({horario:s2,nome:'Terceira Pessoa',contato:'c@example.invalid'});
    const rc=await http('/api/especialistas/v4/agenda/reservar',C);assert.equal(rc.status,200);
    const pix=await http('/api/especialistas/v4/oferta/checkout',{token:rc.d.oferta_token,email:'c@example.invalid',cpf,metodo:'pix'});
    assert.equal(pix.status,200);assert.equal(pix.d.codigo,'FAKE-PIX');
    assert.deepEqual((await http('/api/especialistas/v4/agenda/1')).d.horarios,[]);

    // Sem meio de pagamento pronto: não reserva.
    ready=false;
    assert.equal((await http('/api/especialistas/v4/agenda/reservar',pessoa({horario:s2}))).status,503);
    await db.end();
  }finally{
    server?.close();
    await pool.query('DROP SCHEMA IF EXISTS agp CASCADE').catch(()=>{});
    await pool.end();
  }
});
