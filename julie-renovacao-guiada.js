// Deterministic, opt-in, inbound-only patient workflow. Does not charge or
// display clinical details in WhatsApp. Expired sessions retain no data.
const clean=s=>String(s||'').trim();
const norm=s=>clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const home='https://consultaja24h.com.br/renovacao-de-receita/';
const fallback={kind:'renewal',reply:'Você pode continuar pelo formulário seguro: '+home+' . Se o tratamento mudou, envie uma receita atualizada por lá. A renovação depende da avaliação médica.'};
export function createGuidedRenewal({verify,lookup,prepare,enabled=false,now=()=>Date.now()}){
 const states=new Map();
 return async function handle(phone,recipient,input,{start=false}={}){
  if(!enabled)return null;
  const t=norm(input),time=now();
  for(const [p,s] of states)if(s.until<time)states.delete(p);
  const s=states.get(phone);
  if(/^(menu|cancelar|parar|julie_menu)$/.test(t)){states.delete(phone);return null;}
  if(!s){
   if(!start)return null;
   if(states.size>=3000)return fallback;
   states.set(phone,{stage:'cpf',until:time+10*60000,messages:0});
   return {kind:'renewal',reply:'Já renovou com a gente? Posso preparar a próxima solicitação, se você quiser reaproveitar o PDF anterior. Para proteger seus dados, vamos validar sua identidade. Informe seu CPF ou escreva SAIR para usar o formulário.'};
  }
  if(++s.messages>10){states.delete(phone);return fallback;}
  if(t==='sair'||t==='novo pdf'||t==='mudou'){states.delete(phone);return fallback;}
  if(s.stage==='cpf'){
   const cpf=clean(input).replace(/\D/g,'');if(!/^\d{11}$/.test(cpf))return {kind:'renewal',reply:'Informe o CPF com 11 dígitos ou escreva SAIR.'};
   s.cpf=cpf;s.stage='otp';
   try{const v=await verify({action:'send',phone,recipient,cpf,channel:'email'});if(!v.ok){states.delete(phone);return fallback}}catch{states.delete(phone);return fallback}
   return {kind:'renewal',reply:'Se o cadastro estiver válido, enviamos um código para o contato já cadastrado. Informe os seis dígitos ou escreva SAIR.'};
  }
  if(s.stage==='otp'){
   if(!/^\d{6}$/.test(t))return {kind:'renewal',reply:'Informe os seis dígitos do código ou escreva SAIR.'};
   try{
    const r=await verify({action:'check',phone,recipient,cpf:s.cpf,code:t});
    if(!r.ok)return {kind:'renewal',reply:'Código não validado. Confira ou escreva SAIR.'};
    const account=await lookup(recipient,s.cpf);
    if(!account||!account.source){states.delete(phone);return fallback;}
    s.account=account;s.stage='confirm';delete s.cpf;
    return {kind:'renewal',reply:'Identidade validada. Podemos usar o PDF disponibilizado na renovação anterior se nada mudou nos medicamentos, doses ou na sua saúde. Você confirma que está tudo igual e que haverá nova avaliação médica? Responda SIM ou MUDOU.'};
   }catch{states.delete(phone);return fallback}
  }
  if(s.stage==='confirm'){
   if(t!=='sim')return {kind:'renewal',reply:'Para continuar com o PDF anterior, responda SIM. Se houve mudanças, escreva MUDOU.'};
   // Consume before preparing so repeated messages cannot create a second draft.
   states.delete(phone);
   try{
    const draft=await prepare(s.account);
    if(!draft?.url)return fallback;
    return {kind:'renewal',reply:'Pronto! Sua solicitação está preparada para nova avaliação médica, sem cobrança. Entre na sua conta para revisar e pagar com segurança: '+draft.url};
   }catch{return fallback}
  }
  states.delete(phone);return fallback;
 };
}
