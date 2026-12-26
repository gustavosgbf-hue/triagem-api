import {createPilotFlowMessage,newPilotFlowToken} from './julie-native-flow.js';
// Owner-only WhatsApp simulation: never touch patients, payment providers or clinical queues.
const clean=v=>String(v??'').trim();
const normalize=v=>clean(v).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
const button=(body,items)=>({reply:body,interactive:{type:'button',body:{text:body},footer:{text:'Simulação segura • Sem pagamento real'},action:{buttons:items.map(([id,title])=>({type:'reply',reply:{id,title}}))}}});
const price=n=>'R$ '+(n/100).toFixed(2).replace('.',',');
const menu=()=>button('🧪 Teste da Julie. Escolha o serviço para simular, sem cobrança ou atendimento real.',[['julie_pilot_consult','Consulta'],['julie_pilot_renew','Renovação'],['julie_pilot_cancel','Cancelar']]);
const quizPrompt=kind=>kind==='consulta'
 ?'🧪 Conte o que está sentindo, há quanto tempo e se possui alergias ou toma medicamentos. Pode responder naturalmente, em uma única mensagem. Use somente dados fictícios.'
 :'🧪 Informe medicamento fictício, se a dose mudou e se houve efeitos adversos. Pode responder naturalmente, em uma única mensagem. Não envie documentos reais.';
