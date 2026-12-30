// Deterministic, opt-in, inbound-only patient workflow. Does not charge or
// display clinical details in WhatsApp. Expired sessions retain no data.
const clean=s=>String(s||'').trim();
const norm=s=>clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const home='https://consultaja24h.com.br/renovacao-de-receita/';
const fallback={kind:'renewal',reply:'Você pode continuar pelo formulário seguro: '+home+' . Se o tratamento mudou, envie uma receita atualizada por lá. A renovação depende da avaliação médica.'};
export function createGuidedRenewal({verify,lookup,prepare,preparePdf,enabled=false,now=()=>Date.now()}){
 const states=new Map();
 return async function handle(phone,recipient,input,{start=false,document=null}={}){
  if(!enabled)return null;
  const t=norm(input),time=now();
  for(const [p,s] of states)if(s.until<time)states.delete(p);
  const s=states.get(phone);
  if(/^(menu|cancelar|parar|julie_menu)$/.test(t)){states.delete(phone);return null;}
  if(!s){
   if(document)return null;
   if(!start)return null;
   if(states.size>=3000)return fallback;
   states.set(phone,{stage:'cpf',until:time+10*60000,messages:0});
   return {kind:'renewal',reply:'Já renovou com a gente? Posso preparar a próxima solicitação, se você quiser reaproveitar o PDF anterior. Para proteger seus dados, vamos validar sua identidade. Informe seu CPF ou escreva SAIR para usar o formulário.'};
  }
  if(++s.messages>10){states.delete(phone);return fallback;}
  if(document && s.stage!=='pdf')return null;
  if(t==='sair'||(!preparePdf&&(t==='novo pdf'||t==='mudou'))){states.delete(phone);return fallback;}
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
    if(!account||(!account.source&&!preparePdf)){states.delete(phone);return fallback;}
    s.account=account;s.stage=account.source?'confirm':'pdf';delete s.cpf;
    if(!account.source&&preparePdf)return {kind:'renewal',reply:'Identidade validada. Se quiser enviar a receita anterior em PDF (até 5 MB) para nova avaliação, envie o arquivo aqui. Não envie documentos de outra pessoa. Escreva SAIR para cancelar.'};
    return {kind:'renewal',reply:'Identidade validada. Podemos usar o PDF disponibilizado na renovação anterior se nada mudou nos medicamentos, doses ou na sua saúde. Você confirma que está tudo igual e que haverá nova avaliação médica? Responda SIM ou MUDOU.'+(preparePdf?' Para anexar a receita em PDF, escreva NOVO PDF.':'')};
   }catch{states.delete(phone);return fallback}
  }
  if(s.stage==='pdf'){
   if(!document)return {kind:'renewal',reply:'Envie o arquivo PDF ou escreva SAIR.'};
   if(document.mime_type!=='application/pdf'||!/^\d{5,30}$/.test(String(document.id)))return {kind:'renewal',reply:'Envie um PDF válido ou escreva SAIR.'};
   s.document={id:String(document.id),mime_type:document.mime_type,sha256:document.sha256};s.stage='pdf_confirm';
   return {kind:'renewal',reply:'Confirma que esta receita é sua e autoriza o envio seguro para uma nova avaliação médica? Responda SIM ou SAIR.'};
  }
  if(s.stage==='pdf_confirm'){
   if(t!=='sim')return {kind:'renewal',reply:'Responda SIM para enviar ou SAIR para cancelar.'};
   states.delete(phone);
   try{const draft=await preparePdf(s.account,s.document);if(!draft?.url)return fallback;return {kind:'renewal',reply:'Sua solicitação foi preparada para avaliação médica, sem cobrança. Revise e pague no site seguro: '+draft.url}}catch{return fallback}
  }
  if(s.stage==='confirm'){
   if(preparePdf&&(t==='novo pdf'||t==='mudou')){s.stage='pdf';return {kind:'renewal',reply:'Envie sua receita em PDF (até 5 MB), somente sua, para nova avaliação médica. Escreva SAIR para cancelar.'}}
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
