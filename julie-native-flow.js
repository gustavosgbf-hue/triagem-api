// WhatsApp Flow 7.3, stateless screens, for synthetic owner-only pilot.
// No Flow data endpoint, real patient identification, billing or clinical persistence.
import { randomBytes } from 'node:crypto';
const choose=(name,label,options)=>({type:'RadioButtonsGroup',name,label,required:true,'data-source':options.map(([id,title])=>({id,title}))});
const area=(name,label,required=true)=>({type:'TextArea',name,label,required});
const screen=(id,title,content,next,payload,sensitive=[])=>({
 id,title,...(next?{}:{terminal:true}),...(sensitive.length?{sensitive}:{}),
 layout:{type:'SingleColumnLayout',children:[
  {type:'TextCaption',text:'SIMULAÇÃO: use apenas informações fictícias.'},
  ...content,
  {type:'Footer',label:next?'Continuar':'Enviar teste','on-click-action':next?{name:'navigate',next:{type:'screen',name:next},payload:{}}:{name:'complete',payload}}
 ]}
});
const consult=[
 screen('CONSULTA_UM','Consulta 1/3',[area('queixa','O que você está sentindo?')],'CONSULTA_DOIS',null,['queixa']),
 screen('CONSULTA_DOIS','Consulta 2/3',[choose('duracao','Há quanto tempo?',[
  ['hoje','Começou hoje'],['1d','1 dia'],['2d','2 dias'],['3d','3 dias'],['4a7d','4 a 7 dias'],['mais7d','Mais de 7 dias']
 ])],'CONSULTA_TRES',null,['duracao']),
 screen('CONSULTA_TRES','Consulta 3/3',[
  choose('alergia','Possui alergia a medicamentos?', [['nao','Não'],['sim','Sim'],['nao_sei','Não sei']]),
  area('informacoes','Alergias e medicamentos em uso (opcional)',false)
 ],null,{tipo:'consulta',queixa:'${screen.CONSULTA_UM.form.queixa}',duracao:'${screen.CONSULTA_DOIS.form.duracao}',alergia:'${form.alergia}',informacoes:'${form.informacoes}'},['alergia','informacoes'])
];
const renew=[
 screen('RENOVACAO_UM','Renovação 1/3',[area('medicamento','Medicamento fictício e dose')],'RENOVACAO_DOIS',null,['medicamento']),
 screen('RENOVACAO_DOIS','Renovação 2/3',[choose('mudanca','Houve mudança de dose?', [['nao','Não'],['sim','Sim'],['nao_sei','Não sei']])],'RENOVACAO_TRES',null,['mudanca']),
 screen('RENOVACAO_TRES','Renovação 3/3',[
  choose('efeitos','Teve efeitos adversos?', [['nao','Não'],['sim','Sim'],['nao_sei','Não sei']]),
  area('observacoes','Observações (opcional)',false)
 ],null,{tipo:'renovacao',medicamento:'${screen.RENOVACAO_UM.form.medicamento}',mudanca:'${screen.RENOVACAO_DOIS.form.mudanca}',efeitos:'${form.efeitos}',observacoes:'${form.observacoes}'},['efeitos','observacoes'])
];
export const JULIE_PILOT_FLOW_JSON=Object.freeze({version:'7.3',screens:consult});
export const JULIE_RENEW_FLOW_JSON=Object.freeze({version:"7.3",screens:renew});
export function createPilotFlowMessage(kind,flowId,token,mode='draft'){
 if(!/^[0-9]{8,30}$/.test(String(flowId))||!/^[a-f0-9]{32}$/.test(token))return null;
 const renewal=kind==='renovacao';
 return {type:'flow',
  body:{text:renewal?'Renovação simulada: 3 etapas em um único formulário.':'Consulta simulada: 3 etapas em um único formulário.'},
  footer:{text:'Somente teste do proprietário, sem cobrança.'},
  action:{name:'flow',parameters:{
   flow_message_version:'3',flow_id:String(flowId),flow_token:token,flow_cta:'Abrir formulário',
   mode:mode==='published'?'published':'draft',flow_action:'navigate',
   flow_action_payload:{screen:renewal?'RENOVACAO_UM':'CONSULTA_UM'}
  }}
 };
}
export function newPilotFlowToken(){return randomBytes(16).toString('hex');}
export function parsePilotFlowResponse(message){
 if(message?.type!=='interactive'||message.interactive?.type!=='nfm_reply')return null;
 const raw=message.interactive?.nfm_reply?.response_json;
 if(typeof raw!=='string'||raw.length>5000)return null;
 try{
  const r=JSON.parse(raw);
  if(!r||Array.isArray(r)||typeof r!=='object'||!/^[a-f0-9]{32}$/.test(r.flow_token||'')||!['consulta','renovacao'].includes(r.tipo))return null;
  if(r.tipo==='consulta'&&!(typeof r.queixa==='string'&&r.queixa.trim().length>=5&&r.queixa.length<=600&&['hoje','1d','2d','3d','4a7d','mais7d'].includes(r.duracao)&&['nao','sim','nao_sei'].includes(r.alergia)))return null;
  if(r.tipo==='renovacao'&&!(typeof r.medicamento==='string'&&r.medicamento.trim().length>=5&&r.medicamento.length<=600&&['nao','sim','nao_sei'].includes(r.mudanca)&&['nao','sim','nao_sei'].includes(r.efeitos)))return null;
  return {flow_token:r.flow_token,tipo:r.tipo};
 }catch{return null;}
}
