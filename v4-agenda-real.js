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
export function registrarAgendaRealV4(app,{pool,authEspecialista,enabled}){
 const gate=(req,res,next)=>enabled()?next():res.status(404).json({ok:false,error:'Agenda indisponível.'});
 app.patch('/api/especialista/v4/agenda',gate,authEspecialista,async(req,res)=>{
  let db;
  try{
   db=await pool.connect();await db.query('BEGIN');
   const {rows}=await db.query("SELECT disponibilidade,(to_jsonb(especialistas)->>'v4_rqe_verificado_em') AS verificado FROM especialistas WHERE id=$1 AND ativo=true FOR UPDATE",[req.especialistaId]);
   if(!rows[0]?.verificado){await db.query('ROLLBACK');return res.status(403).json({ok:false,error:'Credenciamento V4 necessário.'});}
   const r=alterarAgendaAtual(rows[0].disponibilidade,req.body);
   if(!r.ok){await db.query('ROLLBACK');return res.status(400).json(r);}
   await db.query('UPDATE especialistas SET disponibilidade=$1::jsonb WHERE id=$2',[JSON.stringify(r.slots),req.especialistaId]);await db.query('COMMIT');
   res.json({ok:true,disponibilidade:r.slots});
  }catch(e){if(db)await db.query('ROLLBACK').catch(()=>{});res.status(503).json({ok:false,error:'Não foi possível atualizar a agenda.'});}finally{db?.release();}
 });
 app.get('/api/especialista/v4/ganhos',gate,authEspecialista,async(req,res)=>{
  try{
   const {rows}=await pool.query("SELECT id,horario_agendado,modalidade,status,v4_repasse_centavos,valor_repasse FROM agendamentos_especialistas WHERE especialista_id=$1 AND pagamento_status='confirmado' AND status IN ('encerrada','encerrado','finalizada','finalizado','realizada','realizado','concluida','concluido') ORDER BY horario_agendado DESC LIMIT 200",[req.especialistaId]);
   res.json({ok:true,ganhos:rows.map(r=>({id:r.id,horario_agendado:r.horario_agendado,modalidade:r.modalidade,repasse_centavos:r.v4_repasse_centavos??(r.valor_repasse==null?null:Math.round(Number(r.valor_repasse)*100))}))});
  }catch{res.status(503).json({ok:false,error:'Ganhos indisponíveis.'});}
 });
}
