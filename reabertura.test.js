import test from 'node:test';
import assert from 'node:assert/strict';
import {estadoReabertura,consultaElegivel,sqlChatReaberto,reaberturaHabilitada,criarServicoReabertura,encerrarChatReaberto,reabrirManualSemPedido} from './reabertura.js';
const now=new Date('2026-12-27T01:00:00Z'), closed=new Date('2026-12-27T00:50:00Z');
const row={id:1,status:'encerrado',tipo:'chat',categoria_atendimento:'clinico',pagamento_status:'confirmado',reembolso_status:null,medico_id:7,medico_ativo:true,encerrado_em:closed,agora:now};
const pending={atendimento_id:1,medico_id:7,estado:'pendente',solicitada_em:now,prazo_em:new Date('2026-12-28T01:00:00Z'),decidida_em:null,fechada_em:null};
const approved={...pending,estado:'aceita',decidida_em:now};
function fake({at={...row},pedido=null}={}){const calls=[];const mensagens=[];let lock=Promise.resolve(),release;
 const query=async(sql,params=[])=>{calls.push({sql,params});const t=sql.trim();
 if(t==='BEGIN'){const prev=lock;lock=new Promise(r=>release=r);const own=release;await prev;return {release:own,rows:[]};}
 if(t==='COMMIT'||t==='ROLLBACK')return {rows:[]};
 if(t.startsWith('CREATE TABLE'))return {rows:[]};
 if(t.includes('FROM fila_atendimentos f LEFT JOIN medicos'))return {rows:at&&Number(params[0])===at.id?[{...at}]:[]};
 if(t.startsWith('SELECT r.atendimento_id,r.medico_id,m.nome'))return {rows:pedido?[{atendimento_id:pedido.atendimento_id,medico_id:pedido.medico_id,status:pedido.estado}]:[]};
 if(t.startsWith('SELECT * FROM atendimento_reaberturas'))return {rows:pedido?[{...pedido}]:[]};
 if(t.startsWith('INSERT INTO atendimento_reaberturas')){assert.equal(pedido,null);pedido={...pending,medico_id:params[1]};return {rows:[{...pedido}]};}
 if(t.startsWith('UPDATE atendimento_reaberturas SET estado=')){pedido={...pedido,estado:params[1],decidida_em:now};return {rows:[{...pedido}]};}
 if(t.startsWith('INSERT INTO mensagens')){mensagens.push(params);return {rows:[]};}
 if(t.startsWith('UPDATE atendimento_reaberturas SET fechada_em=')){pedido.fechada_em=now;return {rows:[]};}
 if(t.startsWith('SELECT * FROM fila_atendimentos'))return {rows:[{...at}]};
 if(t.startsWith('UPDATE fila_atendimentos SET status=')){at.status='assumido';at.encerrado_em=null;return {rows:[{...at}]};}
 throw new Error(t);};
 const pool={query,connect:async()=>{let end;return {query:async(...args)=>{const r=await query(...args);if(args[0]==='BEGIN')end=r.release;return r;},release:()=>end?.()};}};
 return {pool,calls,mensagens,getAt:()=>at,getPedido:()=>pedido};}
