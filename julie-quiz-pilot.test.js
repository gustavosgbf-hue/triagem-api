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
