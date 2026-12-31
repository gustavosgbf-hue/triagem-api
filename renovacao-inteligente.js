import jwt from 'jsonwebtoken';
import {createHmac} from 'node:crypto';

const digits=v=>String(v||'').replace(/\D/g,'');
const phone=v=>{const d=digits(v);return d.startsWith('55')&&d.length>=12?d.slice(2):d};
export function phoneProof(phoneValue,secret){return createHmac('sha256',secret).update('renew-phone:'+phone(phoneValue)).digest('hex')}
export function readPatientToken(req,secret){
  try{const t=String(req.headers.authorization||'').match(/^Bearer (\S+)$/i)?.[1];
    const c=jwt.verify(t,secret,{algorithms:['HS256']});return c.tipo==='paciente'&&Number.isSafeInteger(c.id)&&c.id>0&&c.exp?c:null;
  }catch{return null;}
}
export function proofForLegacy(c,account,secret,now=Date.now()){
  const p=phone(account?.tel);
  return /^\d{10,11}$/.test(p)&&c?.telefone_verificado_hash===phoneProof(p,secret)&&
    Number.isFinite(c?.telefone_verificado_em)&&now-c.telefone_verificado_em>=0&&now-c.telefone_verificado_em<24*3600*1000;
}
export function samePatient(a,b){return digits(a?.cpf).length===11&&digits(a.cpf)===digits(b?.cpf)&&/^\d{10,11}$/.test(phone(a.tel))&&phone(a.tel)===phone(b?.tel)}
export const ELIGIBLE = `FROM fila_atendimentos f
WHERE f.tipo='renovacao_digital' AND f.pagamento_status='confirmado' AND LOWER(COALESCE(f.status,'')) IN ('encerrado','finalizado','finalizada','concluido','concluído')
 AND COALESCE(f.reembolso_status,'') NOT IN ('processando','concluido','parcial_concluido','confirmado','reembolsado','refunded')
 AND f.renovacao_receita_pronta_em IS NOT NULL
 AND regexp_replace(COALESCE(f.cpf,''),'[^0-9]','','g')=$2
 AND (f.conta_paciente_id=$1 OR (f.conta_paciente_id IS NULL AND $4::boolean
   AND regexp_replace(COALESCE(f.tel,''),'[^0-9]','','g') IN ($3,'55'||$3)))`;
export function eligibleDocument(url,base){
 try{const u=new URL(url),b=new URL(base);return u.protocol==='https:'&&u.origin===b.origin&&u.pathname.startsWith(b.pathname.replace(/\/$/,'')+'/')&&u.pathname.toLowerCase().endsWith('.pdf')&&!u.search&&!u.hash?u.href:null;}catch{return null;}
}
export async function verifiedAccount(pool,req,secret){
 const tok=readPatientToken(req,secret);if(!tok)return null;
 const {rows}=await pool.query('SELECT id,nome,email,cpf,tel FROM pacientes WHERE id=$1 LIMIT 1',[tok.id]);
 const account=rows[0];return account&&digits(account.cpf).length===11&&/^\d{10,11}$/.test(phone(account.tel))?{...account,cpf:digits(account.cpf),tel:phone(account.tel),legacy:proofForLegacy(tok,account,secret)}:null;
}
export async function loadEligible(pool,account,id,base){
 const args=[account.id,account.cpf,account.tel,account.legacy];
 const {rows}=await pool.query(`SELECT f.id,f.medicacoes,f.data_nascimento,f.questionario->>'tipo_receita' AS tipo_receita,f.renovacao_receita_pronta_em,f.renovacao_receita_url ${ELIGIBLE}
  ${id?'AND f.id=$5':''} ORDER BY f.renovacao_receita_pronta_em DESC LIMIT ${id?'1':'10'}`,id?[...args,id]:args);
 return rows.map(x=>({...x,document:eligibleDocument(x.renovacao_receita_url,base)})).filter(x=>x.document);
}
export function installSmartRenewalHistory(app,pool,{enabled,secret,base,rateLimit}){
 app.get('/api/paciente/renovacao-inteligente',rateLimit,async(req,res)=>{
  res.set('Cache-Control','no-store');
  if(!enabled)return res.sendStatus(404);
  try{
   const a=await verifiedAccount(pool,req,secret);if(!a)return res.sendStatus(401);
   const rows=await loadEligible(pool,a,null,base);
   // Never return a file URL; only safe choices scoped to the authenticated patient.
   return res.json({ok:true,pedidos:rows.map(x=>({id:x.id,medicamentos:x.medicacoes,completed_at:x.renovacao_receita_pronta_em,data_nascimento:x.data_nascimento,tipo_receita:x.tipo_receita||null}))});
  }catch{return res.status(503).json({ok:false,error:'Histórico indisponível.'});}
 });
}
export function tipoReceitaCompativel(source,selected){
 const original=String(source?.tipo_receita||'nao_sei');
 const choice=String(selected||'nao_sei');
 return original===choice||choice==='nao_sei';
}
export function requireBoundOrder(req,row,secret){
 if(row?.questionario?.renovacao_vinculada!==true)return true;
 const c=readPatientToken(req,secret);return !!c&&c.id===Number(row.conta_paciente_id);
}

