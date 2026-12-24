import {randomUUID} from 'node:crypto';
import {pixDisplayName} from './julie-pix-card.js';
import {expiracaoPixFortaleza,valorPedidoPagBankCentavos} from './pagbank-verificacao.js';

const plans={consulta:4990,renovacao:5990};
const btn=(reply,items)=>({reply,interactive:{type:'button',body:{text:reply},footer:{text:'Piloto do proprietário • PAGAMENTO REAL'},action:{buttons:items.map(([id,title])=>({type:'reply',reply:{id,title}}))}}});
const money=n=>'R$ '+(n/100).toFixed(2).replace('.',',');
const menu=()=>btn('🧪 Teste financeiro REAL da Julie. Nenhum atendimento será criado. Escolha o serviço.',[['julie_real_consulta','Consulta R$ 49,90'],['julie_real_renovacao','Renovação R$ 59,90'],['julie_real_status','Verificar pagamento']]);
const methods=k=>btn('Valor real: '+money(plans[k])+'. Escolha o meio. Você precisa confirmar antes de gerar a cobrança.',[['julie_real_choose_'+k+'_pix','Pix'],['julie_real_choose_'+k+'_cartao','Cartão'],['julie_real_status','Verificar pagamento']]);
const consent=(k,m,nonce)=>btn('Gerar cobrança REAL de '+money(plans[k])+' por '+(m==='pix'?'Pix':'cartão')+'? Utilize somente para seu próprio teste. Não criará atendimento.',[['julie_real_confirm_'+k+'_'+m+'_'+nonce,'Confirmar geração'],['julie_real_status','Verificar pagamento']]);
const uncertain='Não consegui determinar o resultado da criação do pagamento. Por segurança, não vou criar outra cobrança. Confira no painel do gateway antes de liberar um novo teste.';
const check=()=>[['julie_real_status','Verificar pagamento'],['julie_real_menu','Novo teste']];
const norm=s=>String(s||'').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const schema=`CREATE TABLE IF NOT EXISTS julie_owner_payments (
 id uuid PRIMARY KEY,
 owner_phone text NOT NULL,
 event_id text NOT NULL UNIQUE,
 kind text NOT NULL CHECK (kind IN ('consulta','renovacao')),
 method text NOT NULL CHECK (method IN ('pix','cartao')),
 amount integer NOT NULL CHECK (amount IN (4990,5990)),
 status text NOT NULL CHECK (status IN ('creating','uncertain','pending','paid','expired')),
 provider_id text UNIQUE,
 checkout_url text,
 pix_code text,
 expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 checked_at timestamptz,
 paid_at timestamptz,
 notified_at timestamptz
)`;
const activeIndex=`CREATE UNIQUE INDEX IF NOT EXISTS julie_owner_payments_one_active_method
 ON julie_owner_payments(owner_phone,method) WHERE status IN ('creating','uncertain','pending')`;
