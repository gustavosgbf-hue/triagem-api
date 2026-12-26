import {especialidadeOfertaV4} from './v4-solicitacao-ofertas.js';
import {permiteChatAgendadoV4} from './v4-modalidades.js';

const campos = 'id,nome_exibicao,especialidade,crm,rqe,uf,bio,foto_url,v4_config';
const publico = "ativo=true AND visivel=true AND v4_rqe_verificado_em IS NOT NULL AND senha_hash IS NOT NULL AND btrim(COALESCE(rqe,''))<>'' AND btrim(COALESCE(crm,''))<>''";
export function fotoPublicaV4(url,id){
 try{
  const u=new URL(url);
  return u.origin==='https://arquivos.consultaja24h.com.br'&&!u.username&&!u.password&&!u.search&&!u.hash&&new RegExp('^/especialistas/'+id+'_[0-9]+\\.(jpg|jpeg|png|webp)$','i').test(u.pathname)?u.href:null;
 }catch{return null;}
}
export function perfilPublicoV4(r,config){
 if(!permiteChatAgendadoV4(r))return null; // Video public offers are not implemented/homologated yet.
 const especialidade=especialidadeOfertaV4(r.especialidade);
 if(!especialidade||!r.nome_exibicao||!/^[0-9]{1,12}$/.test(String(r.crm||''))||!/^[0-9]{1,12}$/.test(String(r.rqe||''))||!/^[A-Z]{2}$/.test(String(r.uf||'')))return null;
 try{
  const c=config(r);
  if(!Number.isSafeInteger(c.chatCentavos)||c.chatCentavos<1)return null;
  return {id:Number(r.id),especialidade,nome_exibicao:r.nome_exibicao,crm:r.crm,uf:r.uf,rqe:r.rqe,bio:r.bio||'',foto_url:fotoPublicaV4(r.foto_url,r.id),modalidades:[{id:'chat',valor_centavos:c.chatCentavos}]};
 }catch{return null;}
}
export async function validarDestinoV4(pool,data,{enabled,config}){
 if(!enabled()||data.modalidade!=='chat')return false;
 const {rows}=await pool.query('SELECT '+campos+' FROM especialistas WHERE id=$1 AND '+publico+' LIMIT 1',[data.especialista_id]);
 return !!rows[0]&&perfilPublicoV4(rows[0],config)?.especialidade===data.especialidade;
}
export function registrarCatalogoV4(app,{pool,enabled,config,limiter=(req,res,next)=>next()}){
 app.get('/api/especialistas/v4/catalogo',limiter,async(_req,res)=>{
  res.set('Cache-Control','no-store');
  if(!enabled())return res.json({ok:true,especialistas:[]});
  try{
   const {rows}=await pool.query('SELECT '+campos+' FROM especialistas WHERE '+publico+' ORDER BY id LIMIT 500');
   res.json({ok:true,especialistas:rows.map(r=>perfilPublicoV4(r,config)).filter(Boolean)});
  }catch{res.status(503).json({ok:false,error:'Catálogo temporariamente indisponível.'});}
 });
}
