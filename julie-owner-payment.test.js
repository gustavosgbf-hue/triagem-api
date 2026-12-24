import test from 'node:test';
import assert from 'node:assert/strict';
import {makeOwnerGateways,makeOwnerPaymentPilot,ownerPaymentEnabled} from './julie-owner-payment.js';
import pg from 'pg';
const owner='5511999990000',other='5511999990001';
const ref='00000000-0000-4000-8000-000000000001';
const now=Date.now(), row={id:ref,method:'pix',kind:'consulta',amount:4990,provider_id:'ORDE_testing',expires_at:new Date(now+1800000)};
const mockOrder={id:row.provider_id,reference_id:'CJ-JULIE-OWNER-'+row.id,qr_codes:[{amount:{value:4990},text:'synthetic_mock_pix_code_123456'}]};
const cust={name:'Teste Local',email:'teste@example.com',tax_id:'52998224725'};
test('explicit owner allowlist and separate live flag',()=>{
 assert.equal(ownerPaymentEnabled({enabled:true,owner,phone:owner,ownerMode:true}),true);
 for(const opts of [{enabled:false,owner,phone:owner,ownerMode:true},{enabled:true,owner,phone:other,ownerMode:true},{enabled:true,owner,phone:owner,ownerMode:false}])assert.equal(ownerPaymentEnabled(opts),false);
});
test('PIX gateway creates exact amount with isolated reference, confirms only authenticated exact paid order',async()=>{
 let response=mockOrder;let sent;
 const gateway=makeOwnerGateways({pagbankToken:'fixture',customer:cust,clock:()=>now,fetcher:async(url,opts)=>{sent={url,opts};return {ok:true,json:async()=>response}}});
 assert.equal(gateway.ready('pix'),true);
 const created=await gateway.create(row);
 assert.equal(created.code,mockOrder.qr_codes[0].text);
 assert.equal(sent.url,'https://api.pagseguro.com/orders');
 assert.equal(JSON.parse(sent.opts.body).reference_id,'CJ-JULIE-OWNER-'+row.id);
 assert.equal(JSON.parse(sent.opts.body).qr_codes[0].amount.value,4990);
 assert.equal(sent.opts.headers['x-idempotency-key'],row.id);
 assert.equal(await gateway.check(row),'pending');
 response={...mockOrder,charges:[{status:'PAID',amount:{currency:'BRL',value:4990,summary:{paid:4990,refunded:0}}}]};
 assert.equal(await gateway.check(row),'paid');
 response={...response,reference_id:'wrong'};await assert.rejects(()=>gateway.check(row),/wrong_order/);
});
test('Stripe checkout requires live mode and isolated metadata, no patient routing ID',async()=>{
 const r={...row,method:'cartao',provider_id:'cs_live_test'};let args;
 let session={livemode:true,id:r.provider_id,currency:'brl',amount_total:4990,metadata:{origem:'julie_owner_pilot',pilot_id:ref},url:'https://checkout.stripe.com/c/pay/test',payment_status:'unpaid',status:'open'};
 const stripe={checkout:{sessions:{create:async(...a)=>{args=a;return session},retrieve:async()=>session}}};
 const gate=makeOwnerGateways({stripe,stripeLive:true,returnUrl:'https://example.com/pilot'});
 assert.equal(gate.ready('cartao'),true);
 const p=await gate.create(r);assert.equal(p.url,session.url);
 assert.deepEqual(args[0].allowed_payment_method_types,['card']);assert.equal(args[0].payment_method_types,undefined);assert.equal(args[0].metadata.atendimento_id,undefined);assert.equal(args[0].metadata.pilot_id,ref);
 assert.equal(await gate.check(r),'pending');
 session={...session,status:'complete',payment_status:'paid'};assert.equal(await gate.check(r),'paid');
 session={...session,amount_total:1};await assert.rejects(()=>gate.check(r),/wrong_session/);
 assert.equal(makeOwnerGateways({stripe}).ready('cartao'),false);
 assert.equal(makeOwnerGateways({pagbankToken:'fixture',customer:{...cust,tax_id:'00000000000'}}).ready('pix'),false);
});
test('off or wrong phone never touches database',async()=>{
 const bad={query(){throw Error('must not query')}};
 const pilot=makeOwnerPaymentPilot({pool:bad,enabled:true,owner,gateways:{}});
 assert.equal(await pilot.handle(other,'teste julie real','x',true),null);
 assert.equal(await pilot.handle(owner,'teste julie real','x',false),null);
 assert.equal(await makeOwnerPaymentPilot({pool:bad,enabled:false,owner,gateways:{}}).handle(owner,'teste julie real','x',true),null);
});
test('real isolated PostgreSQL flow: one provider order, persisted QR, actual gateway confirmation, no clinic table', {skip:!process.env.JULIE_LOCAL_TEST_DB},async()=>{
 const url=new URL(process.env.JULIE_LOCAL_TEST_DB);
 assert.ok(url.hostname==='127.0.0.1'&&url.pathname==='/julie_owner_fixture');
 const pool=new pg.Pool({connectionString:url.toString()});
 try{
  let creates=0;let paid=false;let notices=0;
  const gate={ready:(m,p)=>m==='cartao'||Boolean(p?.tax_id==='52998224725'),pixConfigured:()=>true,create:async(r,p)=>{creates++;if(r.method==='pix'){assert.equal(p.tax_id,'52998224725');return {providerId:'ORDE_fixture',code:'fixture_copy_paste',expiresAt:new Date(Date.now()+1800000)}}return {providerId:'cs_live_fixture',url:'https://checkout.stripe.com/c/pay/fixture',expiresAt:new Date(Date.now()+1800000)}},check:async()=>paid?'paid':'pending'};
  const pilot=makeOwnerPaymentPilot({pool,enabled:true,owner,gateways:gate,qrLink:id=>'https://example.com/'+id,notify:async()=>{notices++}});
  const run=(x,id='evt-'+x)=>pilot.handle(owner,x,id,true);
  assert.match((await run('teste julie real')).reply,/REAL/);
  assert.match((await run('julie_real_consulta')).reply,/49,90/);
  assert.match((await run('julie_real_choose_consulta_pix')).reply,/dados do pagador/);
  const consent=await run('DADOS PILOTO Teste Local | 52998224725 | teste@example.com');
  const confirm=consent.interactive.action.buttons[0].reply.id;
  const [one,two]=await Promise.all([run(confirm,'same-event'),run(confirm,'same-event')]);
  assert.equal(creates,1);assert.ok([one,two].some(x=>x.qrUrl));
  const saved=(await pool.query('SELECT * FROM julie_owner_payments')).rows[0];
  assert.equal(saved.status,'pending');assert.equal(await pilot.qr(saved.id),'fixture_copy_paste');
  assert.match((await run('teste julie real')).reply,/fixture_copy_paste/);
  assert.doesNotMatch((await run('julie_real_status')).reply,/confirmado pelo gateway/);
  paid=true;await pool.query("UPDATE julie_owner_payments SET checked_at=now()-interval '2 minutes'");await pilot.tick();await pilot.tick();
  assert.equal(notices,1);assert.equal(await pilot.qr(saved.id),null);
  assert.match((await run('julie_real_status')).reply,/confirmado pelo gateway/);
  assert.equal((await pool.query("SELECT to_regclass('fila_atendimentos') AS name")).rows[0].name,null);
  assert.equal(Number((await pool.query('SELECT count(*) FROM julie_owner_payments')).rows[0].count),1);
  paid=false;await run('teste julie real');
  const second=await run('julie_real_choose_renovacao_cartao');
  const card=await run(second.interactive.action.buttons[0].reply.id,'card-event');
  assert.match(card.reply,/checkout.stripe.com/); assert.equal(creates,2);
  paid=true;await pilot.tick();assert.equal(notices,2);
  const third=await run('julie_real_choose_consulta_cartao');
  assert.match((await run(third.interactive.action.buttons[0].reply.id,'limit-event')).reply,/limite/i);
  assert.equal(creates,2);
 }finally{await pool.end()}
});
test('recovers same uncertain order, never creates another database row, accepts natural payer input', {skip:!process.env.JULIE_LOCAL_TEST_DB}, async()=>{
 const url=new URL(process.env.JULIE_LOCAL_TEST_DB);
 assert.ok(url.hostname==='127.0.0.1'&&url.pathname==='/julie_owner_fixture');
 const pool=new pg.Pool({connectionString:url.toString()});
 const recoveryOwner='5511999990002';let attempted=[];
 try{
 const gate={ready:(m,p)=>p?.tax_id==='52998224725',pixConfigured:()=>true,create:async r=>{attempted.push(r.id);if(attempted.length===1)throw Error('pagbank_http_400_40001');return {providerId:'ORDE_recovered',code:'fixture_recovered',expiresAt:new Date(Date.now()+1800000)}},check:async()=> 'pending'};
 const pilot=makeOwnerPaymentPilot({pool,enabled:true,owner:recoveryOwner,gateways:gate,qrLink:id=>'https://example.com/'+id,notify:async()=>{}});
 const run=(x,id='evt-'+x)=>pilot.handle(recoveryOwner,x,id,true);
 await run('teste julie real');await run('julie_real_choose_consulta_pix');
 const c=await run('Nome: Teste Local\nCPF: 52998224725\nEmail: teste@example.com');
 assert.match(c.reply,/Gerar cobrança REAL/);
 assert.match((await run(c.interactive.action.buttons[0].reply.id,'first-recovery')).reply,/pagbank_http_400_40001/);
 assert.match((await run('repetir pix real')).reply,/mesma tentativa/);
 const c2=await run('Teste Local | 52998224725 | teste@example.com');
 const p=await run(c2.interactive.action.buttons[0].reply.id,'second-recovery');
 assert.match(p.reply,/fixture_recovered/);assert.equal(attempted.length,2);assert.equal(attempted[0],attempted[1]);
 assert.equal(Number((await pool.query('SELECT count(*) FROM julie_owner_payments WHERE owner_phone=$1',[recoveryOwner])).rows[0].count),1);
 }finally{await pool.end()}
});

