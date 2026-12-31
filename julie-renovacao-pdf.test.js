import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createMediaFetcher,privatePdfStorage,preparePrivatePdf,installPrivatePdf,validPdf,PDF_MAX,readCapped} from './julie-renovacao-pdf.js';
import {createGuidedRenewal} from './julie-renovacao-guiada.js';
const pdf=Buffer.from('%PDF-1.7\nsynthetic content\n%%EOF\n');
const sha=createHash('sha256').update(pdf).digest('hex');
const doc={id:'1234567890',mime_type:'application/pdf',sha256:sha};
test('official media requires bounded expected type, allowlisted hosts, hash and PDF magic',async()=>{
 const calls=[];
 const media=createMediaFetcher({token:'fake',phoneId:'1',fetcher:async(url,opt)=>{
  calls.push(url);assert.equal(opt.redirect,'error');assert.equal(opt.headers.Authorization,'Bearer fake');
  return calls.length===1?new Response(JSON.stringify({url:'https://lookaside.fbsbx.com/mock',mime_type:'application/pdf',file_size:pdf.length,sha256:sha})):new Response(pdf,{headers:{'content-type':'application/pdf'}});
 }});
 assert.deepEqual(await media(doc),pdf);assert.equal(calls.length,2);
 await assert.rejects(()=>media({...doc,mime_type:'image/png'}));assert.equal(calls.length,2);
 const malicious=createMediaFetcher({token:'fake',phoneId:'1',fetcher:async()=>new Response(JSON.stringify({url:'https://evil.test/mock',mime_type:'application/pdf',file_size:pdf.length}))});
 await assert.rejects(()=>malicious(doc));assert.equal(validPdf(Buffer.from('not pdf')),false);
 await assert.rejects(()=>readCapped([Buffer.alloc(PDF_MAX),Buffer.alloc(1)]));
 const badHash=createMediaFetcher({token:'fake',phoneId:'1',fetcher:async(url)=>url.includes('graph.facebook')?new Response(JSON.stringify({url:'https://lookaside.fbsbx.com/mock',mime_type:'application/pdf',file_size:pdf.length})):new Response(pdf,{headers:{'content-type':'application/pdf'}})});
 await assert.rejects(()=>badHash({...doc,sha256:'a'.repeat(64)}));
});
test('encrypted private storage has no plaintext, owner-scoped refs and authenticated decrypt',async()=>{
 const objects=new Map();
 const st=privatePdfStorage({key:Buffer.alloc(32,7).toString('base64'),put:async(k,v)=>objects.set(k,v),get:async k=>objects.get(k)});
 const ref=st.reference(12,pdf);assert.match(ref,/^private-pdf:[a-f0-9]+$/);assert.notEqual(st.reference(13,pdf),ref);
 await st.save(ref,pdf);assert.equal([...objects.values()][0].includes(pdf),false);assert.deepEqual(await st.read(ref),pdf);
 const b=[...objects.values()][0];b[15]^=1;await assert.rejects(()=>st.read(ref));
});
test('guided upload only after opt-in verification; wrong sender, expiry and repeat do not prepare',async()=>{
 let n=0,time=0;
 const handle=createGuidedRenewal({enabled:true,now:()=>time,verify:async({action,code})=>({ok:action==='send'||code==='123456'}),lookup:async()=>({id:22}),preparePdf:async(a,d)=>{n++;assert.equal(a.id,22);assert.equal(d.id,doc.id);return {url:'https://site.test'}}});
 const h=(phone,input,opts)=>handle(phone,phone,input,opts);
 assert.equal(await h('other','',{document:doc}),null);
 await h('a','renovação',{start:true});await h('a','12345678901');assert.equal(await h('a','',{document:doc}),null);
 await h('a','123456');assert.equal(await h('other','',{document:doc}),null);
 await h('a','',{document:{...doc,mime_type:'image/png'}});assert.equal(n,0);
 await h('a','',{document:doc});await Promise.all([h('a','sim'),h('a','sim')]);assert.equal(n,1);
 await h('a','renovação',{start:true});await h('a','12345678901');await h('a','123456');time=700000;
 assert.equal(await h('a','',{document:doc}),null);assert.equal(n,1);
});
test('same pending renewal reused and different existing draft refused; no checkout invoked',async()=>{
 let writes=0,rows=[];
 const storage=privatePdfStorage({key:Buffer.alloc(32,7).toString('base64'),put:async()=>writes++,get:async()=>null});
 const account={id:22,nome:'Synthetic',cpf:'12345678901',tel:'11999999999'};
 const db={release(){},query:async(q,args)=>{
  if(q.includes('SELECT id,pagamento_status'))return {rows};
  if(q.includes('INSERT INTO fila_atendimentos')){rows=[{id:7,pagamento_status:'pendente',anexos_urls:JSON.parse(args[7])}];return {rows}};
  return {rows:[]}
 }};
 const opts={storage,fetchMedia:async()=>pdf,secret:'synthetic-secret'};
 const p={connect:async()=>db};
 assert.match((await preparePrivatePdf(p,account,doc,opts)).url,/#retomar=/);
 assert.match((await preparePrivatePdf(p,account,doc,opts)).url,/#retomar=/);assert.equal(writes,1);
 rows[0].pagamento_status='confirmado';await assert.rejects(()=>preparePrivatePdf(p,account,doc,opts));assert.equal(writes,1);
});
test('physician download fails closed before payment or for wrong clinician',async()=>{
 let handler,read=0,row={medico_id:7,status:'assumido',pagamento_status:'pendente',questionario:{julie_pdf_privado:true},anexos_urls:{receita_anterior:'private-pdf:'+sha}};
 installPrivatePdf({get:(_p,_r,_a,h)=>handler=h},{query:async()=>({rows:[row]})},{storage:{read:async()=>{read++;return pdf}},checkMedico(){},rateLimit(){},allowed:(req,r)=>req.medicoId===r.medico_id});
 const res={code:0,set(){},sendStatus(x){this.code=x;return this},type(){return this},send(b){this.code=200;assert.deepEqual(b,pdf);return this}};
 await handler({params:{id:'1'},medicoId:7},res);assert.equal(res.code,404);
 row.pagamento_status='confirmado';await handler({params:{id:'1'},medicoId:8},res);assert.equal(res.code,404);assert.equal(read,0);
 await handler({params:{id:'1'},medicoId:7},res);assert.equal(res.code,200);assert.equal(read,1);
});
