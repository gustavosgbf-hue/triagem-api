import test from 'node:test';
import assert from 'node:assert/strict';
import {createQuizPilot} from './julie-quiz-pilot.js';
const owner='5598991344646',options={allowed:owner,enabled:true};
for(const [kind,expected] of [['julie_pilot_consult','R$ 49,90'],['julie_pilot_renew','R$ 59,90']]){
 test('owner-only synthetic '+kind,()=>{
  const handle=createQuizPilot();
  assert.equal(handle('other','teste julie',options),null);
  assert.equal(handle(owner,'teste julie',{...options,enabled:false}),null);
  assert.equal(handle(owner,'teste julie',options).interactive.action.buttons.length,3);
  assert.match(handle(owner,kind,options).reply,/fictíci|fictício/);
  const payment=handle(owner,'Queixa inventada, três dias, nenhuma alergia.',options);
  assert.match(payment.reply,new RegExp(expected.replace('R$ ','R\\$ ')));
  assert.equal(payment.interactive.action.buttons[0].reply.id,'julie_pilot_pix');
  assert.match(handle(owner,'julie_pilot_pix',options).reply,/sem criar código pagável/);
  assert.match(handle(owner,'julie_pilot_assume',options).reply,/Nenhum pedido real/);
 });
}
test('natural answers and cancel',()=>{
 const h=createQuizPilot();h(owner,'teste julie',options);h(owner,'consulta',options);
 assert.match(h(owner,'oi',options).reply,/um pouco mais/);
 assert.match(h(owner,'Tenho queixa inventada há 3 dias',options).reply,/49,90/);
 assert.match(h(owner,'cartão teste',options).reply,/Nenhum dado de cartão/);
 assert.match(h(owner,'cancelar teste',options).reply,/encerrada/);
});
test('renewal reminder requires fictitious delivery, explicit consent and valid date',()=>{
 const h=createQuizPilot();h(owner,'teste julie',options);h(owner,'renovacao',options);
 h(owner,'Medicamento fictício, sem alterações informadas.',options);h(owner,'pix teste',options);
 assert.match(h(owner,'julie_pilot_reminder_yes',options).reply,/Aguardando aceite/);
 assert.match(h(owner,'julie_pilot_assume',options).reply,/Nenhum pedido real/);
 assert.match(h(owner,'julie_pilot_reminder_yes',options).reply,/Aguardando a entrega/);
 assert.match(h(owner,'julie_pilot_deliver',options).reply,/opcional/);
 assert.match(h(owner,'julie_pilot_reminder_yes',options).reply,/data futura/);
 assert.match(h(owner,'31/02/2027',options).reply,/data válida/);
 const day=new Date(Date.now()+14*86400000).toISOString().slice(0,10).split('-').reverse().join('/');
 assert.match(h(owner,day,options).reply,/Confirme/);
 assert.match(h(owner,'julie_pilot_reminder_confirm',options).reply,/Nenhuma mensagem real/);
 assert.equal(h(owner,'julie_pilot_reminder_confirm',options),null);
});
test('renewal reminder opt out ends synthetic flow',()=>{
 const h=createQuizPilot();h(owner,'teste julie',options);h(owner,'renovacao',options);
 h(owner,'Medicamento fictício, sem alterações informadas.',options);h(owner,'cartão teste',options);
 h(owner,'julie_pilot_assume',options);h(owner,'julie_pilot_deliver',options);
 assert.match(h(owner,'julie_pilot_reminder_no',options).reply,/Nenhum lembrete/);
 assert.equal(h(owner,'julie_pilot_reminder_confirm',options),null);
});