test('PagBank validation diagnostic records only allowlisted parameter names, never payer data',async()=>{
 const gateway=makeOwnerGateways({pagbankToken:'fixture',customer:cust,fetcher:async()=>({ok:false,status:400,json:async()=>({error_messages:[{code:'40002',parameter_name:'customer.email',description:'private data'},{code:'40002',parameter_name:'secret@example.com'}]})})});
 await assert.rejects(()=>gateway.create(row),/pagbank_http_400_40002_40002_field_customer_email$/);
});

test('owner can switch renewal PIX to card, retains both references and warns on duplicate', {skip:!process.env.JULIE_LOCAL_TEST_DB}, async()=>{
 const url=new URL(process.env.JULIE_LOCAL_TEST_DB);assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/julie_owner_fixture');
 const pool=new pg.Pool({connectionString:url.toString()});const phone='5511999990003';let creates=[],notices=[],paid=new Set();
 try{
 const gate={ready:()=>true,pixConfigured:()=>true,create:async r=>{creates.push(r);return r.method==='pix'?{providerId:'ORDE_switch_fixture',code:'fixture_switch_pix',expiresAt:new Date(Date.now()+1800000)}:{providerId:'cs_live_switch_fixture',url:'https://checkout.stripe.com/c/pay/switch-fixture',expiresAt:new Date(Date.now()+1800000)}},check:async row=>paid.has(row.method)?'paid':'pending'};
 const pilot=makeOwnerPaymentPilot({pool,enabled:true,owner:phone,gateways:gate,qrLink:id=>'https://example.com/'+id,notify:async(p,msg)=>notices.push(msg)});
 const run=(x,id='switch-event-'+x)=>pilot.handle(phone,x,id,true);
 await run('teste julie real');
 const consent=await run('julie_real_choose_renovacao_pix');
 const first=await run(consent.interactive.action.buttons[0].reply.id,'switch-pix-confirm');
 assert.match(first.reply,/59,90/);assert.match(first.reply,/TROCAR PARA CARTÃO/);
 const sw=await run('trocar para cartão');assert.match(sw.reply,/Não pague os dois/);
 const card=await run(sw.interactive.action.buttons[0].reply.id,'switch-card-confirm');
 assert.match(card.reply,/checkout.stripe.com/);assert.match(card.reply,/59,90/);
 assert.equal(creates.length,2);assert.equal(creates[1].switch_from,creates[0].id);
 assert.equal(creates[0].kind,'renovacao');assert.equal(creates[1].amount,5990);
 const again=await run(sw.interactive.action.buttons[0].reply.id,'switch-card-confirm');assert.match(again.reply,/checkout.stripe.com/);assert.equal(creates.length,2);
 paid.add('cartao');await pool.query("UPDATE julie_owner_payments SET checked_at=now()-interval '2 minutes' WHERE owner_phone=$1",[phone]);await pilot.tick();await pilot.tick();
 assert.equal(notices.length,1);assert.equal(await pilot.qr(creates[0].id),null);assert.match((await run('teste julie real')).reply,/confirmado pelo gateway/);
 paid.add('pix');await pool.query("UPDATE julie_owner_payments SET checked_at=now()-interval '2 minutes' WHERE owner_phone=$1",[phone]);await pilot.tick();await pilot.tick();
 assert.equal(notices.length,2);assert.match(notices[1],/duplicado/);
 }finally{await pool.end()}
});
