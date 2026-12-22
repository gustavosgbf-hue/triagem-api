import test from 'node:test';
import assert from 'node:assert/strict';
import {phoneVariants,classifyJulieLinks,resolveJulieIdentity} from './julie-identity.js';
const db=rows=>({query:async()=>({rows})});
const self={patient_cpf:'12345678901',payer_cpf:'',account_id:7,status:'encerrado'};
const dependent={patient_cpf:'23456789012',payer_cpf:'12345678901',account_id:7,status:'encerrado'};
test('Brazilian Meta number supports 9th digit and carrier variants',()=>{
  assert.deepEqual(phoneVariants('5598991234567'),['9891234567','98991234567','59891234567']);
  assert.deepEqual(phoneVariants('123'),[]);
});
test('dependents are linked by payer and account, but never authenticated',()=>{
  const r=classifyJulieLinks([self,dependent]);
  assert.equal(r.kind,'linked');assert.equal(r.patientChoiceRequired,true);
  assert.equal(r.verified,false);assert.equal('attendanceIds' in r,false);
});
test('different unrelated payers on same phone are ambiguous',()=>{
  const r=classifyJulieLinks([{...self,account_id:null},{...dependent,account_id:null,payer_cpf:'99999999999'}]);
  assert.equal(r.kind,'ambiguous');
});
test('active doctor consultation blocks automation even for dependent',()=>{
  const r=classifyJulieLinks([self,{...dependent,status:'assumido',assumido_em:new Date().toISOString()}]);
  assert.equal(r.blockAI,true);
});
test('unknown and invalid number never yield patient data',async()=>{
  assert.equal((await resolveJulieIdentity(db([]),'5598991234567')).kind,'unknown');
  assert.equal((await resolveJulieIdentity(db([self]),'123')).kind,'unknown');
});

test('an assumed consult remains blocked until actually closed, regardless of age',()=>{
  const r=classifyJulieLinks([{...self,status:'assumido',assumido_em:'2025-01-01T00:00:00Z'}]);
  assert.equal(r.blockAI,true);
});
