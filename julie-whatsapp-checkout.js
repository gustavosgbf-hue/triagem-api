// In-WhatsApp checkout for a new, single-patient clinical chat.
// Disabled unless JULIE_WHATSAPP_PIX_ENABLED=true; no automatic medical decisions.
const clean = s => String(s ?? "").trim();
const normalize = s => clean(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");
export function validCpf(value) {
  const c=clean(value).replace(/\D/g,"");
  if(!/^\d{11}$/.test(c)||/^(\d)\1{10}$/.test(c))return false;
  for(const n of [9,10]) {
    let sum=0; for(let i=0;i<n;i++)sum+=Number(c[i])*(n+1-i);
    const v=(sum*10)%11;
    if((v===10?0:v)!==Number(c[n]))return false;
  }
  return true;
}
export function triagemWhatsapp(complaint) {
  const q=clean(complaint).slice(0,550).replace(/[\r\n]+/g," ");
  return "Queixa principal: "+q+"\nIdade: Não informada\nSexo: Não informado\nAlergias: Não informadas\nDoenças crônicas: Não informadas\nMedicações em uso: Não informadas\nSolicitações: Consulta médica online por chat\nHistórico: A esclarecer com o médico";
}
const button=(kind,reply,opts=[]) => ({kind,reply,interactive:opts.length ? {
  type:"button",body:{text:reply.slice(0,1024)},action:{buttons:opts.map(([id,title])=>({type:"reply",reply:{id,title}}))}
}:undefined});
const back=[["julie_wa_cancel","Cancelar"],["julie_menu","Menu"]];
export function createJulieWhatsappCheckout(pool,{enabled=false,createOrder,sendMessage,qrLink,canBill,canStart=()=>false,verifyIdentity,siteUrl="https://consultaja24h.com.br"}={}) {
  let schema;
  const ensure=()=>{
    if(!schema) schema=(async()=>{
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_wa_sessions (
        phone_key text PRIMARY KEY, recipient text NOT NULL, stage text NOT NULL DEFAULT 'name',
        patient_name text, patient_cpf text, complaint text, atendimento_id integer UNIQUE,
        order_id text, verified_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_wa_message_ids (
        provider_id text PRIMARY KEY, atendimento_id integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_wa_outbound (
        message_id integer PRIMARY KEY, atendimento_id integer NOT NULL,
        status text NOT NULL DEFAULT 'claimed', created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await pool.query("ALTER TABLE julie_wa_sessions ADD COLUMN IF NOT EXISTS verified_at timestamptz");
    })().catch(e=>{schema=null;throw e});
    return schema;
  };
  const get=async phone=>(await pool.query("SELECT * FROM julie_wa_sessions WHERE phone_key=$1",[phone])).rows[0]||null;
  const update=async (phone,stage,columns={})=>{
    const names=Object.keys(columns), vals=[phone,stage,...Object.values(columns)];
    const assigns=names.map((name,i)=>name+"=$"+(i+3)).join(", ");
    await pool.query("UPDATE julie_wa_sessions SET stage=$2,updated_at=now()"+(assigns?", "+assigns:"")+" WHERE phone_key=$1",vals);
  };
  async function start(phone,recipient) {
    if(!enabled || !canStart(phone))return null;
    await ensure();
    const row=await get(phone);
    if(row && ["charging","awaiting_payment","payment_review"].includes(row.stage))return paymentPending(row);
    if(row && ["paid","active"].includes(row.stage))return button("wa_paid","Seu atendimento já está registrado. Pode continuar por aqui; não é necessário pagar outra vez.");
    if(row && ["name","cpf","verify","verify_code","complaint","confirm"].includes(row.stage))return button("wa_continue","Vamos continuar seu cadastro. "+(row.stage==="verify"?"Para verificar sua identidade, responda WHATSAPP ou EMAIL.":row.stage==="verify_code"?"Informe o código de 6 dígitos enviado.":row.stage==="name"?"Informe o nome completo do paciente.":row.stage==="cpf"?"Informe o CPF do paciente.":row.stage==="complaint"?"Conte brevemente o motivo da consulta.":"Confirme a solicitação ou cancele."),back);
    await pool.query(`INSERT INTO julie_wa_sessions (phone_key,recipient,stage) VALUES ($1,$2,'name')
      ON CONFLICT(phone_key) DO UPDATE SET recipient=excluded.recipient,stage='name',
      patient_name=NULL,patient_cpf=NULL,complaint=NULL,atendimento_id=NULL,order_id=NULL,verified_at=NULL,updated_at=now()`,[phone,recipient]);
    return button("wa_name","Podemos iniciar a consulta por aqui! 💚\n\nConsulta clínica por chat: R$ 49,90. Primeiro, me diga o *nome completo do paciente*.\n\nSe é para outra pessoa ou precisa de consulta especializada, use o site.\n"+siteUrl+"/consulta/",back);
  }
  async function paymentPending(row) {
    if(row.stage==="charging") return button("wa_charging","Estou preparando seu Pix. Não gere uma segunda cobrança. Se não receber o código, fale com nossa equipe.",[["julie_humano","Falar com equipe"]]);
    if(row.stage==="payment_review")return button("wa_payment_review","Não consegui confirmar se o banco criou a cobrança. Para evitar duplicidade, não vou gerar outro Pix por aqui. Nossa equipe precisa verificar.",[["julie_humano","Falar com equipe"]]);
    const at=row.atendimento_id && (await pool.query("SELECT pagbank_qr_text,pagbank_qr_expira_em,pagamento_status FROM fila_atendimentos WHERE id=$1",[row.atendimento_id])).rows[0];
    if(at?.pagamento_status==="confirmado")return button("wa_paid","Seu pagamento foi identificado. O médico seguirá com seu atendimento por aqui. 💚");
    if(at?.pagbank_qr_text && new Date(at.pagbank_qr_expira_em)>new Date())return pixResponse(row.atendimento_id,at.pagbank_qr_text,row.patient_name);
    return button("wa_expired","Seu Pix anterior não está mais válido ou ainda não foi confirmado. Não faça outro pagamento antes de verificarmos o pedido. Vou direcionar você à equipe.",[["julie_humano","Falar com equipe"]]);
  }
  function pixResponse(id,code,name) {
    const reply="Pix gerado para "+name+" ✅\n*Consulta por chat: R$ 49,90*\n\n*Pix copia e cola:*\n"+code+"\n\nA confirmação é automática pelo PagBank. Não é necessário enviar comprovante e não gere outro Pix.";
    return {...button("wa_pix",reply),qrUrl:qrLink ? qrLink(id) : null};
  }
  async function createPix(phone) {
    // Claim first: concurrent messages and retries cannot create two PagBank orders.
    const claimed=await pool.query(`UPDATE julie_wa_sessions SET stage='charging',updated_at=now()
      WHERE phone_key=$1 AND stage='confirm' AND verified_at>now()-interval '15 minutes'
      RETURNING patient_name,patient_cpf,complaint,recipient`,[phone]);
    if(!claimed.rowCount){
      const current=await get(phone);
      if(current?.stage==='confirm')return button('wa_verify_expired','Sua verificação expirou. Para sua segurança, valide o código novamente antes de gerar um Pix.',[["julie_wa_reverify","Verificar novamente"],["julie_wa_cancel","Cancelar"]]);
      return current?paymentPending(current):null;
    }
    const row=claimed.rows[0];
    try {
      const triagem=triagemWhatsapp(row.complaint);
      const saved=await pool.query(`INSERT INTO fila_atendimentos
        (nome,tel,tel_documentos,cpf,tipo,triagem,status,pagamento_status,queixa,idade,sexo,alergias,cronicas,medicacoes,solicita,valor_cobrado_centavos,origem_plataforma,criado_em)
        VALUES($1,$2,$2,$3,'chat',$4,'pagamento_pendente','pendente',$5,'','','Não informado','Não informado','Não informado',
        'Consulta médica online por chat',4990,'whatsapp',now()) RETURNING id`,
        [row.patient_name,row.recipient,row.patient_cpf,triagem,row.complaint]);
      const id=saved.rows[0].id;
      await pool.query("UPDATE julie_wa_sessions SET atendimento_id=$2 WHERE phone_key=$1 AND stage='charging'",[phone,id]);
      // Never charge if the existing clinic policies deny the consultation.
      const bill=canStart(phone) && typeof canBill==="function" ? await canBill({id,name:row.patient_name,cpf:row.patient_cpf,recipient:row.recipient}) : {ok:false};
      if(!bill?.ok){
        await pool.query("UPDATE fila_atendimentos SET status='cancelado' WHERE id=$1 AND pagamento_status='pendente'",[id]);
        await update(phone,"closed");
        return button("wa_blocked","Não foi possível liberar uma nova cobrança para este cadastro. Nenhum Pix foi gerado. Você pode conferir seu atendimento pelo site ou falar com a equipe.",[["julie_humano","Falar com equipe"]]);
      }
      const order=await createOrder({id,name:row.patient_name,cpf:row.patient_cpf,recipient:row.recipient,amount:4990});
      if(!order?.orderId||!order?.code)throw Error("pagbank_no_qr");
      const linked=await pool.query(`UPDATE fila_atendimentos SET pagbank_order_id=$2,pagbank_qr_text=$3,
        pagbank_qr_expira_em=$4,pagamento_metodo='pix',pagador_nome=$5,pagador_cpf=$6
        WHERE id=$1 AND pagamento_status='pendente' RETURNING id`,
        [id,order.orderId,order.code,order.expiresAt,row.patient_name,row.patient_cpf]);
      if(linked.rowCount) {
        await pool.query(`UPDATE julie_wa_sessions SET stage='awaiting_payment',order_id=$2,updated_at=now()
          WHERE phone_key=$1 AND stage='charging'`,[phone,order.orderId]);
        return pixResponse(id,order.code,row.patient_name);
      }
      return button("wa_paid","Seu pagamento já foi registrado. Aguarde a confirmação do atendimento. 💚");
    } catch(e) {
      // An uncertain network response MUST NOT be retried blindly: the bank may have charged.
      await pool.query("UPDATE julie_wa_sessions SET stage='payment_review',updated_at=now() WHERE phone_key=$1 AND stage='charging'",[phone]).catch(()=>{});
      return button("wa_payment_review","Não consegui concluir a emissão do Pix com segurança. Não tente pagar novamente por aqui; nossa equipe precisa verificar a solicitação.",[["julie_humano","Falar com equipe"]]);
    }
  }
  async function handle(phone,recipient,input,messageId) {
    if(!enabled)return null;
    const t=normalize(input);
    const urgent=/\b(dor no peito|falta de ar intensa|nao consigo respirar|infarto|avc|convulsao|suicid\w*|me matar|hemorragia)\b/.test(t);
    const explicit=/^(julie_whatsapp|continuar por aqui|continuar aqui|quero pagar aqui|quero consultar aqui)$/.test(t);
    if(explicit)return start(phone,recipient);
    await ensure();
    const row=await get(phone);
    if(!row || row.stage==="closed")return null;
    if(urgent && !["paid","active"].includes(row.stage))
      return button("wa_urgent","Se há risco imediato, procure um pronto-socorro ou ligue 192 (SAMU). Não aguarde resposta médica pelo WhatsApp.");
    if(t==="julie_humano" && !["paid","active"].includes(row.stage))return null;
    if((t==="julie_menu"||t==="menu") && ["name","cpf","verify","verify_code","complaint","confirm"].includes(row.stage)){
      await update(phone,"closed");
      return button("wa_cancel","Combinado! Nenhuma cobrança foi criada. Para outras opções, escreva MENU.");
    }
    if(t==="julie_wa_cancel" && ["name","cpf","verify","verify_code","complaint","confirm"].includes(row.stage)) {
      await update(phone,"closed");
      return button("wa_cancel","Tudo certo! Não foi gerada nenhuma cobrança. Quando precisar, escreva MENU.");
    }
    if(["charging","awaiting_payment","payment_review"].includes(row.stage)) {
      if(row.stage==="payment_review")return button("wa_payment_review","Seu pedido está em verificação. Não vou gerar outra cobrança.",[["julie_humano","Falar com equipe"]]);
      return paymentPending(row);
    }
    if(["paid","active"].includes(row.stage)) {
      if(t==="julie_menu"||t==="menu")return button("wa_active","Seu atendimento está em andamento por aqui. Pode enviar sua mensagem ao médico.");
      if(t==="julie_humano")return button("wa_active","Este chat está vinculado ao seu atendimento. Se precisa de apoio administrativo, escreva AJUDA.");
      if(t==="ajuda")return button("wa_active_help","Seu atendimento foi pago. Não faça outro Pix. Se precisar de suporte administrativo, fale com a equipe pelo canal de suporte da ConsultaJá24h.");
      if(!messageId)return null;
      const client=await pool.connect();
      try {
        await client.query("BEGIN");
        const status=await client.query(`SELECT f.status FROM fila_atendimentos f
          JOIN julie_wa_sessions s ON s.atendimento_id=f.id WHERE s.phone_key=$1 AND s.stage IN ('paid','active')
          AND f.pagamento_status='confirmado' AND f.status IN ('triagem','aguardando','assumido')`,[phone]);
        if(!status.rowCount){await client.query("ROLLBACK");return button("wa_unavailable","Não consegui vincular esta mensagem a um atendimento ativo. Não faça novo pagamento; fale com a equipe.");}
        const claim=await client.query(`INSERT INTO julie_wa_message_ids(provider_id,atendimento_id)
          VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING provider_id`,[messageId,row.atendimento_id]);
        if(claim.rowCount)await client.query(`INSERT INTO mensagens(atendimento_id,autor,autor_id,texto)
          VALUES($1,'paciente',NULL,$2)`,[row.atendimento_id,clean(input).slice(0,3000)]);
        await client.query("COMMIT");
        if(!claim.rowCount)return {kind:"wa_duplicate",reply:null};
        if(status.rows[0].status==="assumido")await update(phone,"active");
        return {kind:"wa_message",reply:urgent ? "Se há risco imediato, ligue 192 (SAMU) ou procure atendimento presencial. Não aguarde uma resposta pelo WhatsApp." : (status.rows[0].status==="assumido" ? null : "Mensagem registrada! 💚 O médico poderá vê-la quando assumir o atendimento.")};
      } catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;} finally{client.release();}
    }
    if(row.stage==="name") {
      const name=clean(input).replace(/\s+/g," ");
      if(name.length<5||name.length>100||!/[A-Za-zÀ-ÿ]+\s+[A-Za-zÀ-ÿ]+/.test(name)||/\d/.test(name))
        return button("wa_name","Preciso do nome completo do paciente, por favor. Exemplo: Ana Maria Silva.",back);
      await update(phone,"cpf",{patient_name:name});
      return button("wa_cpf","Obrigada! Agora me informe o *CPF do paciente* (11 dígitos). Esses dados serão usados somente para o cadastro e a cobrança da consulta.",back);
    }
    if(row.stage==="cpf") {
      const cpf=clean(input).replace(/\D/g,"");
      if(!validCpf(cpf))return button("wa_cpf","Não consegui validar esse CPF. Confira os 11 dígitos e envie novamente, por favor.",back);
      await update(phone,"verify",{patient_cpf:cpf});
      return button("wa_verify","Antes de prosseguir, precisamos confirmar o cadastro. Prefere receber um código pelo WhatsApp ou pelo e-mail já vinculado ao CPF? 💚", [["julie_wa_otp_whatsapp","WhatsApp"],["julie_wa_otp_email","E-mail"],["julie_wa_cancel","Cancelar"]]);
    }
    if(row.stage==="verify") {
      if(!verifyIdentity)return button("wa_verify_unavailable","A verificação está indisponível neste momento. Nenhum Pix será gerado. Você pode iniciar sua consulta pelo site.",back);
      const channel=["julie_wa_otp_whatsapp","whatsapp"].includes(t)?"whatsapp":["julie_wa_otp_email","email","e-mail"].includes(t)?"email":null;
      if(!channel)return button("wa_verify","Escolha como receber o código de verificação.",[["julie_wa_otp_whatsapp","WhatsApp"],["julie_wa_otp_email","E-mail"],["julie_wa_cancel","Cancelar"]]);
      let delivered=channel;
      let result=await verifyIdentity({action:"send",phone,recipient:row.recipient,cpf:row.patient_cpf,channel});
      // If WhatsApp is unavailable, fall back only to the email already on file.
      if(!result?.ok && channel==="whatsapp"){
        const fallback=await verifyIdentity({action:"send",phone,recipient:row.recipient,cpf:row.patient_cpf,channel:"email"});
        if(fallback?.ok){result=fallback;delivered="email";}
      }
      if(!result?.ok)return button("wa_verify_error",result?.message||"Não foi possível enviar o código. Confira seus dados ou escolha outro canal.",[["julie_wa_otp_whatsapp","WhatsApp"],["julie_wa_otp_email","E-mail"],["julie_wa_cancel","Cancelar"]]);
      await update(phone,"verify_code");
      const deliveryText=delivered==="email"?(channel==="whatsapp"?"O WhatsApp não ficou disponível, então enviei o código para seu e-mail cadastrado.":"Enviei o código para seu e-mail cadastrado."):"Enviei o código para este WhatsApp.";
      return button("wa_verify_code",deliveryText+" Digite os 6 dígitos (válidos por 5 minutos).", [["julie_wa_otp_email","Usar e-mail"],["julie_wa_cancel","Cancelar"]]);
    }
    if(row.stage==="verify_code") {
      if(["julie_wa_otp_email","email","e-mail"].includes(t)){await update(phone,"verify");return handle(phone,recipient,"julie_wa_otp_email",messageId);}
      if(["julie_wa_otp_whatsapp","whatsapp"].includes(t)){await update(phone,"verify");return handle(phone,recipient,"julie_wa_otp_whatsapp",messageId);}
      if(!/^\d{6}$/.test(clean(input)))return button("wa_verify_code","Informe os 6 dígitos do código recebido. Para trocar de canal, responda EMAIL ou WHATSAPP.",[["julie_wa_otp_email","Usar e-mail"],["julie_wa_cancel","Cancelar"]]);
      const result=await verifyIdentity?.({action:"check",phone,recipient:row.recipient,cpf:row.patient_cpf,code:clean(input)});
      if(!result?.ok)return button("wa_verify_error",result?.message||"Código inválido ou expirado. Para pedir outro, responda EMAIL ou WHATSAPP.",[["julie_wa_otp_email","Usar e-mail"],["julie_wa_cancel","Cancelar"]]);
      await pool.query("UPDATE julie_wa_sessions SET stage='complaint',verified_at=now(),updated_at=now() WHERE phone_key=$1 AND stage='verify_code'",[phone]);
      return button("wa_complaint","Cadastro confirmado! 💚 Agora conte brevemente o motivo da consulta. O médico fará as perguntas clínicas necessárias depois.",back);
    }
    if(row.stage==="complaint") {
      const complaint=clean(input).replace(/[\r\n]+/g," ").slice(0,550);
      if(complaint.length<5)return button("wa_complaint","Pode me contar brevemente o motivo da consulta?",back);
      await update(phone,"confirm",{complaint});
      const masked=row.patient_cpf.slice(0,3)+".***.***-"+row.patient_cpf.slice(-2);
      return button("wa_confirm","Confira antes de gerar o Pix:\n\nPaciente: *"+row.patient_name+"*\nCPF: "+masked+
        "\nConsulta médica por chat: *R$ 49,90*\nMotivo: "+complaint+"\n\nAo confirmar, você solicita uma consulta, sujeita à avaliação médica, e aceita os termos: "+
        siteUrl+"/termos/\n\nPosso gerar o Pix?",[["julie_wa_confirm","Gerar Pix"],["julie_wa_cancel","Cancelar"]]);
    }
    if(row.stage==="confirm") {
      if(t==="julie_wa_reverify"){await update(phone,"verify");return button("wa_verify","Escolha como receber um novo código.",[["julie_wa_otp_whatsapp","WhatsApp"],["julie_wa_otp_email","E-mail"],["julie_wa_cancel","Cancelar"]]);}
      if(t==="julie_wa_confirm"||t==="confirmar"||t==="gerar pix")return createPix(phone);
      return button("wa_confirm","Para criar a cobrança de R$ 49,90, toque em Gerar Pix. Se quiser desistir, toque em Cancelar.",[["julie_wa_confirm","Gerar Pix"],["julie_wa_cancel","Cancelar"]]);
    }
    return null;
  }
  async function findPaidAtendimento(id) {
    if(!enabled)return null;
    await ensure();
    const r=await pool.query("SELECT phone_key,recipient,stage,atendimento_id FROM julie_wa_sessions WHERE atendimento_id=$1",[id]);
    return r.rows[0]||null;
  }
  async function onPaid(id) {
    if(!enabled)return null;
    await ensure();
    const r=await pool.query(`UPDATE julie_wa_sessions SET stage='paid',updated_at=now()
      WHERE atendimento_id=$1 AND stage IN ('charging','awaiting_payment') RETURNING recipient`,[id]);
    if(!r.rowCount)return null;
    return {recipient:r.rows[0].recipient,body:"Pagamento confirmado! ✅\nSeu atendimento entrou na fila médica. Pode escrever por aqui; o médico responderá quando assumir. Não é necessário pagar outra vez."};
  }
  async function onClosed(id) {
    if(!enabled)return null;
    await ensure();
    const r=await pool.query(`UPDATE julie_wa_sessions SET stage='closed',updated_at=now()
      WHERE atendimento_id=$1 AND stage IN ('paid','active') RETURNING recipient`,[id]);
    return r.rows[0] ? {recipient:r.rows[0].recipient,body:"Seu atendimento foi encerrado. 💚 Caso tenha documentos emitidos, consulte-os pelo acesso seguro à sua consulta no site ou aplicativo. Para um novo atendimento, escreva MENU."}:null;
  }
  async function relayDoctorMessage(id,message) {
    if(!enabled||!message?.id||!message?.texto)return false;
    const row=await findPaidAtendimento(id);
    if(!row||!["paid","active"].includes(row.stage))return false;
    const accepted=await pool.query(`INSERT INTO julie_wa_outbound(message_id,atendimento_id)
      SELECT $1,$2 WHERE EXISTS(SELECT 1 FROM fila_atendimentos
      WHERE id=$2 AND status='assumido' AND pagamento_status='confirmado')
      ON CONFLICT DO NOTHING RETURNING message_id`,[message.id,id]);
    if(!accepted.rowCount)return false;
    try {
      await sendMessage(row.recipient,clean(message.texto).slice(0,3000));
      await pool.query("UPDATE julie_wa_outbound SET status='sent' WHERE message_id=$1",[message.id]);
      return true;
    } catch(e) {
      // Ambiguous provider outcomes: never retry blindly and risk a duplicate clinical message.
      await pool.query("UPDATE julie_wa_outbound SET status='ambiguous' WHERE message_id=$1",[message.id]).catch(()=>{});
      return false;
    }
  }
  async function validQr(id) {
    if(!enabled)return null;
    await ensure();
    const r=await pool.query(`SELECT f.pagbank_qr_text FROM fila_atendimentos f
      JOIN julie_wa_sessions s ON s.atendimento_id=f.id
      WHERE f.id=$1 AND s.stage IN ('awaiting_payment','charging')
      AND f.pagamento_status='pendente' AND f.pagbank_qr_expira_em>now()`,[id]);
    return r.rows[0]?.pagbank_qr_text||null;
  }
  async function isActivePaid(phone) {
    if(!enabled)return false;
    await ensure();
    const r=await get(phone);
    return !!(r && ["paid","active"].includes(r.stage));
  }
  return {enabled,handle,start,onPaid,onClosed,findPaidAtendimento,relayDoctorMessage,validQr,isActivePaid};
}
