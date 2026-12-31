import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import jwt from 'jsonwebtoken';
import {issueRenewalAddressToken,installRenewalAddress} from './renovacao-endereco.js';
import {verifiedAccount,samePatient,loadEligible,installSmartRenewalHistory,requireBoundOrder,tipoReceitaCompativel} from './renovacao-inteligente.js';

// Install actual route definitions from server.js without importing it: no
// production preloads, sockets, database, payment credentials, or jobs.
test('actual renewal HTTP handlers: repeat protected, one draft, one Pix/card, paid address',async()=>{
 const secret='synthetic',rows=new Map(),locks=new Set();
 const account={id:1,nome:'Paciente Ficticio',cpf:'52998224725',tel:'11912345678',email:'fake@example.invalid'};
 const other={id:2,nome:'Outra Pessoa',cpf:'11111111111',tel:'21912345678',email:'other@example.invalid'};
 const token=id=>jwt.sign({id,tipo:'paciente'},secret,{expiresIn:'1h'});
 rows.set(42,{id:42,tipo:'renovacao_digital',status:'encerrado',pagamento_status:'confirmado',conta_paciente_id:1,cpf:account.cpf,tel:account.tel,medicacoes:'Medicamento fictício 1 mg',renovacao_receita_pronta_em:'2026-12-01',renovacao_receita_url:'https://files.test/issued/42.pdf',data_nascimento:'01/01/1990'});
 let nextId=100, pixCalls=0,cardCalls=0, simulatedPaid=false;
 const result=(...r)=>({rows:r,rowCount:r.length});
 const pool={query:async(q,args=[])=>{
  const [id,second,third,fourth,fifth]=args;
  if(q.includes('FROM pacientes'))return result(...[account,other].filter(x=>x.id===id));
  if(q.includes('pg_advisory_xact_lock')||q==='BEGIN'||q==='COMMIT'||q==='ROLLBACK')return result();
  if(q.includes('pg_try_advisory_lock')){if(locks.has(id))return result({locked:false});locks.add(id);return result({locked:true});}
  if(q.includes('pg_advisory_unlock')){locks.delete(id);return result();}
  if(q.includes('f.renovacao_receita_pronta_em IS NOT NULL')){assert.match(q,/f.conta_paciente_id=\$1/);return result(...[...rows.values()].filter(x=>x.conta_paciente_id===id&&x.cpf===second&&x.status==='encerrado'&&(!fifth||x.id===fifth)));}
  if(q.includes("questionario->>'pedido_origem_id'=$2")){return result(...[...rows.values()].filter(x=>x.conta_paciente_id===id&&String(x.questionario?.pedido_origem_id)===second&&x.status!=='encerrado').map(x=>({...x,doc:!!x.anexos_urls?.receita_anterior})));}
  if(q.includes('INSERT INTO fila_atendimentos')){const r={id:++nextId,nome:args[0],tel:args[1],cpf:args[3],tipo:args[4],medicacoes:args[7],email:args[9],status:'pagamento_pendente',pagamento_status:'pendente',questionario:JSON.parse(args[15]),valor_cobrado_centavos:args[16],conta_paciente_id:args[17],anexos_urls:args[18]?JSON.parse(args[18]):null,frete_valor:0};rows.set(r.id,r);return result(r);}
  if(q.includes('SET pagbank_order_id=')){const r=rows.get(second);r.pagbank_order_id=id;r.pagbank_qr_text=third;r.pagbank_qr_expira_em=fourth;r.pagamento_metodo='pix';return result(r);}
  if(q.includes('SET stripe_checkout_session_id=')){const r=rows.get(id);r.stripe_checkout_session_id=second;r.pagamento_metodo='cartao';return result(r);}
  if(q.includes("jsonb_build_object('endereco_residencial'")){const r=rows.get(id);assert.match(q,/pagamento_status='confirmado'/);if(r?.pagamento_status==='confirmado'&&!r.questionario.endereco_residencial){r.questionario.endereco_residencial=second;return result(r);}return result();}
  if(q.includes("SELECT questionario->>'endereco_residencial'")){const r=rows.get(id);return r?.pagamento_status==='confirmado'?result({endereco:r.questionario.endereco_residencial}):result();}
  if(q.includes('FROM fila_atendimentos WHERE id=$1'))return rows.has(id)?result(rows.get(id)):result();
  throw Error('Unexpected SQL '+q.slice(0,100));
 },connect:async()=>({query:(q,a)=>pool.query(q,a),release(){}})};
 const stripe={checkout:{sessions:{retrieve:async id=>({id,status:'open',payment_status:'unpaid',ui_mode:'embedded_page',amount_total:5990,client_secret:'fake_client',metadata:{origem:'renovacao_receita'}}),create:async()=>{cardCalls++;return {id:'cs_fake',client_secret:'fake_client'}}}}};
 const app=express();app.use(express.json());const noop=(_q,_s,n)=>n();
 const fakeFetch=async()=>{pixCalls++;await new Promise(r=>setTimeout(r,35));return {ok:true,json:async()=>({id:'FAKE_PIX',qr_codes:[{text:'fake-code'}]})}};
 const source=fs.readFileSync(new URL('./server.js',import.meta.url),'utf8');
 const block=source.slice(source.indexOf('const enderecoResidencialRenovacaoAtivo = '),source.indexOf('// Health check',source.indexOf('const enderecoResidencialRenovacaoAtivo = ')));
 const dependencies={app,pool,JWT_SECRET:secret,process:{env:{RENOVACAO_INTELIGENTE_ENABLED:'true',RENOVACAO_ENDERECO_POS_PAGAMENTO:'true',R2_PUBLIC_URL:'https://files.test'}},rlGeral:noop,rlUpload:noop,issueRenewalAddressToken,installRenewalAddress,verifiedAccount,samePatient,loadEligible,installSmartRenewalHistory,requireBoundOrder,tipoReceitaCompativel,installGuidedHandoff:()=>{},
   upload:{single:()=>noop},stripe,stripeCartaoProntoProducao:()=>true,renovacaoValorCentavos:()=>5990,PAGBANK_TOKEN:'fake',PAGBANK_URL:'https://gateway.invalid',fetch:fakeFetch,emailSeguroPagBank:()=>account.email,
   pagBankOrderEstaPaga:async()=>simulatedPaid, confirmarRenovacaoPorId:async(id)=>{const r=rows.get(id);r.pagamento_status='confirmado';r.status='aguardando'}};
 new Function(...Object.keys(dependencies),block)(...Object.values(dependencies));
 const server=app.listen(0);const base='http://localhost:'+server.address().port;
 const post=(path,body,id=1,t=null)=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+(t||token(id))},body:JSON.stringify(body)});
 try{
  const h=await fetch(base+'/api/paciente/renovacao-inteligente',{headers:{authorization:'Bearer '+token(1)}}).then(x=>x.json());
  assert.equal(h.pedidos.length,1);assert(!JSON.stringify(h).includes('files.test'));
  const foreign=await fetch(base+'/api/paciente/renovacao-inteligente',{headers:{authorization:'Bearer '+token(2)}}).then(x=>x.json());assert.equal(foreign.pedidos.length,0);
  const payload={nome:account.nome,cpf:account.cpf,tel:account.tel,email:account.email,data_nascimento:'01/01/1990',tipo_renovacao:'digital',medicamentos:'Medicamento fictício 1 mg',questionario:{},sourceId:42,reuseDocument:true,changed:false,healthChanged:false,agreeEvaluation:true};
  assert.equal((await post('/api/renovacao/criar-pre',payload,2)).status,403);
  const a=await post('/api/renovacao/criar-pre',payload).then(x=>x.json());assert(a.ok);assert(a.documentReused);assert(rows.get(a.atendimentoId).anexos_urls.receita_anterior.endsWith('/42.pdf'));
  const b=await post('/api/renovacao/criar-pre',payload).then(x=>x.json());assert.equal(a.atendimentoId,b.atendimentoId);assert.equal(rows.size,2);
  const addr={cep:'65000000',rua:'Rua Teste',numero:'1',bairro:'Centro',cidade:'Cidade',uf:'MA'};
  assert.equal((await post('/api/renovacao/'+a.atendimentoId+'/endereco-residencial',{endereco:addr},1,a.enderecoToken)).status,409);
  const pix={atendimentoId:a.atendimentoId,nome:account.nome,cpf:account.cpf};
  assert.equal((await post('/api/renovacao/pagbank/order',pix,2)).status,404);
  const pp=await Promise.all([post('/api/renovacao/pagbank/order',pix),post('/api/renovacao/pagbank/order',pix)]);
  assert(pp.some(x=>x.status===200));assert(pp.some(x=>x.status===409));assert.equal(pixCalls,1);
  assert.equal((await post('/api/renovacao/pagbank/order',pix)).status,200);assert.equal(pixCalls,1);
  assert.equal((await post('/api/renovacao/stripe/checkout-session',{atendimentoId:a.atendimentoId})).status,409);assert.equal(cardCalls,0);
  simulatedPaid=true;
  assert.equal((await fetch(base+'/api/renovacao/'+a.atendimentoId+'/status',{headers:{authorization:'Bearer '+token(1)}}).then(x=>x.json())).pagamento_status,'confirmado');
  assert.equal((await post('/api/renovacao/'+a.atendimentoId+'/endereco-residencial',{endereco:addr},1,a.enderecoToken)).status,200);
  assert.equal((await post('/api/renovacao/'+a.atendimentoId+'/endereco-residencial',{endereco:addr},1,a.enderecoToken)).status,200);
  const fresh=await post('/api/renovacao/criar-pre',{...payload,sourceId:undefined,reuseDocument:false}).then(x=>x.json());assert(fresh.ok);assert(!fresh.documentReused);
  rows.get(fresh.atendimentoId).anexos_urls={receita_anterior:'https://files.test/new.pdf'};
  const c=await post('/api/renovacao/stripe/checkout-session',{atendimentoId:fresh.atendimentoId});assert.equal(c.status,200);
  assert.equal((await post('/api/renovacao/stripe/checkout-session',{atendimentoId:fresh.atendimentoId})).status,200);assert.equal(cardCalls,1);
  assert.equal((await post('/api/renovacao/pagbank/order',{...pix,atendimentoId:fresh.atendimentoId})).status,409);
 }finally{server.close();}
});