const safeID=/^[A-Za-z0-9_-]{1,120}$/;
function cpfValid(cpf){
 if(!/^\d{11}$/.test(cpf)||/^(\d)\1{10}$/.test(cpf))return false;
 for(let n=9;n<=10;n++){let sum=0;for(let i=0;i<n;i++)sum+=Number(cpf[i])*(n+1-i);if((sum*10%11)%10!==Number(cpf[n]))return false;}
 return true;
}
export function ownerPaymentEnabled({enabled,owner,phone,ownerMode}){
 return enabled===true&&ownerMode===true&&/^\d{12,13}$/.test(owner||'')&&phone===owner;
}
export function makeOwnerGateways({stripe,stripeLive=false,pagbankToken,customer,fetcher=fetch,returnUrl,clock=Date.now}){
 const pref=id=>'CJ-JULIE-OWNER-'+id;
 const pixReady=(payer=customer)=>Boolean(pagbankToken&&payer&&cpfValid(String(payer.tax_id||''))&&typeof payer.name==='string'&&payer.name.trim().length>2&&typeof payer.email==='string'&&/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(payer.email));
 const stripeReady=()=>Boolean(stripe && stripeLive);
 async function pb(path,opts={}){
  const res=await fetcher('https://api.pagseguro.com'+path,{...opts,headers:{Authorization:'Bearer '+pagbankToken,Accept:'application/json','Content-Type':'application/json',...opts.headers},signal:AbortSignal.timeout(12000)});
  if(!res.ok){
    const body=await res.json().catch(()=>({}));
    const errs=Array.isArray(body.error_messages)?body.error_messages:[];
    const codes=errs.map(e=>String(e.code||'')).filter(code=>/^[A-Za-z0-9_]{1,40}$/.test(code)).slice(0,4);
    // Parameter paths only. Never store the provider's free text or payer data.
    const allowed=new Set(['reference_id','customer','customer.name','customer.email','customer.tax_id','customer.phones','customer.phones[0].country','customer.phones[0].area','customer.phones[0].number','items','items[0].name','items[0].quantity','items[0].unit_amount','items[0].reference_id','qr_codes','qr_codes[0].amount','qr_codes[0].amount.value','qr_codes[0].expiration_date','notification_urls','notification_urls[0]','x-idempotency-key','idempotency_key']);
    const fields=[...new Set(errs.map(e=>String(e.parameter_name||'')).filter(x=>allowed.has(x)))].slice(0,2).map(x=>x.replace(/[^A-Za-z0-9_]/g,'_'));
    throw Error('pagbank_http_'+res.status+(codes.length?'_'+codes.join('_'):'')+(fields.length?'_field_'+fields.join('_') : ''));
  }
  return res.json();
 }
 return {
  ready:(m,payer)=>m==='pix'?pixReady(payer):m==='cartao'&&stripeReady(),
  pixConfigured:()=>Boolean(pagbankToken),
  async create(row,payer=customer){
   const ref=pref(row.id),amount=row.amount;
   if(row.method==='pix'){
    if(!pixReady(payer))throw Error('pix_not_ready');
    const createdMs=row.created_at?new Date(row.created_at).getTime():clock();
    const expiresAt=new Date(createdMs+30*60000);
    const order=await pb('/orders',{method:'POST',headers:{'x-idempotency-key':row.id},body:JSON.stringify({reference_id:ref,customer:payer,items:[{name:'Teste financeiro Julie — '+row.kind,quantity:1,unit_amount:amount}],qr_codes:[{amount:{value:amount},expiration_date:expiracaoPixFortaleza(30,createdMs)}]})});
    const qr=order.qr_codes?.[0];
    if(!safeID.test(order.id||'')||order.reference_id!==ref||valorPedidoPagBankCentavos(order)!==amount||typeof qr?.text!=='string'||qr.text.length<20||qr.text.length>900)throw Error('pix_invalid_response_'+[safeID.test(order.id||''),order.reference_id===ref,valorPedidoPagBankCentavos(order)===amount,typeof qr?.text==='string'].map(Number).join(''));
    return {providerId:order.id,code:qr.text,expiresAt};
   }
   if(!stripeReady())throw Error('stripe_not_ready');
   const expiresAt=new Date((row.created_at?new Date(row.created_at).getTime():clock())+60*60000);
   const session=await stripe.checkout.sessions.create({mode:'payment',allowed_payment_method_types:['card'],line_items:[{price_data:{currency:'brl',product_data:{name:'Teste financeiro Julie — '+row.kind},unit_amount:amount},quantity:1}],success_url:returnUrl,cancel_url:returnUrl,expires_at:Math.floor(expiresAt.getTime()/1000),metadata:{origem:'julie_owner_pilot',pilot_id:row.id}}, {idempotencyKey:ref});
   if(!session.livemode||!safeID.test(session.id||'')||session.currency!=='brl'||session.amount_total!==amount||session.metadata?.pilot_id!==row.id||!/^https:\/\/checkout\.stripe\.com\//.test(session.url||''))throw Error('stripe_invalid_response');
   return {providerId:session.id,url:session.url,expiresAt};
  },
  async check(row){
   if(!safeID.test(row.provider_id||''))return 'uncertain';
   if(row.method==='pix'){
    const order=await pb('/orders/'+encodeURIComponent(row.provider_id));
    if(order.id!==row.provider_id||order.reference_id!==pref(row.id)||valorPedidoPagBankCentavos(order)!==row.amount)throw Error('pix_wrong_order');
    const charges=[...(Array.isArray(order.charges)?order.charges:[]),...(Array.isArray(order.qr_codes)?order.qr_codes.flatMap(q=>Array.isArray(q.payments)?q.payments:[]):[])];
    const paid=charges.filter(c=>['PAID','COMPLETED'].includes(c.status)&&c.amount?.currency==='BRL'&&Number(c.amount?.summary?.paid??c.amount?.value)===row.amount&&Number(c.amount?.summary?.refunded||0)===0&&Number(c.amount?.value)===row.amount);
    if(paid.length===1)return 'paid';
    const qr=order.qr_codes?.[0];
    if(clock()>new Date(row.expires_at).getTime()&&['EXPIRED','CANCELED','CANCELLED'].includes(String(order.status||qr?.status||'').toUpperCase()))return 'expired';
    return 'pending';
   }
   const session=await stripe.checkout.sessions.retrieve(row.provider_id);
   if(!session.livemode||session.id!==row.provider_id||session.metadata?.origem!=='julie_owner_pilot'||session.metadata?.pilot_id!==row.id||session.currency!=='brl'||session.amount_total!==row.amount)throw Error('stripe_wrong_session');
   if(session.payment_status==='paid'&&session.status==='complete')return 'paid';
   return session.status==='expired'?'expired':'pending';
  }
 };
}

export function makeOwnerPaymentPilot({pool,enabled,owner,gateways,qrLink,notify,clock=Date.now}){
 let init;let busy=false;let pendingConsent=null;let pendingIdentity=null;
 const state=()=>{if(!init)init=(async()=>{await pool.query(schema);await pool.query('ALTER TABLE julie_owner_payments ADD COLUMN IF NOT EXISTS last_error text');await pool.query('ALTER TABLE julie_owner_payments ADD COLUMN IF NOT EXISTS payer_first_name text');await pool.query('ALTER TABLE julie_owner_payments ADD COLUMN IF NOT EXISTS switch_from uuid');await pool.query(activeIndex);await pool.query('DROP INDEX IF EXISTS julie_owner_payments_one_active')})().catch(e=>{init=null;throw e});return init;};
 const scope=phone=>ownerPaymentEnabled({enabled,owner,phone,ownerMode:true});
 async function recent(phone){return (await pool.query('SELECT * FROM julie_owner_payments WHERE owner_phone=$1 ORDER BY created_at DESC LIMIT 1',[phone])).rows[0];}
 async function active(phone){return (await pool.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND status IN ('creating','uncertain','pending') ORDER BY created_at DESC LIMIT 1",[phone])).rows[0];}
 async function describe(row){
  if(row && row.status!=='paid'){
   const winner=(await pool.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND status='paid' AND COALESCE(switch_from,id)=COALESCE($2::uuid,$3::uuid) LIMIT 1",[row.owner_phone,row.switch_from||null,row.id])).rows[0];
   if(winner)return describe(winner);
  }
  if(!row)return {reply:'Nenhum pagamento piloto encontrado.'};
  if(row.status==='paid')return btn('Pagamento REAL de '+money(row.amount)+' confirmado pelo gateway. Piloto concluído; nenhum atendimento real criado.',check());
  if(row.status==='expired')return btn(row.last_error?.startsWith('owner_manual_reconciliation_')?'O teste anterior foi encerrado após conferência do extrato, sem pagamento identificado.':'O gateway confirmou que a cobrança expirou.',check());
  if(row.status!=='pending')return {reply:uncertain};
  if(new Date(row.expires_at).getTime()<=clock())return btn('O prazo local passou; aguardando confirmação do gateway antes de autorizar outra cobrança.',check());
  if(row.method==='pix')return {reply:'Pix REAL do teu teste — '+money(row.amount)+'. Copia e cola:\n\n'+row.pix_code+'\n\nApós pagar, envie VERIFICAR PAGAMENTO REAL. Se preferir cartão, envie TROCAR PARA CARTÃO. Não pague pelos dois meios.',ownerPilotImage:true,qrUrl:qrLink(row.id),interactive:undefined};
  return {reply:'Cartão REAL do teu teste — '+money(row.amount)+'. Abra o checkout Stripe:\n'+row.checkout_url+'\n\nDepois de pagar, envie VERIFICAR PAGAMENTO REAL.'+(row.switch_from?' Não pague o Pix anterior. Se os dois forem pagos, o piloto avisará para conferir a duplicidade.':'')};
 }
 async function reserve(phone,eventId,kind,method,switchFrom=null){
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['julie-owner:'+phone]);
   const prior=(await client.query('SELECT * FROM julie_owner_payments WHERE event_id=$1',[eventId])).rows[0];
   const current=(await client.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND status IN ('creating','uncertain','pending') LIMIT 1",[phone])).rows[0];
   if(prior){await client.query('COMMIT');return {row:prior,created:false};}
   if(switchFrom){
    const parent=(await client.query("SELECT * FROM julie_owner_payments WHERE id=$1 AND owner_phone=$2 FOR UPDATE",[switchFrom,phone])).rows[0];
    const child=(await client.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND switch_from=$2",[phone,switchFrom])).rows[0];
    if(child){await client.query('COMMIT');return {row:child,created:false};}
    if(!parent||parent.kind!==kind||parent.method!=='pix'||method!=='cartao'||!['pending','expired'].includes(parent.status)||!parent.provider_id||(current&&current.id!==parent.id)){await client.query('COMMIT');return {row:current||parent,created:false};}
   }else if(current){await client.query('COMMIT');return {row:current,created:false};}
   const count=Number((await client.query("SELECT count(*) FROM julie_owner_payments WHERE owner_phone=$1 AND created_at>now()-interval '24 hours' AND NOT (status='expired' AND provider_id IS NULL AND COALESCE(last_error,'')='owner_manual_reconciliation_no_sale_no_qr_delivered_after_deadline')",[phone])).rows[0].count);
   if(count>=2){await client.query('COMMIT');return {limit:true};}
   const row=(await client.query("INSERT INTO julie_owner_payments(id,owner_phone,event_id,kind,method,amount,status,switch_from) VALUES($1,$2,$3,$4,$5,$6,'creating',$7) RETURNING *",[randomUUID(),phone,eventId,kind,method,plans[kind],switchFrom])).rows[0];
   await client.query('COMMIT');return {row,created:true};
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
 }
 async function reconcile(row){
  if(!row||row.status!=='pending')return row;
  const next=await gateways.check(row);
  if(!['pending','paid','expired'].includes(next))return row;
  const updated=(await pool.query("UPDATE julie_owner_payments SET status=$2,checked_at=now(),paid_at=CASE WHEN $2='paid' THEN now() ELSE paid_at END WHERE id=$1 AND status='pending' RETURNING *",[row.id,next])).rows[0];
  return updated||await recent(owner);
 }
 async function handle(phone,input,eventId,ownerMode){
  if(!ownerPaymentEnabled({enabled,owner,phone,ownerMode}))return null;
  const t=norm(input);
  if(!['teste julie real','teste pagamento julie','verificar pagamento real','trocar para cartao','trocar forma de pagamento'].includes(t)&&!t.startsWith('julie_real_')&&!t.startsWith('dados piloto ')&&!pendingIdentity&&t!=='repetir pix real')return null;
  await state();
  if(t==='repetir pix real'){
    const existing=await active(phone);
    if(!existing||existing.method!=='pix'||existing.status!=='uncertain'||existing.provider_id||clock()-new Date(existing.created_at).getTime()>29*60000)return {reply:'Não há tentativa incerta de Pix recuperável dentro do prazo. Não vou criar outra cobrança.'};
    pendingConsent=null;pendingIdentity={kind:existing.kind,until:clock()+5*60000,recoverId:existing.id};
    return {reply:'Vou recuperar a mesma tentativa, com a mesma chave de idempotência. Envie novamente nome completo, CPF e e-mail do próprio pagador para confirmar. Nenhuma nova referência será criada.'};
  }
  if(['teste julie real','teste pagamento julie','julie_real_menu'].includes(t)){
   pendingConsent=null;pendingIdentity=null;const existing=await active(phone);return existing?describe(existing):menu();
  }
  if(['verificar pagamento real','julie_real_status'].includes(t)){
   const row=await recent(phone);
   try{return describe(await reconcile(row));}catch{return btn('Não consegui confirmar com o gateway. Não faça outro pagamento.',check());}
  }
  if(['trocar para cartao','trocar forma de pagamento','julie_real_switch_card'].includes(t)){
   pendingConsent=null;pendingIdentity=null;
   const original=await active(phone)||await recent(phone);
   if(!original||original.method!=='pix'||!original.provider_id||!['pending','expired'].includes(original.status))return original?describe(original):menu();
   let row;try{row=await reconcile(original)}catch{return btn('Não consegui verificar o pagamento anterior. Tente novamente antes de trocar.',check());}
   if(row.status==='paid')return describe(row);
   if(!gateways.ready('cartao'))return {reply:'Cartão indisponível no piloto.'};
   const nonce=randomUUID();pendingConsent={nonce,kind:row.kind,method:'cartao',switchFrom:row.id,until:clock()+5*60000};
   return btn('Trocar para cartão: '+money(row.amount)+'. O Pix anterior pode continuar válido no banco. Não pague os dois. A troca não cria outro atendimento; se houver pagamento duplicado, o piloto sinaliza para conferência.',[['julie_real_confirm_'+row.kind+'_cartao_'+nonce,'Confirmar troca'],['julie_real_status','Verificar pagamento']]);
  }
  const k=/^julie_real_(consulta|renovacao)$/.exec(t);if(k)return methods(k[1]);
  const choice=/^julie_real_choose_(consulta|renovacao)_(pix|cartao)$/.exec(t);
  if(choice){
    if(choice[2]==='pix'&&!gateways.ready('pix')){
      if(!gateways.pixConfigured?.())return {reply:'PagBank não configurado. Nenhuma cobrança foi criada.'};
      pendingIdentity={kind:choice[1],until:clock()+5*60000};
      return {reply:'Para gerar o Pix REAL, o PagBank exige os dados do pagador. Se quiser continuar, envie SOMENTE seus próprios dados neste formato: DADOS PILOTO Nome completo | CPF | e-mail. Eles serão usados para gerar o pagamento e não serão gravados no piloto. Não envie dados de pacientes.'};
    }
    if(!gateways.ready(choice[2]))return {reply:'Gateway não configurado. Nenhuma cobrança foi criada.'};
    const nonce=randomUUID();pendingConsent={nonce,kind:choice[1],method:choice[2],until:clock()+5*60000};return consent(choice[1],choice[2],nonce);
  }
  if(t.startsWith('dados piloto ')||pendingIdentity){
    if(!pendingIdentity||clock()>pendingIdentity.until){pendingIdentity=null;return {reply:'Solicitação expirada. Envie TESTE JULIE REAL novamente.'};}
    const value=String(input).trim().replace(/^dados piloto\s+/i,'');
    const cpfs=[...value.matchAll(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g)];
    const emails=[...value.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)];
    if(cpfs.length!==1||emails.length!==1)return {reply:'Preciso de nome completo, CPF e e-mail do próprio pagador. Pode mandar em linhas separadas.'};
    const name=value.replace(cpfs[0][0],' ').replace(emails[0][0],' ').replace(/\b(nome completo|nome|cpf|e-mail|email)\b\s*:?/gi,' ').replace(/[|,:;]+/g,' ').replace(/\s+/g,' ').trim();
    if(name.length<3||name.length>120||emails[0][0].length>150)return {reply:'Confira os dados do pagador. Nenhuma cobrança foi criada.'};
    const payer={name,tax_id:cpfs[0][0].replace(/[^0-9]/g,''),email:emails[0][0]};
    if(!gateways.ready('pix',payer))return {reply:'Confira seus próprios dados de pagador. Nenhuma cobrança foi criada.'};
    const kind=pendingIdentity.kind,recoverId=pendingIdentity.recoverId,nonce=randomUUID();pendingIdentity=null;pendingConsent={nonce,kind,method:'pix',payer,recoverId,until:clock()+5*60000};return consent(kind,'pix',nonce);
  }
  const confirm=/^julie_real_confirm_(consulta|renovacao)_(pix|cartao)_([0-9a-f-]{36})$/.exec(t);if(!confirm||typeof eventId!=='string'||!eventId||eventId.length>300)return null;
  if(!pendingConsent||pendingConsent.nonce!==confirm[3]||pendingConsent.kind!==confirm[1]||pendingConsent.method!==confirm[2]||clock()>pendingConsent.until){
    const existing=await active(phone);return existing?describe(existing):{reply:'Confirmação expirada. Envie TESTE JULIE REAL para iniciar novamente.'};
  }
  const payer=pendingConsent.payer,recoverId=pendingConsent.recoverId,switchFrom=pendingConsent.switchFrom;pendingConsent=null;
  if(!gateways.ready(confirm[2],payer))return {reply:'Gateway não configurado para este piloto. Nenhuma cobrança foi criada.'};
  let r;
  if(switchFrom){
   const parent=(await pool.query('SELECT * FROM julie_owner_payments WHERE id=$1 AND owner_phone=$2',[switchFrom,phone])).rows[0];
   if(!parent)return {reply:'Não encontrei o Pix anterior.'};
   try{if((await reconcile(parent)).status==='paid')return describe(await recent(phone));}catch{return btn('Não consegui verificar o Pix. Tente novamente antes de trocar.',check());}
  }
  if(recoverId){
    const recovered=(await pool.query("UPDATE julie_owner_payments SET status='creating' WHERE id=$1 AND owner_phone=$2 AND method='pix' AND status='uncertain' AND provider_id IS NULL AND created_at>now()-interval '29 minutes' RETURNING *",[recoverId,phone])).rows[0];
    if(!recovered)return {reply:'Essa tentativa não pode mais ser recuperada sem verificar o gateway. Nenhum novo pedido criado.'};
    r={row:recovered,created:true};
  }else r=await reserve(phone,eventId,confirm[1],confirm[2],switchFrom);
  if(r.limit)return {reply:'Limite de dois testes financeiros em 24 horas atingido.'};
  if(!r.created)return describe(r.row);
  try{
   const p=await gateways.create(r.row,payer);
   const row=(await pool.query("UPDATE julie_owner_payments SET provider_id=$2,checkout_url=$3,pix_code=$4,expires_at=$5,payer_first_name=$6,status='pending' WHERE id=$1 AND status='creating' RETURNING *",[r.row.id,p.providerId,p.url||null,p.code||null,p.expiresAt,pixDisplayName(payer?.name)||null])).rows[0];
   return describe(row);
  }catch(e){
    const stripeParam=['payment_method_types','allowed_payment_method_types','expires_at','success_url','cancel_url','mode','line_items'].includes(e?.param)?e.param:'unknown';
    const stripeType=['StripeInvalidRequestError','StripeIdempotencyError','StripePermissionError','StripeAuthenticationError','StripeAPIError','StripeConnectionError','StripeRateLimitError'].includes(e?.type)?e.type:null;
    const raw=String(e?.message||'');const diagnostic=stripeType&&r.row.method==='cartao'?'stripe_'+stripeType+'_'+stripeParam:/^(pagbank_http_[0-9]{3}(?:_[A-Za-z0-9_]{1,120})?|pix_invalid_response_[01]{4}|stripe_invalid_response|pix_not_ready|stripe_not_ready)$/.test(raw)?raw:'gateway_unknown';
    console.warn('[JULIE_OWNER_PAYMENT] creation failed',{method:r.row.method,diagnostic});
    await pool.query("UPDATE julie_owner_payments SET status='uncertain',last_error=$2 WHERE id=$1 AND status='creating'",[r.row.id,diagnostic]).catch(()=>{});
    return {reply:uncertain+' Código: '+diagnostic};
  }
 }
 async function qrDetails(id){
  if(!enabled||!/^[0-9a-f-]{36}$/i.test(id))return null;await state();
  const row=(await pool.query("SELECT pix_code,kind,amount,expires_at,payer_first_name FROM julie_owner_payments WHERE owner_phone=$1 AND id=$2 AND method='pix' AND status='pending' AND expires_at>now() AND NOT EXISTS (SELECT 1 FROM julie_owner_payments paid WHERE paid.switch_from=julie_owner_payments.id AND paid.status='paid')",[owner,id])).rows[0];
  return row?.pix_code?{code:row.pix_code,kind:row.kind,amount:row.amount,expiresAt:row.expires_at,firstName:row.payer_first_name}:null;
 }
 async function qr(id){return (await qrDetails(id))?.code||null;}
 async function tick(){
  if(!enabled||!scope(owner)||busy)return; if(pendingConsent && clock()>pendingConsent.until)pendingConsent=null;if(pendingIdentity && clock()>pendingIdentity.until)pendingIdentity=null;busy=true;
  try{
   await state();
   const pending=(await pool.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND status='pending' AND created_at>now()-interval '24 hours' AND (checked_at IS NULL OR checked_at<now()-interval '45 seconds') LIMIT 1",[owner])).rows;
   for(const row of pending){try{await reconcile(row)}catch{await pool.query('UPDATE julie_owner_payments SET checked_at=now() WHERE id=$1',[row.id]);}}
   const unpaidNotice=(await pool.query("SELECT * FROM julie_owner_payments WHERE owner_phone=$1 AND status='paid' AND notified_at IS NULL AND paid_at>now()-interval '1 day' LIMIT 2",[owner])).rows;
   for(const row of unpaidNotice){
    // At most once to prevent repeated WhatsApp messages on ambiguous send.
    const claim=await pool.query('UPDATE julie_owner_payments SET notified_at=now() WHERE id=$1 AND notified_at IS NULL RETURNING id',[row.id]);
    if(claim.rowCount){try{
     const duplicate=(await pool.query("SELECT 1 FROM julie_owner_payments WHERE owner_phone=$1 AND id<>$2 AND COALESCE(switch_from,id)=COALESCE($3::uuid,$2::uuid) AND status='paid' AND notified_at IS NOT NULL LIMIT 1",[owner,row.id,row.switch_from||null])).rowCount;
     await notify(owner,duplicate?'⚠️ Pagamento duplicado no mesmo teste Julie. Confira Pix e cartão antes de reembolsar. Nenhum atendimento foi criado.':'✅ Pagamento REAL de '+money(row.amount)+' confirmado pelo gateway. Piloto Julie concluído; nenhum atendimento real foi criado.');
    }catch{}}
   }
  }finally{busy=false;}
 }
 return {handle,qr,qrDetails,tick};
}
