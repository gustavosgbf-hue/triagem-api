// Opt-in isolated local PostgreSQL test. Never reads DATABASE_URL or production.
import test from 'node:test';import assert from 'node:assert/strict';
import pg from 'pg';import jwt from 'jsonwebtoken';
import {criarAcessoAtendimento,hashChave} from '../acesso-atendimento.js';
import {criarServicoReabertura,chatReaberto,encerrarChatReaberto,reabrirManualSemPedido} from '../reabertura.js';
import {criarNotificacoesReabertura} from '../reabertura-notificacoes.js';
const socket=process.env.REABERTURA_TEST_PG_SOCKET;
test('PostgreSQL: ownership, concurrency, verified recipients, projections, second closure', {skip:!socket}, async()=>{
 const pool=new pg.Pool({host:socket,port:55489,user:'reabertura_test',database:'reabertura_test',max:8});
 try{
 await pool.query(`CREATE TABLE medicos(id BIGINT PRIMARY KEY,ativo BOOLEAN,email TEXT);
 CREATE TABLE pacientes(id BIGINT PRIMARY KEY,email TEXT,cpf TEXT,tel TEXT);
 CREATE TABLE fila_atendimentos(id BIGINT PRIMARY KEY,status TEXT,tipo TEXT,categoria_atendimento TEXT,pagamento_status TEXT,reembolso_status TEXT,medico_id BIGINT,encerrado_em TIMESTAMPTZ,criado_em TIMESTAMP,conta_paciente_id BIGINT,tel TEXT,cpf TEXT,pagador_cpf TEXT,email TEXT,acesso_hashes TEXT[] NOT NULL DEFAULT '{}',status_atendimento TEXT);
 CREATE TABLE paciente_otp_desafios(canal TEXT,consumido_em TIMESTAMPTZ,email TEXT,cpf TEXT,telefone TEXT);
 CREATE TABLE paciente_push_tokens(id BIGINT PRIMARY KEY,expo_push_token TEXT,paciente_id BIGINT,ativo BOOLEAN,atualizado_em TIMESTAMPTZ);
 CREATE TABLE web_push_chat_subscriptions(id BIGINT PRIMARY KEY,endpoint TEXT,p256dh TEXT,auth TEXT,papel TEXT,atendimento_id BIGINT,ativo BOOLEAN,atualizado_em TIMESTAMPTZ);
 INSERT INTO medicos VALUES(7,TRUE,'doctor7@example.test'),(8,TRUE,'doctor8@example.test');
 INSERT INTO pacientes VALUES(11,'patient@example.test','12345678901','11900000000'),(22,'wrong@example.test','12345678902','11900000001');
 INSERT INTO fila_atendimentos(id,status,tipo,categoria_atendimento,pagamento_status,medico_id,encerrado_em,criado_em,conta_paciente_id,tel,cpf,email) VALUES(1,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '1h',NOW()-INTERVAL '2h',11,'11900000000','12345678901','someother@example.test'),(2,'encerrado','chat','clinico','confirmado',7,NOW()-INTERVAL '1h',NOW()-INTERVAL '2h',NULL,'11900000000','12345678901','unverified@example.test');
 INSERT INTO paciente_otp_desafios VALUES('email',NOW(),'patient@example.test','12345678901','11900000000');
 INSERT INTO paciente_push_tokens VALUES(1,'ExpoPushToken[test1]',11,TRUE,NOW()),(2,'ExpoPushToken[test2]',22,TRUE,NOW());
 INSERT INTO web_push_chat_subscriptions VALUES(1,'https://example.test/push1','key','auth','paciente',1,TRUE,NOW()),(2,'https://example.test/push2','key','auth','paciente',2,TRUE,NOW());`);
 const access=criarAcessoAtendimento({pool,segredo:'test-secret'});
 const sends=[], pushes=[];
 const adapter=criarNotificacoesReabertura({pool,acesso:access,env:{RESEND_API_KEY:'mock',WEB_PUSH_VAPID_PUBLIC_KEY:'mock',WEB_PUSH_VAPID_PRIVATE_KEY:'mock'},fetchImpl:async(url,opts)=>{const data=JSON.parse(opts.body);sends.push({url,data});return {ok:true,json:async()=>({data:Array.isArray(data)?data.map(()=>({status:'ok'})):[]})};},webPush:{setVapidDetails(){},sendNotification:async(sub,payload)=>pushes.push({sub,payload:JSON.parse(payload)})}});
 const notices=[];
 const service=criarServicoReabertura({pool,acesso:access,checkMedico(){},decodificarMedico:req=>req.medico,enabled:()=>true,notificarMedico:args=>{const p=adapter.notificarMedico(args);notices.push(p);return p;},notificarPaciente:args=>{const p=adapter.notificarPaciente(args);notices.push(p);return p;}});
 const token=id=>({authorization:'Bearer '+jwt.sign({id,tipo:'paciente'},'test-secret')});
 function result(){return {statusCode:0,body:null,set(){return this;},status(n){this.statusCode=n;return this;},json(x){this.body=x;return this;}};}
 async function call(fn,req){const r=result();await fn(req,r);return r;}
 const req={params:{id:1},headers:token(11)};const original=(await pool.query('SELECT encerrado_em FROM fila_atendimentos WHERE id=1')).rows[0].encerrado_em;
 assert.equal((await call(service.get,{...req,headers:token(22)})).statusCode,401);
 assert.equal((await call(service.get,req)).body.reabertura.status,'disponivel');
 const outcomes=await Promise.all(Array.from({length:12},()=>call(service.solicitar,req)));
 assert.ok(outcomes.every(x=>x.body.reabertura.status==='pendente'));await Promise.all(notices);
 assert.equal(sends.length,1);assert.deepEqual(sends[0].data.to,['doctor7@example.test']);
 assert.equal((await reabrirManualSemPedido(pool,1,7)).http,409);
 assert.equal(await chatReaberto(pool,1),false);
 assert.equal((await call(service.decidir,{...req,medico:{id:8},body:{decisao:'aceitar'}})).statusCode,404);
 const d={...req,medico:{id:7},body:{decisao:'aceitar'}};
 const accepted=await Promise.all([call(service.decidir,d),call(service.decidir,d)]);assert.ok(accepted.every(r=>r.body.reabertura.chat_aberto));await Promise.all(notices);
 assert.equal(await chatReaberto(pool,1),true);assert.equal(pushes.length,1);
 const emails=sends.filter(v=>v.url.includes('resend'));assert.equal(emails.length,2);assert.deepEqual(emails[1].data.to,['patient@example.test']);
 const accessKey=decodeURIComponent(emails[1].data.text.split('#k=')[1]);assert.ok(accessKey);assert.equal((await access.avaliar({headers:{'x-atendimento-chave':accessKey}},1,{legado:false})).ok,true);
 const mobile=sends.find(v=>v.url.includes('exp.host'));assert.equal(mobile.data.length,1);assert.equal(mobile.data[0].to,'ExpoPushToken[test1]');assert.equal(mobile.data[0].data.kind,'reabertura');
 await encerrarChatReaberto(pool,1,7);await encerrarChatReaberto(pool,1,7);
 assert.equal(await chatReaberto(pool,1),false);const ended=(await pool.query('SELECT status,encerrado_em FROM fila_atendimentos WHERE id=1')).rows[0];assert.equal(ended.status,'encerrado');assert.equal(ended.encerrado_em.getTime(),original.getTime());
 // Guest matching CPF + phone can request through secure key but may not get a bearer email.
 const key='guest-demo';await pool.query('UPDATE fila_atendimentos SET acesso_hashes=ARRAY[$1] WHERE id=2',[hashChave(key)]);
 const guest={params:{id:2},headers:{'x-atendimento-chave':key}};assert.equal((await call(service.solicitar,guest)).body.reabertura.status,'pendente');await Promise.all(notices);
 await call(service.decidir,{...guest,medico:{id:7},body:{decisao:'aceitar'}});await Promise.all(notices);
 assert.equal(sends.filter(v=>v.url.includes('resend')).length,3);assert.equal((await pool.query('SELECT paciente_email_estado FROM atendimento_reaberturas WHERE atendimento_id=2')).rows[0].paciente_email_estado,'sem_destino');
 }finally{await pool.end();}
});
