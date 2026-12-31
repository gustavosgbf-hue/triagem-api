import {test} from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {phoneProof,proofForLegacy,eligibleDocument,requireBoundOrder,readPatientToken,loadEligible,ELIGIBLE,samePatient} from './renovacao-inteligente.js';
const secret='fake-secret',a={id:1,cpf:'12345678901',tel:'11912345678'};
const req=(id,extra={})=>({headers:{authorization:'Bearer '+jwt.sign({id,tipo:'paciente',...extra},secret,{expiresIn:'1h'})}});
test('CPF/phone self-assertion does not authorize legacy access',()=>{
 assert(!proofForLegacy(readPatientToken(req(1),secret),a,secret));
 const c={telefone_verificado_hash:phoneProof(a.tel,secret),telefone_verificado_em:Date.now()};
 assert(proofForLegacy(c,a,secret));assert(!proofForLegacy(c,{...a,tel:'11987654321'},secret));
 assert(!proofForLegacy({...c,telefone_verificado_em:Date.now()-25*3600*1000},a,secret));
 assert.match(ELIGIBLE,/conta_paciente_id=\$1/);assert.match(ELIGIBLE,/conta_paciente_id IS NULL AND \$4::boolean/);
});
test('verified account and only exact owner can modify bound renewals',()=>{
 assert(samePatient(a,{cpf:a.cpf,tel:'5511912345678'}));
 assert(!samePatient(a,{cpf:'12345678900',tel:a.tel}));
 const row={conta_paciente_id:1,questionario:{renovacao_vinculada:true}};
 assert(requireBoundOrder(req(1),row,secret));
 assert(!requireBoundOrder(req(2),row,secret));assert(!requireBoundOrder({headers:{}},row,secret));
});
test('only internal issued PDF, never client-supplied or external URLs',async()=>{
 assert.equal(eligibleDocument('https://files.test/a/1.pdf','https://files.test'),'https://files.test/a/1.pdf');
 assert.equal(eligibleDocument('https://evil.test/a/1.pdf','https://files.test'),null);
 assert.equal(eligibleDocument('https://files.test/a/1.pdf?token=x','https://files.test'),null);
 const pool={query:async(q,args)=>{assert.deepEqual(args,[1,a.cpf,a.tel,false,42]);assert.match(q,/f.id=\$5/);return {rows:[{id:42,renovacao_receita_url:'https://evil.test/a.pdf'}]}}};
 assert.deepEqual(await loadEligible(pool,{...a,legacy:false},42,'https://files.test'),[]);
});
import express from 'express';
import {installGuidedHandoff} from './renovacao-inteligente.js';
test('Julie checkout handoff cannot be redeemed by another authenticated account',async()=>{
 const accounts={1:a,2:{...a,id:2}};
 const pool={query:async(q,[id])=>{
 if(q=== 'SELECT id,nome,email,cpf,tel FROM pacientes WHERE id=$1 LIMIT 1')return {rows:[accounts[id]]};
 assert.match(q,/conta_paciente_id=\$2/);return {rows:[{id:55,nome:'Paciente fictício'}]};
 }};
 const app=express();app.use(express.json());
 installGuidedHandoff(app,pool,{enabled:true,secret,rateLimit:(_q,_s,n)=>n()});
 const server=app.listen(0);const url='http://localhost:'+server.address().port+'/api/paciente/renovacao-inteligente/retomar';
 const handoff=jwt.sign({tipo:'renovacao_handoff',id:55,owner:1},secret,{expiresIn:'10m'});
 const redeem=(id,h)=>fetch(url,{method:'POST',headers:{...req(id).headers,'content-type':'application/json'},body:JSON.stringify({handoff:h})});
 try{assert.equal((await redeem(2,handoff)).status,404);assert.equal((await redeem(1,handoff+'z')).status,404);assert.equal((await redeem(1,handoff)).status,200);}finally{server.close()}
});
import {tipoReceitaCompativel} from './renovacao-inteligente.js';
test('different prescription type requires a new document; unknown prior only permits unknown selection',()=>{
 assert(tipoReceitaCompativel({tipo_receita:'azul'},'azul'));
 assert(tipoReceitaCompativel({tipo_receita:'azul'},'nao_sei'));
 assert(!tipoReceitaCompativel({tipo_receita:'azul'},'amarela'));
 assert(!tipoReceitaCompativel({},'branca'));
});