// Julie may call this only after a successful, single-use OTP and a matching
// registered sender. A signed handoff is not a patient login or a payment.
export async function guidedAccount(pool,recipient,cpf,base,allowNew=false){
 const p=phone(recipient),d=digits(cpf);if(!/^\d{10,11}$/.test(p)||!/^\d{11}$/.test(d))return null;
 const {rows}=await pool.query(`SELECT id,nome,email,cpf,tel FROM pacientes
 WHERE regexp_replace(COALESCE(cpf,''),'[^0-9]','','g')=$1
 AND regexp_replace(COALESCE(tel,''),'[^0-9]','','g') IN ($2,'55'||$2) LIMIT 2`,[d,p]);
 if(rows.length!==1)return null;
 const account={...rows[0],cpf:d,tel:p,legacy:true};
 const [source]=await loadEligible(pool,account,null,base);
 return source||allowNew?{...account,source}:null;
}
export async function prepareGuidedRenewal(pool,account,{secret,base,price=5990}){
 const db=await pool.connect();
 try{
  await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(97125,$1)',[account.id]);
  const [source]=await loadEligible(db,account,account.source.id,base);
  if(!source || String(source.medicacoes||'').trim().length<3)throw Error('missing_source');
  const {rows:active}=await db.query(`SELECT id,pagamento_status,COALESCE(anexos_urls->>'receita_anterior','')<>'' AS doc
       FROM fila_atendimentos WHERE conta_paciente_id=$1 AND tipo='renovacao_digital'
       AND questionario->>'pedido_origem_id'=$2 AND criado_em>NOW()-interval '48 hours'
       AND status IN ('pagamento_pendente','aguardando','assumido') ORDER BY id DESC LIMIT 1`,[account.id,String(source.id)]);
  let id;
  if(active.length){if(active[0].pagamento_status!=='pendente'||!active[0].doc)throw Error('already_active');id=active[0].id;}
  else{
   const q={renovacao_vinculada:true,reutilizacao_documento:true,pedido_origem_id:source.id,origem_pedido:'julie_recompra',tipo_receita:source.tipo_receita||'nao_sei',mudanca_dose:'Não',efeitos_colaterais:'Sem alteração informada',declara_avaliacao:true};
   const {rows}=await db.query(`INSERT INTO fila_atendimentos
      (nome,tel,tel_documentos,cpf,tipo,triagem,status,pagamento_status,queixa,medicacoes,data_nascimento,email,
       questionario,valor_cobrado_centavos,conta_paciente_id,anexos_urls)
      VALUES ($1,$2,$2,$3,'renovacao_digital',$4,'pagamento_pendente','pendente','Renovação digital',$5,$6,$7,$8,$9,$10,$11) RETURNING id`,[
      account.nome,account.tel,account.cpf,'RENOVAÇÃO DE RECEITA — RECOMPRA JULIE',source.medicacoes,source.data_nascimento||'',account.email||null,
      JSON.stringify(q),price,account.id,JSON.stringify({receita_anterior:source.document})
   ]);id=rows[0].id;
  }
  await db.query('COMMIT');
  const token=jwt.sign({tipo:'renovacao_handoff',id:Number(id),owner:Number(account.id)},secret,{algorithm:'HS256',expiresIn:'30m'});
  return {url:'https://consultaja24h.com.br/renovacao-de-receita/#retomar='+encodeURIComponent(token)};
 }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
}
export function installGuidedHandoff(app,pool,{enabled,secret,rateLimit,addressToken}){
 app.post('/api/paciente/renovacao-inteligente/retomar',rateLimit,async(req,res)=>{
  res.set('Cache-Control','no-store');if(!enabled)return res.sendStatus(404);
  try{
   const a=await verifiedAccount(pool,req,secret);if(!a)return res.sendStatus(401);
   const c=jwt.verify(String(req.body?.handoff||''),secret,{algorithms:['HS256']});
   if(c.tipo!=='renovacao_handoff'||c.owner!==Number(a.id)||!Number.isSafeInteger(c.id))return res.sendStatus(404);
   const {rows}=await pool.query(`SELECT id,nome,cpf,tel,email,data_nascimento,medicacoes
    FROM fila_atendimentos WHERE id=$1 AND conta_paciente_id=$2 AND tipo='renovacao_digital'
    AND pagamento_status='pendente' AND status='pagamento_pendente'
    AND questionario->>'origem_pedido'='julie_recompra' AND COALESCE(anexos_urls->>'receita_anterior','')<>''`,[c.id,a.id]);
   if(!rows[0])return res.sendStatus(404);
   return res.json({ok:true,pedido:rows[0],valorCentavos:5990,documentReused:true,...(addressToken?{enderecoToken:addressToken(c.id)}:{})});
  }catch{return res.sendStatus(404);}
 });
}
