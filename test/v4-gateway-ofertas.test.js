import test from 'node:test';import assert from 'node:assert/strict';
import {criarGatewayOfertaV4} from '../v4-gateway-ofertas.js';
const input={id:18,valor_cobrado:119.90,paciente_nome:'Teste',paciente_email:'test@example.invalid',paciente_cpf:'52998224725',v4_oferta_checkout_ate:new Date('2026-12-24T06:30:00Z')};
test('V4 payment flags do not require disabling live reconciliation',async()=>{
 const g=criarGatewayOfertaV4({pagbankToken:'fake',pixReady:()=>false,stripeReady:()=>true,consultarPedido:async id=>({id,pago:true})});
 assert.equal(g.ready('pix'),false);assert.equal(g.ready('cartao'),true);assert.equal(g.ready('other'),false);
 assert.equal((await g.status({...input,v4_oferta_meio:'pix',pagbank_order_id:'ORDE-test'})).paid,true);
});
test('Pix order exact amount, UTC-3 expiration, idempotency and verified status',async()=>{
 const calls=[];const g=criarGatewayOfertaV4({pagbankToken:'mock',pixReady:()=>true,pagbankUrl:'https://sandbox.example.invalid',apiUrl:'https://api.example.invalid',fetchImpl:async(url,opts)=>{calls.push({url,opts});return{ok:true,json:async()=>({id:'ORDE-mock',qr_codes:[{text:'PIX-MOCK'}]})}},consultarPedido:async id=>({id,pago:false})});
 assert.equal(g.ready('pix'),true);
 const a={...input,v4_oferta_meio:'pix'};
 assert.deepEqual(await g.create(a),{id:'ORDE-mock',code:'PIX-MOCK'});await g.create(a);
 const p=JSON.parse(calls[0].opts.body);assert.equal(calls[0].url,'https://sandbox.example.invalid/orders');
 assert.equal(p.qr_codes[0].expiration_date,'2026-12-24T03:30:00-03:00');
 assert.equal(new Date(p.qr_codes[0].expiration_date).toISOString(),input.v4_oferta_checkout_ate.toISOString());
 assert.equal(p.qr_codes[0].amount.value,11990);assert.equal(p.items[0].unit_amount,11990);
 assert.equal(calls[0].opts.headers['x-idempotency-key'],calls[1].opts.headers['x-idempotency-key']);
 assert.equal(await g.status({...a,pagbank_order_id:'ORDE-mock'}),null);
});
test('Stripe V4 pins compatibility version verified in sandbox and uses canonical amount',async()=>{
 const calls=[];const stripe={checkout:{sessions:{create:async(body,opts)=>{calls.push({body,opts});return{id:'cs_test_mock',url:'https://checkout.stripe.com/test'}},retrieve:async()=>({id:'cs_test_mock',payment_status:'paid',status:'complete'})}}};
 const g=criarGatewayOfertaV4({stripe,stripeReady:()=>true});const x=await g.create({...input,v4_oferta_meio:'cartao'});
 assert.equal(x.id,'cs_test_mock');assert.equal(calls[0].opts.apiVersion,'2025-04-30.basil');assert.equal(calls[0].body.line_items[0].price_data.unit_amount,11990);
 assert.equal(calls[0].body.payment_method_types[0],'card');assert.equal((await g.status({...input,v4_oferta_meio:'cartao',stripe_checkout_session_id:x.id})).paid,true);
});
