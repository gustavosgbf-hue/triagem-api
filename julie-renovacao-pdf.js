import jwt from 'jsonwebtoken';
import {createHash,createHmac,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
export const PDF_MAX=5*1024*1024;
const marker=/^private-pdf:([a-f0-9]{64})$/;
const fail=()=>{throw Error('pdf_unavailable')};
export function validPdf(b){return Buffer.isBuffer(b)&&b.length>15&&b.length<=PDF_MAX&&b.subarray(0,5).toString()==='%PDF-'&&/%%EOF\s*$/.test(b.subarray(-1024).toString('latin1'))}
export async function readCapped(body,limit=PDF_MAX){
 let n=0;const chunks=[];
 for await(const part of body){const b=Buffer.from(part);n+=b.length;if(n>limit)fail();chunks.push(b)}
 return Buffer.concat(chunks,n);
}
export function createMediaFetcher({token,phoneId,fetcher=fetch}){
 return async doc=>{
  if(!token||!phoneId||!/^\d{5,30}$/.test(String(doc?.id))||doc?.mime_type!=='application/pdf')fail();
  const headers={Authorization:'Bearer '+token};
  const options={headers,redirect:'error',signal:AbortSignal.timeout(12000)};
  const meta=await fetcher('https://graph.facebook.com/v25.0/'+doc.id+'?phone_number_id='+encodeURIComponent(phoneId),options);
  if(!meta.ok)fail();
  const data=await meta.json();
  if(data.mime_type!=='application/pdf'||!Number.isSafeInteger(data.file_size)||data.file_size<16||data.file_size>PDF_MAX)fail();
  const url=new URL(data.url);
  if(url.protocol!=='https:'||!['lookaside.fbsbx.com','graph.facebook.com','lookaside.facebook.com'].includes(url.hostname)||url.username||url.password||url.port)fail();
  const response=await fetcher(url.href,options);
  if(!response.ok||!/^application\/(pdf|octet-stream)(;|$)/i.test(response.headers.get('content-type')||''))fail();
  const b=await readCapped(response.body);
  if(!validPdf(b)||b.length!==data.file_size)fail();
  const hash=createHash('sha256').update(b);
  const actual=hash.digest('hex');
  for(const expected of [doc.sha256,data.sha256].filter(Boolean)){
   const expectedHex=/^[a-f0-9]{64}$/i.test(expected)?expected.toLowerCase():Buffer.from(expected,'base64').toString('hex');
   if(expectedHex!==actual)fail();
  }
  return b;
 };
}
export function privatePdfStorage({key,put,get}){
 const secret=Buffer.from(key||'','base64');if(secret.length!==32)fail();
 return {
  reference(owner,b){return 'private-pdf:'+createHmac('sha256',secret).update(String(owner)+':').update(b).digest('hex')},
  async save(ref,b){
   const id=marker.exec(ref)?.[1];if(!id||!validPdf(b))fail();
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secret,iv);cipher.setAAD(Buffer.from(id));
   const data=Buffer.concat([iv,cipher.update(b),cipher.final(),cipher.getAuthTag()]);
   await put('julie-renovacao/'+id+'.enc',data);
  },
  async read(ref){
   const id=marker.exec(ref)?.[1];if(!id)fail();
   const data=await get('julie-renovacao/'+id+'.enc');
   if(data.length<29||data.length>PDF_MAX+28)fail();
   const decipher=createDecipheriv('aes-256-gcm',secret,data.subarray(0,12));decipher.setAAD(Buffer.from(id));decipher.setAuthTag(data.subarray(-16));
   const b=Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]);if(!validPdf(b))fail();return b;
  }
 }
}
export async function preparePrivatePdf(pool,account,doc,{storage,fetchMedia,secret,price=5990}){
 const pdf=await fetchMedia(doc),ref=storage.reference(account.id,pdf),db=await pool.connect();
 try{
  await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(97125,$1)',[account.id]);
  const {rows}=await db.query(`SELECT id,pagamento_status,anexos_urls FROM fila_atendimentos WHERE conta_paciente_id=$1
   AND tipo='renovacao_digital' AND criado_em>NOW()-interval '48 hours'
   AND status IN ('pagamento_pendente','aguardando','assumido') ORDER BY id DESC LIMIT 1`,[account.id]);
  let id;
  if(rows.length){if(rows[0].pagamento_status!=='pendente'||rows[0].anexos_urls?.receita_anterior!==ref)fail();id=rows[0].id}
  else {
   await storage.save(ref,pdf);
   const q={renovacao_vinculada:true,origem_pedido:'julie_recompra',julie_pdf_privado:true,declara_avaliacao:true};
   const inserted=await db.query(`INSERT INTO fila_atendimentos
    (nome,tel,tel_documentos,cpf,tipo,triagem,status,pagamento_status,queixa,medicacoes,email,questionario,valor_cobrado_centavos,conta_paciente_id,anexos_urls)
    VALUES ($1,$2,$2,$3,'renovacao_digital','RENOVAÇÃO DE RECEITA — PDF enviado pelo paciente via WhatsApp','pagamento_pendente','pendente','Renovação digital','Conferir PDF anexado e história clínica',$4,$5,$6,$7,$8) RETURNING id`,
    [account.nome,account.tel,account.cpf,account.email||null,JSON.stringify(q),price,account.id,JSON.stringify({receita_anterior:ref})]);id=inserted.rows[0].id;
  }
  await db.query('COMMIT');
  const token=jwt.sign({tipo:'renovacao_handoff',id:Number(id),owner:Number(account.id)},secret,{algorithm:'HS256',expiresIn:'30m'});
  return {url:'https://consultaja24h.com.br/renovacao-de-receita/#retomar='+encodeURIComponent(token)};
 }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e}finally{db.release()}
}
export function installPrivatePdf(app,pool,{storage,checkMedico,rateLimit,allowed}){
 app.get('/api/medico/renovacao/:id/receita-privada',rateLimit,checkMedico,async(req,res)=>{
  res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');
  if(!storage)return res.sendStatus(404);
  try{
   const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.sendStatus(404);
   const {rows}=await pool.query("SELECT medico_id,status,pagamento_status,anexos_urls,questionario FROM fila_atendimentos WHERE id=$1 AND tipo='renovacao_digital'",[id]);
   const row=rows[0];
   if(!row||row.pagamento_status!=='confirmado'||!['aguardando','assumido','encerrado'].includes(row.status)||row.questionario?.julie_pdf_privado!==true||!allowed(req,row))return res.sendStatus(404);
   const b=await storage.read(row.anexos_urls?.receita_anterior);
   res.set('Content-Disposition','attachment; filename="receita-anterior.pdf"');res.type('application/pdf');return res.send(b);
  }catch{return res.sendStatus(404)}
 })
}
