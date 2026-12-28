// Opt-in isolated local PostgreSQL test. Never reads DATABASE_URL or production.
import test from 'node:test';import assert from 'node:assert/strict';
import pg from 'pg';import jwt from 'jsonwebtoken';import express from 'express';
import {criarAcessoAtendimento,hashChave} from '../acesso-atendimento.js';
import {criarServicoReabertura,chatReaberto,encerrarChatReaberto,reabrirManualSemPedido,garantirSchemaReabertura} from '../reabertura.js';
import {criarNotificacoesReabertura} from '../reabertura-notificacoes.js';
const socket=process.env.REABERTURA_TEST_PG_SOCKET;
test('PostgreSQL: ownership, concurrency, verified recipients, projections, second closure', {skip:!socket}, async()=>{
 const pool=new pg.Pool({host:socket,port:55489,user:'reabertura_test',database:'reabertura_test',max:8});
 try{
 await pool.query(`CREATE TABLE medicos(id BIGINT PRIMARY KEY,ativo BOOLEAN,email TEXT,nome TEXT);
 CREATE TABLE pacientes(id BIGINT PRIMARY KEY,email TEXT,cpf TEXT,tel TEXT);
 CREATE TABLE fila_atendimentos(id BIGINT PRIMARY KEY,status TEXT,tipo TEXT,categoria_atendimento TEXT,pagamento_status TEXT,reembolso_status TEXT,medico_id BIGINT,encerrado_em TIMESTAMPTZ,criado_em TIMESTAMP,conta_paciente_id BIGINT,tel TEXT,cpf TEXT,pagador_cpf TEXT,email TEXT,acesso_hashes TEXT[] NOT NULL DEFAULT '{}',status_atendimento TEXT);
 CREATE TABLE mensagens(id BIGSERIAL PRIMARY KEY,atendimento_id BIGINT,autor TEXT,autor_id BIGINT,texto TEXT,criado_em TIMESTAMP DEFAULT NOW());
 CREATE TABLE paciente_otp_desafios(canal TEXT,consumido_em TIMESTAMPTZ,email TEXT,cpf TEXT,telefone TEXT);
 CREATE TABLE paciente_push_tokens(id BIGINT PRIMARY KEY,expo_push_token TEXT,paciente_id BIGINT,ativo BOOLEAN,atualizado_em TIMESTAMPTZ);
 CREATE TABLE web_push_chat_subscriptions(id BIGINT PRIMARY KEY,endpoint TEXT,p256dh TEXT,auth TEXT,papel TEXT,atendimento_id BIGINT,ativo BOOLEAN,atualizado_em TIMESTAMPTZ);
 INSERT INTO medicos VALUES(7,TRUE,'doctor7@example.test','Médico Teste 7'),(8,TRUE,'doctor8@example.test','Médico Teste 8'),(9,TRUE,'admin@example.test','Admin teste');
 INSERT INTO pacientes VALUES(11,'patient@example.test','12345678901','11900000000'),(22,'wrong@example.test','12345678902','11900000001');
 INSERT INTO fila_atendimentos(id,status,tipo,categoria_atendimento,pagamento_status,medico_id,encerrado_em,criado_em,conta_paciente_id,tel,cpf,email) VALUES(1,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '10min',NOW()-INTERVAL '2h',11,'11900000000','12345678901','someother@example.test'),(2,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '10min',NOW()-INTERVAL '2h',NULL,'11900000000','12345678901','unverified@example.test'),(3,'encerrado','chat','clinico','confirmado',9,NOW()-INTERVAL '10min',NOW()-INTERVAL '2h',11,'11900000000','12345678901','patient@example.test');
 INSERT INTO fila_atendimentos(id,status,tipo,categoria_atendimento,pagamento_status,medico_id,encerrado_em,criado_em,conta_paciente_id,tel,cpf,email) VALUES(4,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '119min',NOW()-INTERVAL '3h',11,'11900000000','12345678901','patient@example.test'),(5,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '120min',NOW()-INTERVAL '3h',11,'11900000000','12345678901','patient@example.test');
 INSERT INTO paciente_otp_desafios VALUES('email',NOW(),'patient@example.test','12345678901','11900000000');
 INSERT INTO paciente_push_tokens VALUES(1,'ExpoPushToken[test1]',11,TRUE,NOW()),(2,'ExpoPushToken[test2]',22,TRUE,NOW());
 INSERT INTO web_push_chat_subscriptions VALUES(1,'https://example.test/push1','key','auth','paciente',1,TRUE,NOW()),(2,'https://example.test/push2','key','auth','paciente',2,TRUE,NOW());`);
 const access=criarAcessoAtendimento({pool,segredo:'test-secret'});
 const sends=[], pushes=[];
 const adapter=criarNotificacoesReabertura({pool,acesso:access,adminEmail:'admin@example.test',env:{RESEND_API_KEY:'mock',WEB_PUSH_VAPID_PUBLIC_KEY:'mock',WEB_PUSH_VAPID_PRIVATE_KEY:'mock'},fetchImpl:async(url,opts)=>{const data=JSON.parse(opts.body);sends.push({url,data});return {ok:true,json:async()=>({data:Array.isArray(data)?data.map(()=>({status:'ok'})):[]})};},webPush:{setVapidDetails(){},sendNotification:async(sub,payload)=>pushes.push({sub,payload:JSON.parse(payload)})}});
 const notices=[];
 const service=criarServicoReabertura({pool,acesso:access,checkMedico(){},decodificarMedico:req=>req.medico,enabled:()=>true,adminEmail:'admin@example.test',notificarAdmin:args=>{const p=adapter.notificarAdmin(args);notices.push(p);return p;},notificarMedico:args=>{const p=adapter.notificarMedico(args);notices.push(p);return p;},notificarPaciente:args=>{const p=adapter.notificarPaciente(args);notices.push(p);return p;}});
 const token=id=>({authorization:'Bearer '+jwt.sign({id,tipo:'paciente'},'test-secret')});
 function result(){return {statusCode:0,body:null,set(){return this;},status(n){this.statusCode=n;return this;},json(x){this.body=x;return this;}};}
 async function call(fn,req){const r=result();await fn(req,r);return r;}
 const req={params:{id:1},headers:token(11),body:{motivo:'falha_comunicacao'}};const original=(await pool.query('SELECT encerrado_em FROM fila_atendimentos WHERE id=1')).rows[0].encerrado_em;
 assert.equal((await call(service.get,{...req,headers:token(22)})).statusCode,401);
 assert.equal((await call(service.get,req)).body.reabertura.status,'disponivel');assert.equal((await call(service.get,{...req,params:{id:4}})).body.reabertura.status,'disponivel');assert.equal((await call(service.get,{...req,params:{id:5}})).body.reabertura.status,'indisponivel');assert.equal((await call(service.solicitar,{...req,params:{id:5}})).statusCode,409);
 const outcomes=await Promise.all(Array.from({length:12},()=>call(service.solicitar,req)));
 assert.ok(outcomes.every(x=>x.body.reabertura.status==='pendente'));const estado=outcomes[0].body.reabertura;assert.equal(new Date(estado.prazo_em)-new Date(estado.solicitada_em),24*60*60*1000);await Promise.all(notices);
 const secondPool=new pg.Pool({host:socket,port:55489,user:'reabertura_test',database:'reabertura_test'});try{await garantirSchemaReabertura(secondPool);}finally{await secondPool.end();}
 assert.equal(sends.length,2);assert.equal(sends.filter(v=>v.data.to?.includes('doctor7@example.test')).length,1);assert.equal(sends.filter(v=>v.data.to?.includes('admin@example.test')).length,1);assert.equal((await call(service.getAdmin,{medico:{id:7,email:'doctor7@example.test'}})).statusCode,403);const overview=await call(service.getAdmin,{medico:{id:9,email:'admin@example.test'}});assert.equal(overview.body.solicitacoes[0].status,'pendente');assert.equal(overview.body.solicitacoes[0].medico_id,'7');assert.equal('cpf' in overview.body.solicitacoes[0],false);
 assert.equal((await reabrirManualSemPedido(pool,1,7)).http,409);
 assert.equal(await chatReaberto(pool,1),false);
 assert.equal((await call(service.decidir,{...req,medico:{id:8},body:{decisao:'aceitar'}})).statusCode,404);
 const d={...req,medico:{id:7},body:{decisao:'aceitar'}};
 const accepted=await Promise.all([call(service.decidir,d),call(service.decidir,d)]);assert.ok(accepted.every(r=>r.body.reabertura.chat_aberto));await Promise.all(notices);
 assert.equal(await chatReaberto(pool,1),true);assert.equal(pushes.length,1);
 const emails=sends.filter(v=>v.url.includes('resend'));assert.equal(emails.length,4);const patientEmail=emails.find(v=>v.data.to?.includes('patient@example.test'));assert.ok(patientEmail);assert.equal(emails.filter(v=>v.data.to?.includes('admin@example.test')).length,2);assert.equal((await call(service.getAdmin,{medico:{id:9,email:'admin@example.test'}})).body.solicitacoes[0].status,'aceita');
 const accessKey=decodeURIComponent(patientEmail.data.text.split('#k=')[1]);assert.ok(accessKey);assert.equal((await access.avaliar({headers:{'x-atendimento-chave':accessKey}},1,{legado:false})).ok,true);
 const mobile=sends.find(v=>v.url.includes('exp.host'));assert.equal(mobile.data.length,1);assert.equal(mobile.data[0].to,'ExpoPushToken[test1]');assert.equal(mobile.data[0].data.kind,'reabertura');
 await encerrarChatReaberto(pool,1,7);await encerrarChatReaberto(pool,1,7);
 assert.equal(await chatReaberto(pool,1),false);const ended=(await pool.query('SELECT status,encerrado_em FROM fila_atendimentos WHERE id=1')).rows[0];assert.equal(ended.status,'encerrado');assert.equal(ended.encerrado_em.getTime(),original.getTime());
 // Guest matching CPF + phone can request through secure key but may not get a bearer email.
 const key='guest-demo';await pool.query('UPDATE fila_atendimentos SET acesso_hashes=ARRAY[$1] WHERE id=2',[hashChave(key)]);
 const guest={params:{id:2},headers:{'x-atendimento-chave':key},body:{motivo:'falha_comunicacao'}};assert.equal((await call(service.solicitar,guest)).body.reabertura.status,'pendente');await Promise.all(notices);
 await call(service.decidir,{...guest,medico:{id:7},body:{decisao:'aceitar'}});await Promise.all(notices);
 assert.equal(sends.filter(v=>v.url.includes('resend')).length,7);assert.equal((await pool.query('SELECT paciente_email_estado FROM atendimento_reaberturas WHERE atendimento_id=2')).rows[0].paciente_email_estado,'sem_destino');const adminMsgs=sends.filter(v=>v.url.includes('resend')&&v.data.to?.includes('admin@example.test'));assert.equal(adminMsgs.length,4);assert.ok(adminMsgs.every(v=>!v.data.text.includes('patient@example.test')&&!v.data.text.includes('12345678901')&&!v.data.text.includes('#k=')));await adapter.processar();assert.equal(sends.filter(v=>v.url.includes('resend')).length,7);
 // If admin is the assigned physician, avoid a second copy of the request.
 const own={...req,params:{id:3}};await call(service.solicitar,own);await Promise.all(notices);assert.equal(sends.filter(v=>v.url.includes('resend')).length,8);assert.equal((await pool.query('SELECT admin_solicitacao_email_estado FROM atendimento_reaberturas WHERE atendimento_id=3')).rows[0].admin_solicitacao_email_estado,'mesmo_destino');assert.equal((await call(service.decidir,{...own,medico:{id:9,email:'admin@example.test'},body:{decisao:'recusar',mensagem:'Documentos já estão no histórico.'}})).body.reabertura.status,'recusada');assert.deepEqual((await pool.query('SELECT atendimento_id,autor,autor_id,texto FROM mensagens')).rows.map(r=>[Number(r.atendimento_id),r.autor,Number(r.autor_id),r.texto]),[[3,'medico',9,'Documentos já estão no histórico.']]);assert.equal((await pool.query('SELECT resposta_medico FROM atendimento_reaberturas WHERE atendimento_id=3')).rows[0].resposta_medico,'Documentos já estão no histórico.');await Promise.all(notices);
 // Actual Express route chain and HTTP JSON contracts on loopback only.
 await pool.query(`INSERT INTO fila_atendimentos(id,status,tipo,categoria_atendimento,pagamento_status,medico_id,encerrado_em,criado_em,conta_paciente_id,tel,cpf,email) VALUES(6,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '10min',NOW()-INTERVAL '2h',11,'11900000000','12345678901','patient@example.test')`);
 const decodeDoctor=req=>{try{const d=jwt.verify(String(req.headers.authorization||'').replace(/^Bearer /,''),'test-secret');return d.tipo==='medico'?d:null;}catch{return null;}};
 const app=express();app.use(express.json());
 const httpService=criarServicoReabertura({pool,acesso:access,enabled:()=>true,adminEmail:'admin@example.test',decodificarMedico:decodeDoctor,checkMedico(req,res,next){const d=decodeDoctor(req);if(!d)return res.status(401).json({ok:false});req.medico=d;next();},notificarMedico:args=>{const p=adapter.notificarMedico(args);notices.push(p);return p;},notificarPaciente:args=>{const p=adapter.notificarPaciente(args);notices.push(p);return p;},notificarAdmin:args=>{const p=adapter.notificarAdmin(args);notices.push(p);return p;}});
 httpService.install(app,(_req,_res,next)=>next());
 const listener=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 try{const base='http://127.0.0.1:'+listener.address().port;
 const doctorAuth=(id,email)=>({authorization:'Bearer '+jwt.sign({id,email,tipo:'medico'},'test-secret')});
 async function http(path,headers={},body){const r=await fetch(base+path,{headers:{...headers,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{method:'POST',body:JSON.stringify(body)}:{})});return {status:r.status,body:await r.json()};}
 assert.equal((await http('/api/atendimento/6/reabertura')).status,401);
 assert.equal((await http('/api/atendimento/6/reabertura',token(11))).body.reabertura.status,'disponivel');
 assert.equal((await http('/api/atendimento/6/reabertura',token(11),{})).status,400);
 assert.equal((await http('/api/atendimento/6/reabertura',token(11),{motivo:'falha_comunicacao'})).body.reabertura.status,'pendente');
 assert.ok((await http('/api/medico/reaberturas',doctorAuth(7,'doctor7@example.test'))).body.solicitacoes.some(r=>Number(r.atendimento_id)===6));
 assert.equal((await http('/api/admin/reaberturas',doctorAuth(7,'doctor7@example.test'))).status,403);
 assert.ok((await http('/api/admin/reaberturas',doctorAuth(9,'admin@example.test'))).body.solicitacoes.some(r=>Number(r.atendimento_id)===6));
 assert.equal((await http('/api/atendimento/6/reabertura/decidir',doctorAuth(9,'admin@example.test'),{decisao:'aceitar'})).status,404);
 assert.equal((await http('/api/atendimento/6/reabertura/decidir',doctorAuth(7,'doctor7@example.test'),{decisao:'aceitar'})).body.reabertura.chat_aberto,true);
 await encerrarChatReaberto(pool,6,7);assert.equal((await http('/api/atendimento/6/reabertura',token(11))).body.reabertura.chat_aberto,false);
 await Promise.all(notices);
 }finally{await new Promise(resolve=>listener.close(resolve));}
 }finally{await pool.end();}
});
