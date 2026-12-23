import test from 'node:test';
import assert from 'node:assert/strict';
import { criarNotificacoesMedico, configMedicoWhatsapp, preferenciasAtivas, telefoneMedicoInternacional, avisoEmail, payloadAvisoMedico, AVISO_MEDICO } from './medico-notificacoes.js';

const cutoff = '2000-01-01T00:00:00Z';
const active = {
  MEDICO_NOTIFICACOES_ATIVAS:'1', MEDICO_NOTIFICACOES_DESDE:cutoff,
  MEDICO_WHATSAPP_NOTIFICACOES_ATIVO:'1', MEDICO_WHATSAPP_VERIFICACAO_ATIVA:'1',
  MEDICO_WHATSAPP_PHONE_NUMBER_ID:'1234', WHATSAPP_TOKEN:'fake', MEDICO_WHATSAPP_TEMPLATE:'medico_nova_consulta',
  MEDICO_WHATSAPP_OTP_TEMPLATE:'medico_codigo_confirmacao',RESEND_API_KEY:'fake'
};
test('default-off, email-only and no Julie sender reuse',()=>{
  assert.equal(preferenciasAtivas({}),false);
  assert.equal(configMedicoWhatsapp({}).alert,false);
  assert.equal(configMedicoWhatsapp({...active, MEDICO_NOTIFICACOES_ATIVAS:'0'}).alert,false);
  assert.equal(configMedicoWhatsapp({...active, MEDICO_NOTIFICACOES_DESDE:'invalid'}).alert,false);
  assert.equal(configMedicoWhatsapp({...active, JULIE_PHONE_NUMBER_ID:'1234'}).alert,false);
  assert.equal(configMedicoWhatsapp({...active, MEDICO_WHATSAPP_PHONE_NUMBER_ID:'995813820290180'}).alert,false);
  assert.equal(configMedicoWhatsapp({...active, MEDICO_WHATSAPP_NOTIFICACOES_ATIVO:'0'}).alert,false);
  assert.equal(preferenciasAtivas({...active,MEDICO_WHATSAPP_NOTIFICACOES_ATIVO:'0'}),true);
  assert.equal(configMedicoWhatsapp(active).alert,true);
  assert.equal(configMedicoWhatsapp(active).otp,true);
});
test('WhatsApp template is static, email link strictly authenticated panel',()=>{
  const n='5511999990001';
  assert.equal(telefoneMedicoInternacional('(11) 99999-0001'),n);
  assert.equal(telefoneMedicoInternacional('1133330000'),null);
  assert.equal(telefoneMedicoInternacional('123'),null);
  const payload=payloadAvisoMedico(n,'medico_nova_consulta');
  assert.deepEqual(payload,{messaging_product:'whatsapp',recipient_type:'individual',to:n,type:'template',template:{name:'medico_nova_consulta',language:{code:'pt_BR'}}});
  const mail=avisoEmail();
  assert.equal(mail.text,AVISO_MEDICO+'\n\nhttps://painel.consultaja24h.com.br/');
  assert.doesNotMatch(mail.html,/consulta=|token=|triagem-api|assumir-email/);
});
test('disabled feature neither reads DB nor sends any message',async()=>{
  const forbidden=()=>{throw Error('unexpected IO');};
  const api=criarNotificacoesMedico({pool:{query:forbidden},secret:'x',env:{},fetchImpl:forbidden,sendEmail:forbidden});
  assert.equal((await api.get(1)).body.email,true);
  assert.equal((await api.get(1)).body.preferencias_disponiveis,false);
  assert.equal((await api.patch(1,{email:false,whatsapp:false})).status,503);
  assert.equal((await api.verificar(1,{consentimento:true})).status,503);
  assert.equal(await api.classificar(12),'legado');
  await api.dispatch(12,[{id:1}]);
});
test('isolated PostgreSQL: preferences, OTP, sender opt-in, idempotency, priority and failures', {skip:!process.env.CJ24_TEST_MEDICO_PG_URL}, async(t)=>{
  const {Pool}=await import('pg');
  const pool=new Pool({connectionString:process.env.CJ24_TEST_MEDICO_PG_URL});
  // Test only a dedicated empty database; fail if any app tables exist.
  const pre=await pool.query("SELECT to_regclass('public.medicos') IS NULL AS empty");
  assert.equal(pre.rows[0].empty,true,'test database must be empty and dedicated');
  t.after(()=>pool.end());
  await pool.query("CREATE TABLE medicos(id INTEGER PRIMARY KEY,telefone TEXT,email TEXT,ativo BOOLEAN,status TEXT,status_online BOOLEAN)");
  await pool.query("CREATE TABLE fila_atendimentos(id INTEGER PRIMARY KEY,tipo TEXT DEFAULT 'chat',categoria_atendimento TEXT DEFAULT 'clinico',especialidade_solicitada TEXT,horario_agendado TIMESTAMPTZ,pagamento_status TEXT DEFAULT 'confirmado',pagamento_metodo TEXT DEFAULT 'pix',valor_cobrado_centavos INTEGER DEFAULT 4990,pagamento_confirmado_em TIMESTAMPTZ DEFAULT NOW(),status TEXT DEFAULT 'aguardando',medico_id INTEGER,prioridade_medico_id INTEGER,prioridade_ate TIMESTAMPTZ,reembolso_status TEXT,triagem TEXT DEFAULT 'Sintomas fictícios')");
  await pool.query("INSERT INTO medicos VALUES(1,'11999990001','one@example.test',true,'aprovado',true),(2,'11999990002','two@example.test',true,'aprovado',false),(3,'11999990003','three@example.test',true,'aprovado',true),(4,'11999990004','four@example.test',false,'pendente',true)");
  let now=Date.now();let failWA=false;let failEmail=false;
  let emails=[],wa=[];
  const env={...active};
  const api=criarNotificacoesMedico({pool,secret:'test-only-do-not-use',env,clock:()=>now,geraCodigo:()=>'123456',sleep:async()=>{},log:{warn(){}},
    fetchImpl:async(url,init)=>{
      const body=JSON.parse(init.body);
      assert.equal(url,'https://graph.facebook.com/v25.0/1234/messages');
      wa.push(body);
      return {ok:!failWA,json:async()=>failWA?{error:'mock'}:{messages:[{id:'mock'}]}};
    },
    sendEmail:async(to,body)=>{emails.push({to,body});if(failEmail)throw Error('mock');}
  });
  await api.schema();
  const def=await api.get(3);
  assert.deepEqual(def.body,{ok:true,preferencias_disponiveis:true,email:true,whatsapp:false,whatsapp_disponivel:true,whatsapp_verificacao_disponivel:true,whatsapp_verificado:false,telefone_mascarado:'(11) •••••-0003'});
  assert.equal((await api.get(4)).status,403);
  assert.equal((await api.patch(1,{email:true,whatsapp:true,whatsapp_consentimento:true})).status,422);
  assert.equal((await api.verificar(1,{})).status,400);
  assert.equal((await api.verificar(1,{consentimento:true,telefone:'11911112222'})).status,200);
  assert.equal(wa[0].to,'5511999990001','never accept number from caller');
  assert.equal(wa[0].template.name,'medico_codigo_confirmacao');
  assert.equal((await api.verificar(1,{consentimento:true})).status,429);
  assert.equal((await api.confirmar(1,{codigo:'222222'})).status,422);
  assert.equal((await api.confirmar(1,{codigo:'123456'})).body.whatsapp_verificado,true);
  assert.equal((await api.confirmar(1,{codigo:'123456'})).status,422,'single-use challenge');
  assert.equal((await api.patch(1,{email:true,whatsapp:true})).status,422);
  assert.equal((await api.patch(1,{email:true,whatsapp:true,whatsapp_consentimento:true})).body.whatsapp,true);
  assert.equal((await api.verificar(2,{consentimento:true})).status,200);
  assert.equal((await api.confirmar(2,{codigo:'123456'})).status,200);
  await api.patch(2,{email:true,whatsapp:true,whatsapp_consentimento:true});
  await api.patch(3,{email:false,whatsapp:false});
  const doctors=[{id:1,email:'one@example.test'},{id:2,email:'two@example.test'},{id:3,email:'three@example.test'},{id:4,email:'four@example.test'}];
  await pool.query("INSERT INTO fila_atendimentos (id) VALUES(101),(102),(103),(104),(105),(106),(107),(108),(109),(110)");
  await pool.query("UPDATE fila_atendimentos SET pagamento_metodo='beta_test' WHERE id=102; UPDATE fila_atendimentos SET status='assumido',medico_id=2 WHERE id=103; UPDATE fila_atendimentos SET status='cancelado' WHERE id=104; UPDATE fila_atendimentos SET especialidade_solicitada='psiquiatria',categoria_atendimento='especialista_imediato' WHERE id=105; UPDATE fila_atendimentos SET pagamento_status='pendente' WHERE id=106; UPDATE fila_atendimentos SET prioridade_medico_id=2,prioridade_ate=NOW()+INTERVAL '1 hour' WHERE id=107; UPDATE fila_atendimentos SET tipo='renovacao' WHERE id=108; UPDATE fila_atendimentos SET horario_agendado=NOW() WHERE id=109");
  assert.equal(await api.classificar(101),'clinico');
  assert.equal(await api.classificar(102),'ignorar');
  for(const id of [105,106,108,109])assert.equal(await api.classificar(id),'legado');
  emails=[];wa=[];
  await Promise.all([api.dispatch(101,doctors),api.dispatch(101,doctors)]);
  assert.deepEqual(emails.map(e=>e.to).sort(),['one@example.test','two@example.test']);
  assert.equal(wa.length,1,'only online verified opted-in doctor, no duplicate');
  assert.equal(wa[0].template.name,'medico_nova_consulta');
  assert.equal(wa[0].to,'5511999990001');
  for(const id of [102,103,104,105,106,108,109])await api.dispatch(id,doctors);
  assert.equal(emails.length,2);assert.equal(wa.length,1);
  await api.dispatch(107,doctors);
  assert.equal(emails.at(-1).to,'two@example.test','reserved doctor only');
  assert.equal(wa.length,1,'offline doctor not notified on WA');
  await pool.query("UPDATE fila_atendimentos SET prioridade_ate=NOW()-INTERVAL '1 minute' WHERE id=107");
  await api.dispatch(107,doctors);
  assert.equal(emails.filter(x=>x.to==='two@example.test').length,2,'no repeated email to reserved recipient');
  assert.equal(wa.length,2,'release permits other eligible doctor WA');
  // Disable provider gate after opt in; allow unchanged preference and email-only setting.
  env.MEDICO_WHATSAPP_NOTIFICACOES_ATIVO='0';
  const q=await api.patch(1,{email:false,whatsapp:true});
  assert.equal(q.status,200);assert.equal(q.body.email,false);assert.equal(q.body.whatsapp,true);
  await api.dispatch(110,doctors);assert.equal(wa.length,2);
  env.MEDICO_WHATSAPP_NOTIFICACOES_ATIVO='1';
  await api.patch(1,{email:true,whatsapp:true});
  await pool.query("INSERT INTO fila_atendimentos(id) VALUES(111),(112),(113)");
  failWA=true; const oldMail=emails.length;await api.dispatch(111,doctors);
  assert.equal(emails.length,oldMail+2,'WhatsApp failure must not suppress email');
  const state=await pool.query("SELECT estado FROM medico_notificacao_fila WHERE atendimento_id=111 AND canal='whatsapp'");
  assert.equal(state.rows[0].estado,'falhou');
  failWA=false;failEmail=true;const oldWA=wa.length;await api.dispatch(112,doctors);
  assert.equal(wa.length,oldWA+1,'email failure must not suppress WhatsApp');
  failEmail=false;
  // Registered number changes: no alert and old phone proof/consent ineffective.
  await pool.query("UPDATE medicos SET telefone='11999991111' WHERE id=1");
  assert.equal((await api.get(1)).body.whatsapp_verificado,false);
  assert.equal((await api.get(1)).body.whatsapp,false);
  await api.dispatch(113,doctors);assert.equal(wa.length,oldWA+1);
  // Durable send budget and attempt count.
  now+=61000;assert.equal((await api.verificar(1,{consentimento:true})).status,200);
  for(let i=0;i<5;i++)assert.equal((await api.confirmar(1,{codigo:'654321'})).status,422);
  assert.equal((await api.confirmar(1,{codigo:'123456'})).status,422);
  now+=61000;assert.equal((await api.verificar(1,{consentimento:true})).status,200);
  now+=61000;assert.equal((await api.verificar(1,{consentimento:true})).status,429);
  // Real outbox: re-establish proof to the changed number and opt in again.
  now+=3600000;
  assert.equal((await api.verificar(1,{consentimento:true})).status,200);
  assert.equal((await api.confirmar(1,{codigo:'123456'})).status,200);
  await api.patch(1,{email:true,whatsapp:true,whatsapp_consentimento:true});
  await pool.query("INSERT INTO fila_atendimentos(id) VALUES(114),(115)");
  let releaseProvider,providerStarted,providerDone=false,emailDone=false,sendCount=0;
  const start=new Promise(r=>providerStarted=r),gate=new Promise(r=>releaseProvider=r);
  const worker=criarNotificacoesMedico({pool,secret:'test-only-do-not-use',env,backgroundWhatsapp:true,sleep:async()=>{},log:{warn(){}},
    fetchImpl:async()=>{sendCount++;providerStarted();await gate;providerDone=true;return {ok:true,json:async()=>({messages:[{id:'stub'}]})};},
    sendEmail:async()=>{emailDone=true;}
  });
  await worker.dispatch(114,[doctors[0]]);
  await start;
  assert.equal(emailDone,true);assert.equal(providerDone,false,'patient/dispatcher already returned despite pending provider');
  releaseProvider();
  for(let i=0;i<50;i++){
    const r=await pool.query("SELECT estado FROM medico_notificacao_fila WHERE atendimento_id=114 AND canal='whatsapp'");
    if(r.rows[0]?.estado==='aceito')break;
    await new Promise(r=>setTimeout(r,10));
  }
  assert.equal((await pool.query("SELECT estado FROM medico_notificacao_fila WHERE atendimento_id=114 AND canal='whatsapp'")).rows[0].estado,'aceito');
  assert.equal(sendCount,1);
  // Simulate restart after durable enqueue but before worker took the job.
  await pool.query("INSERT INTO medico_notificacao_fila(atendimento_id,medico_id,canal,estado) VALUES(115,1,'whatsapp','pendente')");
  const recovered=criarNotificacoesMedico({pool,secret:'test-only-do-not-use',env,backgroundWhatsapp:true,fetchImpl:async()=>({ok:true,json:async()=>({messages:[{id:'recovered'}]})}),sendEmail:async()=>{},sleep:async()=>{}});
  await recovered.processarPendentes();
  assert.equal((await pool.query("SELECT estado FROM medico_notificacao_fila WHERE atendimento_id=115 AND canal='whatsapp'")).rows[0].estado,'aceito');
  // Verify routes use auth middleware, don't allow doctor ID supplied in body.
  const routes=[];
  const app=Object.fromEntries(['get','patch','post'].map(verb=>[verb,(path,...handlers)=>routes.push({verb,path,handlers})]));
  const auth=()=>{};api.montarRotas(app,auth);
  assert.equal(routes.length,4);assert.ok(routes.every(r=>r.handlers[0]===auth));
});

