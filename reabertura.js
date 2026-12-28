// Patient-requested follow-up. The original paid/closed row is never reopened
// in the database: accounting, post-care and ads continue to see one closure.
const HOUR = 3600000;
export const JANELA_SOLICITACAO_MINUTOS = 120;
export const JANELA_DECISAO_HORAS = 24;
export const MOTIVO_REABERTURA = "falha_comunicacao";
export const reaberturaHabilitada = env => /^(1|true|yes|sim|on)$/i.test(String((env||process.env).REABERTURA_PACIENTE_ENABLED||''));
const schemas = new Map();
export function garantirSchemaReabertura(pool) {
  // All preloads share the same database; avoid concurrent first-use DDL.
  const schemaKey = pool.options?.connectionString || pool;
  if (!schemas.has(schemaKey)) schemas.set(schemaKey, pool.query(`CREATE TABLE IF NOT EXISTS atendimento_reaberturas (
    atendimento_id BIGINT PRIMARY KEY,
    medico_id BIGINT NOT NULL,
    motivo TEXT NOT NULL CHECK (motivo='falha_comunicacao'),
    estado TEXT NOT NULL CHECK (estado IN ('pendente','aceita','recusada')),
    solicitada_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    prazo_em TIMESTAMPTZ NOT NULL,
    decidida_em TIMESTAMPTZ,
    fechada_em TIMESTAMPTZ,
    medico_email_estado TEXT,
    admin_solicitacao_email_estado TEXT,
    admin_decisao_email_estado TEXT,
    paciente_email_estado TEXT,
    paciente_push_estado TEXT,
    paciente_web_push_estado TEXT,
    CHECK ((estado='pendente' AND decidida_em IS NULL AND fechada_em IS NULL) OR
      (estado<>'pendente' AND decidida_em IS NOT NULL)),
    CHECK (fechada_em IS NULL OR estado='aceita')
  );
  ALTER TABLE atendimento_reaberturas ADD COLUMN IF NOT EXISTS motivo TEXT NOT NULL DEFAULT 'falha_comunicacao' CHECK (motivo='falha_comunicacao');
  ALTER TABLE atendimento_reaberturas ADD COLUMN IF NOT EXISTS admin_solicitacao_email_estado TEXT;
  ALTER TABLE atendimento_reaberturas ADD COLUMN IF NOT EXISTS admin_decisao_email_estado TEXT;
  ALTER TABLE atendimento_reaberturas ADD COLUMN IF NOT EXISTS resposta_medico TEXT;
  CREATE INDEX IF NOT EXISTS idx_reaberturas_medico ON atendimento_reaberturas(medico_id,solicitada_em) WHERE estado='pendente';`)
    .catch(e=>{schemas.delete(schemaKey);throw e;}));
  return schemas.get(schemaKey);
}
const validId = id => Number.isSafeInteger(Number(id)) && Number(id)>0;
const match = (a,b) => validId(a) && String(a)===String(b);
const date = x => x ? new Date(x).getTime() : NaN;
export function consultaElegivel(at) {
  return !!at && at.status==='encerrado' && at.tipo==='chat' &&
    (at.categoria_atendimento || 'clinico')==='clinico' &&
    at.pagamento_status==='confirmado' && !at.reembolso_status &&
    validId(at.medico_id) && !!at.encerrado_em;
}
export function estadoReabertura(at, r, now = new Date()) {
  const eligible = consultaElegivel(at) && at.medico_ativo === true;
  const limite = date(at?.encerrado_em) + JANELA_SOLICITACAO_MINUTOS * 60000;
  const valid = eligible && Number.isFinite(limite);
  if (!r) {
    const pode = valid && date(at.encerrado_em)<=date(now) && date(now)<limite;
    return {status:pode?'disponivel':'indisponivel',pode_solicitar:pode,chat_aberto:false,
      ...(valid ? {prazo_em:new Date(limite).toISOString()}:{})};
  }
  const vinculo = eligible && match(at.medico_id,r.medico_id);
  const expirou = r.estado==='pendente' && date(now)>=date(r.prazo_em);
  const status = !vinculo || expirou ? 'expirada' : r.estado;
  return {status,pode_solicitar:false,chat_aberto:status==='aceita'&&!r.fechada_em,
    solicitada_em:r.solicitada_em,decidida_em:r.decidida_em,prazo_em:r.prazo_em,fechada_em:r.fechada_em};
}
// For vetted SELECTs only, aliases are constants supplied by our own code.
export function sqlChatReaberto(alias='f') {
  if(!/^[a-z][a-z0-9_]*$/i.test(alias)) throw new Error('alias inválido');
  return `(${alias}.status='encerrado' AND ${alias}.tipo='chat' AND COALESCE(${alias}.categoria_atendimento,'clinico')='clinico' AND ${alias}.pagamento_status='confirmado' AND COALESCE(${alias}.reembolso_status,'')='' AND EXISTS (SELECT 1 FROM atendimento_reaberturas rr JOIN medicos mm ON mm.id=rr.medico_id AND mm.ativo=TRUE WHERE rr.atendimento_id=${alias}.id AND rr.medico_id=${alias}.medico_id AND rr.estado='aceita' AND rr.fechada_em IS NULL))`;
}
export async function chatReaberto(pool,id) {
  await garantirSchemaReabertura(pool);
  const { rows }=await pool.query(`SELECT ${sqlChatReaberto('f')} AS aberta FROM fila_atendimentos f WHERE f.id=$1`,[id]);
  return rows[0]?.aberta===true;
}
export async function statusChat(pool,at) {
  if(at.status==='encerrado' && await chatReaberto(pool,at.id)) return 'assumido';
  return at.status;
}
async function lerAt(q,id,lock=false) {
  const {rows}=await q.query(`SELECT f.id,f.status,f.tipo,f.categoria_atendimento,f.pagamento_status,f.reembolso_status,
     f.medico_id,f.encerrado_em,COALESCE(m.ativo,FALSE) AS medico_ativo, m.email AS medico_email,
     f.conta_paciente_id,f.tel,f.cpf,f.pagador_cpf, f.email AS paciente_email,
     NOW() AS agora FROM fila_atendimentos f LEFT JOIN medicos m ON m.id=f.medico_id WHERE f.id=$1 ${lock?'FOR UPDATE OF f':''}`,[id]);
  return rows[0]||null;
}
async function lerPedido(q,id) {
  const {rows}=await q.query('SELECT * FROM atendimento_reaberturas WHERE atendimento_id=$1',[id]);
  return rows[0]||null;
}
async function transacao(pool,fn) {
  await garantirSchemaReabertura(pool); const q=await pool.connect();
  try { await q.query('BEGIN'); const x=await fn(q); await q.query('COMMIT'); return x; }
  catch(e){await q.query('ROLLBACK').catch(()=>{});throw e;} finally{q.release();}
}
function erro(status,error){return {http:status,error};}
function resposta(at,r,enabled=true){const state=estadoReabertura(at,r,at.agora);if(!enabled&&state.status==='disponivel'){state.status='indisponivel';state.pode_solicitar=false;}return {http:200,body:{ok:true,reabertura:state,atendimento:{id:Number(at.id),status:state.chat_aberto?'assumido':at.status,medico_id:at.medico_id,encerrado_em:at.encerrado_em}}};}
export function criarServicoReabertura({pool,acesso,checkMedico,decodificarMedico,notificarMedico,notificarPaciente,notificarAdmin,adminEmail,enabled=()=>reaberturaHabilitada(),log=console}) {
  async function pacienteAutorizado(req,id,queryClient){
    if(decodificarMedico(req)) return false;
    const a=await acesso.avaliar(req,id,{legado:false,...(queryClient?{queryClient}:{})});return a.ok && ['paciente','chave'].includes(a.papel);
  }
  function entregar(res,result){res.set('Cache-Control','no-store');return res.status(result.http).json(result.body||{ok:false,error:result.error});}
  async function get(req,res){
    const id=Number(req.params.id);if(!validId(id))return entregar(res,erro(400,'Atendimento inválido.'));
    await garantirSchemaReabertura(pool);
    const at=await lerAt(pool,id);if(!at)return entregar(res,erro(404,'Atendimento não encontrado.'));
    if(req.medico){if(!match(req.medico.id,at.medico_id))return entregar(res,erro(404,'Atendimento não encontrado.'));}
    else if(!await pacienteAutorizado(req,id))return entregar(res,erro(401,'Confirme seu acesso ao atendimento.'));
    return entregar(res,resposta(at,await lerPedido(pool,id),enabled()));
  }
  async function solicitar(req,res){
    const id=Number(req.params.id);if(!validId(id))return entregar(res,erro(400,'Atendimento inválido.'));
    if(!await pacienteAutorizado(req,id))return entregar(res,erro(401,'Confirme seu acesso ao atendimento.'));
    if(req.body?.motivo!==MOTIVO_REABERTURA||Object.keys(req.body||{}).length!==1)return entregar(res,erro(400,'Confirme que houve falha de comunicação no atendimento original.'));
    const resultado=await transacao(pool,async q=>{
      const at=await lerAt(q,id,true);if(!at)return erro(404,'Atendimento não encontrado.');
      if(!await pacienteAutorizado(req,id,q))return erro(401,'Confirme seu acesso ao atendimento.');
      const existente=await lerPedido(q,id);
      if(existente)return resposta(at,existente);
      if(!enabled()||!estadoReabertura(at,null,at.agora).pode_solicitar)return erro(409,'Este atendimento não permite solicitar reabertura.');
      const {rows}=await q.query(`INSERT INTO atendimento_reaberturas(atendimento_id,medico_id,motivo,estado,prazo_em,medico_email_estado,admin_solicitacao_email_estado)
         VALUES ($1,$2,'falha_comunicacao','pendente',NOW()+($3::int*INTERVAL '1 hour'),'pendente','pendente') RETURNING *`,[id,at.medico_id,JANELA_DECISAO_HORAS]);
      return {...resposta(at,rows[0]),notificar:{at,pedido:rows[0]}};
    });
    if(resultado.notificar){
      Promise.resolve(notificarMedico(resultado.notificar)).catch(e=>log.warn('[REABERTURA] aviso do médico falhou', e?.code||e?.name));
      Promise.resolve(notificarAdmin?.({...resultado.notificar,evento:'solicitacao'})).catch(e=>log.warn('[REABERTURA] aviso admin falhou',e?.code||e?.name));
    }
    return entregar(res,resultado);
  }
  async function decidir(req,res){
    const id=Number(req.params.id);const decisao=req.body?.decisao;
    if(!validId(id)||!['aceitar','recusar'].includes(decisao))return entregar(res,erro(400,'Decisão inválida.'));
    // "Responder sem reabrir": a médica manda uma mensagem curta, que entra no fim da conversa.
    const mensagem=decisao==='recusar'?String(req.body?.mensagem||'').replace(/\s+/g,' ').trim():'';
    if(decisao==='recusar'&&(mensagem.length<5||mensagem.length>600))return entregar(res,erro(400,'Escreva uma resposta para o paciente (5 a 600 caracteres).'));
    const resultado=await transacao(pool,async q=>{
      const at=await lerAt(q,id,true);if(!at||!match(req.medico.id,at.medico_id))return erro(404,'Atendimento não encontrado.');
      const pedido=await lerPedido(q,id);
      if(!pedido||!match(pedido.medico_id,req.medico.id))return erro(404,'Solicitação não encontrada.');
      const estado=estadoReabertura(at,pedido,at.agora);
      if(['aceita','recusada'].includes(estado.status)){
        if(estado.status===(decisao==='aceitar'?'aceita':'recusada'))return resposta(at,pedido);
        return erro(409,'A solicitação já foi decidida.');
      }
      if(estado.status!=='pendente')return erro(409,'A solicitação não está mais disponível.');
      const {rows}=await q.query(`UPDATE atendimento_reaberturas SET estado=$2,decidida_em=NOW(),resposta_medico=$3,
         paciente_email_estado='pendente',paciente_push_estado='pendente',paciente_web_push_estado='pendente',admin_decisao_email_estado='pendente'
         WHERE atendimento_id=$1 AND estado='pendente' RETURNING *`,[id,decisao==='aceitar'?'aceita':'recusada',mensagem||null]);
      if(rows[0]&&mensagem){
        await q.query('INSERT INTO mensagens (atendimento_id,autor,autor_id,texto) VALUES ($1,$2,$3,$4)',[id,'medico',Number(req.medico.id),mensagem]);
      }
      return {...resposta(at,rows[0]),notificar:{at,pedido:rows[0]}};
    });
    if(resultado.notificar){
      Promise.resolve(notificarPaciente(resultado.notificar)).catch(e=>log.warn('[REABERTURA] aviso do paciente falhou',e?.code||e?.name));
      Promise.resolve(notificarAdmin?.({...resultado.notificar,evento:'decisao'})).catch(e=>log.warn('[REABERTURA] aviso admin falhou',e?.code||e?.name));
    }
    return entregar(res,resultado);
  }
  async function getAdmin(req,res){
    const admin=String(adminEmail||'').trim().toLowerCase();
    if(!admin||String(req.medico?.email||'').trim().toLowerCase()!==admin)return entregar(res,erro(403,'Acesso restrito.'));
    await garantirSchemaReabertura(pool);
    const {rows}=await pool.query(`SELECT r.atendimento_id,r.medico_id,m.nome AS medico_nome,
      CASE WHEN f.id IS NULL OR f.medico_id IS DISTINCT FROM r.medico_id OR COALESCE(m.ativo,FALSE)=FALSE
        OR (r.estado='pendente' AND r.prazo_em<=NOW()) THEN 'expirada' ELSE r.estado END AS status,
      r.estado AS estado_registrado,r.solicitada_em,r.prazo_em,r.decidida_em,r.fechada_em,
      r.medico_email_estado,r.admin_solicitacao_email_estado,r.admin_decisao_email_estado
      FROM atendimento_reaberturas r LEFT JOIN fila_atendimentos f ON f.id=r.atendimento_id
      LEFT JOIN medicos m ON m.id=r.medico_id ORDER BY r.solicitada_em DESC LIMIT 100`);
    return entregar(res,{http:200,body:{ok:true,solicitacoes:rows}});
  }
  function safe(fn){return async(req,res)=>{try{return await fn(req,res);}catch(e){log.warn('[REABERTURA] erro',e?.code||e?.name);return entregar(res,erro(503,'Não foi possível concluir. Tente novamente.'));}};}
  function install(app,rateLimit){
    app.get('/api/atendimento/:id/reabertura',rateLimit,(req,res,next)=>{
      if(decodificarMedico(req))return checkMedico(req,res,next);return next();
    },safe(get));
    app.post('/api/atendimento/:id/reabertura',rateLimit,safe(solicitar));
    app.post('/api/atendimento/:id/reabertura/decidir',rateLimit,checkMedico,safe(decidir));
    app.get('/api/admin/reaberturas',rateLimit,checkMedico,safe(getAdmin));
    app.get('/api/medico/reaberturas',rateLimit,checkMedico,safe(async(req,res)=>{
      await garantirSchemaReabertura(pool);
      const {rows}=await pool.query(`SELECT r.atendimento_id,r.solicitada_em,r.prazo_em
        FROM atendimento_reaberturas r JOIN fila_atendimentos f ON f.id=r.atendimento_id
        WHERE r.medico_id=$1 AND f.medico_id=$1 AND r.estado='pendente' AND r.prazo_em>NOW()
          AND f.status='encerrado' AND f.tipo='chat' AND COALESCE(f.categoria_atendimento,'clinico')='clinico'
          AND f.pagamento_status='confirmado' AND COALESCE(f.reembolso_status,'')=''
        ORDER BY r.solicitada_em ASC LIMIT 100`,[req.medico.id]);
      return entregar(res,{http:200,body:{ok:true,solicitacoes:rows}});
    }));
  }
  return {install,get,solicitar,decidir,getAdmin};
}
// A second close is an update to the follow-up only. Never re-run original closure
// accounting, Sheets, review prompts, Julie workflow or any payment integration.
export async function encerrarChatReaberto(pool,id,medicoId){
  return transacao(pool,async q=>{
    const at=await lerAt(q,id,true);if(!at||at.status!=='encerrado')return null;
    const pedido=await lerPedido(q,id);
    if(pedido?.estado==='aceita'&&!pedido.fechada_em){
      if(!match(at.medico_id,medicoId)||!match(pedido.medico_id,medicoId))return {forbidden:true};
      await q.query('UPDATE atendimento_reaberturas SET fechada_em=NOW() WHERE atendimento_id=$1 AND estado=\'aceita\' AND fechada_em IS NULL',[id]);
    }
    // Original closure remains immutable, including on duplicate close.
    const {rows}=await q.query('SELECT * FROM fila_atendimentos WHERE id=$1',[id]);
    return {atendimento:rows[0]};
  });
}
export async function existePedidoReabertura(pool,id){await garantirSchemaReabertura(pool);return !!await lerPedido(pool,id);}

// Keep the pre-existing doctor-only manual flow, but serialize it with patient
// requests so a concurrent manual reopening cannot bypass a recorded request.
export async function reabrirManualSemPedido(pool,id,medicoId){
  return transacao(pool,async q=>{
    const at=await lerAt(q,id,true);if(!at)return erro(404,'Atendimento nao encontrado');
    if(!match(at.medico_id,medicoId))return erro(403,'Voce nao foi o medico deste atendimento');
    if(at.status!=='encerrado')return erro(400,'Apenas atendimentos encerrados podem ser reabertos');
    if(await lerPedido(q,id))return erro(409,'Use a solicitação de reabertura do paciente.');
    const {rows}=await q.query("UPDATE fila_atendimentos SET status='assumido', encerrado_em=NULL, status_atendimento=NULL WHERE id=$1 RETURNING *",[id]);
    return {http:200,body:{ok:true,atendimento:rows[0]}};
  });
}
