import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import {removerOcupados} from './agenda-slots.js';
import {validateRequest} from './especialista-solicitacoes.js';

const HOUR=3600000, MIN=60000;
export const MAX_OFERTAS_POR_SOLICITACAO=12;
const BASE='https://consultaja24h.com.br/especialistas/confirmar/';
const ADMIN='https://painel.consultaja24h.com.br/#solicitacoes-especialistas';
// Prazo para a paciente pagar depois que o médico aceita: quem só tem telefone depende de alguém (ou da Julie) avisar.
const PRAZO_TEL_MIN=Math.max(15,Number(process.env.V4_OFERTA_PRAZO_TEL_MIN||120));
const PRAZO_EMAIL_MIN=Math.max(15,Number(process.env.V4_OFERTA_PRAZO_EMAIL_MIN||60));
const PRAZO_CONVITE_MIN=15;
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
const reaisC=c=>'R$ '+(c/100).toFixed(2).replace('.',',');
const horaBR=iso=>new Date(iso).toLocaleTimeString('pt-BR',{timeZone:'America/Sao_Paulo',hour:'2-digit',minute:'2-digit'});
const diaBR=iso=>new Date(iso).toLocaleDateString('pt-BR',{timeZone:'America/Sao_Paulo',weekday:'long',day:'2-digit',month:'2-digit'});
const ESP_NOME={psiquiatria:'Psiquiatria',endocrinologia:'Endocrinologia',ginecologia:'Ginecologia',ortopedia:'Ortopedia'};
export function textoWhatsapp({primeiro,medico,valor,url}){
  return `Olá${primeiro?', '+primeiro:''}! Aqui é da ConsultaJá24h. ${medico.nome} (${ESP_NOME[medico.especialidade]||medico.especialidade}, CRM-${medico.uf} ${medico.crm}, RQE ${medico.rqe}) abriu horários para consulta por chat, no valor de ${reaisC(valor)}. Escolha o seu horário por este link pessoal: ${url}\nO horário só fica confirmado após o pagamento.`;
}
export function htmlConvite({primeiro,medico,valor,horarios,url,copia=false}){
  const e=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const ini=e(String(medico.nome||'').replace(/^Dra?\.?\s*/i,'').split(/\s+/).slice(0,2).map(x=>x[0]).join('').toUpperCase());
  const dias=[...new Set(horarios.map(h=>diaBR(h.iso)))];
  const chips=dias.map(d=>`<p style="margin:14px 0 6px;font-size:13px;color:#5d6d65;text-transform:none">${e(d.charAt(0).toUpperCase()+d.slice(1))}</p><div>${horarios.filter(h=>diaBR(h.iso)===d).map(h=>`<span style="display:inline-block;margin:0 6px 6px 0;padding:7px 12px;border-radius:10px;background:#eef6f1;color:#1f6e4d;font-weight:600;font-size:14px">${e(horaBR(h.iso))}</span>`).join('')}</div>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"></head>
<body style="margin:0;background:#f2f5f2;font-family:Outfit,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#14241c">
<div style="display:none;max-height:0;overflow:hidden">${e(medico.nome)} abriu horários para você. Escolha o seu.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f5f2"><tr><td align="center" style="padding:28px 14px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px">
<tr><td style="padding:0 6px 18px;font-size:21px;font-weight:600;letter-spacing:-.5px">Consulta<span style="color:#22b573">Já</span><span style="color:#5d6d65;font-weight:400">24h</span></td></tr>
${copia?'<tr><td style="padding:0 6px 12px;font-size:13px;color:#8a5d0c">Cópia de conferência. O link abaixo só mostra a página; a escolha fica desativada.</td></tr>':''}
<tr><td style="background:#ffffff;border-radius:24px;padding:28px 24px">
<p style="margin:0 0 6px;font-size:15px;color:#5d6d65">Olá${primeiro?', '+e(primeiro):''}</p>
<h1 style="margin:0 0 18px;font-size:24px;line-height:1.2;font-weight:600;letter-spacing:-.5px">Seu especialista abriu horários para você</h1>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef6f1;border-radius:18px"><tr><td style="padding:16px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:52px;vertical-align:middle">${medico.foto_url?`<img src="${e(medico.foto_url)}" width="48" height="48" alt="" style="display:block;border-radius:50%;object-fit:cover">`:`<div style="width:48px;height:48px;border-radius:50%;background:#d6ebde;color:#1f6e4d;font-weight:600;font-size:16px;line-height:48px;text-align:center">${ini}</div>`}</td>
<td style="padding-left:12px;vertical-align:middle"><div style="font-size:16px;font-weight:600">${e(medico.nome)}</div><div style="font-size:13px;color:#5d6d65">${e(ESP_NOME[medico.especialidade]||medico.especialidade)} · CRM-${e(medico.uf)} ${e(medico.crm)} · RQE ${e(medico.rqe)}</div><div style="font-size:12px;color:#1f6e4d;margin-top:3px">Registro verificado no CFM</div></td>
</tr></table></td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px"><tr><td style="font-size:14px;color:#5d6d65">Consulta por chat</td><td align="right" style="font-size:18px;font-weight:600">${reaisC(valor)}</td></tr></table>
${chips?`<div style="margin-top:8px">${chips}</div>`:''}
<p style="margin:14px 0 0;font-size:13px;color:#5d6d65">Horários de Brasília. Quem pagar primeiro garante o horário.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px"><tr><td align="center" style="border-radius:14px;background:#1f6e4d"><a href="${e(url)}" style="display:block;padding:15px 18px;color:#f3fbf6;font-size:16px;font-weight:600;text-decoration:none">Escolher meu horário</a></td></tr></table>
<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#5d6d65">O link é pessoal. Ao escolher, o horário fica reservado por 15 minutos para o pagamento por Pix ou cartão. A consulta só é confirmada após o pagamento.</p>
</td></tr>
<tr><td style="padding:16px 6px;font-size:12px;color:#7a8a82;line-height:1.5">Você recebeu este e-mail porque pediu atendimento com especialista na ConsultaJá24h. Se não foi você, ignore esta mensagem.</td></tr>
</table></td></tr></table></body></html>`;
}
export function registrarOfertasEspecialistas(app,{pool,authEspecialista,checkAdmin,secret,reservarSlotAtomico,slots,ocupados,duracaoMin=60,conflito,config,preco,sendMail,gateway,confirmar,enabled=()=>false,reservaDireta=()=>false,now=Date.now,limiter,whatsapp=null}){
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
    const porEmail=emailRx.test(contato);
    const primeiro=String(a.paciente_nome||'').trim().split(/\s+/)[0]||'';
    const quando=fmt(a.horario_agendado), ate=fmt(a.v4_oferta_expira_em);
    // Telefone: a Julie tenta primeiro (só com template aprovado e chave ligada); se não der, vira aviso manual para o admin.
    let viaWhats=false;
    if(!porEmail&&whatsapp){try{viaWhats=(await whatsapp({telefone:contato,primeiro,medico:a.especialista_nome,quando,ate,token:sign(a)}))===true;}catch{viaWhats=false;}}
    const texto=`Olá${primeiro?', '+primeiro:''}! Aqui é da ConsultaJá24h. ${a.especialista_nome} reservou um horário para sua consulta por chat: ${quando} (Brasília). Para confirmar, é só preencher seus dados e pagar por este link até ${ate}: ${url}`;
    const fone=String(contato||'').replace(/\D/g,'');
    const wa='https://wa.me/'+(fone.length<=11?'55'+fone:fone)+'?text='+encodeURIComponent(texto);
    const blocoManual=porEmail||viaWhats?'':'<p><strong>A paciente só tem telefone e ainda não foi avisada.</strong> Mande o link no WhatsApp até '+safe(ate)+':</p><p><a href="'+wa+'">Abrir conversa com a mensagem pronta</a></p><p style="white-space:pre-wrap;background:#f4f4f4;padding:10px;border-radius:8px">'+safe(texto)+'</p>';
    const tasks=[
      sendMail({to:'gustavosgbf@gmail.com',subject:porEmail||viaWhats?'ConsultaJá24h | Horário aceito':'ConsultaJá24h | Avisar paciente no WhatsApp',html:'<p>Um especialista aceitou um horário: '+safe(quando)+' (Brasília).</p>'+blocoManual+'<p>Confira o pagamento no <a href="'+ADMIN+'">painel administrativo</a>.</p>',key:'oferta-admin-'+a.v4_oferta_nonce}),
      porEmail?sendMail({to:contato,subject:'ConsultaJá24h | Horário disponível',html:'<p>O profissional disponibilizou um horário para seu atendimento.</p><p><strong>'+safe(quando)+' (Brasília)</strong></p><p>Confirme os dados e escolha o pagamento para reservar sua consulta. O horário ainda não está confirmado.</p><p><a href="'+url+'">Confirmar horário e pagar</a></p><p>O link para iniciar o pagamento expira às '+safe(ate)+'.</p>',key:'oferta-paciente-'+a.v4_oferta_nonce}):Promise.resolve(false)
    ];
    const [adminR,pacR]=await Promise.allSettled(tasks);
    const admin=adminR.status==='fulfilled'&&adminR.value===true?'enviada':'falha';
    const pac=viaWhats?'whatsapp':!porEmail?'manual':pacR.status==='fulfilled'&&pacR.value===true?'enviada':'falha';
    await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_aviso_admin=$2,v4_oferta_aviso_paciente=$3 WHERE id=$1",[a.id,admin,pac]);
    return {admin,paciente:pac};
  }
  // Reserva atômica da oferta (usada pelo médico no painel e pela paciente no convite com escolha de horário).
  async function criarOferta(m,id,horario,{convite=false}={}){
    return await reservarSlotAtomico('especialistas',m.id,horario.toISOString(),async db=>{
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
      const prazo=convite?PRAZO_CONVITE_MIN:emailRx.test(s.contato)?PRAZO_EMAIL_MIN:PRAZO_TEL_MIN;
      const exp=new Date(Math.min(now()+prazo*MIN,+horario-35*MIN));
      const {rows}=await db.query("INSERT INTO agendamentos_especialistas (especialista_id,especialista_nome,especialidade,paciente_nome,paciente_email,paciente_tel,horario_agendado,valor_cobrado,modalidade,v4_preco_config,v4_solicitacao_id,v4_oferta_nonce,v4_oferta_expira_em,v4_oferta_aviso_admin,v4_oferta_aviso_paciente) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'chat',$9,$10,$11,$12,'pendente','pendente') RETURNING *",[m.id,current.nome_exibicao,current.especialidade,s.nome,emailRx.test(s.contato)?s.contato:'',emailRx.test(s.contato)?'':s.contato,horario.toISOString(),preco(cfg,'chat')/100,JSON.stringify(cfg),s.id,randomUUID(),exp]);
      return {...rows[0],contato:s.contato};
    });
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
    const resv=await criarOferta(m,id,horario);
    if(resv.conflito)throw fail(409,'Horário ocupado. Escolha outro.');
    const a=resv.row;
    let avisos={admin:'pendente',paciente:'pendente'};
    try{avisos=await avisar(a);}catch{}
    res.json({ok:true,horario:a.horario_agendado,expira_em:a.v4_oferta_expira_em,avisos});
  }));

  // ── Convite com escolha de horário ─────────────────────────────────
  // O médico publica a agenda; a paciente recebe um link individual e escolhe. A escolha cria a mesma oferta
  // (reserva atômica, preço congelado, 15 min para iniciar o pagamento) e segue para o checkout V4 existente.
  const signConvite=(sol,esp,preview=false)=>jwt.sign({tipo:'v4-convite',sol,esp,...(preview?{preview:true}:{})},secret,{expiresIn:'2d'});
  function decodeConvite(token){
    try{const d=jwt.verify(String(token||''),secret,{algorithms:['HS256']});if(d.tipo==='v4-convite'&&uuid.test(d.sol)&&Number.isInteger(d.esp))return d;}catch{}
    throw fail(404,'Convite inválido ou expirado.');
  }
  const CONVITE=BASE.replace('/especialistas/confirmar/','/especialistas/escolher/');
  async function estadoConvite(d){
    const m=await medico(pool,d.esp);
    if(m.visivel!==true)throw fail(410,'Este profissional não está recebendo novos agendamentos.');
    const {rows:sr}=await pool.query("SELECT id,status,especialidade,modalidade,especialista_id,COALESCE((to_jsonb(solicitacoes_especialistas)->>'imediato')::boolean,false) AS imediato FROM solicitacoes_especialistas WHERE id=$1",[d.sol]);
    const s=sr[0];
    if(!s||s.status==='encerrada'||s.modalidade!=='chat'||s.especialidade!==especialidadeOfertaV4(m.especialidade)||(s.especialista_id!=null&&Number(s.especialista_id)!==m.id))throw fail(410,'Este convite não está mais disponível.');
    const {rows:at}=await pool.query("SELECT * FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada') ORDER BY id DESC LIMIT 1",[d.sol]);
    const atual=at[0]&&(at[0].pagamento_status==='confirmado'||at[0].v4_oferta_meio||+new Date(at[0].v4_oferta_expira_em)>now())?at[0]:null;
    const range=slots(m).filter(x=>+new Date(x)>now()+40*MIN&&+new Date(x)<now()+7*24*HOUR).slice(0,50).map(x=>new Date(x));
    let livres=new Set();
    if(range.length&&ocupados){const oc=await ocupados(m,range[0],range.at(-1));livres=new Set(removerOcupados(range,oc,duracaoMin).map(x=>+x));}
    else for(const x of range)if(!await conflito(pool,'especialistas',m.id,x.toISOString()))livres.add(+x);
    const {rows:perfil}=await pool.query("SELECT foto_url,bio FROM especialistas WHERE id=$1",[m.id]);
    const cfg=config(m);
    return {m,s,atual,medico:{nome:m.nome_exibicao,especialidade:m.especialidade,crm:m.crm,uf:m.uf,rqe:m.rqe,foto_url:/^https:\/\/arquivos\.consultaja24h\.com\.br\/especialistas\//.test(perfil[0]?.foto_url||'')?perfil[0].foto_url:null,bio:perfil[0]?.bio||''},
      valor_centavos:preco(cfg,'chat'),horarios:range.map(x=>({iso:x.toISOString(),livre:livres.has(+x)}))};
  }
  app.post('/api/especialistas/v4/convite/consultar',noStore,limit,wrap(async(req,res)=>{
    const d=decodeConvite(req.body?.token),e=await estadoConvite(d);
    const out={ok:true,preview:!!d.preview,medico:e.medico,modalidade:'chat',valor_centavos:e.valor_centavos,horarios:e.horarios};
    if(e.atual&&!d.preview){
      out.estado=e.atual.pagamento_status==='confirmado'?'confirmada':'reservada';out.horario=e.atual.horario_agendado;
      if(Number(e.atual.especialista_id)===e.m.id&&out.estado==='reservada')out.oferta_token=sign(e.atual);
    }else out.estado='escolher';
    res.json(out);
  }));
  app.post('/api/especialistas/v4/convite/reservar',noStore,limit,wrap(async(req,res)=>{
    const d=decodeConvite(req.body?.token);
    if(d.preview)throw fail(403,'Este é um link de visualização. A escolha está desativada.');
    const horario=new Date(req.body?.horario);
    if(!Number.isFinite(+horario)||+horario%MIN!==0||+horario<now()+40*MIN)throw fail(400,'Escolha um horário com pelo menos 40 minutos de antecedência.');
    if(!['pix','cartao'].some(x=>gateway.ready(x)))throw fail(503,'Pagamento temporariamente indisponível.');
    const e=await estadoConvite(d);
    // Mesmo pedido clicando de novo: devolve a reserva que já existe (sem segunda oferta).
    if(e.atual){
      if(e.atual.pagamento_status==='confirmado')return res.json({ok:true,estado:'confirmada'});
      if(Number(e.atual.especialista_id)===e.m.id)return res.json({ok:true,estado:'reservada',horario:e.atual.horario_agendado,oferta_token:sign(e.atual)});
      throw fail(409,'Este pedido já está em andamento com outro profissional.');
    }
    const resv=await criarOferta(e.m,d.sol,horario,{convite:true});
    if(resv.conflito)throw fail(409,'Este horário acabou de ser reservado. Escolha outro.');
    const a=resv.row;
    sendMail({to:'gustavosgbf@gmail.com',subject:'ConsultaJá24h | Horário escolhido pelo convite',html:'<p>Uma paciente escolheu '+safe(fmt(a.horario_agendado))+' (Brasília) pelo convite. Aguardando pagamento.</p>',key:'convite-admin-'+a.v4_oferta_nonce}).catch(()=>{});
    await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_aviso_paciente='convite' WHERE id=$1",[a.id]).catch(()=>{});
    res.json({ok:true,estado:'reservada',horario:a.horario_agendado,expira_em:a.v4_oferta_expira_em,oferta_token:sign(a)});
  }));
  // ── Agenda pública (landing /especialistas/) ───────────────────────
  // Mesma oferta do convite: a paciente escolhe um horário real, a reserva é atômica, o preço fica congelado
  // e o pagamento segue no checkout V4 existente. Desligado até ESPECIALISTAS_V4_RESERVA_DIRETA=1.
  const gateDireta=(req,res,next)=>{if(!reservaDireta())return res.status(404).json({ok:false,error:'Agendamento direto ainda indisponível.'});next();};
  async function agendaPublica(id){
    if(!Number.isInteger(id)||id<1)throw fail(404,'Especialista indisponível.');
    const m=await medico(pool,id);
    if(m.visivel!==true)throw fail(404,'Especialista indisponível.');
    const range=slots(m).filter(x=>+new Date(x)>now()+40*MIN&&+new Date(x)<now()+7*24*HOUR).slice(0,50).map(x=>new Date(x));
    let livres=[];
    if(range.length&&ocupados){const oc=await ocupados(m,range[0],range.at(-1));livres=removerOcupados(range,oc,duracaoMin);}
    else for(const x of range)if(!await conflito(pool,'especialistas',m.id,x.toISOString()))livres.push(x);
    return {m,valor_centavos:preco(config(m),'chat'),horarios:livres.map(x=>x.toISOString())};
  }
  app.get('/api/especialistas/v4/agenda/:id',noStore,gateDireta,limit,wrap(async(req,res)=>{
    const a=await agendaPublica(Number(req.params.id));
    res.json({ok:true,especialista_id:a.m.id,modalidade:'chat',valor_centavos:a.valor_centavos,metodos_disponiveis:['pix','cartao'].filter(x=>gateway.ready(x)),horarios:a.horarios});
  }));
  app.post('/api/especialistas/v4/agenda/reservar',noStore,gateDireta,limit,wrap(async(req,res)=>{
    const b=req.body||{},id=Number(b.especialista_id),horario=new Date(b.horario);
    if(!Number.isFinite(+horario)||+horario%MIN!==0||+horario<now()+40*MIN||+horario>now()+7*24*HOUR)throw fail(400,'Escolha um horário com pelo menos 40 minutos de antecedência.');
    if(!['pix','cartao'].some(x=>gateway.ready(x)))throw fail(503,'Pagamento temporariamente indisponível.');
    const a=await agendaPublica(id);
    const data=validateRequest({especialidade:especialidadeOfertaV4(a.m.especialidade),modalidade:'chat',nome:b.nome,contato:b.contato,preferencia:'qualquer',consentimento:b.consentimento,request_id:b.request_id,especialista_id:a.m.id});
    if(!data)throw fail(400,'Confira nome, contato e o consentimento.');
    const existe=(await pool.query("SELECT 1 FROM solicitacoes_especialistas WHERE id=$1",[data.id])).rowCount>0;
    if(!existe&&!a.horarios.some(x=>+new Date(x)===+horario))throw fail(409,'Este horário acabou de ser reservado. Escolha outro.');
    const ins=existe?{rowCount:0}:await pool.query("INSERT INTO solicitacoes_especialistas (id,especialidade,modalidade,nome,contato,preferencia,consentimento,especialista_id) VALUES ($1,$2,'chat',$3,$4,'qualquer',true,$5) ON CONFLICT(id) DO NOTHING RETURNING id",[data.id,data.especialidade,data.nome,data.contato,data.especialista_id]);
    if(!ins.rowCount){
      // Repetição do mesmo envio (duplo clique, rede): só aceita se for a mesma pessoa e o mesmo profissional.
      const ex=await pool.query("SELECT id FROM solicitacoes_especialistas WHERE id=$1 AND nome=$2 AND contato=$3 AND especialista_id=$4",[data.id,data.nome,data.contato,data.especialista_id]);
      if(!ex.rowCount)throw fail(409,'Protocolo já utilizado.');
      const {rows:at}=await pool.query("SELECT * FROM agendamentos_especialistas WHERE v4_solicitacao_id=$1 AND status NOT IN ('cancelado','cancelada') ORDER BY id DESC LIMIT 1",[data.id]);
      const atual=at[0]&&(at[0].pagamento_status==='confirmado'||at[0].v4_oferta_meio||+new Date(at[0].v4_oferta_expira_em)>now())?at[0]:null;
      if(atual){
        if(atual.pagamento_status==='confirmado')return res.json({ok:true,estado:'confirmada'});
        return res.json({ok:true,estado:'reservada',horario:atual.horario_agendado,expira_em:atual.v4_oferta_expira_em,oferta_token:sign(atual)});
      }
    }
    const resv=await criarOferta(a.m,data.id,horario,{convite:true});
    if(resv.conflito)throw fail(409,'Este horário acabou de ser reservado. Escolha outro.');
    const r=resv.row;
    sendMail({to:'gustavosgbf@gmail.com',subject:'ConsultaJá24h | Horário reservado pela página de especialistas',html:'<p>Uma paciente reservou '+safe(fmt(r.horario_agendado))+' (Brasília) pela página de especialistas. Aguardando pagamento.</p><p>Acompanhe no <a href="'+ADMIN+'">painel administrativo</a>.</p>',key:'agenda-admin-'+r.v4_oferta_nonce}).catch(()=>{});
    await pool.query("UPDATE agendamentos_especialistas SET v4_oferta_aviso_paciente='landing' WHERE id=$1",[r.id]).catch(()=>{});
    res.json({ok:true,estado:'reservada',horario:r.horario_agendado,expira_em:r.v4_oferta_expira_em,oferta_token:sign(r)});
  }));

  // Admin: gera e envia convites individuais (sem CC). Telefone: devolve a mensagem para envio manual pelo WhatsApp.
  app.post('/api/admin/especialistas/v4/convites',noStore,admin,wrap(async(req,res)=>{
    const esp=Number(req.body?.especialista_id),ids=Array.isArray(req.body?.solicitacoes)?req.body.solicitacoes.filter(x=>uuid.test(x)).slice(0,20):[];
    const enviar=req.body?.enviar===true,copia=String(req.body?.copia_para||'').trim().toLowerCase();
    if(!Number.isInteger(esp)||!ids.length)throw fail(400,'Informe o especialista e as solicitações.');
    const out=[];
    for(const id of ids){
      try{
        const d={sol:id,esp},e=await estadoConvite(d);
        if(e.atual){out.push({solicitacao_id:id,estado:'ja_em_andamento'});continue;}
        const {rows}=await pool.query("SELECT nome,contato FROM solicitacoes_especialistas WHERE id=$1",[id]);
        const s=rows[0],url=CONVITE+'#'+signConvite(id,esp),primeiro=String(s.nome||'').trim().split(/\s+/)[0]||'';
        const html=htmlConvite({primeiro,medico:e.medico,valor:e.valor_centavos,horarios:e.horarios.filter(h=>h.livre),url});
        const item={solicitacao_id:id,canal:emailRx.test(s.contato)?'email':'whatsapp'};
        if(item.canal==='whatsapp')item.whatsapp=textoWhatsapp({primeiro,medico:e.medico,valor:e.valor_centavos,url});
        if(enviar&&item.canal==='email'){
          item.enviado=await sendMail({to:s.contato,subject:'Seu horário com '+e.medico.nome+' | ConsultaJá24h',html,key:'convite-'+id+'-'+esp}).then(x=>x===true).catch(()=>false);
          if(item.enviado)await pool.query("UPDATE solicitacoes_especialistas SET status=CASE WHEN status='pendente' THEN 'em_contato' ELSE status END,updated_at=NOW() WHERE id=$1",[id]).catch(()=>{});
        }
        if(enviar&&emailRx.test(copia)){
          const prev=htmlConvite({primeiro:'Paciente',medico:e.medico,valor:e.valor_centavos,horarios:e.horarios.filter(h=>h.livre),url:CONVITE+'#'+signConvite(id,esp,true),copia:true});
          item.copia=await sendMail({to:copia,subject:'[Cópia] Convite '+(item.canal==='email'?'por e-mail':'para WhatsApp')+' com '+e.medico.nome,html:prev,key:'convite-copia-'+id+'-'+esp}).then(x=>x===true).catch(()=>false);
        }
        if(!enviar)item.link=url;
        out.push(item);
      }catch(err){out.push({solicitacao_id:id,erro:err.message});}
    }
    res.json({ok:true,convites:out});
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