function response(){return {http:null,body:null,set(){return this;},status(x){this.http=x;return this;},json(x){this.body=x;return this;}};}
function setup(f,enabled=true){let doctor=0,patient=0;const service=criarServicoReabertura({pool:f.pool,acesso:{avaliar:async(req,id)=>({ok:req.owner===id,papel:'paciente'})},checkMedico(){},decodificarMedico:req=>req.medico||null,notificarMedico:async()=>doctor++,notificarPaciente:async()=>patient++,adminEmail:'admin@example.test',enabled:()=>enabled});return {service,avisos:()=>[doctor,patient]};}
const call=async(fn,req)=>{const res=response();await fn(req,res);return res;};
test('eligible only paid closed ordinary chat assigned active clinician; exact 120min boundary',()=>{assert.equal(estadoReabertura(row,null,now).status,'disponivel');for(const variant of [{tipo:'video'},{tipo:'renovacao_digital'},{pagamento_status:'pendente'},{medico_id:null},{medico_ativo:false},{reembolso_status:'confirmado'},{status:'assumido'},{categoria_atendimento:'especialista_imediato'}])assert.equal(estadoReabertura({...row,...variant},null,now).status,'indisponivel');assert.equal(estadoReabertura(row,null,new Date('2026-12-27T02:49:59.999Z')).pode_solicitar,true);assert.equal(estadoReabertura(row,null,new Date('2026-12-27T02:50:00Z')).pode_solicitar,false);assert.equal(estadoReabertura(row,null,new Date('2026-12-27T02:50:00.001Z')).pode_solicitar,false);});
test('reopening state never opens after reclose, expiry or transfer',()=>{assert.equal(estadoReabertura(row,pending,now).chat_aberto,false);assert.equal(estadoReabertura(row,approved,now).chat_aberto,true);assert.equal(estadoReabertura(row,{...approved,fechada_em:now},now).chat_aberto,false);assert.equal(estadoReabertura({...row,medico_id:9},approved,now).status,'expirada');assert.equal(estadoReabertura(row,pending,pending.prazo_em).status,'expirada');});
test('feature default disabled; existing pending remains decidable',async()=>{assert.equal(reaberturaHabilitada({}),false);assert.equal(reaberturaHabilitada({REABERTURA_PACIENTE_ENABLED:'true'}),true);const f=fake(),{service}=setup(f,false);assert.equal((await call(service.get,{owner:1,params:{id:1}})).body.reabertura.status,'indisponivel');assert.equal((await call(service.solicitar,{owner:1,params:{id:1},body:{motivo:'falha_comunicacao'}})).http,409);});
test('ownership is required and doctor cannot act as patient',async()=>{const f=fake(), {service}=setup(f);for(const req of [{params:{id:1}},{owner:2,params:{id:1}},{owner:1,medico:{id:7},params:{id:1}}])assert.equal((await call(service.solicitar,req)).http,401);assert.equal(f.getPedido(),null);});
test('duplicate or concurrent requests generate only one notification and row',async()=>{const f=fake(),{service,avisos}=setup(f);const rs=await Promise.all([call(service.solicitar,{owner:1,params:{id:1},body:{motivo:'falha_comunicacao'}}),call(service.solicitar,{owner:1,params:{id:1},body:{motivo:'falha_comunicacao'}})]);assert.equal(rs[0].body.reabertura.status,'pendente');assert.equal(rs[1].body.reabertura.status,'pendente');assert.deepEqual(avisos(),[1,0]);});
test('only exact physician may decide; acceptance idempotent and original closure untouched',async()=>{const f=fake({pedido:pending}),{service,avisos}=setup(f);const req={params:{id:1},medico:{id:7},body:{decisao:'aceitar'}};assert.equal((await call(service.decidir,{...req,medico:{id:9,email:'admin@x.com'}})).http,404);const a=await call(service.decidir,req);assert.equal(a.body.atendimento.status,'assumido');assert.equal(a.body.reabertura.chat_aberto,true);assert.equal((await call(service.decidir,req)).http,200);assert.deepEqual(avisos(),[0,1]);assert.equal((await call(service.decidir,{...req,body:{decisao:'recusar',mensagem:'Documentos já enviados.'}})).http,409);assert.equal(f.getAt().status,'encerrado');assert.equal(f.getAt().encerrado_em,closed);assert.equal(f.calls.filter(c=>c.sql.includes('UPDATE fila_atendimentos')).length,0);});
test('expired and reassigned requests cannot be accepted',async()=>{for(const opts of [{at:{...row,agora:pending.prazo_em},pedido:pending},{at:{...row,medico_id:8},pedido:pending}]){const f=fake(opts),{service,avisos}=setup(f);const r=await call(service.decidir,{params:{id:1},medico:{id:opts.at.medico_id},body:{decisao:'aceitar'}});assert.ok([404,409].includes(r.http));assert.deepEqual(avisos(),[0,0]);}});
test('reclosure idempotent and does not touch original ledger or closure timestamp',async()=>{const f=fake({pedido:{...approved}});assert.equal((await encerrarChatReaberto(f.pool,1,9)).forbidden,true);await encerrarChatReaberto(f.pool,1,7);await encerrarChatReaberto(f.pool,1,7);assert.equal(f.getPedido().fechada_em,now);assert.equal(f.calls.filter(c=>c.sql.includes('SET fechada_em')).length,1);assert.equal(f.calls.filter(c=>c.sql.includes('UPDATE fila_atendimentos')).length,0);assert.equal(f.getAt().encerrado_em,closed);});
test('manual reopen cannot bypass existing pending/accepted request',async()=>{for(const pedido of [pending,approved]){const f=fake({pedido});assert.equal((await reabrirManualSemPedido(f.pool,1,7)).http,409);assert.equal(f.getAt().status,'encerrado');}});
test('read projection requires same clinician, accepted and not closed',()=>{const q=sqlChatReaberto();assert.match(q,/rr.medico_id=f.medico_id/);assert.match(q,/rr.estado='aceita' AND rr.fechada_em IS NULL/);assert.match(q,/mm.ativo=TRUE/);assert.throws(()=>sqlChatReaberto('f;DROP'),/alias/);});

test('purpose explicitly fixed, no free text or extra fields accepted',async()=>{const f=fake(),{service}=setup(f);for(const body of [undefined,{},{} ,{motivo:'novo_documento'},{motivo:'falha_comunicacao',texto:'não deve ser persistido'}])assert.equal((await call(service.solicitar,{owner:1,params:{id:1},body})).http,400);assert.equal(f.getPedido(),null);});
test('admin overview is restricted to exact active admin auth; admin cannot decide another physician case',async()=>{const f=fake({pedido:pending}),{service}=setup(f);assert.equal((await call(service.getAdmin,{medico:{id:7,email:'doctor@example.test'}})).http,403);assert.equal((await call(service.getAdmin,{medico:{id:9,email:'admin@example.test'}})).body.solicitacoes[0].atendimento_id,1);assert.equal((await call(service.decidir,{medico:{id:9,email:'admin@example.test'},params:{id:1},body:{decisao:'aceitar'}})).http,404);});

test('responder sem reabrir: exige mensagem, grava na conversa e não reabre',async()=>{const f=fake({pedido:pending}),{service,avisos}=setup(f);const req={params:{id:1},medico:{id:7},body:{decisao:'recusar'}};
 assert.equal((await call(service.decidir,req)).http,400);
 assert.equal((await call(service.decidir,{...req,body:{decisao:'recusar',mensagem:'ok'}})).http,400);
 assert.equal(f.getPedido().estado,'pendente');assert.equal(f.mensagens.length,0);
 const r=await call(service.decidir,{...req,body:{decisao:'recusar',mensagem:'  Seu atestado já está   no histórico, para 28 e 29/12.  '}});
 assert.equal(r.http,200);assert.equal(r.body.reabertura.status,'recusada');assert.equal(r.body.reabertura.chat_aberto,false);
 assert.deepEqual(f.mensagens,[[1,'medico',7,'Seu atestado já está no histórico, para 28 e 29/12.']]);
 assert.equal(f.getAt().status,'encerrado');assert.deepEqual(avisos(),[0,1]);
 assert.equal((await call(service.decidir,{...req,body:{decisao:'recusar',mensagem:'Repetido aqui.'}})).http,200);assert.equal(f.mensagens.length,1);});
