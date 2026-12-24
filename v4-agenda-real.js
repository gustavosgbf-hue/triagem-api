import {normalizarDisponibilidadeParaSalvar,validarHorarioReserva} from './agenda-slots.js';
const D=86400000,MIN=60000;
const dayRx=/^\d{4}-\d{2}-\d{2}$/;
const dataBR=t=>new Date(t-3*3600000).toISOString().slice(0,10);
const iso=t=>new Date(t).toISOString();
const bad=(error)=>({ok:false,error});
export function alterarAgendaAtual(raw,body,agora=Date.now()){
  const atual=normalizarDisponibilidadeParaSalvar(raw||[]);
  if(!atual.ok)return atual;
  const {acao,data,horarios}=body||{};
  const set=new Map(atual.slots.filter(s=>+new Date(s.iso)>agora).map(s=>[+new Date(s.iso),s.iso]));
  const valid=t=>validarHorarioReserva(new Date(t),{agora:new Date(agora)}).ok;
  if(acao==='adicionar'||acao==='remover'){
    if(!Array.isArray(horarios)||horarios.length<1||horarios.length>48||horarios.some(x=>typeof x!=='string'||x.length>40||!valid(+new Date(x))))return bad('Horários inválidos ou fora do limite.');
    for(const h of horarios){const t=+new Date(h);if(acao==='adicionar')set.set(t,iso(t));else set.delete(t);}
  }else if(acao==='repetir_dia'||acao==='fechar_dia'){
    if(typeof data!=='string'||!dayRx.test(data))return bad('Data inválida.');
    const a=Date.parse(data+'T00:00:00-03:00');
    if(!Number.isFinite(a)||dataBR(a)!==data||a+D<=agora||a>agora+90*D)return bad('Data fora da agenda.');
    const origem=[...set.keys()].filter(t=>dataBR(t)===data);
    if(acao==='repetir_dia'){
      // Snapshot ONLY the selected source day. No loop over generated results, no scheduled jobs.
      for(const t of origem){const dest=t+7*D;if(valid(dest))set.set(dest,iso(dest));}
    }else for(const t of origem)set.delete(t);
  }else return bad('Ação inválida.');
  return normalizarDisponibilidadeParaSalvar([...set.values()]);
}
// Blocks are separate from availability: reopening a day restores its authored slots.
export function diasBloqueadosV4(config,agora=Date.now()){
 const raw=config?.agenda_dias_bloqueados;
 if(!Array.isArray(raw))return [];
 return [...new Set(raw.slice(0,91).filter(x=>typeof x==='string'&&dayRx.test(x)).filter(x=>{
  const t=Date.parse(x+'T00:00:00-03:00');
  return Number.isFinite(t)&&dataBR(t)===x&&t+D>agora&&t<=agora+90*D;
 }))].sort();
}
export function filtrarBloqueiosV4(slots,config,agora=Date.now()){
 const days=new Set(diasBloqueadosV4(config,agora));
 return slots.filter(s=>{const t=+new Date(s?.iso??s);return Number.isFinite(t)&&!days.has(dataBR(t));});
}
export function alterarAgendaComBloqueios(raw,config,body,agora=Date.now()){
 const days=new Set(diasBloqueadosV4(config,agora));
 const a=body?.acao;
 if(['bloquear_dia','desbloquear_dia','fechar_dia'].includes(a)){
  const d=body?.data,t=typeof d==='string'&&dayRx.test(d)?Date.parse(d+'T00:00:00-03:00'):NaN;
  if(!Number.isFinite(t)||dataBR(t)!==d||t+D<=agora||t>agora+90*D)return bad('Data fora da agenda.');
  if(a==='desbloquear_dia')days.delete(d);else days.add(d);
  if(days.size>91)return bad('Limite de bloqueios atingido.');
  const r=normalizarDisponibilidadeParaSalvar(raw||[]);
  return r.ok?{...r,dias_bloqueados:[...days].sort()}:r;
 }
 if(a==='adicionar'&&Array.isArray(body.horarios)&&body.horarios.some(x=>Number.isFinite(+new Date(x))&&days.has(dataBR(+new Date(x)))))return bad('Desbloqueie o dia antes de adicionar horários.');
 if(a==='repetir_dia'&&typeof body.data==='string'&&dayRx.test(body.data)){
  const t=Date.parse(body.data+'T00:00:00-03:00');
  if(Number.isFinite(t)&&days.has(dataBR(t+7*D)))return bad('Desbloqueie o destino antes de repetir.');
 }
 const r=alterarAgendaAtual(raw,body,agora);
 return r.ok?{...r,dias_bloqueados:[...days].sort()}:r;
}
export function preferenciasV4(config){
 const p=config?.notificacoes_v4||{};
 return {email:p.email!==false,whatsapp:p.whatsapp===true,push:p.push===true};
}
// Optional clinician notifications honor account preferences; patient/admin confirmation is independent.
export async function avisarConfirmacaoMedicoV4(ag,sendMail){
 if(!preferenciasV4(ag.especialista_config).email||!ag.especialista_email)return false;
 const t=new Date(ag.horario_agendado);if(!Number.isFinite(+t))return false;
 const hora=t.toLocaleString('pt-BR',{timeZone:'America/Fortaleza',dateStyle:'short',timeStyle:'short'});
 const modo=ag.modalidade==='video'?'Videochamada + chat':'Chat';
 return sendMail({to:ag.especialista_email,subject:'ConsultaJá24h | Consulta confirmada',html:'<p>Uma consulta foi confirmada.</p><p><strong>'+hora+' (Brasília) · '+modo+'</strong></p><p>Confira os detalhes no <a href="https://painel.consultaja24h.com.br/">painel médico</a>.</p>',key:'confirmacao-v4-medico-'+ag.id});
}
export function registrarAgendaRealV4(app,{pool,authEspecialista,enabled,emailDisponivel=()=>true,previewAssistente,limiteAssistente=(_req,_res,next)=>next()}){
 const gate=(req,res,next)=>{res.set('Cache-Control','no-store');return enabled()?next():res.status(404).json({ok:false,error:'Agenda indisponível.'});};
 const readMed=(db,id,lock=false)=>db.query("SELECT disponibilidade,v4_config,(to_jsonb(especialistas)->>'v4_rqe_verificado_em') AS verificado FROM especialistas WHERE id=$1 AND ativo=true"+(lock?' FOR UPDATE':''),[id]);
 app.get('/api/especialista/v4/agenda',gate,authEspecialista,async(req,res)=>{
  try{
   const {rows}=await readMed(pool,req.especialistaId);
   if(!rows[0]?.verificado)return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});
   const r=normalizarDisponibilidadeParaSalvar(rows[0].disponibilidade||[]);
   if(!r.ok)return res.status(409).json(r);
   res.json({ok:true,disponibilidade:r.slots,dias_bloqueados:diasBloqueadosV4(rows[0].v4_config)});
  }catch{res.status(503).json({ok:false,error:'Agenda indisponível.'});}
 });
 app.post('/api/especialista/v4/agenda/assistente',gate,authEspecialista,limiteAssistente,async(req,res)=>{
  try{
   const {rows}=await readMed(pool,req.especialistaId);
   if(!rows[0]?.verificado)return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});
   if(!previewAssistente)return res.status(503).json({ok:false,error:'Assistente indisponível.'});
   const r=await previewAssistente({body:req.body,slots:rows[0].disponibilidade,config:rows[0].v4_config});
   return res.status(r.ok?200:r.status||400).json(r);
  }catch{return res.status(503).json({ok:false,error:'Assistente indisponível.'});}
 });
 const canais={email:true,whatsapp:false,push:false};
 const disponibilidadeCanais=()=>({...canais,email:!!emailDisponivel()});
 app.get('/api/especialista/v4/notificacoes',gate,authEspecialista,async(req,res)=>{
  try{
   const {rows}=await readMed(pool,req.especialistaId);
   if(!rows[0]?.verificado)return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});
   res.json({ok:true,preferencias:preferenciasV4(rows[0].v4_config),disponiveis:disponibilidadeCanais()});
  }catch{res.status(503).json({ok:false,error:'Preferências indisponíveis.'});}
 });
 app.patch('/api/especialista/v4/notificacoes',gate,authEspecialista,async(req,res)=>{
  const b=req.body;
  if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length===0||Object.keys(b).some(k=>!Object.hasOwn(canais,k)||typeof b[k]!=='boolean'))return res.status(400).json({ok:false,error:'Preferências inválidas.'});
  let db;
  try{
   db=await pool.connect();await db.query('BEGIN');
   const {rows}=await readMed(db,req.especialistaId,true);
   if(!rows[0]?.verificado){await db.query('ROLLBACK');return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});}
   const preferencias={...preferenciasV4(rows[0].v4_config),...b};
   await db.query("UPDATE especialistas SET v4_config=COALESCE(v4_config,'{}'::jsonb)||$1::jsonb WHERE id=$2",[JSON.stringify({notificacoes_v4:preferencias}),req.especialistaId]);
   await db.query('COMMIT');res.json({ok:true,preferencias,disponiveis:disponibilidadeCanais()});
  }catch{if(db)await db.query('ROLLBACK').catch(()=>{});res.status(503).json({ok:false,error:'Não foi possível salvar.'});}finally{db?.release();}
 });
 app.patch('/api/especialista/v4/agenda',gate,authEspecialista,async(req,res)=>{
  let db;
  try{
   db=await pool.connect();await db.query('BEGIN');
   const {rows}=await readMed(db,req.especialistaId,true);
   if(!rows[0]?.verificado){await db.query('ROLLBACK');return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});}
   const r=alterarAgendaComBloqueios(rows[0].disponibilidade,rows[0].v4_config,req.body);
   if(!r.ok){await db.query('ROLLBACK');return res.status(400).json(r);}
   await db.query("UPDATE especialistas SET disponibilidade=$1::jsonb,v4_config=COALESCE(v4_config,'{}'::jsonb)||$3::jsonb WHERE id=$2",[JSON.stringify(r.slots),req.especialistaId,JSON.stringify({agenda_dias_bloqueados:r.dias_bloqueados})]);await db.query('COMMIT');
   res.json({ok:true,disponibilidade:r.slots,dias_bloqueados:r.dias_bloqueados});
  }catch(e){if(db)await db.query('ROLLBACK').catch(()=>{});res.status(503).json({ok:false,error:'Não foi possível atualizar a agenda.'});}finally{db?.release();}
 });
 app.get('/api/especialista/v4/ganhos',gate,authEspecialista,async(req,res)=>{
  try{
   const {rows}=await pool.query("SELECT id,horario_agendado,modalidade,status,v4_repasse_centavos,valor_repasse FROM agendamentos_especialistas WHERE especialista_id=$1 AND pagamento_status='confirmado' AND status IN ('encerrada','encerrado','finalizada','finalizado','realizada','realizado','concluida','concluido') ORDER BY horario_agendado DESC LIMIT 200",[req.especialistaId]);
   res.json({ok:true,ganhos:rows.map(r=>({id:r.id,horario_agendado:r.horario_agendado,modalidade:r.modalidade,repasse_centavos:r.v4_repasse_centavos??(r.valor_repasse==null?null:Math.round(Number(r.valor_repasse)*100))}))});
  }catch{res.status(503).json({ok:false,error:'Ganhos indisponíveis.'});}
 });
}
