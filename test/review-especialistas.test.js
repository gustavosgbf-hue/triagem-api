import {test} from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {criarGateReviewEspecialistas} from '../review-especialistas.js';
const secret='test-only-not-production';
const account={id:42,nome:'Apple Review Patient',tel:'98900000000'};
async function run({enabled='1', row=account, tipo='paciente', token=true, dbError=false}={}){
 let status=200, passed=false, queried=0;
 const gate=criarGateReviewEspecialistas({env:{ESPECIALISTAS_REVIEW_ENABLED:enabled,JWT_SECRET:secret},poolFn:()=>({query:async(sql,params)=>{queried++; assert.match(sql,/^SELECT/);assert.deepEqual(params,[42]);if(dbError)throw Error();return {rows:row?[row]:[]};}})});
 const req={headers:{authorization:token?'Bearer '+jwt.sign({id:42,tipo},secret):''}};
 const res={set(){},status(v){status=v;return this},json(){return this}};
 await gate(req,res,()=>{passed=true});
 return {status,passed,queried};
}
test('feature disabled by default; no DB lookup',async()=>assert.deepEqual(await run({enabled:''}),{status:404,passed:false,queried:0}));
test('requires patient JWT',async()=>{assert.equal((await run({token:false})).status,401);assert.equal((await run({tipo:'medico'})).status,401)});
test('other patients denied; strict account identity',async()=>{assert.equal((await run({row:{...account,tel:'98911111111'}})).status,403);assert.equal((await run({row:{...account,nome:'Other'}})).status,403);assert.equal((await run({row:null})).status,403)});
test('Review only, DB failure fails closed',async()=>{assert.equal((await run()).passed,true);assert.equal((await run({dbError:true})).status,503)});
