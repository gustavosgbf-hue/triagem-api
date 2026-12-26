// Valores são parâmetros de configuração: nenhuma regra comercial fica embutida no fluxo.
export function centavos(v) {
  const n=Number(v);
  if(!Number.isSafeInteger(n)||n<0||n>100000000)return null;
  return n;
}
export function configurarModalidades({chatCentavos,videoCentavos,repassePercentual}) {
  const chat=centavos(chatCentavos),video=centavos(videoCentavos),pct=Number(repassePercentual);
  if(chat===null||chat===0||video===null||video<=chat||!Number.isFinite(pct)||pct<0||pct>100)throw Error('Configuração inválida');
  return {chatCentavos:chat,videoCentavos:video,repassePercentual:pct};
}
export function precificarModalidade(config,modalidade){
  if(!['chat','video'].includes(modalidade))return null;
  return modalidade==='chat'?config.chatCentavos:config.videoCentavos;
}
export function calcularUpgrade({config,valorPagoCentavos,modalidade='chat'}){
  const pago=centavos(valorPagoCentavos);
  if(pago===null||modalidade!=='chat'||pago!==config.chatCentavos)return null;
  return config.videoCentavos-pago;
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

// Per-professional restriction separate from pricing and global rollout flags.
// This mode is deliberately blocked from the current public chat-only V4.
export function somenteVideoAgendadoV4(row) {
  return row?.v4_config?.somenteVideoAgendado === true;
}
export function permiteChatAgendadoV4(row) {
  return !somenteVideoAgendadoV4(row);
}
export function configurarPoliticaModalidadeV4(body) {
  if (!Object.prototype.hasOwnProperty.call(body || {}, 'somenteVideoAgendado')) return {};
  if (typeof body.somenteVideoAgendado !== 'boolean') throw Error('Política de modalidade inválida');
  return body.somenteVideoAgendado ? {somenteVideoAgendado:true,aceitaUpgrade:false} : {somenteVideoAgendado:false};
}
