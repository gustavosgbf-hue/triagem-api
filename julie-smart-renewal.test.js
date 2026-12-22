import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {installSmartRenewal,renewalHistorySql} from './julie-smart-renewal.js';
const secret='test-only-secret';
async function run({enabled=true,token}={}) {
 let handler,queries=0,status=200,body;
 installSmartRenewal({get(_,fn){handler=fn;}},{async query(sql,args){queries++;assert.deepEqual(args,[42]);return {rows:[{id:1,completed_at:'2026-12-01',cpf:'private'}]};}},{enabled,secret});
 const res={set(){},status(n){status=n;return this;},sendStatus(n){status=n;return this;},json(v){body=v;return this;}};
 await handler({headers:{authorization:token?'Bearer '+token:''}},res);
 return {queries,status,body};
}
test('disabled and unauthenticated never query',async()=>{
 assert.equal((await run({enabled:false})).status,404);
 assert.equal((await run()).queries,0);
 assert.equal((await run()).status,401);
});
test('wrong role cannot read',async()=>{
 assert.equal((await run({token:jwt.sign({id:42,tipo:'medico'},secret,{expiresIn:60})})).queries,0);
});
test('authenticated response only contains minimal metadata',async()=>{
 const r=await run({token:jwt.sign({id:42,tipo:'paciente'},secret,{expiresIn:60})});
 assert.equal(r.status,200);assert.equal(r.queries,1);
 assert.deepEqual(r.body,{ok:true,pedidos:[{id:1,completed_at:'2026-12-01'}],valorCentavos:5990});
 assert.match(renewalHistorySql,/f.conta_paciente_id::text=p.id::text/);
});
