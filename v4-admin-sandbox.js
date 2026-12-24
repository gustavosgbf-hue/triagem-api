import {preferenciasV4} from './v4-agenda-real.js';
import {estadoSandboxModalidades,alterarSandboxModalidades} from './v4-sandbox-modalidades.js';
import {previewRecorrencia,previewImediato,estadoImediato,alterarImediato} from './v4-sandbox-rotinas.js';

// Owner-only sandbox. No references to specialists, patient records, bookings,
// gateway, email, queues or notifications. A DB constraint permits ONE row.
const ROOT='/api/admin/especialistas/v4/sandbox';
const OWNER='gustavosgbf@gmail.com';
const canais=Object.freeze({email:false,whatsapp:false,push:false});
const vazio=()=>({disponibilidade:[],disponibilidade_video:[],dias_bloqueados:[],imediato:{},preferencias:{email:true,whatsapp:false,push:false}});
const fail=(res,status,error)=>res.status(status).json({ok:false,error});
const validPrefs=b=>b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).length>0&&Object.keys(b).every(k=>Object.hasOwn(canais,k)&&typeof b[k]==='boolean');
export function registrarSandboxAdminV4(app,{pool,checkAdmin,enabled,previewAssistente,limiteAssistente=(_req,_res,next)=>next()}){
 let ready;
 const schema=()=>ready ||= pool.query(
  "CREATE TABLE IF NOT EXISTS v4_admin_sandbox ("+
  "id SMALLINT PRIMARY KEY CHECK(id=1),"+
  "disponibilidade JSONB NOT NULL DEFAULT '[]'::jsonb CHECK(CASE WHEN jsonb_typeof(disponibilidade)='array' THEN jsonb_array_length(disponibilidade)<=2000 AND octet_length(disponibilidade::text)<=256000 ELSE false END),"+
  "dias_bloqueados JSONB NOT NULL DEFAULT '[]'::jsonb CHECK(CASE WHEN jsonb_typeof(dias_bloqueados)='array' THEN jsonb_array_length(dias_bloqueados)<=91 AND octet_length(dias_bloqueados::text)<=2048 ELSE false END),"+
  "preferencias JSONB NOT NULL DEFAULT '{\"email\":true,\"whatsapp\":false,\"push\":false}'::jsonb CHECK(jsonb_typeof(preferencias)='object' AND octet_length(preferencias::text)<=256),"+
  "atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW());"+
  "ALTER TABLE v4_admin_sandbox ADD COLUMN IF NOT EXISTS disponibilidade_video JSONB NOT NULL DEFAULT '[]'::jsonb CHECK(CASE WHEN jsonb_typeof(disponibilidade_video)='array' THEN jsonb_array_length(disponibilidade_video)<=2000 AND octet_length(disponibilidade_video::text)<=256000 ELSE false END);"+
  "ALTER TABLE v4_admin_sandbox ADD COLUMN IF NOT EXISTS imediato JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(imediato)='object' AND octet_length(imediato::text)<=256);"+
  "DO $$ BEGIN LOCK TABLE v4_admin_sandbox IN ACCESS EXCLUSIVE MODE; IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='v4_admin_sandbox'::regclass AND conname='v4_admin_sandbox_total_limite') THEN ALTER TABLE v4_admin_sandbox ADD CONSTRAINT v4_admin_sandbox_total_limite CHECK(CASE WHEN jsonb_typeof(disponibilidade)='array' AND jsonb_typeof(disponibilidade_video)='array' THEN jsonb_array_length(disponibilidade)+jsonb_array_length(disponibilidade_video)<=2000 ELSE false END); END IF; END $$;").catch(e=>{ready=null;throw e;});
 const gate=(req,res,next)=>{
  res.set('Cache-Control','no-store');
  if(!enabled())return fail(res,404,'Ambiente de teste indisponível.');
  // Never allow the legacy admin password or any query-string credential here.
  if(req.query.senha!==undefined||req.get('x-admin-password')||!/^Bearer\s+\S+$/i.test(req.get('authorization')||''))return fail(res,403,'Acesso exclusivo do proprietário.');
  return checkAdmin(req,res,()=>{
   if(String(req.adminMedico?.email||'').trim().toLowerCase()!==OWNER)return fail(res,403,'Acesso exclusivo do proprietário.');
   return next();
  });
 };
 const read=async(db,lock=false)=>{
  const {rows}=await db.query("SELECT disponibilidade,disponibilidade_video,dias_bloqueados,preferencias,imediato FROM v4_admin_sandbox WHERE id=1"+(lock?' FOR UPDATE':''));
  return rows[0]||vazio();
 };
 const project=row=>{
  const r=estadoSandboxModalidades(row);
  if(!r.ok)throw Error('Estado inválido.');
  return {...r,imediato:estadoImediato(row),sandbox:true};
 };
 const prefs=row=>({ok:true,sandbox:true,preferencias:preferenciasV4({notificacoes_v4:row.preferencias}),disponiveis:canais});
 async function tx(fn){
  await schema();const db=await pool.connect();
  try{
   await db.query('BEGIN');
   await db.query("INSERT INTO v4_admin_sandbox(id) VALUES(1) ON CONFLICT(id) DO NOTHING");
   const row=await read(db,true),out=await fn(db,row);
   await db.query('COMMIT');return out;
  }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
 }
 app.get(ROOT+'/agenda',gate,async(_req,res)=>{
  try{await schema();res.json(project(await read(pool)));}catch{fail(res,503,'Agenda de teste indisponível.');}
 });
 app.patch(ROOT+'/agenda',gate,async(req,res)=>{
  const b=req.body;
  if(!b||typeof b!=='object'||Array.isArray(b))return fail(res,400,'Ação inválida.');
  try{
   const out=await tx(async(db,row)=>{
    if(['imediato','encerrar_imediato'].includes(b.acao)){
     const r=alterarImediato(row,b);if(!r.ok)return r;
     await db.query("UPDATE v4_admin_sandbox SET imediato=$1::jsonb,atualizado_em=NOW() WHERE id=1",[JSON.stringify(r.imediato)]);
     return project({...row,imediato:r.imediato});
    }
    const r=alterarSandboxModalidades(row,b);
    if(!r.ok)return r;
    const imediato=b.acao==='resetar'?{}:estadoImediato(row);
    await db.query("UPDATE v4_admin_sandbox SET disponibilidade=$1::jsonb,disponibilidade_video=$2::jsonb,dias_bloqueados=$3::jsonb,imediato=$4::jsonb,atualizado_em=NOW() WHERE id=1",[JSON.stringify(r.disponibilidade),JSON.stringify(r.disponibilidade_video),JSON.stringify(r.dias_bloqueados),JSON.stringify(imediato)]);
    return {...r,imediato,sandbox:true};
   });
   return res.status(out.ok?200:400).json(out);
  }catch{fail(res,503,'Não foi possível atualizar a agenda de teste.');}
 });
 app.post(ROOT+'/assistente',gate,limiteAssistente,async(req,res)=>{
  try{
   await schema();const row=await read(pool);
   if(!previewAssistente)return fail(res,503,'Assistente indisponível.');
   const r=await previewAssistente({body:req.body,row});
   return res.status(r.ok?200:r.status||400).json(r);
  }catch{return fail(res,503,'Assistente indisponível.');}
 });
 app.post(ROOT+'/recorrencia',gate,limiteAssistente,async(req,res)=>{try{await schema();const r=previewRecorrencia({body:req.body,row:await read(pool)});res.status(r.ok?200:400).json(r);}catch{fail(res,503,'Prévia indisponível.');}});
 app.post(ROOT+'/imediato',gate,limiteAssistente,async(req,res)=>{const r=previewImediato({body:req.body});res.status(r.ok?200:400).json(r);});
 app.get(ROOT+'/notificacoes',gate,async(_req,res)=>{
  try{await schema();res.json(prefs(await read(pool)));}catch{fail(res,503,'Preferências de teste indisponíveis.');}
 });
 app.patch(ROOT+'/notificacoes',gate,async(req,res)=>{
  if(!validPrefs(req.body))return fail(res,400,'Preferências inválidas.');
  try{
   res.json(await tx(async(db,row)=>{
    const preferencias={...prefs(row).preferencias,...req.body};
    await db.query("UPDATE v4_admin_sandbox SET preferencias=$1::jsonb,atualizado_em=NOW() WHERE id=1",[JSON.stringify(preferencias)]);
    return prefs({...row,preferencias});
   }));
  }catch{fail(res,503,'Não foi possível salvar as preferências de teste.');}
 });
}
