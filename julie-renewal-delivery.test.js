import test from 'node:test';
import assert from 'node:assert/strict';
import {validMemedDocumentUrl,eligibleRecipient,makeJulieRenewalDelivery} from './julie-renewal-delivery.js';
const url='https://arquivos.consultaja24h.com.br/chat/memed/7412/med-rx-123e4567-e89b-12d3-a456-426614174000.pdf';
const row={id:7412,status:'encerrado',pagamento_status:'confirmado',tipo:'renovacao_digital',reembolso_status:null,tel:'(98) 99134-4646',tel_documentos:'(98) 99134-4646',arquivo_url:url};
test('only a Memed chat PDF belonging to that appointment is eligible',()=>{
  assert.equal(validMemedDocumentUrl(url,7412),true);
  for(const invalid of [url.replace('/7412/','/7413/'),url.replace('arquivos.consultaja24h.com.br','attacker.com'),url+'?download=1',url.replace('chat/memed','chat/outros')])assert.equal(validMemedDocumentUrl(invalid,7412),false);
});
test('uses registration phone and prevents mismatch, unpaid, refunded and unrelated documents',()=>{
 assert.equal(eligibleRecipient(row),'559891344646');
 for(const mismatch of [{tel_documentos:'(98) 98888-1234'},{pagamento_status:'pendente'},{status:'assumido'},{reembolso_status:'concluido'},{arquivo_url:url.replace('/7412/','/7413/')}])assert.equal(eligibleRecipient({...row,...mismatch}),null);
});
test('off by default does not call database or Meta',async()=>{
 let called=0;const o=makeJulieRenewalDelivery({query:()=>{called++;throw Error('unwanted')}});
 assert.equal((await o.register(7412,4)).queued,false);
 assert.equal((await o.dispatch()).disabled,true);
 assert.equal(called,0);
});
test('approved document-header template sends exact PDF only once',async()=>{
 let claimed=false;const calls=[];const database={async query(sql,params){calls.push({sql,params});
  if(sql.includes('SELECT d.atendimento_id'))return {rows:[{...row,atendimento_id:7412,mensagem_id:88,recipient:'559891344646',document_url:url}],rowCount:1};
  if(sql.includes("SET status='claimed'")){if(claimed)return {rows:[],rowCount:0};claimed=true;return {rows:[{atendimento_id:7412}],rowCount:1}}
  return {rows:[],rowCount:1}
 }};
 const network=[];const fetchFn=async(uri,args)=>{network.push({uri,args});
  if(uri.includes('message_templates'))return {ok:true,async json(){return {data:[{name:'cj24_receita_avaliacao_v1',status:'APPROVED',language:'pt_BR',components:[{type:'HEADER',format:'DOCUMENT'},{type:'BUTTONS',buttons:[{type:'URL',url:'https://consultaja24h.com.br/avaliar/'}]}]}]}}};
  return {ok:true,async json(){return {messages:[{id:'wamid.synthetic'}]}}};
 };
 const w=makeJulieRenewalDelivery(database,{enabled:true,token:'fake',phoneId:'sender',accountId:'account',fetchFn});
 assert.equal((await w.dispatch()).processed,1);
 assert.equal((await w.dispatch()).processed,0);
 const send=network.filter(c=>c.uri.endsWith('/messages'));
 assert.equal(send.length,1);
 const payload=JSON.parse(send[0].args.body);
 assert.equal(payload.to,'559891344646');
 assert.equal(payload.template.components[0].parameters[0].document.link,url);
 assert.equal(payload.template.name,'cj24_receita_avaliacao_v1');
});
