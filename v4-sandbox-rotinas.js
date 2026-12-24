import {estadoSandboxModalidades,alterarSandboxModalidades} from './v4-sandbox-modalidades.js';
const D=86400000,M=60000,H=60*M,MAX=2000;
const norm=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const bad=error=>({ok:false,error,status:400});
const day=t=>new Date(t-3*H).toISOString().slice(0,10);
const ts=s=>+new Date(typeof s==='string'?s:s?.iso);
const date=s=>{if(typeof s!=='string'||!/^\d{4}-\d\d-\d\d$/.test(s))return NaN;const x=Date.parse(s+'T00:00:00-03:00');return Number.isFinite(x)&&day(x)===s?x:NaN;};
const modes=['chat','video'];
function words(s){const map={um:1,uma:1,dois:2,duas:2,tres:3,quatro:4,cinco:5,seis:6,sete:7,oito:8,nove:9,dez:10,onze:11,doze:12,quinze:15,trinta:30,noventa:90};return s.replace(/\b(um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|quinze|trinta|noventa)\b/g,x=>String(map[x]));}
const safe=t=>t.length>=4&&t.length<=160&&!/@|\b(cpf|paciente|diagnostico|telefone|prontuario|nao|sem|cancelar)\b|\d{8,}/.test(t);
export function previewRecorrencia({body,row,agora=Date.now()}){
 if(!body||Object.keys(body).some(k=>!['texto','data'].includes(k)))return bad('Informe a semana e a repetição.');
 const t=words(norm(body.texto)),d=date(body.data);
 if(!safe(t)||!Number.isFinite(d)||d<date(day(agora))||d>agora+90*D)return bad('Escolha uma semana atual ou futura e informe a duração.');
 const cadence=t.match(/\ba cada\s+(\d{1,2})\s*(dias?|semanas?)\b/);
 let passo=cadence?Number(cadence[1])*(cadence[2].startsWith('semana')?7:1):/\b(quinzenal|quinzenalmente)\b/.test(t)?14:/\b(semanal|semanalmente|toda semana)\b/.test(t)?7:0;
 const dur=t.match(/\b(?:por|durante)\s+(\d{1,2})\s*(dias?|semanas?|mes|meses)\b/);
 const duracao=dur?Number(dur[1])*(dur[2].startsWith('semana')?7:dur[2].startsWith('mes')?30:1):0;
 if(passo<7||passo>30||duracao<passo||duracao>90)return bad('Ex.: a cada 15 dias por 3 meses. Intervalo de 7–30 dias e duração máxima de 90 dias.');
 const week=d-((new Date(d+12*H).getUTCDay()+6)%7)*D,weekEnd=week+7*D;
 const state=estadoSandboxModalidades(row,agora);if(!state.ok)return state;
 const source={chat:state.disponibilidade.map(ts).filter(x=>x>=week&&x<weekEnd&&!state.dias_bloqueados.includes(day(x))),video:state.disponibilidade_video.map(ts).filter(x=>x>=week&&x<weekEnd&&!state.dias_bloqueados.includes(day(x)))};
 if(!source.chat.length&&!source.video.length)return bad('Abra e aplique horários nesta semana antes de repeti-los.');
 const result={chat:new Set(),video:new Set()},existing={chat:new Set(state.disponibilidade.map(ts)),video:new Set(state.disponibilidade_video.map(ts))};
 let truncated=false;
 for(let n=passo;n<=duracao;n+=passo)for(const mode of modes)for(const v of source[mode]){
  const x=v+n*D;if(x>agora+90*D){truncated=true;continue;}if(x<=agora||existing[mode].has(x))continue;
  if(state.dias_bloqueados.includes(day(x)))return bad('A repetição inclui um dia bloqueado. Desbloqueie-o ou escolha outra duração.');
  result[mode].add(new Date(x).toISOString());
  if(result.chat.size+result.video.size>MAX)return bad('Limite total de 2.000 horários.');
 }
 const grupos=modes.map(modalidade=>({modalidade,horarios:[...result[modalidade]].sort()})).filter(g=>g.horarios.length);
 if(!grupos.length)return bad('Nenhum novo horário dentro dos próximos 90 dias.');
 const valid=alterarSandboxModalidades(row,{acao:'adicionar_recorrencia',grupos},agora);if(!valid.ok)return valid;
 return {ok:true,grupos,origem:'regra',passo_dias:passo,duracao_dias:duracao,limite90:truncated,semana_inicio:day(week)};
}
export function estadoImediato(row,agora=Date.now()){
 const obj=row?.imediato||{};return Object.fromEntries(modes.filter(m=>typeof obj[m]==='string'&&Number.isFinite(ts(obj[m]))&&ts(obj[m])>agora).map(m=>[m,obj[m]]));
}
export function previewImediato({body,agora=Date.now()}){
 if(!body||Object.keys(body).some(k=>k!=='texto'))return bad('Informe modalidade e duração.');
 const t=words(norm(body.texto));
 if(!safe(t))return bad('Informe somente modalidade e duração.');
 const names=[...new Set([...t.matchAll(/\b(chat|videochamada|video)\b/g)].map(m=>m[1]==='chat'?'chat':'video'))];
 const m=t.match(/\b(?:por|durante)\s+(\d{1,3})\s*(horas?|h|minutos?|min)\b/);
 const min=m?Number(m[1])*(m[2].startsWith('h')?60:1):0;
 if(names.length!==1||min<15||min>720)return bad('Ex.: disponível para chat agora por 2 horas. De 15 minutos a 12 horas por modalidade.');
 if(!/\b(agora|imediato|imediata|disponivel)\b/.test(t))return bad('Informe disponibilidade imediata.');
 return {ok:true,modalidade:names[0],minutos:min,ate:new Date(agora+min*M).toISOString()};
}
export function alterarImediato(row,body,agora=Date.now()){
 if(!body||!modes.includes(body.modalidade))return bad('Modalidade inválida.');
 const r=estadoImediato(row,agora);
 if(body.acao==='encerrar_imediato'&&Object.keys(body).every(k=>['acao','modalidade'].includes(k))){delete r[body.modalidade];return {ok:true,imediato:r};}
 if(body.acao!=='imediato'||Object.keys(body).some(k=>!['acao','modalidade','ate'].includes(k))||typeof body.ate!=='string'||!Number.isFinite(ts(body.ate))||ts(body.ate)<=agora||ts(body.ate)>agora+12*H)return bad('Validade imediata inválida.');
 r[body.modalidade]=new Date(body.ate).toISOString();return {ok:true,imediato:r};
}
