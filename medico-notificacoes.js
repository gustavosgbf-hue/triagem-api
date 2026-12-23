import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { payloadWhatsappOtp } from './otp-telefone.js';

export const PAINEL_MEDICO_URL = 'https://painel.consultaja24h.com.br/';
export const AVISO_MEDICO = 'Nova consulta disponível na ConsultaJá24h. Abra o painel para assumir.';
export const ROTA_PREF = '/api/medico/notificacoes/preferencias';
const ROTA_VERIFICACAO = '/api/medico/notificacoes/whatsapp';
const CINCO_MIN = 5 * 60 * 1000;
const MAX_ENVIO_HORA = 3;
const MAX_TENTATIVAS = 5;

export function telefoneMedicoInternacional(value) {
  let n = String(value || '').replace(/\D/g, '');
  if (n.length === 13 && n.startsWith('55')) n = n.slice(2);
  // Só celulares BR completos, DDD não zero e início 9; não direcionar a telefone ambíguo.
  return /^[1-9]\d9\d{8}$/.test(n) ? '55' + n : null;
}
function mascara(n) { return n ? '(' + n.slice(2,4) + ') •••••-' + n.slice(-4) : undefined; }
function hash(key, ...parts) { return createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex'); }
function igual(a,b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
export function preferenciasAtivas(env = process.env) {
  return env.MEDICO_NOTIFICACOES_ATIVAS === '1' && Number.isFinite(Date.parse(env.MEDICO_NOTIFICACOES_DESDE || ''));
}
export function configMedicoWhatsapp(env = process.env) {
  // Explicit dedicated sender ID; never silently use the Julie/patient-pilot account.
  const token = env.MEDICO_WHATSAPP_TOKEN || env.WHATSAPP_TOKEN;
  const phoneId = String(env.MEDICO_WHATSAPP_PHONE_NUMBER_ID || '');
  const base = Boolean(preferenciasAtivas(env) && token && /^\d+$/.test(phoneId) && phoneId !== String(env.JULIE_PHONE_NUMBER_ID || '') && phoneId !== '995813820290180');
  const valid = value => /^[a-z0-9_]+$/.test(String(value || ''));
  return {
    token, phoneId,
    alert: base && env.MEDICO_WHATSAPP_NOTIFICACOES_ATIVO === '1' && valid(env.MEDICO_WHATSAPP_TEMPLATE),
    otp: base && env.MEDICO_WHATSAPP_VERIFICACAO_ATIVA === '1' && valid(env.MEDICO_WHATSAPP_OTP_TEMPLATE),
    alertTemplate: env.MEDICO_WHATSAPP_TEMPLATE,
    otpTemplate: env.MEDICO_WHATSAPP_OTP_TEMPLATE,
    otpButton: env.MEDICO_WHATSAPP_OTP_BUTTON_MODE === 'url' ? 'url':'none',
  };
}
export function payloadAvisoMedico(to, template) {
  if (!telefoneMedicoInternacional(to) || !/^[a-z0-9_]+$/.test(template || '')) throw Error('configuracao_invalida');
  return {messaging_product:'whatsapp',recipient_type:'individual',to:telefoneMedicoInternacional(to),
    type:'template',template:{name:template,language:{code:'pt_BR'}}};
}
export function avisoEmail() {
  return {
    subject:'Nova consulta disponível | ConsultaJá24h',
    text:AVISO_MEDICO + '\n\n' + PAINEL_MEDICO_URL,
    html:'<div style="font-family:Arial,sans-serif;max-width:480px;margin:20px auto;padding:24px;border:1px solid #dfe8e3;border-radius:12px"><h2 style="color:#166534">ConsultaJá24h</h2><p>' + AVISO_MEDICO + '</p><p><a href="' + PAINEL_MEDICO_URL + '" style="display:inline-block;background:#168653;color:#fff;padding:12px 18px;border-radius:8px;text-decoration:none">Abrir painel</a></p><p style="font-size:12px;color:#667">Acesse sua conta para consultar os dados e assumir o atendimento.</p></div>',
  };
}
const CLASSIFICACAO_SQL = "tipo IN ('chat','video') AND COALESCE(categoria_atendimento,'clinico')='clinico' AND especialidade_solicitada IS NULL AND horario_agendado IS NULL AND pagamento_status='confirmado' AND COALESCE(pagamento_metodo,'') NOT IN ('modo_teste','teste','sandbox','beta_test','admin_manual') AND COALESCE(valor_cobrado_centavos,0)>0";
const ELEGIBILIDADE_SQL = CLASSIFICACAO_SQL + " AND status='aguardando' AND COALESCE(medico_id,0)=0 AND COALESCE(reembolso_status,'') NOT IN ('solicitado','processando','confirmado','reembolsado','concluido','parcial_concluido','manual_pendente') AND (prioridade_medico_id IS NULL OR prioridade_medico_id=$2 OR prioridade_ate <= NOW()) AND COALESCE(TRIM(triagem),'') <> '' AND LOWER(TRIM(triagem)) NOT LIKE '(aguardando pagamento)%' AND LOWER(TRIM(triagem)) NOT LIKE '(pagamento confirmado%' AND LOWER(TRIM(triagem)) NOT LIKE '(triagem em andamento)%' AND LOWER(TRIM(triagem)) NOT LIKE '(aguardando triagem%' AND LOWER(TRIM(triagem)) NOT LIKE '(aguardando resposta)%'";

export function criarNotificacoesMedico({pool, secret, env=process.env, fetchImpl=fetch, sendEmail, log=console, clock=()=>Date.now(), geraCodigo=()=>String(randomInt(1000000)).padStart(6,'0'), sleep=ms=>new Promise(r=>setTimeout(r,ms)), backgroundWhatsapp=false}) {
  let schemaPromise;
  async function schema() {
    if (!schemaPromise) schemaPromise = (async () => {
      await pool.query("CREATE TABLE IF NOT EXISTS medico_notificacao_preferencias (medico_id INTEGER PRIMARY KEY REFERENCES medicos(id) ON DELETE CASCADE, email BOOLEAN NOT NULL DEFAULT TRUE, whatsapp BOOLEAN NOT NULL DEFAULT FALSE, telefone_verificado_hash TEXT, verificado_em TIMESTAMPTZ, optin_em TIMESTAMPTZ, atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW())");
      await pool.query("CREATE TABLE IF NOT EXISTS medico_notificacao_otp (medico_id INTEGER PRIMARY KEY REFERENCES medicos(id) ON DELETE CASCADE, telefone_hash TEXT NOT NULL, codigo_hash TEXT NOT NULL, expira_em TIMESTAMPTZ NOT NULL, tentativa_em TIMESTAMPTZ, janela_inicio TIMESTAMPTZ NOT NULL, envios INTEGER NOT NULL, tentativas INTEGER NOT NULL DEFAULT 0, consumido_em TIMESTAMPTZ)");
      await pool.query("CREATE TABLE IF NOT EXISTS medico_notificacao_fila (atendimento_id INTEGER NOT NULL, medico_id INTEGER NOT NULL, canal TEXT NOT NULL CHECK (canal IN ('email','whatsapp')), estado TEXT NOT NULL DEFAULT 'tentativa', criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(), concluido_em TIMESTAMPTZ, PRIMARY KEY(atendimento_id,medico_id,canal))");
    })().catch(err => {schemaPromise=null; throw err;});
    return schemaPromise;
  }
  const ph=(id,n)=>hash(secret,'medico-notificacao-telefone',Number(id),n);
  const ch=(id,n,c)=>hash(secret,'medico-notificacao-otp',Number(id),n,c);
  async function ler(id, db=pool, lock=false) {
    const {rows}=await db.query("SELECT m.id,m.telefone,m.email,m.status_online,m.ativo,m.status,p.email AS prefer_email,p.whatsapp AS prefer_whatsapp,p.telefone_verificado_hash,p.optin_em FROM medicos m LEFT JOIN medico_notificacao_preferencias p ON p.medico_id=m.id WHERE m.id=$1 AND m.ativo=true AND m.status='aprovado'" + (lock?' FOR UPDATE OF m':''),[id]);
    return rows[0] || null;
  }
  function dados(m) {
    const n=telefoneMedicoInternacional(m.telefone), cfg=configMedicoWhatsapp(env);
    const verificado=Boolean(n && igual(m.telefone_verificado_hash,ph(m.id,n)));
    return {ok:true,preferencias_disponiveis:preferenciasAtivas(env),email:m.prefer_email!==false,whatsapp:Boolean(verificado && m.prefer_whatsapp && m.optin_em),whatsapp_disponivel:cfg.alert,whatsapp_verificacao_disponivel:cfg.alert&&cfg.otp&&!!n,whatsapp_verificado:verificado,telefone_mascarado:mascara(n)};
  }
  async function get(id) {
    if(!preferenciasAtivas(env))return {status:200,body:{ok:true,preferencias_disponiveis:false,email:true,whatsapp:false,whatsapp_disponivel:false,whatsapp_verificacao_disponivel:false,whatsapp_verificado:false}};
    await schema(); const m=await ler(id);
    return m?{status:200,body:dados(m)}:{status:403,body:{ok:false,error:'Acesso desativado.'}};
  }
  async function patch(id, body) {
    if(!preferenciasAtivas(env))return {status:503,body:{ok:false,error:'Preferências temporariamente indisponíveis.'}};
    if (!body || typeof body.email !== 'boolean' || typeof body.whatsapp !== 'boolean') return {status:400,body:{ok:false,error:'Informe os dois canais.'}};
    await schema();
    const db=await pool.connect();
    try {
      await db.query('BEGIN');
      const m=await ler(id,db,true);
      if(!m){await db.query('ROLLBACK');return {status:403,body:{ok:false,error:'Acesso desativado.'}};}
      const atual=dados(m);
      if(body.whatsapp && !atual.whatsapp && !(atual.whatsapp_disponivel && atual.whatsapp_verificado && body.whatsapp_consentimento===true)) {
        await db.query('ROLLBACK');return {status:422,body:{ok:false,error:'Verifique o número e autorize os avisos do WhatsApp antes de ativar.'}};
      }
      await db.query("INSERT INTO medico_notificacao_preferencias(medico_id,email,whatsapp,optin_em) VALUES($1,$2,$3,CASE WHEN $3 THEN NOW() ELSE NULL END) ON CONFLICT(medico_id) DO UPDATE SET email=EXCLUDED.email,whatsapp=EXCLUDED.whatsapp,optin_em=CASE WHEN NOT EXCLUDED.whatsapp THEN NULL WHEN medico_notificacao_preferencias.whatsapp AND $4 THEN medico_notificacao_preferencias.optin_em ELSE NOW() END,atualizado_em=NOW()",[id,body.email,body.whatsapp,atual.whatsapp]);
      const m2=await ler(id,db);await db.query('COMMIT');
      return {status:200,body:dados(m2)};
    }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  }
  async function enviarWhatsapp(cfg,payload) {
    const r=await fetchImpl('https://graph.facebook.com/v25.0/'+cfg.phoneId+'/messages',{method:'POST',headers:{Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
    const d=await r.json().catch(()=>({}));
    if(!r.ok||!d?.messages?.[0]?.id)throw Error('whatsapp_nao_aceito');
  }
  async function verificar(id, body) {
    if(!preferenciasAtivas(env))return {status:503,body:{ok:false,error:'Verificação indisponível.'}};
    if(body?.consentimento!==true)return {status:400,body:{ok:false,error:'Autorize o envio do código.'}};
    await schema();const m=await ler(id),cfg=configMedicoWhatsapp(env);
    if(!m)return {status:403,body:{ok:false,error:'Acesso desativado.'}};
    const n=telefoneMedicoInternacional(m.telefone);
    if(!n||!cfg.otp||!cfg.alert)return {status:422,body:{ok:false,error:'Verificação indisponível.'}};
    const codigo=geraCodigo(), agora=new Date(clock()), exp=new Date(clock()+CINCO_MIN);
    // Cross-process cooldown and hourly send budget, including rejected provider attempts.
    const q=await pool.query("INSERT INTO medico_notificacao_otp(medico_id,telefone_hash,codigo_hash,expira_em,tentativa_em,janela_inicio,envios,tentativas,consumido_em) VALUES($1,$2,$3,$4,$5,$5,1,0,NULL) ON CONFLICT(medico_id) DO UPDATE SET telefone_hash=EXCLUDED.telefone_hash,codigo_hash=EXCLUDED.codigo_hash,expira_em=EXCLUDED.expira_em,tentativa_em=EXCLUDED.tentativa_em,janela_inicio=CASE WHEN medico_notificacao_otp.janela_inicio <= $5::timestamptz - INTERVAL '1 hour' THEN $5 ELSE medico_notificacao_otp.janela_inicio END,envios=CASE WHEN medico_notificacao_otp.janela_inicio <= $5::timestamptz - INTERVAL '1 hour' THEN 1 ELSE medico_notificacao_otp.envios+1 END,tentativas=0,consumido_em=NULL WHERE medico_notificacao_otp.tentativa_em <= $5::timestamptz - INTERVAL '1 minute' AND (medico_notificacao_otp.janela_inicio <= $5::timestamptz - INTERVAL '1 hour' OR medico_notificacao_otp.envios < $6) RETURNING medico_id",[id,ph(id,n),ch(id,n,codigo),exp,agora,MAX_ENVIO_HORA]);
    if(!q.rowCount)return {status:429,body:{ok:false,error:'Aguarde para pedir outro código.'}};
    try {
      await enviarWhatsapp(cfg,payloadWhatsappOtp({telefone:n,codigo,template:cfg.otpTemplate,buttonMode:cfg.otpButton}));
      return {status:200,body:{ok:true,telefone_mascarado:mascara(n)}};
    }catch(e){
      // Invalidate an unconfirmed delivery; never expose provider payload/code.
      await pool.query("UPDATE medico_notificacao_otp SET consumido_em=NOW() WHERE medico_id=$1 AND codigo_hash=$2",[id,ch(id,n,codigo)]).catch(()=>{});
      return {status:502,body:{ok:false,error:'Não foi possível enviar o código. Tente novamente mais tarde.'}};
    }
  }
  async function confirmar(id,body) {
    if(!preferenciasAtivas(env))return {status:503,body:{ok:false,error:'Verificação indisponível.'}};
    const codigo=String(body?.codigo||'').trim();
    if(!/^\d{6}$/.test(codigo))return {status:400,body:{ok:false,error:'Informe o código de seis dígitos.'}};
    await schema();
    const db=await pool.connect();
    try{
      await db.query('BEGIN');
      const m=await ler(id,db,true);
      if(!m){await db.query('ROLLBACK');return {status:403,body:{ok:false,error:'Acesso desativado.'}};}
      const n=telefoneMedicoInternacional(m.telefone);
      const {rows}=await db.query("SELECT * FROM medico_notificacao_otp WHERE medico_id=$1 FOR UPDATE",[id]);
      const desafio=rows[0], cfg=configMedicoWhatsapp(env);
      if(!cfg.otp||!cfg.alert||!n||!desafio||desafio.consumido_em||Number(desafio.tentativas)>=MAX_TENTATIVAS||new Date(desafio.expira_em).getTime()<=clock()||!igual(desafio.telefone_hash,ph(id,n))){
        await db.query('ROLLBACK');return {status:422,body:{ok:false,error:'Código inválido ou expirado. Solicite outro.'}};
      }
      if(!igual(desafio.codigo_hash,ch(id,n,codigo))){
        await db.query("UPDATE medico_notificacao_otp SET tentativas=tentativas+1 WHERE medico_id=$1",[id]);await db.query('COMMIT');
        return {status:422,body:{ok:false,error:'Código inválido ou expirado.'}};
      }
      await db.query("UPDATE medico_notificacao_otp SET consumido_em=NOW() WHERE medico_id=$1",[id]);
      // A fresh phone verification always requires opt-in again.
      await db.query("INSERT INTO medico_notificacao_preferencias(medico_id,telefone_verificado_hash,verificado_em) VALUES($1,$2,NOW()) ON CONFLICT(medico_id) DO UPDATE SET telefone_verificado_hash=EXCLUDED.telefone_verificado_hash,verificado_em=NOW(),whatsapp=false,optin_em=NULL,atualizado_em=NOW()",[id,ph(id,n)]);
      const m2=await ler(id,db);await db.query('COMMIT');
      return {status:200,body:dados(m2)};
    }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
  }
  function montarRotas(app,checkMedico){
    const wrap=fn=>async(req,res)=>{
      res.set('Cache-Control','no-store');
      try{const r=await fn(req.medico.id,req.body);return res.status(r.status).json(r.body);}
      catch(e){log.warn?.('[MEDICO-NOTIFICACAO] serviço indisponível');return res.status(503).json({ok:false,error:'Serviço temporariamente indisponível.'});}
    };
    app.get(ROTA_PREF,checkMedico,wrap(get));app.patch(ROTA_PREF,checkMedico,wrap(patch));
    app.post(ROTA_VERIFICACAO+'/verificar',checkMedico,wrap(verificar));app.post(ROTA_VERIFICACAO+'/confirmar',checkMedico,wrap(confirmar));
  }
  async function classificar(id){
    if(!preferenciasAtivas(env))return 'legado';
    if(!Number.isSafeInteger(Number(id))||Number(id)<=0)return 'ignorar';
    const {rows}=await pool.query("SELECT ("+CLASSIFICACAO_SQL+" AND pagamento_confirmado_em >= $2::timestamptz) AS clinico,COALESCE(pagamento_metodo,'') IN ('modo_teste','teste','sandbox','beta_test') AS teste FROM fila_atendimentos WHERE id=$1",[id,env.MEDICO_NOTIFICACOES_DESDE]);
    if(!rows[0]||rows[0].teste)return 'ignorar';
    return rows[0].clinico===true?'clinico':'legado';
  }
  async function claim(id,mid,canal,estado='tentativa') {
    // Durable at-most-once submission: don't auto-repeat ambiguous provider failures.
    const r=await pool.query("INSERT INTO medico_notificacao_fila(atendimento_id,medico_id,canal,estado) SELECT id,$2,$3,$5 FROM fila_atendimentos WHERE id=$1 AND pagamento_confirmado_em >= $4::timestamptz AND "+ELEGIBILIDADE_SQL+" ON CONFLICT DO NOTHING RETURNING atendimento_id",[id,mid,canal,env.MEDICO_NOTIFICACOES_DESDE,estado]);
    return !!r.rowCount;
  }
  async function aindaElegivel(id,mid) {
    const r=await pool.query("SELECT 1 FROM fila_atendimentos WHERE id=$1 AND pagamento_confirmado_em >= $3::timestamptz AND "+ELEGIBILIDADE_SQL,[id,mid,env.MEDICO_NOTIFICACOES_DESDE]);
    return !!r.rowCount;
  }
  async function resultado(id,mid,canal,ok) {
    await pool.query("UPDATE medico_notificacao_fila SET estado=$4,concluido_em=NOW() WHERE atendimento_id=$1 AND medico_id=$2 AND canal=$3",[id,mid,canal,ok?'aceito':'falhou']).catch(()=>{});
  }
  let workerRunning=false;
  async function processarPendentes() {
    const cfg=configMedicoWhatsapp(env);
    if(!cfg.alert||workerRunning)return;
    workerRunning=true;
    try{
      await schema();
      // Never deliver a delayed or orphaned notification after the consultation is stale.
      await pool.query("UPDATE medico_notificacao_fila SET estado='expirado',concluido_em=NOW() WHERE canal='whatsapp' AND estado='pendente' AND criado_em<NOW()-INTERVAL '5 minutes'");
      const {rows}=await pool.query("WITH prox AS (SELECT atendimento_id,medico_id,canal FROM medico_notificacao_fila WHERE canal='whatsapp' AND estado='pendente' ORDER BY criado_em FOR UPDATE SKIP LOCKED LIMIT 24) UPDATE medico_notificacao_fila f SET estado='tentativa' FROM prox p WHERE (f.atendimento_id,f.medico_id,f.canal)=(p.atendimento_id,p.medico_id,p.canal) RETURNING f.atendimento_id,f.medico_id");
      // At most three concurrent provider calls: bounded load, no patient HTTP wait.
      for(let i=0;i<rows.length;i+=3) {
        await Promise.allSettled(rows.slice(i,i+3).map(async r=>{
          const id=r.atendimento_id,mid=r.medico_id;
          try {
            const atual=await ler(mid), novoCfg=configMedicoWhatsapp(env);
            if(!novoCfg.alert||!atual?.status_online||!dados(atual).whatsapp||!(await aindaElegivel(id,mid))){
              await resultado(id,mid,'whatsapp',false);return;
            }
            await enviarWhatsapp(novoCfg,payloadAvisoMedico(telefoneMedicoInternacional(atual.telefone),novoCfg.alertTemplate));
            await resultado(id,mid,'whatsapp',true);
          }catch(e){await resultado(id,mid,'whatsapp',false);log.warn?.('[MEDICO-NOTIFICACAO] falha de canal whatsapp');}
        }));
      }
    }catch(e){log.warn?.('[MEDICO-NOTIFICACAO] worker indisponível');}
    finally{workerRunning=false;}
  }
  async function dispatch(id,medicos) {
    // Never bypass an explicit opt-out, eligibility or uniqueness check on storage failure.
    // The rollout flag off preserves the existing notification implementation.
    if(!preferenciasAtivas(env))return;
    await schema();
    const cfg=configMedicoWhatsapp(env), uniq=[...new Map(medicos.map(m=>[m.id,m])).values()];
    async function enviarUm(m,canal){
      try {
        const atual=Number(m.id)===0?null:await ler(m.id);
        if(!atual&&Number(m.id)!==0)return;
        if(canal==='email') {
          if(!env.RESEND_API_KEY||atual?.prefer_email===false||!m.email)return;
        } else {
          if(!cfg.alert||!atual||!atual.status_online||!dados(atual).whatsapp)return;
        }
        if(canal==='whatsapp'&&backgroundWhatsapp){await claim(id,m.id,canal,'pendente');return;}
        if(!(await claim(id,m.id,canal)))return;
        // Verify current recipient settings again following durable claim, to honor changed consent.
        const depois=Number(m.id)===0?null:await ler(m.id);
        if(!(await aindaElegivel(id,m.id)) || (Number(m.id)!==0&&!depois) || (canal==='email' && (depois?.prefer_email===false || depois?.email!==atual?.email)) || (canal==='whatsapp' && (!depois?.status_online||!dados(depois).whatsapp))){
          await resultado(id,m.id,canal,false);return;
        }
        try{
          if(canal==='email'){await sendEmail(depois?.email || m.email,avisoEmail(),id,m.id);}
          else {await enviarWhatsapp(cfg,payloadAvisoMedico(telefoneMedicoInternacional(depois.telefone),cfg.alertTemplate));}
          await resultado(id,m.id,canal,true);
        }catch(e){await resultado(id,m.id,canal,false);log.warn?.('[MEDICO-NOTIFICACAO] falha de canal '+canal);}
      }catch(e){log.warn?.('[MEDICO-NOTIFICACAO] verificação de canal indisponível '+canal);}
    }
    // Separate pipelines: slow/rejected WA does not delay the email stream.
    const emails=(async()=>{for(const m of uniq){await enviarUm(m,'email');await sleep(600);}})();
    const whats=cfg.alert?(async()=>{for(const m of uniq){await enviarUm(m,'whatsapp');}})():Promise.resolve();
    await Promise.allSettled([emails,whats]);
    if(backgroundWhatsapp&&cfg.alert)void processarPendentes().catch(()=>{});
  }
  return {schema,montarRotas,get,patch,verificar,confirmar,classificar,dispatch,processarPendentes};
}

