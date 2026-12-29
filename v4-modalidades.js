// Valores são parâmetros de configuração: nenhuma regra comercial fica embutida no fluxo.
export function centavos(v) {
  const n=Number(v);
  if(!Number.isSafeInteger(n)||n<0||n>100000000)return null;
  return n;
}
export const TIPOS_V4=Object.freeze(['agendado','imediato']);
const tipoV4=t=>t==='imediato'?'imediato':'agendado';
// Agendado e imediato têm preços próprios por modalidade. Configurações antigas sem imediato herdam o agendado.
export function configurarModalidades({chatCentavos,videoCentavos,chatImediatoCentavos,videoImediatoCentavos,repassePercentual}) {
  const chat=centavos(chatCentavos),video=centavos(videoCentavos),pct=Number(repassePercentual);
  const chatI=chatImediatoCentavos==null?chat:centavos(chatImediatoCentavos),videoI=videoImediatoCentavos==null?video:centavos(videoImediatoCentavos);
  if(chat===null||chat===0||video===null||video<=chat||chatI===null||chatI===0||videoI===null||videoI<=chatI||!Number.isFinite(pct)||pct<0||pct>100)throw Error('Configuração inválida');
  return {chatCentavos:chat,videoCentavos:video,chatImediatoCentavos:chatI,videoImediatoCentavos:videoI,repassePercentual:pct};
}
export function precificarModalidade(config,modalidade,tipo='agendado'){
  if(!['chat','video'].includes(modalidade))return null;
  if(tipoV4(tipo)==='imediato')return modalidade==='chat'?config.chatImediatoCentavos??config.chatCentavos:config.videoImediatoCentavos??config.videoCentavos;
  return modalidade==='chat'?config.chatCentavos:config.videoCentavos;
}
// Diferença entre as modalidades correspondentes do mesmo tipo (agendado→agendado, imediato→imediato).
export function calcularUpgrade({config,valorPagoCentavos,modalidade='chat',tipo='agendado'}){
  const pago=centavos(valorPagoCentavos);
  if(pago===null||modalidade!=='chat'||pago!==precificarModalidade(config,'chat',tipo))return null;
  return precificarModalidade(config,'video',tipo)-pago;
}
export function calcularRepasse({totalPagoCentavos,repassePercentual}) {
  const total=centavos(totalPagoCentavos),pct=Number(repassePercentual);
  if(total===null||!Number.isFinite(pct)||pct<0||pct>100)return null;
  return Math.round(total*pct/100);
}
export function tipoRelatorio({modalidade,upgradePago=false}){
  return upgradePago?'Chat → vídeo':modalidade==='video'?'Vídeo direto':'Chat';
}
export function podeLiberarVideo({featureHabilitada,upgradeSolicitado,medicoAceita,pagamentoConfirmado,valorPagoCentavos,valorTotalCentavos}){
  return featureHabilitada===true&&upgradeSolicitado===true&&medicoAceita===true&&pagamentoConfirmado===true&&centavos(valorPagoCentavos)!==null&&valorPagoCentavos===valorTotalCentavos;
}
