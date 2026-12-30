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
 const {rows}=await pool.query(`SELECT f.id,f.medicacoes,f.data_nascimento,f.renovacao_receita_pronta_em,f.renovacao_receita_url ${ELIGIBLE}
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
   return res.json({ok:true,pedidos:rows.map(x=>({id:x.id,medicamentos:x.medicacoes,completed_at:x.renovacao_receita_pronta_em,data_nascimento:x.data_nascimento}))});
  }catch{return res.status(503).json({ok:false,error:'Histórico indisponível.'});}
 });
}
export function requireBoundOrder(req,row,secret){
 if(row?.questionario?.renovacao_vinculada!==true)return true;
 const c=readPatientToken(req,secret);return !!c&&c.id===Number(row.conta_paciente_id);
}
