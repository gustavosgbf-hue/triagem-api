import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const MAX_BYTES=10*1024*1024;
const INTERNAL=/^v4priv:([0-9a-f-]{36})\.(pdf|jpg|png|gif)$/i;
const MIME={pdf:'application/pdf',jpg:'image/jpeg',png:'image/png',gif:'image/gif'};
export function validarArquivoV4(file){
  const b=file?.buffer;
  if(!Buffer.isBuffer(b)||b.length<6||b.length>MAX_BYTES)return null;
  let ext=null;
  if(b.subarray(0,5).equals(Buffer.from('%PDF-')))ext='pdf';
  else if(b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)ext='jpg';
  else if(b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))ext='png';
  else if(['GIF87a','GIF89a'].includes(b.subarray(0,6).toString('ascii')))ext='gif';
  return ext?{ext,mime:MIME[ext],bytes:b}:null;
}
export async function migrarAnexosV4(pool){
  await pool.query(`CREATE TABLE IF NOT EXISTS v4_anexos_consulta(
    id UUID PRIMARY KEY, agendamento_id INTEGER NOT NULL REFERENCES agendamentos_especialistas(id),
    mime TEXT NOT NULL, bytes BYTEA NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 10485760),
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_v4_anexos_agendamento ON v4_anexos_consulta(agendamento_id)');
}
export async function inserirAnexoV4(pool,{agendamentoId,autor,arquivo,texto=''}){
  const file=validarArquivoV4(arquivo);
  if(!file)throw Object.assign(new Error('Arquivo inválido. Envie PDF, JPG, PNG ou GIF de até 10 MB.'),{status:400});
  const db=await pool.connect(),id=randomUUID(),referencia='v4priv:'+id+'.'+file.ext;
  try {
    await db.query('BEGIN');
    const q=await db.query("SELECT id FROM agendamentos_especialistas WHERE id=$1 AND v4_solicitacao_id IS NOT NULL AND pagamento_status='confirmado' AND status NOT IN ('cancelado','cancelada','encerrado','encerrada') FOR UPDATE",[agendamentoId]);
    if(!q.rowCount)throw Object.assign(new Error('Consulta indisponível.'),{status:409});
    await db.query('INSERT INTO v4_anexos_consulta(id,agendamento_id,mime,bytes) VALUES($1,$2,$3,$4)',[id,agendamentoId,file.mime,file.bytes]);
    const {rows}=await db.query("INSERT INTO consulta_mensagens(agendamento_id,autor,texto,arquivo_url,agendamento_type) VALUES($1,$2,$3,$4,'especialista') RETURNING id,autor,texto,arquivo_url,created_at AS criado_em",[agendamentoId,autor,String(texto).slice(0,4000),referencia]);
    await db.query('COMMIT');
    return rows[0];
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
}
export function anexosV4Assinados(rows,agendamentoId,secret,base){
  return rows.map(row=>{
    const match=INTERNAL.exec(String(row.arquivo_url||''));
    if(!match)return row;
    const token=jwt.sign({tipo:'v4-anexo',agendamentoId:Number(agendamentoId),arquivoId:match[1],ext:match[2]},secret,{algorithm:'HS256',expiresIn:'15m'});
    return {...row,arquivo_tipo:match[2]==='pdf'?'pdf':'imagem',arquivo_url:base.replace(/\/+$/,'')+'/api/especialistas/v4/arquivo/'+token};
  });
}
export function registrarAnexosV4(app,{pool,secret}){
  app.get('/api/especialistas/v4/arquivo/:token',async(req,res)=>{
    res.set('Cache-Control','private, no-store').set('Referrer-Policy','no-referrer').set('X-Content-Type-Options','nosniff');
    let d;
    try{d=jwt.verify(req.params.token,secret,{algorithms:['HS256']});}
    catch{return res.sendStatus(403);}
    if(d.tipo!=='v4-anexo'||!Number.isSafeInteger(d.agendamentoId)||!INTERNAL.test('v4priv:'+d.arquivoId+'.'+d.ext))return res.sendStatus(403);
    try{
      const {rows}=await pool.query("SELECT x.mime,x.bytes FROM v4_anexos_consulta x JOIN agendamentos_especialistas a ON a.id=x.agendamento_id WHERE x.id=$1 AND x.agendamento_id=$2 AND a.v4_solicitacao_id IS NOT NULL AND a.pagamento_status='confirmado' AND a.status NOT IN ('cancelado','cancelada')",[d.arquivoId,d.agendamentoId]);
      const file=rows[0];if(!file||file.mime!==MIME[d.ext])return res.sendStatus(404);
      res.set('Content-Type',file.mime).set('Content-Disposition','attachment; filename="documento.'+d.ext+'"').send(file.bytes);
    }catch{return res.sendStatus(503);}
  });
}
