import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {issueRenewalAddressToken,addressTokenOwns,normalizeResidentialAddress,installRenewalAddress} from './renovacao-endereco.js';
const secret='isolated-test-secret';
const addr={cep:'65000-000',rua:'Rua de Teste',numero:'42',bairro:'Centro',cidade:'Cidade',uf:'MA'};
test('token bound to one order, rejects tampering',()=>{
 const t=issueRenewalAddressToken(123,secret);
 assert(addressTokenOwns(t,123,secret));assert(!addressTokenOwns(t,124,secret));assert(!addressTokenOwns(t+'x',123,secret));
});
test('normalizes only needed address fields',()=>{
 assert.equal(normalizeResidentialAddress(addr),'Rua de Teste, 42 · Centro · Cidade/MA · CEP 65000000');
 assert.equal(normalizeResidentialAddress({...addr,uf:'XX'}),null);
 assert.equal(normalizeResidentialAddress({...addr,numero:''}),null);
});
test('HTTP guard, paid-only mutation, idempotent replay, no overwrite',async()=>{
 const rows=new Map([[1,{paid:false,addr:null}],[2,{paid:true,addr:null}]]);
 const pool={query:async(q,[id,a])=>{
  const r=rows.get(id);if(q.startsWith('UPDATE')){
   assert.match(q,/pagamento_status='confirmado'/);assert.match(q,/tipo='renovacao_digital'/);
   if(r?.paid&&!r.addr){r.addr=a;return {rowCount:1}}return {rowCount:0};
  }return {rows:r?.paid?[{endereco:r.addr}]:[]};
 }};
 const app=express();app.use(express.json());installRenewalAddress(app,pool,{secret,enabled:true,rateLimit:(_q,_s,next)=>next()});
 const server=app.listen(0);try{
  const url='http://localhost:'+server.address().port;
  const post=(id,t,a=addr)=>fetch(url+'/api/renovacao/'+id+'/endereco-residencial',{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+t},body:JSON.stringify({endereco:a})});
  assert.equal((await post(2,issueRenewalAddressToken(1,secret))).status,404);
  assert.equal((await post(1,issueRenewalAddressToken(1,secret))).status,409);assert.equal(rows.get(1).addr,null);
  const t=issueRenewalAddressToken(2,secret);
  assert.equal((await post(2,t)).status,200);
  assert.equal((await post(2,t)).status,200);
  assert.equal((await post(2,t,{...addr,numero:'43'})).status,409);
 }finally{server.close()}
});