const payment=kind=>button('🧪 Respostas registradas. '+(kind==='consulta'?'Consulta':'Renovação de receita')+' — '+price(kind==='consulta'?4990:5990)+'. Escolha uma forma de pagamento *simulada*.',[['julie_pilot_pix','Pix teste'],['julie_pilot_card','Cartão teste'],['julie_pilot_cancel','Cancelar']]);
function startQuiz(s,flowId,flowMode){
 if(flowId){
  const token=newPilotFlowToken(),interactive=createPilotFlowMessage(s.kind,flowId,token,flowMode);
  if(interactive){s.stage='flow';s.flowToken=token;s.flowUntil=Date.now()+15*60000;return {reply:interactive.body.text,interactive};}
 }
 s.stage='quiz';return {reply:quizPrompt(s.kind)};
}
export function createQuizPilot(){
 const sessions=new Map();
 return (phone,input,{allowed,enabled=false,flowId='',renewFlowId='',flowMode='draft',flowResponse=null}={})=>{
  if(!enabled||!allowed||phone!==allowed)return null;
  const text=clean(input),t=normalize(text);
  if(t==='teste julie'||t==='julie_pilot_menu'){sessions.set(phone,{stage:'choose'});return menu();}
  const s=sessions.get(phone);if(!s)return null;
  if(t==='julie_pilot_cancel'||t==='cancelar teste'){sessions.delete(phone);return {reply:'Simulação encerrada. Nenhum pedido ou cobrança foi criado.'};}
  if(s.stage==='choose'){
   if(['consulta','julie_pilot_consult'].includes(t)){s.kind='consulta';return startQuiz(s,flowId,flowMode);}
   if(['renovacao','julie_pilot_renew'].includes(t)){s.kind='renovacao';return startQuiz(s,renewFlowId,flowMode);}
   return menu();
  }
  if(s.stage==='flow' && t==='julie_pilot_flow_unavailable'){
    delete s.flowToken;delete s.flowUntil;s.stage='quiz';
    return {reply:'🧪 O formulário do WhatsApp está temporariamente indisponível. Para continuar a simulação, responda em uma mensagem com dados fictícios.\n\n'+quizPrompt(s.kind)};
  }
  if(s.stage==='flow'){
   if(flowResponse && s.flowToken===flowResponse.flow_token && s.kind===flowResponse.tipo && Date.now()<s.flowUntil){
    delete s.flowToken;delete s.flowUntil;s.stage='payment';return payment(s.kind);
   }
   return {reply:'🧪 O formulário ainda não foi concluído. Abra a mensagem anterior ou envie CANCELAR TESTE.'};
  }
  if(s.stage==='quiz'){
   if(text.length<12)return {reply:'Pode me contar um pouco mais? Basta responder normalmente, sem numerar. 💚'};
   // Never persist sensitive clinical answers in this synthetic test.
   s.stage='payment';return payment(s.kind);
  }
  if(s.stage==='payment'){
   if(['pix','pix teste','julie_pilot_pix'].includes(t)){s.stage='waiting';return button('🧪 Pix simulado confirmado, sem criar código pagável. Pedido na fila fictícia; aguardando aceite médico fictício.',[['julie_pilot_assume','Simular aceite'],['julie_pilot_cancel','Cancelar']]);}
   if(['cartao','cartao teste','julie_pilot_card'].includes(t)){s.stage='waiting';return button('🧪 Cartão simulado aprovado. Nenhum dado de cartão foi solicitado. Pedido na fila fictícia.',[['julie_pilot_assume','Simular aceite'],['julie_pilot_cancel','Cancelar']]);}
   return payment(s.kind);
  }
  if(s.stage==='waiting'){
   if(['assumir teste','julie_pilot_assume'].includes(t)){
    if(s.kind==='renovacao'){s.stage='renewal_delivery';return button('🧪 Médico fictício assumiu a renovação. Nenhum pedido real foi criado.',[['julie_pilot_deliver','Simular entrega'],['julie_pilot_cancel','Cancelar']]);}
    sessions.delete(phone);return button('🧪 Médico fictício assumiu. Simulação concluída. Nenhum pedido real foi criado.',[['julie_pilot_menu','Novo teste']]);
   }
   return button('🧪 Aguardando aceite fictício do médico.',[['julie_pilot_assume','Simular aceite'],['julie_pilot_cancel','Cancelar']]);
  }
  if(s.stage==='renewal_delivery'){
   if(t!=='julie_pilot_deliver')return {reply:'🧪 Aguardando a entrega fictícia do documento. Nenhum lembrete foi agendado.'};
   s.stage='renewal_reminder_consent';
   return button('🧪 Documento fictício entregue. Quer escolher uma data para receber um lembrete de reavaliação? É opcional; não é garantia de nova receita.',[['julie_pilot_reminder_yes','Quero lembrar'],['julie_pilot_reminder_no','Agora não']]);
  }
  if(s.stage==='renewal_reminder_consent'){
   if(t==='julie_pilot_reminder_no'){sessions.delete(phone);return {reply:'🧪 Tudo certo. Nenhum lembrete foi agendado.'};}
   if(t==='julie_pilot_reminder_yes'){s.stage='renewal_reminder_date';return {reply:'🧪 Informe uma data futura (DD/MM/AAAA) escolhida por você. Nenhuma mensagem real será agendada.'};}
   return {reply:'🧪 Escolha se deseja receber o lembrete. É opcional.'};
  }
  if(s.stage==='renewal_reminder_date'){
   const match=/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
   const now=new Date(),today=new Date(now.toISOString().slice(0,10)+'T00:00:00Z');
   const day=match?new Date(match[3]+'-'+match[2]+'-'+match[1]+'T00:00:00Z'):null;
   if(!day||!Number.isFinite(day.getTime())||day.toISOString().slice(0,10)!==match[3]+'-'+match[2]+'-'+match[1]||day<=today||day-today>366*86400000)return {reply:'🧪 Escolha uma data válida futura, dentro de um ano (DD/MM/AAAA).'};
   s.stage='renewal_reminder_confirm';s.reminderDate=text;
   return button('🧪 Lembrete de reavaliação em '+text+'. Confirme se deseja recebê-lo. Nenhum envio real.',[['julie_pilot_reminder_confirm','Confirmar lembrete'],['julie_pilot_reminder_no','Agora não']]);
  }
  if(s.stage==='renewal_reminder_confirm'){
   if(t==='julie_pilot_reminder_no'){sessions.delete(phone);return {reply:'🧪 Nenhum lembrete foi agendado.'};}
   if(t==='julie_pilot_reminder_confirm'){const date=s.reminderDate;sessions.delete(phone);return button('🧪 Lembrete simulado para '+date+'. Nenhuma mensagem real será enviada.',[['julie_pilot_menu','Novo teste']]);}
   return {reply:'🧪 Confirme ou recuse o lembrete.'};
  }
  sessions.delete(phone);return null;
 };
}
