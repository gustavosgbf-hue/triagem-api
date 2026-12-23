// Isolated synthetic pilot: no DB, gateway, or clinical queue access.
export function createQuizPilot(){
 const sessions=new Map();
 return function handle(phone,input,{allowed,enabled=false}={}){
  if(!enabled||!allowed||phone!==allowed)return null;
  const t=String(input||'').trim().toLowerCase();
  if(t==='teste julie'){sessions.set(phone,{stage:'choose'});return {reply:'🧪 SIMULAÇÃO — sem cobrança. Escolha CONSULTA ou RENOVAÇÃO.'};}
  const s=sessions.get(phone);if(!s)return null;
  if(t==='cancelar teste'){sessions.delete(phone);return {reply:'Simulação encerrada.'};}
  if(s.stage==='choose'){
   if(!['consulta','renovação','renovacao'].includes(t))return {reply:'Escolha CONSULTA ou RENOVAÇÃO.'};
   s.kind=t==='consulta'?'consulta':'renovacao';s.price=s.kind==='consulta'?4990:5990;s.stage='quiz';
   return {reply:s.kind==='consulta'?'🧪 Quiz fictício: responda em uma mensagem: 1. Queixa; 2. Duração; 3. Alergias e medicamentos. Use apenas dados inventados.':'🧪 Quiz fictício: responda em uma mensagem: 1. Medicamento fictício; 2. Mudança de dose; 3. Efeitos adversos. Não envie documentos reais.'};
  }
  if(s.stage==='quiz'){
   if(!/^1[.)][\s\S]+2[.)][\s\S]+3[.)][\s\S]+/.test(String(input)))return {reply:'Use o formato 1. resposta; 2. resposta; 3. resposta, com dados fictícios.'};
   s.stage='payment';return {reply:'🧪 Respostas recebidas. Valor simulado: R$ '+(s.price/100).toFixed(2).replace('.',',')+'. Escolha PIX TESTE ou CARTÃO TESTE.'};
  }
  if(s.stage==='payment'){
   if(!['pix teste','cartão teste','cartao teste'].includes(t))return {reply:'Escolha PIX TESTE ou CARTÃO TESTE. Nenhuma cobrança será criada.'};
   s.stage='waiting';return {reply:'🧪 Pagamento simulado confirmado. Pedido na fila fictícia. Aguarde o médico. Digite ASSUMIR TESTE para simular o aceite.'};
  }
  if(s.stage==='waiting'&&t==='assumir teste'){sessions.delete(phone);return {reply:'🧪 Médico fictício assumiu o atendimento. Simulação concluída. Nenhum pedido real foi criado.'};}
  return {reply:'Simulação ativa. Digite ASSUMIR TESTE ou CANCELAR TESTE.'};
 };
}
