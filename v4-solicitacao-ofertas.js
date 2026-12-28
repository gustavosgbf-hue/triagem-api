import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import {removerOcupados} from './agenda-slots.js';

const HOUR=3600000, MIN=60000;
export const MAX_OFERTAS_POR_SOLICITACAO=12;
const BASE='https://consultaja24h.com.br/especialistas/confirmar/';
const ADMIN='https://painel.consultaja24h.com.br/#solicitacoes-especialistas';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailRx=/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const cancelled = a => ['cancelado','cancelada'].includes(a.status);
const safe=(x)=>String(x??'').replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
const fmt=d=>new Date(d).toLocaleString('pt-BR',{timeZone:'America/Fortaleza',dateStyle:'short',timeStyle:'short'});
const price=a=>Math.round(Number(a.valor_cobrado)*100);
const spec=s=>String(s??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
export function especialidadeOfertaV4(value){
  const s=spec(value);
  if(s==='psiquiatria')return 'psiquiatria';
  if(['endocrinologia','endocrinologia e metabologia'].includes(s))return 'endocrinologia';
  if(['ginecologia','ginecologia e obstetricia'].includes(s))return 'ginecologia';
  if(['ortopedia','ortopedia e traumatologia'].includes(s))return 'ortopedia';
  return null;
}
const fail=(status,message)=>Object.assign(new Error(message),{status});
const validCPF=s=>{
  if(!/^\d{11}$/.test(s)||/^(\d)\1{10}$/.test(s))return false;
  for(let n=9;n<=10;n++){
    const sum=[...s.slice(0,n)].reduce((a,d,i)=>a+Number(d)*(n+1-i),0);
    if(Number(s[n])!==((sum*10)%11)%10)return false;
  }return true;
};
export function estadoOferta(a,now=Date.now()){
  if(cancelled(a))return 'cancelada';
  if(a.pagamento_status==='confirmado')return 'confirmada';
  if(a.v4_oferta_meio)return +new Date(a.v4_oferta_checkout_ate)<=now?'reconciliar':'aguardando_pagamento';
  return +new Date(a.v4_oferta_expira_em)>now?'ofertada':'expirada';
}
export const ofertaReservaAtiva = "(pagamento_status = 'confirmado' OR (v4_solicitacao_id IS NULL AND criado_em > NOW() - INTERVAL '35 minutes') OR (v4_solicitacao_id IS NOT NULL AND (v4_oferta_expira_em > NOW() OR (v4_oferta_meio IS NOT NULL AND pagamento_status = 'pendente'))))";

export async function migrarOfertas(db){
  await db.query("ALTER TABLE agendamentos_especialistas ADD COLUMN IF NOT EXISTS v4_solicitacao_id UUID, ADD COLUMN IF NOT EXISTS v4_oferta_nonce UUID, ADD COLUMN IF NOT EXISTS v4_oferta_expira_em TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS v4_oferta_meio TEXT, ADD COLUMN IF NOT EXISTS v4_oferta_checkout_ate TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS v4_oferta_checkout_codigo TEXT, ADD COLUMN IF NOT EXISTS v4_oferta_aviso_admin TEXT, ADD COLUMN IF NOT EXISTS v4_oferta_aviso_paciente TEXT");
  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_esp_v4_oferta_ativa ON agendamentos_especialistas(v4_solicitacao_id) WHERE v4_solicitacao_id IS NOT NULL AND status NOT IN ('cancelado','cancelada')");
  await db.query("CREATE INDEX IF NOT EXISTS idx_esp_v4_oferta_historico ON agendamentos_especialistas(v4_solicitacao_id) WHERE v4_solicitacao_id IS NOT NULL");
  await db.query("CREATE INDEX IF NOT EXISTS idx_esp_v4_reconciliar_pendente ON agendamentos_especialistas(id DESC) WHERE v4_solicitacao_id IS NOT NULL AND pagamento_status='pendente' AND status NOT IN ('cancelado','cancelada') AND v4_oferta_meio IS NOT NULL");
}

/** Offer holds the canonical appointment; only a verified provider confirmation enables care. */
export function registrarOfertasEspecialistas(app,{pool,authEspecialista,checkAdmin,secret,reservarSlotAtomico,slots,ocupados,duracaoMin=60,conflito,config,preco,sendMail,gateway,confirmar,enabled=()=>false,now=Date.now,limiter}){
  const noStore=(req,res,next)=>{res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');if(!enabled())return res.status(404).json({ok:false,error:'Fluxo ainda indisponível.'});next();};
  const limit=limiter||rateLimit({windowMs:MIN,max:30,standardHeaders:true,legacyHeaders:false});
  const admin=(req,res,next)=>req.query.senha!==undefined?res.sendStatus(403):checkAdmin(req,res,next);
  const wrap=fn=>async(req,res)=>{try{await fn(req,res);}catch(e){if(!e.status)console.warn('[V4-OFERTAS] operação não concluída');res.status(e.status||503).json({ok:false,error:e.status?e.message:'Não foi possível concluir. Tente novamente.'});}};
  const sign=a=>jwt.sign({tipo:'v4-oferta',id:a.id,nonce:a.v4_oferta_nonce},secret,{expiresIn:'7d'});
  const link=a=>BASE+'#'+sign(a);
  function decode(token){
    try{const d=jwt.verify(token,secret,{algorithms:['HS256']});if(d.tipo==='v4-oferta'&&Number.isInteger(d.id)&&uuid.test(d.nonce))return d;}catch{}
    throw fail(404,'Link inválido ou expirado.');
  }
  async function read(db,token,lock=false){
    const d=decode(token);
    const {rows}=await db.query("SELECT a.*,s.contato FROM agendamentos_especialistas a JOIN solicitacoes_especialistas s ON s.id=a.v4_solicitacao_id WHERE a.id=$1 AND a.v4_oferta_nonce=$2"+(lock?' FOR UPDATE OF a':''),[d.id,d.nonce]);
    if(!rows[0])throw fail(404,'Oferta não encontrada.');
    return rows[0];
  }
  async function transaction(fn){
    const db=await pool.connect();
    try{await db.query('BEGIN');const out=await fn(db);await db.query('COMMIT');return out;}catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  }
  async function medico(db,id,lock=false){
    const {rows}=await db.query("SELECT id,nome_exibicao,especialidade,crm,rqe,uf,ativo,visivel,disponibilidade,v4_config,(to_jsonb(especialistas)->>'v4_rqe_verificado_em') AS v4_rqe_verificado_em,(senha_hash IS NOT NULL) AS credencial_criada FROM especialistas WHERE id=$1"+(lock?" FOR UPDATE":""),[id]);
    const m=rows[0];
    if(!m?.ativo||!m.v4_rqe_verificado_em||!m.credencial_criada||!especialidadeOfertaV4(m.especialidade)||!String(m.rqe??'').trim())throw fail(403,'Especialista ainda não liberado para solicitações.');
    return m;
  }
  async function avisar(a){
    const url=link(a);
    const contato=a.contato;
    const estadoPaciente=emailRx.test(contato)?'falha':'manual';
    const tasks=[
      sendMail({to:'gustavosgbf@gmail.com',subject:'ConsultaJá24h | Horário aceito',html:'<p>Um especialista aceitou um horário: '+safe(fmt(a.horario_agendado))+' (Brasília).</p><p>Confira o pagamento e a entrega do link no <a href="'+ADMIN+'">painel administrativo</a>.</p>',key:'oferta-admin-'+a.v4_oferta_nonce}),
      estadoPaciente==='manual'?Promise.resolve(false):sendMail({to:contato,subject:'ConsultaJá24h | Horário disponível',html:'<p>O profissional disponibilizou um horário para seu atendimento.</p><p><strong>'+safe(fmt(a.horario_agendado))+' (Brasília)</strong></p><p>Confirme os dados e escolha o pagamento para reservar sua consulta. O horário ainda não está confirmado.</p><p><a href="'+url+'">Confirmar horário e pagar</a></p><p>O link para iniciar o pagamento expira às '+safe(fmt(a.v4_oferta_expira_em))+'.</p>',key:'oferta-paciente-'+a.v4_oferta_nonce})
    ];
    const [adminR,pacR]=await Promise.allSettled(tasks);
    const admin=adminR.status==='fulfilled'&&adminR.value===true?'enviada':'falha';
    const pac=estadoPaciente==='manual'?'manual':pacR.status==='fulfilled'&&pacR.value===true?'enviada':'falha';
    await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_aviso_admin=$2,v4_oferta_aviso_paciente=$3 WHERE id=$1",[a.id,admin,pac]);
    return {admin,paciente:pac};
  }
  app.get('/api/especialista/v4/solicitacoes',noStore,authEspecialista,wrap(async(req,res)=>{
    const m=await medico(pool,req.especialistaId);
    const range=slots(m).filter(x=>+new Date(x)>now()+40*MIN&&+new Date(x)<now()+7*24*HOUR).slice(0,50);
    let disponiveis=[];
    if(range.length&&ocupados){
      const candidatos=range.map(x=>new Date(x));
      const ocupadosNaJanela=await ocupados(m,candidatos[0],candidatos.at(-1));
      disponiveis=removerOcupados(candidatos,ocupadosNaJanela,duracaoMin).map(x=>x.toISOString());
    }else if(!ocupados){
      // Compatibility for isolated fixtures; the production path is one batch query.
      for(const s of range)if(!await conflito(pool,'especialistas',m.id,s))disponiveis.push(s);
    }
    const {rows}=await pool.query("SELECT s.id,s.preferencia,s.created_at FROM solicitacoes_especialistas s WHERE s.especialidade=$1 AND (s.especialista_id IS NULL OR s.especialista_id=$2) AND s.modalidade='chat' AND s.status<>'encerrada' AND NOT COALESCE((to_jsonb(s)->>'imediato')::boolean,false) AND NOT EXISTS (SELECT 1 FROM agendamentos_especialistas a WHERE a.v4_solicitacao_id=s.id AND a.status NOT IN ('cancelado','cancelada') AND (a.v4_oferta_expira_em>NOW() OR a.v4_oferta_meio IS NOT NULL OR a.pagamento_status='confirmado')) ORDER BY s.created_at LIMIT 100",[especialidadeOfertaV4(m.especialidade),m.id]);
    // Offers this doctor made that are still waiting for payment (real state, for the "aguardando pagamento" row).
    const {rows:ofertas}=await pool.query("SELECT v4_solicitacao_id AS solicitacao_id, horario_agendado AS horario, v4_oferta_expira_em AS expira_em FROM agendamentos_especialistas WHERE especialista_id=$1 AND v4_solicitacao_id IS NOT NULL AND pagamento_status<>'confirmado' AND status NOT IN ('cancelado','cancelada') AND v4_oferta_expira_em>NOW() ORDER BY v4_oferta_expira_em LIMIT 50",[m.id]).catch(()=>({rows:[]}));
    res.json({ok:true,solicitacoes:rows,ofertas,slots:disponiveis,valor_centavos:preco(config(m),'chat')});
  }));
  app.post('/api/especialista/v4/solicitacoes/:id/aceitar',noStore,authEspecialista,wrap(async(req,res)=>{
    const id=req.params.id, horario=new Date(req.body?.horario);
    if(!['pix','cartao'].some(m=>gateway.ready(m)))throw fail(503,'Pagamento temporariamente indisponível.');
    if(!uuid.test(id)||!Number.isFinite(+horario)||+horario%MIN!==0||+horario<now()+40*MIN||+horario>now()+7*24*HOUR)throw fail(400,'Escolha um horário disponível com pelo menos 40 minutos de antecedência.');
    const m=await medico(pool,req.especialistaId);
    const resv=await reservarSlotAtomico('especialistas',m.id,horario.toISOString(),async db=>{
      const current=await medico(db,m.id,true);
      if(!slots(current).some(s=>+new Date(s)===+horario))throw fail(409,'Horário fora da sua disponibilidade.');
      const sr=await db.query("SELECT id,nome,contato,especialidade,modalidade,status,especialista_id,COALESCE((to_jsonb(solicitacoes_especialistas)->>'imediato')::boolean,false) AS imediato FROM solicitacoes_especialistas WHERE id=$1 FOR UPDATE",[id]);
      const s=sr.rows[0];
      if(!s||s.imediato||(s.especialista_id!=null&&(Number(s.especialista_id)!==Number(current.id)||current.visivel!==true))||s.status==='encerrada'||s.modalidade!=='chat'||s.especialidade!==especialidadeOfertaV4(current.especialidade))throw fail(404,'Solicitação indisponível.');
      await db.query("UPDATE agendamentos_especialistas SET status='cancelado' WHERE v4_solicitacao_id=$1 AND pagamento_status='pendente' AND v4_oferta_meio IS NULL AND v4_oferta_expira_em<=NOW() AND status NOT IN ('cancelado','cancelada')",[id]);
      const prev=await db.query("SELECT id FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada')",[id]);
      if(prev.rowCount)throw fail(409,'Outro horário já foi oferecido para esta solicitação.');
      // Lock of the request row above serializes retries across specialists.
      const tentativas=await db.query("SELECT count(*)::int AS n FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1",[id]);
      if(Number(tentativas.rows[0].n)>=MAX_OFERTAS_POR_SOLICITACAO)throw fail(409,'Limite de ofertas desta solicitação atingido. Solicite novo contato pelo atendimento.');
      const cfg=config(current);
      const exp=new Date(Math.min(now()+15*MIN,+horario-35*MIN));
      const {rows}=await db.query("INSERT INTO agendamentos_especialistas (especialista_id,especialista_nome,especialidade,paciente_nome,paciente_email,paciente_tel,horario_agendado,valor_cobrado,modalidade,v4_preco_config,v4_solicitacao_id,v4_oferta_nonce,v4_oferta_expira_em,v4_oferta_aviso_admin,v4_oferta_aviso_paciente) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'chat',$9,$10,$11,$12,'pendente','pendente') RETURNING *",[m.id,current.nome_exibicao,current.especialidade,s.nome,emailRx.test(s.contato)?s.contato:'',emailRx.test(s.contato)?'':s.contato,horario.toISOString(),preco(cfg,'chat')/100,JSON.stringify(cfg),s.id,randomUUID(),exp]);
      return {...rows[0],contato:s.contato};
    });
    if(resv.conflito)throw fail(409,'Horário ocupado. Escolha outro.');
    const a=resv.row;
    let avisos={admin:'pendente',paciente:'pendente'};
    try{avisos=await avisar(a);}catch{}
    res.json({ok:true,horario:a.horario_agendado,expira_em:a.v4_oferta_expira_em,avisos});
  }));
  app.get('/api/admin/especialistas/v4/ofertas',noStore,admin,wrap(async(req,res)=>{
    const {rows}=await pool.query("SELECT DISTINCT ON (v4_solicitacao_id) id,v4_solicitacao_id,v4_oferta_nonce,v4_oferta_expira_em,v4_oferta_aviso_admin,v4_oferta_aviso_paciente,v4_oferta_meio,v4_oferta_checkout_ate,pagamento_status,status,especialista_nome,horario_agendado,valor_cobrado FROM agendamentos_especialistas WHERE v4_solicitacao_id IS NOT NULL ORDER BY v4_solicitacao_id,id DESC LIMIT 500");
    res.json({ok:true,ofertas:rows.map(a=>({solicitacao_id:a.v4_solicitacao_id,agendamento_id:a.id,especialista:a.especialista_nome,horario:a.horario_agendado,expira_em:a.v4_oferta_expira_em,estado:estadoOferta(a,now()),aviso_admin:a.v4_oferta_aviso_admin,aviso_paciente:a.v4_oferta_aviso_paciente,link:estadoOferta(a,now())==='ofertada'?link(a):null}))});
  }));
  app.post('/api/especialistas/v4/oferta/consultar',noStore,limit,wrap(async(req,res)=>{
    const a=await read(pool,req.body?.token);
    if(a.v4_oferta_meio&&a.pagamento_status==='pendente'&&!cancelled(a)){
      try{
        const result=await gateway.status(a);
        if(result?.paid)await confirmar(a,result);
        if(result?.expired)await pool.query("UPDATE agendamentos_especialistas SET status='cancelado' WHERE id=$1 AND pagamento_status='pendente' AND v4_oferta_meio=$2",[a.id,a.v4_oferta_meio]);
      }catch{/* ambiguous payment stays held */}
    }
    const atual=await read(pool,req.body.token);
    const estado=estadoOferta(atual,now());
    res.json({ok:true,estado,tipo:atual.v4_tipo==='imediato'?'imediato':'agendado',modalidade:atual.modalidade,profissional:atual.especialista_nome,horario:atual.horario_agendado,valor_centavos:price(atual),metodos_disponiveis:['pix','cartao'].filter(m=>gateway.ready(m)),expira_em:atual.v4_oferta_expira_em,metodo:atual.v4_oferta_meio||null,codigo:estado==='aguardando_pagamento'?atual.v4_oferta_checkout_codigo:null});
  }));
  app.post('/api/especialistas/v4/oferta/checkout',noStore,limit,wrap(async(req,res)=>{
    const {token,metodo}=req.body||{},email=String(req.body?.email||'').trim().toLowerCase(),cpf=String(req.body?.cpf||'').replace(/\D/g,'');
    if(!['pix','cartao'].includes(metodo)||email.length>254||!emailRx.test(email)||!validCPF(cpf))throw fail(400,'Informe e-mail, CPF válido e forma de pagamento.');
    if(!gateway.ready(metodo))throw fail(503,'Forma de pagamento temporariamente indisponível.');
    const a=await transaction(async db=>{
      const initial=await read(db,token);
      await db.query('SELECT pg_advisory_xact_lock(72402,$1::int)',[initial.especialista_id]);
      const b=await read(db,token,true);
      if(cancelled(b)||b.pagamento_status==='confirmado')throw fail(409,'Oferta já encerrada ou paga.');
      if(emailRx.test(b.contato)&&b.contato.toLowerCase()!==email)throw fail(403,'Use o e-mail informado na solicitação.');
      await medico(db,b.especialista_id);
      if(b.v4_oferta_meio){
        if(b.v4_oferta_meio!==metodo||b.paciente_email!==email||b.paciente_cpf!==cpf)throw fail(409,'Já há um pagamento em andamento para este horário.');
        if(+new Date(b.v4_oferta_checkout_ate)<=now())throw fail(409,'Prazo de pagamento encerrado. Aguarde a conferência.');
        return b;
      }
      const imediato=b.v4_tipo==='imediato';
      // No imediato o horário é agora e a reserva já foi feita sob lock no aceite do médico.
      if(+new Date(b.v4_oferta_expira_em)<=now()||(!imediato&&+new Date(b.horario_agendado)<now()+35*MIN))throw fail(409,'Horário expirado. Solicite outro.');
      if(!imediato&&await conflito(db,'especialistas',b.especialista_id,new Date(b.horario_agendado).toISOString(),b.id))throw fail(409,'Este horário ficou indisponível.');
      // Do not mutate an existing patient's profile; invite is delivered to the e-mail after payment.
      await db.query("INSERT INTO pacientes(nome,email,senha_hash,cpf,tel) VALUES ($1,$2,'__GUEST__',$3,$4) ON CONFLICT(email) DO NOTHING",[b.paciente_nome,email,cpf,b.paciente_tel||'']);
      const pac=await db.query("SELECT id FROM pacientes WHERE email=$1",[email]);
      if(!pac.rows[0])throw fail(409,'Não foi possível vincular sua conta.');
      const ate=new Date(now()+(metodo==='cartao'?32:(b.v4_tipo==='imediato'?10:15))*MIN);
      const {rows}=await db.query("UPDATE agendamentos_especialistas SET paciente_id=$2,paciente_email=$3,paciente_cpf=$4,v4_oferta_meio=$5,v4_oferta_checkout_ate=$6,pagamento_metodo=$5 WHERE id=$1 RETURNING *",[b.id,pac.rows[0].id,email,cpf,metodo,ate]);
      return rows[0];
    });
    if(a.v4_oferta_checkout_codigo)return res.json({ok:true,metodo,codigo:a.v4_oferta_checkout_codigo,expira_em:a.v4_oferta_checkout_ate});
    // Fixed gateway payload + key per canonical appointment. Safe retry on ambiguous response.
    const result=await gateway.create(a);
    if(!result?.id||!result?.code)throw fail(502,'Não foi possível gerar o pagamento. Tente novamente com a mesma forma.');
    const field=metodo==='pix'?'pagbank_order_id':'stripe_checkout_session_id';
    const {rows}=await pool.query("UPDATE agendamentos_especialistas SET "+field+"=$2,v4_oferta_checkout_codigo=$3 WHERE id=$1 AND v4_oferta_meio=$4 AND ("+field+" IS NULL OR "+field+"=$2) RETURNING id",[a.id,result.id,result.code,metodo]);
    if(!rows.length)throw fail(409,'Pagamento em conferência.');
    res.json({ok:true,metodo,codigo:result.code,expira_em:a.v4_oferta_checkout_ate});
  }));
  let reconciling=false;
  async function reconciliar(){
    if(!enabled()||reconciling)return;
    reconciling=true;
    try{
      const {rows}=await pool.query("SELECT * FROM agendamentos_especialistas WHERE v4_solicitacao_id IS NOT NULL AND pagamento_status='pendente' AND status NOT IN ('cancelado','cancelada') AND v4_oferta_meio IS NOT NULL AND (pagbank_order_id IS NOT NULL OR stripe_checkout_session_id IS NOT NULL) ORDER BY id DESC LIMIT 50");
      for(const a of rows){try{
        const result=await gateway.status(a);
        if(result?.paid)await confirmar(a,result);
        else if(result?.expired)await pool.query("UPDATE agendamentos_especialistas SET status='cancelado' WHERE id=$1 AND pagamento_status='pendente' AND v4_oferta_meio=$2",[a.id,a.v4_oferta_meio]);
      }catch{}}
    }finally{reconciling=false;}
  }
  return {avisar,reconciliar};
}
