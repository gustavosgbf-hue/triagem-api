import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createGuidedRenewal} from './julie-renovacao-guiada.js';
test('native guided renewal requires OTP, explicit confirmation, creates only one draft, no clinical details in reply',async()=>{
 let prepared=0,proof=0;const handle=createGuidedRenewal({enabled:true,
 verify:async x=>{if(x.action==='check'){proof++;return {ok:x.code==='123456'}}return {ok:true}},
 lookup:async()=>({source:{id:55,medicacoes:'DADO CLÍNICO FICTÍCIO'}}),
 prepare:async()=>{prepared++;return {url:'https://consultaja24h.com.br/renovacao-de-receita/#retomar=fake'}}});
 const p='5511999999999';
 assert.match((await handle(p,p,'renovação',{start:true})).reply,/CPF/);
 assert.match((await handle(p,p,'52998224725')).reply,/código/);
 assert.match((await handle(p,p,'000000')).reply,/não validado/);
 assert.equal(prepared,0);
 const v=await handle(p,p,'123456');assert.match(v.reply,/SIM ou MUDOU/);assert(!v.reply.includes('DADO CLÍNICO'));
 const r=await handle(p,p,'SIM');assert.match(r.reply,/sem cobrança/);assert.equal(prepared,1);
 assert.equal(await handle(p,p,'SIM'),null);assert.equal(prepared,1);assert.equal(proof,2);
});
test('disabled or changed treatment cannot create a draft; session isolated by sender',async()=>{
 let prepared=0;const handle=createGuidedRenewal({enabled:true,verify:async()=>({ok:true}),lookup:async()=>({source:{id:1}}),prepare:async()=>{prepared++}});
 await handle('1','1','renovação',{start:true});
 assert.equal(await handle('2','2','52998224725'),null);
 await handle('1','1','52998224725');await handle('1','1','123456');
 assert.match((await handle('1','1','mudou')).reply,/formulário seguro/);assert.equal(prepared,0);
 const off=createGuidedRenewal({enabled:false});assert.equal(await off('1','1','renovação',{start:true}),null);
});
