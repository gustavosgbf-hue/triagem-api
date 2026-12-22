// Isolated identity confirmation for Julie's allowlisted checkout.
// Codes never authenticate a website session or merge/create patient accounts.
import {createHash,randomInt,randomUUID,timingSafeEqual} from "node:crypto";
import {enviarCodigoWhatsapp,canaisDisponiveis} from "./otp-telefone.js";

const digits=s=>String(s||"").replace(/\D/g,"");
const normalizedPhone=s=>{
 const d=digits(s),local=d.startsWith("55")?d.slice(2):d;
 if(!/^\d{10,11}$/.test(local))return "";
 return local.length===11?local.slice(0,2)+local.slice(3):local;
};
const hash=(id,code)=>createHash("sha256").update(id+":"+code+":"+(process.env.JWT_SECRET||"")).digest("hex");
const same=(a,b)=>{
 const x=Buffer.from(String(a||""),"hex"),y=Buffer.from(String(b||""),"hex");
 return x.length===y.length&&x.length===32&&timingSafeEqual(x,y);
};
export function createJulieIdentityOtp(pool,{otpEnv=process.env,sendWhatsApp=({telefone,codigo})=>enviarCodigoWhatsapp({telefone,codigo,env:otpEnv}),sendEmail,now=()=>new Date()}={}) {
 let schema;
 const ensure=()=>schema||=(async()=>{
   await pool.query(`CREATE TABLE IF NOT EXISTS julie_wa_otp (
     phone_key text PRIMARY KEY, cpf text NOT NULL, challenge_id uuid NOT NULL,
     code_hash text NOT NULL, expires_at timestamptz NOT NULL,
     attempts integer NOT NULL DEFAULT 0, sends_window timestamptz NOT NULL DEFAULT now(),
     sends integer NOT NULL DEFAULT 0, verified_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
   )`);
 })().catch(e=>{schema=null;throw e});
 return async function verify({action,phone,recipient,cpf,channel,code}) {
  const key=normalizedPhone(phone),identity=digits(cpf);
  if(normalizedPhone(recipient)!==key)return {ok:false,message:"O número do WhatsApp não corresponde ao cadastro."};
  if(!key||!/^\d{11}$/.test(identity))return {ok:false,message:"Dados inválidos. Confira o cadastro."};
  if(action==="send" && !["email","whatsapp"].includes(channel))return {ok:false};
  if(action!=="send"&&action!=="check")return {ok:false};
  await ensure();
  // Never send to an email supplied in chat. The email must already belong to the matched CPF.
  const found=await pool.query(`SELECT id,cpf,tel,email FROM pacientes
    WHERE regexp_replace(COALESCE(cpf,''),'\\D','','g')=$1 ORDER BY id LIMIT 2`,[identity]);
  if(found.rows.length!==1)return {ok:false,message:"Não consegui validar este cadastro. Utilize o aplicativo ou fale com a equipe."};
  const patient=found.rows[0],registered=normalizedPhone(patient.tel);
  if(!registered||registered!==key)return {ok:false,message:"Este CPF não está vinculado a este WhatsApp. Por segurança, faça a validação pelo aplicativo ou procure a equipe."};
  if(action==="check"){
    if(!/^\d{6}$/.test(String(code||"")))return {ok:false,message:"Código inválido."};
    const current=await pool.query(`SELECT challenge_id,code_hash,expires_at,attempts,cpf FROM julie_wa_otp WHERE phone_key=$1`,[key]);
    const item=current.rows[0];
    if(!item||item.cpf!==identity||Number(item.attempts)>=6||new Date(item.expires_at)<=now())return {ok:false,message:"Código expirado ou tentativas esgotadas. Solicite outro código."};
    if(!same(item.code_hash,hash(item.challenge_id,String(code)))){
      await pool.query("UPDATE julie_wa_otp SET attempts=attempts+1 WHERE phone_key=$1 AND challenge_id=$2",[key,item.challenge_id]);
      return {ok:false,message:"Código incorreto. Verifique os dígitos."};
    }
    const claimed=await pool.query(`UPDATE julie_wa_otp SET verified_at=now(),expires_at=now(),updated_at=now()
      WHERE phone_key=$1 AND challenge_id=$2 AND cpf=$3 AND attempts<6 AND expires_at>now()
      RETURNING phone_key`,[key,item.challenge_id,identity]);
    return {ok:claimed.rowCount===1,message:"Código expirado ou já utilizado."};
  }
  if(channel==="whatsapp"&&!canaisDisponiveis(otpEnv).whatsapp)return {ok:false,message:"O envio por WhatsApp ainda não está habilitado. Escolha E-mail."};
  const email=String(patient.email||"").trim();
  if(channel==="email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return {ok:false,message:"Este cadastro não tem um e-mail válido. Procure a equipe."};
  const id=randomUUID(),value=String(randomInt(0,1000000)).padStart(6,"0");
  const stored=await pool.query(`INSERT INTO julie_wa_otp (phone_key,cpf,challenge_id,code_hash,expires_at,sends,sends_window)
    VALUES ($1,$2,$3,$4,now()+interval '5 minutes',1,now())
    ON CONFLICT (phone_key) DO UPDATE SET cpf=EXCLUDED.cpf,challenge_id=EXCLUDED.challenge_id,
    code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,attempts=0,verified_at=NULL,
    sends=CASE WHEN julie_wa_otp.sends_window>now()-interval '10 minutes' THEN julie_wa_otp.sends+1 ELSE 1 END,
    sends_window=CASE WHEN julie_wa_otp.sends_window>now()-interval '10 minutes' THEN julie_wa_otp.sends_window ELSE now() END,
    updated_at=now() WHERE julie_wa_otp.sends_window<=now()-interval '10 minutes' OR julie_wa_otp.sends<4
    RETURNING challenge_id`,[key,identity,id,hash(id,value)]);
  if(!stored.rowCount)return {ok:false,message:"Muitos códigos solicitados. Aguarde dez minutos."};
  try {
    if(channel==="whatsapp")await sendWhatsApp({telefone:recipient,codigo:value});
    else if(typeof sendEmail==="function")await sendEmail(email,value);
    else throw Error("email_sender_unavailable");
  }catch {
    await pool.query("DELETE FROM julie_wa_otp WHERE phone_key=$1 AND challenge_id=$2",[key,id]).catch(()=>{});
    return {ok:false,message:"Não foi possível enviar pelo canal escolhido. Tente o outro canal."};
  }
  return {ok:true};
 };
}
