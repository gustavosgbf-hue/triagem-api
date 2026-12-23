// Authenticated smart renewal; no patient messaging or automatic prescribing.
import jwt from 'jsonwebtoken';
const validId=v=>/^\d+$/.test(String(v??''))&&Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const eligible=`FROM fila_atendimentos f JOIN pacientes p ON p.id=$1
WHERE f.tipo='renovacao_digital' AND f.pagamento_status='confirmado'
AND f.status='encerrado' AND f.renovacao_receita_pronta_em IS NOT NULL
AND COALESCE(f.reembolso_status,'') NOT IN ('concluido','parcial_concluido','confirmado','reembolsado','refunded')
AND length(regexp_replace(COALESCE(p.cpf,''),'[^0-9]','','g'))=11
AND regexp_replace(COALESCE(f.cpf,''),'[^0-9]','','g')=regexp_replace(p.cpf,'[^0-9]','','g')
AND (f.conta_paciente_id=p.id OR (f.conta_paciente_id IS NULL
AND length(regexp_replace(COALESCE(f.tel,''),'[^0-9]','','g'))>=10
AND length(regexp_replace(COALESCE(p.tel,''),'[^0-9]','','g'))>=10
AND RIGHT(regexp_replace(f.tel,'[^0-9]','','g'),10)=RIGHT(regexp_replace(p.tel,'[^0-9]','','g'),10)))`;
export const renewalHistorySql=`SELECT f.id,f.renovacao_receita_pronta_em AS completed_at ${eligible} ORDER BY f.renovacao_receita_pronta_em DESC LIMIT 20`;
export const renewalDetailSql=`SELECT f.id,f.medicacoes,f.renovacao_receita_pronta_em AS completed_at,
COALESCE(f.anexos_urls->>'receita_anterior','')<>'' AS document_available ${eligible} AND f.id=$2 LIMIT 1`;
const sourceSql=`SELECT f.id,f.medicacoes,f.anexos_urls,f.nome,f.tel,f.cpf,f.email,f.data_nascimento,
p.id AS patient_id,p.nome AS patient_name,p.tel AS patient_phone,p.email AS patient_email,p.cpf AS patient_cpf
${eligible} AND f.id=$2 LIMIT 1`;
export function installSmartRenewal(app,pool,{enabled=false,secret,priceCentavos=5990,documentBase=""}={}){
 function authenticate(req,res){
  res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
  if(!enabled||!secret){res.sendStatus(404);return null;}
  try {
   const m=String(req.headers.authorization||'').match(/^Bearer (\S+)$/i);
   if(!m)throw Error('missing');
   const c=jwt.verify(m[1],secret,{algorithms:['HS256']});
   const id=validId(c.id);if(!id||c.tipo!=='paciente'||!c.exp)throw Error('role');
   return id;
  }catch{res.status(401).json({ok:false,error:'Entre na sua conta para continuar.'});return null;}
 }
 app.get('/api/paciente/smart-renewal/availability',(_req,res)=>res.json({ok:true,enabled:Boolean(enabled&&secret)}));
 app.get('/api/paciente/smart-renewal/history',async(req,res)=>{
  const id=authenticate(req,res);if(!id)return;
  try{const {rows}=await pool.query(renewalHistorySql,[id]);return res.json({ok:true,pedidos:rows.map(x=>({id:x.id,completed_at:x.completed_at})),valorCentavos:priceCentavos});}
  catch{return res.status(503).json({ok:false,error:'Histórico indisponível.'});}
 });
 app.get('/api/paciente/smart-renewal/history/:id',async(req,res)=>{
  const id=authenticate(req,res);if(!id)return;
  const sourceId=validId(req.params.id);if(!sourceId)return res.sendStatus(404);
  try{
   const {rows}=await pool.query(renewalDetailSql,[id,sourceId]);
   const r=rows[0];if(!r)return res.sendStatus(404);
   return res.json({ok:true,pedido:{id:r.id,medicacoes:r.medicacoes,completed_at:r.completed_at,document_available:r.document_available===true}});
  }catch{return res.status(503).json({ok:false,error:'Pedido indisponível.'});}
 });
 app.get('/api/paciente/smart-renewal/active',async(req,res)=>{
  const id=authenticate(req,res);if(!id)return;
  try{
   const {rows}=await pool.query(`SELECT id,status,pagamento_status,pagamento_metodo,
    COALESCE(anexos_urls->>'receita_anterior','')<>'' AS document_attached
    FROM fila_atendimentos WHERE conta_paciente_id=$1 AND tipo='renovacao_digital'
    AND questionario->>'origem_pedido'='smart_renewal'
    AND criado_em>now()-interval '48 hours'
    ORDER BY id DESC LIMIT 1`,[id]);
   const r=rows[0];return res.json({ok:true,pedido:r?{id:r.id,status:r.status,pagamento_status:r.pagamento_status,
    pagamento_metodo:r.pagamento_metodo,document_attached:r.document_attached===true}:null});
  }catch{return res.status(503).json({ok:false,error:'Não foi possível acompanhar o pedido.'});}
 });
 app.post('/api/paciente/smart-renewal/draft',async(req,res)=>{
  const id=authenticate(req,res);if(!id)return;
  const sourceId=validId(req.body?.sourceId),{changed,healthChanged}=req.body||{};
  const medicines=String(req.body?.medicamentos||'').trim();
  const details=String(req.body?.observacoes||'').trim();
  const reuseDocument=req.body?.reuseDocument===true;
  if(!sourceId||req.body?.agreeEvaluation!==true||typeof changed!=='boolean'||typeof healthChanged!=='boolean'||
     medicines.length<3||medicines.length>3000||details.length>2000||
     ((changed||healthChanged)&&details.length<5))
   return res.status(400).json({ok:false,error:'Revise as respostas e informe as alterações do tratamento.'});
  let db;
  try{
   db=await pool.connect();await db.query('BEGIN');
   // Serialize draft creation per patient, across concurrent tabs and retries.
   await db.query('SELECT pg_advisory_xact_lock($1)',[id]);
   const {rows:sourceRows}=await db.query(sourceSql,[id,sourceId]);
   const s=sourceRows[0];
   if(!s){await db.query('ROLLBACK');return res.sendStatus(404);}
   const {rows:active}=await db.query(`SELECT id,questionario,COALESCE(anexos_urls->>'receita_anterior','')<>'' AS document_attached FROM fila_atendimentos
     WHERE conta_paciente_id=$1 AND tipo='renovacao_digital'
     AND pagamento_status IN ('pendente','confirmado')
     AND status IN ('pagamento_pendente','aguardando','assumido')
     AND criado_em>now()-interval '48 hours' ORDER BY id DESC LIMIT 1`,[id]);
   if(active.length){
    await db.query('COMMIT');
    if(active[0].questionario?.origem_pedido==='smart_renewal' &&
      Number(active[0].questionario?.pedido_origem_id)===sourceId)
     return res.json({ok:true,atendimentoId:active[0].id,reused:true,valorCentavos:priceCentavos,
       requiresUpload:active[0].document_attached!==true,message:'Seu pedido iniciado anteriormente foi recuperado.'});
    return res.status(409).json({ok:false,error:'Você já tem uma renovação em andamento. Acompanhe em Minha Conta.'});
   }
   const originalDocument=String(s.anexos_urls?.receita_anterior||'');
   const base=String(documentBase||'').replace(/\/$/,'');
   const canReuse=reuseDocument&&!changed&&!healthChanged&&Boolean(base)&&originalDocument.startsWith(base+'/renovacao/');
   const questionario={origem_pedido:'smart_renewal',pedido_origem_id:sourceId,
    mudanca_dose:changed?'Sim':'Não',efeitos_colaterais:healthChanged?'Sim':'Não',
    informacoes_importantes:details,declara_avaliacao:true};
   const {rows}=await db.query(`INSERT INTO fila_atendimentos
     (nome,tel,tel_documentos,cpf,tipo,triagem,status,pagamento_status,queixa,
      medicacoes,data_nascimento,email,questionario,valor_cobrado_centavos,conta_paciente_id,anexos_urls)
     VALUES ($1,$2,$2,$3,'renovacao_digital',$4,'pagamento_pendente','pendente',
      'Renovação de receita digital',$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb) RETURNING id`,[
    String(s.patient_name||s.nome||'').trim(),String(s.patient_phone||s.tel||''),
    String(s.patient_cpf||s.cpf||'').replace(/\D/g,''),
    'RENOVAÇÃO DE RECEITA — RECOMPRA AUTENTICADA\n\nMedicamentos solicitados:\n'+medicines,
    medicines,s.data_nascimento||'',s.patient_email||s.email||null,
    JSON.stringify(questionario),priceCentavos,id,
    JSON.stringify(canReuse?{receita_anterior:originalDocument}:{})
   ]);
   await db.query('COMMIT');
   return res.json({ok:true,atendimentoId:rows[0].id,reused:false,valorCentavos:priceCentavos,
     requiresUpload:!canReuse,message:canReuse?'Documentação anterior vinculada para avaliação médica.':'Anexe a receita anterior para continuar.'});
  }catch{
   if(db)await db.query('ROLLBACK').catch(()=>{});
   return res.status(503).json({ok:false,error:'Não foi possível preparar a renovação agora.'});
  }finally{db?.release();}
 });
}
