import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {registrarOnboardingEspecialistaV4,validarVinculoV4} from '../v4-onboarding-especialista.js';
import {permissoesPainelV4} from '../painel-unificado-acesso.js';
const body={especialidade:'psiquiatria',crm:'12345',uf:'MA',rqe:'8765',confirmado_cfm:true};
test('verificação obrigatória, CRM, UF, RQE e especialidade estritos',()=>{
  assert.ok(validarVinculoV4('1',body));
  for (const patch of [{confirmado_cfm:false},{rqe:''},{crm:'fake'},{uf:'XX'},{ativo:true},{especialidade:'<script>'}])
    assert.equal(validarVinculoV4('1',{...body,...patch}),null);
});
async function fixture({enabled=true,medPatch={},existing=null}={}) {
  const med={id:1,nome:'Pessoa Teste',nome_exibicao:'Pessoa Teste',email:'teste@example.invalid',senha_hash:'hash',crm:'12345',uf:'MA',ativo:false,status:'pendente',status_online:false,...medPatch};
  let esp=existing,queries=[];
  const client={async query(sql,a){
    queries.push(sql);
    if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT'||sql.startsWith('SELECT pg_advisory'))return {rows:[]};
    if(sql.includes('FROM medicos WHERE'))return {rows:[med]};
    if(sql.includes('FROM especialistas'))return {rows:esp?[esp]:[]};
    if(sql.includes('INSERT INTO especialistas')){
      assert.match(sql,/true,false,'\[\]'::jsonb/);
      assert.equal(a[3],med.senha_hash); assert.equal(a[4],med.crm);
      {const {contratoConfirmadoEm,...cfg}=JSON.parse(a[12]);assert.deepEqual(cfg,{chatCentavos:11990,videoCentavos:19990,repassePercentual:70,contratoModo:'externo'});assert.ok(!Number.isNaN(Date.parse(contratoConfirmadoEm)),'contrato confirmado registrado');}
      esp={id:2,especialidade:a[7],crm:a[4],uf:a[5],rqe:a[6],email:a[2],ativo:true,visivel:false,v4_origem_medico_id:a[13],v4_config:JSON.parse(a[12])};
      return {rows:[esp]};
    }
    if(sql.includes('UPDATE medicos')){med.status=a[1];med.ativo=false;med.status_online=false;return {rows:[]};}
    throw Error('unexpected');
  },release(){}};
  const pool={query:async()=>({rows:[]}),connect:async()=>client};
  const app=express();app.use(express.json());
  registrarOnboardingEspecialistaV4(app,{pool,checkAdmin:(req,res,next)=>req.get('x-admin-password')==='test'?next():res.sendStatus(403),medicoBloqueado:()=>false,env:{ESPECIALISTAS_V4_ONBOARDING_LIBERADO:enabled?'1':'0'}});
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  const patch=(data=body,auth=true)=>fetch(base+'/api/admin/medico/1/v4-vincular-especialista',{method:'PATCH',headers:{'Content-Type':'application/json',...(auth?{'x-admin-password':'test'}:{})},body:JSON.stringify({contrato_assinado:true,...data})});
  return {patch,queries,med,get esp(){return esp},close:()=>server.close()};
}
test('default gate fail closed; unauth no writes',async()=>{
  const f=await fixture({enabled:false});try {
    assert.equal((await f.patch()).status,503);
    assert.equal((await f.patch(body,false)).status,403);
    assert.equal(f.queries.length,0);
  } finally {f.close();}
});
test('hidden profile with shared credentials and specialist-only access, idempotent',async()=>{
  const f=await fixture();try{
    assert.equal((await f.patch({...body,contrato_assinado:false})).status,400);
    assert.equal((await f.patch()).status,200);
    assert.equal(f.med.status,'vinculado_v4_especialista');
    assert.equal(f.med.ativo,false);
    assert.equal(f.med.status_online,false);
    assert.equal(f.esp.visivel,false);
    const permissions=permissoesPainelV4({med:f.med,esp:f.esp,senhaMed:true,senhaEsp:true});
    assert.deepEqual(permissions,{generalista:false,especialista:true});
    assert.equal((await (await f.patch()).json()).ja_vinculado,true);
    assert.equal(f.queries.filter(s=>s.includes('INSERT INTO especialistas')).length,1);
  }finally{f.close();}
});
test('never overwrites existing profiles or mismatched CRM, never converts active doctor',async()=>{
  for (const options of [{existing:{id:2,visivel:true}},{medPatch:{crm:'666'}},{medPatch:{ativo:true,status:'aprovado'}}]) {
    const f=await fixture(options);try{
      assert.equal((await f.patch()).status,409);assert.equal(f.queries.filter(s=>s.includes('INSERT INTO especialistas')).length,0);
      assert.ok(f.queries.includes('ROLLBACK'));
    }finally{f.close();}
  }
});
