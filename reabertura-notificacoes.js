import { garantirSchemaReabertura } from './reabertura.js';
const SITE='https://consultaja24h.com.br';
const PANEL='https://painel.consultaja24h.com.br';
const validEmail=v=>typeof v==='string' && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v.trim());
const normalize=v=>String(v||'').replace(/\D/g,'');
export function criarNotificacoesReabertura({pool,acesso,fetchImpl=fetch,webPush,adminEmail,env=process.env}){
 const cols=new Set(['medico_email_estado','admin_solicitacao_email_estado','admin_decisao_email_estado','paciente_email_estado','paciente_push_estado','paciente_web_push_estado']);
 async function claim(id,col){if(!cols.has(col))throw new Error('canal inválido'); const r=await pool.query(`UPDATE atendimento_reaberturas SET ${col}='enviando' WHERE atendimento_id=$1 AND ${col}='pendente' RETURNING atendimento_id`,[id]);return r.rowCount>0;}
 async function finish(id,col,status){if(!cols.has(col))throw new Error('canal inválido');await pool.query(`UPDATE atendimento_reaberturas SET ${col}=$2 WHERE atendimento_id=$1 AND ${col}='enviando'`,[id,status]);}
 async function canal(id,col,fn){if(!await claim(id,col))return;let state='falhou';try{state=await fn();}catch{}finally{await finish(id,col,state);}}
 async function resend(email,subject,text,key){
   if(!validEmail(email)||!env.RESEND_API_KEY)return 'sem_destino';
   const r=await fetchImpl('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from:env.RESEND_DEFAULT_FROM||'ConsultaJá24h <contato@consultaja24h.com.br>',to:[email],subject,text})});
   return r.ok?'enviado':'falhou';
 }
 async function vinculo(id){const {rows}=await pool.query(`SELECT f.id,f.medico_id,f.conta_paciente_id,f.tel,f.cpf,f.pagador_cpf,f.email AS paciente_email,m.email AS medico_email,r.estado,r.solicitada_em,r.decidida_em,r.fechada_em,r.prazo_em FROM atendimento_reaberturas r JOIN fila_atendimentos f ON f.id=r.atendimento_id JOIN medicos m ON m.id=f.medico_id AND m.ativo=TRUE WHERE r.atendimento_id=$1 AND r.medico_id=f.medico_id AND f.status='encerrado' AND f.tipo='chat' AND COALESCE(f.categoria_atendimento,'clinico')='clinico' AND f.pagamento_status='confirmado' AND COALESCE(f.reembolso_status,'')=''`,[id]);return rows[0];}
 async function paciente(at){
   if(at.conta_paciente_id){const {rows}=await pool.query('SELECT id,email,cpf,tel FROM pacientes WHERE id=$1 LIMIT 1',[at.conta_paciente_id]);return rows[0];}
   const cpf=normalize(at.cpf),pagador=normalize(at.pagador_cpf),tel=normalize(at.tel).slice(-11);
   if(tel.length<10||![cpf,pagador].some(x=>x.length===11))return null;
   const {rows}=await pool.query(`SELECT id,email,cpf,tel FROM pacientes WHERE RIGHT(regexp_replace(COALESCE(tel,''),'\\D','','g'),11)=$1 AND (regexp_replace(COALESCE(cpf,''),'\\D','','g')=ANY($2::text[])) LIMIT 2`,[tel,[cpf,pagador].filter(x=>x.length===11)]);
   return rows.length===1?rows[0]:null;
 }
 async function notificarMedico({pedido}){
   const id=Number(pedido.atendimento_id);
   await canal(id,'medico_email_estado',async()=>{
     const at=await vinculo(id);if(!at||at.estado!=='pendente'||new Date(at.prazo_em)<=new Date())return 'sem_destino';
     return resend(at.medico_email,'Nova solicitação de acompanhamento','Você recebeu uma solicitação de reabertura de um atendimento sob sua responsabilidade. Entre no painel para revisar e decidir.\n'+PANEL+'/?src=reabertura&atendimento='+id,'cj24-reabertura-medico-'+id);
   });
 }
 async function notificarAdmin({pedido,evento}){
   const id=Number(pedido.atendimento_id);
   if(!['solicitacao','decisao'].includes(evento))return;
   const col=evento==='solicitacao'?'admin_solicitacao_email_estado':'admin_decisao_email_estado';
   await canal(id,col,async()=>{
     if(!validEmail(adminEmail))return 'sem_destino';
     const {rows}=await pool.query(`SELECT r.estado,m.email AS medico_email FROM atendimento_reaberturas r LEFT JOIN medicos m ON m.id=r.medico_id WHERE r.atendimento_id=$1`,[id]);
     if(!rows.length)return 'sem_destino';
     if(evento==='solicitacao'&&String(rows[0].medico_email||'').trim().toLowerCase()===String(adminEmail).trim().toLowerCase())return 'mesmo_destino';
     if(evento==='decisao'&&!['aceita','recusada'].includes(rows[0].estado))return 'sem_destino';
     const body=evento==='solicitacao'?'Uma solicitação de reabertura foi registrada. Consulte a seção administrativa do painel.':'Uma solicitação de reabertura recebeu decisão do profissional. Consulte a seção administrativa do painel.';
     return resend(adminEmail,'Atualização administrativa de atendimento',body+'\n'+PANEL+'/?src=reabertura','cj24-reabertura-admin-'+evento+'-'+id);
   });
 }
 async function notificarPaciente({pedido}){
   const id=Number(pedido.atendimento_id);
   const at=await vinculo(id); const p=at?await paciente(at):null;
   if(!at||!['aceita','recusada'].includes(at.estado)){await Promise.all(['paciente_email_estado','paciente_push_estado','paciente_web_push_estado'].map(col=>canal(id,col,async()=> 'sem_destino')));return;}
   const aceito=at.estado==='aceita';
   const title='Atualização de atendimento';
   const body=aceito?'Sua solicitação foi aceita. Abra o atendimento para acompanhar.':'Sua solicitação foi respondida. Abra o atendimento para consultar o resultado.';
   await Promise.all([
     canal(id,'paciente_email_estado',async()=>{
       if(!p||String(p.id)!==String(at.conta_paciente_id)||!validEmail(p.email)||!env.RESEND_API_KEY)return 'sem_destino';
       const cpf=normalize(p.cpf),tel=normalize(p.tel).slice(-11);
       if(cpf.length!==11||tel.length<10)return 'sem_destino';
       // No durable email_verified column. A consumed email OTP proves that
       // the exact registered mailbox, CPF and phone were confirmed.
       const {rows:verificados}=await pool.query(`SELECT 1 FROM paciente_otp_desafios WHERE canal='email' AND consumido_em IS NOT NULL AND LOWER(TRIM(email))=LOWER(TRIM($1)) AND regexp_replace(COALESCE(cpf,''),'\\D','','g')=$2 AND RIGHT(regexp_replace(COALESCE(telefone,''),'\\D','','g'),11)=$3 LIMIT 1`,[p.email,cpf,tel]);
       if(!verificados.length)return 'sem_destino';
       // Only verified, directly linked ownership. A new capability is placed in the URL
       // fragment, never request query/log; no clinical text or ID in subject.
       const chave=await acesso.emitirChave(id);if(!chave)return 'falhou';
       return resend(p.email,title,body+'\n'+SITE+'/atendimento/?consulta='+id+'#k='+encodeURIComponent(chave),'cj24-reabertura-paciente-'+id);
     }),
     canal(id,'paciente_push_estado',async()=>{
       if(!p)return 'sem_destino';const {rows}=await pool.query('SELECT id,expo_push_token FROM paciente_push_tokens WHERE paciente_id=$1 AND ativo=TRUE',[p.id]);
       if(!rows.length)return 'sem_destino';
       const messages=rows.map(r=>({to:r.expo_push_token,title,body,data:{kind:'reabertura',atendimentoId:id},sound:'default',priority:'high'}));
       const r=await fetchImpl('https://exp.host/--/api/v2/push/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(messages)});
       if(!r.ok)return 'falhou'; const data=await r.json().catch(()=>({}));let sent=0;
       for(const [i,t] of (data.data||[]).entries()){if(t.status==='ok')sent++;else if(t.details?.error==='DeviceNotRegistered'&&rows[i])await pool.query('UPDATE paciente_push_tokens SET ativo=FALSE,atualizado_em=NOW() WHERE id=$1',[rows[i].id]).catch(()=>{});}
       return sent?'enviado':'falhou';
     }),
     canal(id,'paciente_web_push_estado',async()=>{
       if(!webPush||!env.WEB_PUSH_VAPID_PUBLIC_KEY||!env.WEB_PUSH_VAPID_PRIVATE_KEY)return 'sem_destino';
       const {rows}=await pool.query(`SELECT id,endpoint,p256dh,auth FROM web_push_chat_subscriptions WHERE papel='paciente' AND atendimento_id=$1 AND ativo=TRUE`,[id]);if(!rows.length)return 'sem_destino';
       webPush.setVapidDetails(env.WEB_PUSH_VAPID_SUBJECT||'mailto:consultaja24@gmail.com',env.WEB_PUSH_VAPID_PUBLIC_KEY,env.WEB_PUSH_VAPID_PRIVATE_KEY);
       let sent=0;for(const row of rows){try{await webPush.sendNotification({endpoint:row.endpoint,keys:{p256dh:row.p256dh,auth:row.auth}},JSON.stringify({title,body,url:SITE+'/atendimento/?consulta='+id+'&src=push',kind:'reabertura',atendimentoId:id}),{TTL:3600,urgency:'high'});sent++;}catch(e){if([404,410].includes(Number(e?.statusCode)))await pool.query('UPDATE web_push_chat_subscriptions SET ativo=FALSE,atualizado_em=NOW() WHERE id=$1',[row.id]).catch(()=>{});}}
       return sent?'enviado':'falhou';
     })
   ]);
 }
 let busy=false;
 async function processar(){if(busy)return;busy=true;try{await garantirSchemaReabertura(pool);const {rows}=await pool.query(`SELECT atendimento_id,medico_email_estado,admin_solicitacao_email_estado,admin_decisao_email_estado,paciente_email_estado,paciente_push_estado,paciente_web_push_estado FROM atendimento_reaberturas WHERE admin_solicitacao_email_estado='pendente' OR admin_decisao_email_estado='pendente' OR medico_email_estado='pendente' OR paciente_email_estado='pendente' OR paciente_push_estado='pendente' OR paciente_web_push_estado='pendente' ORDER BY solicitada_em LIMIT 30`);for(const pedido of rows){if(pedido.medico_email_estado==='pendente')await notificarMedico({pedido});if(pedido.admin_solicitacao_email_estado==='pendente')await notificarAdmin({pedido,evento:'solicitacao'});if(pedido.admin_decisao_email_estado==='pendente')await notificarAdmin({pedido,evento:'decisao'});if([pedido.paciente_email_estado,pedido.paciente_push_estado,pedido.paciente_web_push_estado].includes('pendente'))await notificarPaciente({pedido});}}finally{busy=false;}}
 return {notificarMedico,notificarPaciente,notificarAdmin,processar};
}
