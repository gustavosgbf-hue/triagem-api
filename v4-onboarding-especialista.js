import { configurarModalidades } from './v4-modalidades.js';
import { gerarTokenReset, hashTokenReset, normalizarEmail, htmlEmailReset } from './especialista-senha-reset.js';

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
// Referência histórica gravada no convite; o preço cobrado vem da tabela da especialidade (ou de preço próprio definido no admin).
const PREF_CONFIG = Object.freeze((({chatCentavos,videoCentavos,repassePercentual})=>({chatCentavos,videoCentavos,repassePercentual}))(configurarModalidades({chatCentavos:11990,videoCentavos:19990,repassePercentual:70})));
const PUBLIC_COLUMNS = 'id, especialidade, crm, uf, rqe, ativo, visivel, v4_origem_medico_id, v4_config';
export const SOURCE_STATUS = 'vinculado_v4_especialista';
const normalizeDigits = x => typeof x === 'string' && /^\d{1,12}$/.test(x.trim()) ? x.trim().replace(/^0+(?=\d)/,'') : null;

export function validarVinculoV4(idRaw, body) {
  const id = Number(idRaw);
  if (!/^\d+$/.test(String(idRaw)) || !Number.isSafeInteger(id) || id<1 || !body || typeof body !== 'object' ||
      Object.keys(body).some(k=>!['especialidade','crm','uf','rqe','confirmado_cfm'].includes(k)) ||
      body.confirmado_cfm !== true || typeof body.especialidade !== 'string' || typeof body.uf !== 'string') return null;
  const crm=normalizeDigits(body.crm),rqe=normalizeDigits(body.rqe),uf=body.uf.trim().toUpperCase();
  const especialidade=body.especialidade.trim().toLowerCase();
  if (!crm || crm==='0' || !rqe || rqe==='0' || !UFS.has(uf) || !/^[\p{L}\p{M} .'-]{3,90}$/u.test(especialidade)) return null;
  return {id,crm,uf,rqe,especialidade};
}
export async function ensureV4OnboardingSchema(pool) {
  await pool.query(`ALTER TABLE especialistas ADD COLUMN IF NOT EXISTS v4_origem_medico_id INTEGER REFERENCES medicos(id),
    ADD COLUMN IF NOT EXISTS v4_rqe_verificado_em TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS v4_convite_criado_em TIMESTAMPTZ`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_esp_v4_origem_medico ON especialistas(v4_origem_medico_id)
    WHERE v4_origem_medico_id IS NOT NULL`);
}

// Convite do especialista: o mesmo e-mail de boas-vindas que a equipe usa, com o link pessoal de criar a senha.
const escHtml=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ESPECIALIDADE_TXT={psiquiatria:'psiquiatria',endocrinologia:'endocrinologia',ginecologia:'ginecologia',pediatria:'pediatria',geriatria:'geriatria',dermatologia:'dermatologia','cirurgia-geral':'cirurgia geral'};
export function htmlConviteEspecialista({nomeExibicao,especialidade,link,pedidos=0,tratamento,contratoModo,validadeHoras=24}){
  // O tratamento vem do formulário (Dr./Dra.); sem ele, o nome de exibição decide; sem nenhum, texto neutro.
  const trat=tratamento==='dra'||tratamento==='dr'?tratamento:(/^dra\.?\s/i.test(String(nomeExibicao||''))?'dra':/^dr\.?\s/i.test(String(nomeExibicao||''))?'dr':'');
  const vc=trat==='dra'?'a senhora':trat==='dr'?'o senhor':'você';
  const nome=escHtml(nomeExibicao||'Doutor(a)'),esp=escHtml(ESPECIALIDADE_TXT[especialidade]||especialidade||'sua especialidade'),url=escHtml(link);
  const pedidosTxt=pedidos>0?`<p style="margin:0 0 16px">Já recebemos as primeiras solicitações de atendimento em ${esp}. Assim que criar seu acesso, ${vc} já pode oferecer horários aos pacientes interessados.</p>`:'';
  const passo=(n,t)=>`<tr><td style="width:34px;vertical-align:top;padding:0 0 14px"><div style="width:24px;height:24px;border-radius:12px;background:#e3f1e8;color:#2f6f4e;font-size:12px;font-weight:bold;line-height:24px;text-align:center">${n}</div></td><td style="vertical-align:top;padding:2px 0 14px;font-size:15px;line-height:1.5;color:#26332d">${t}</td></tr>`;
  return `<!doctype html><html lang="pt-BR"><body style="margin:0;padding:0;background:#f3f5f3"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f3;font-family:Arial,Helvetica,sans-serif;color:#26332d"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e3e9e4;border-radius:22px"><tr><td style="padding:34px 32px 30px">
<div style="font-size:30px;font-weight:bold;letter-spacing:-1px;color:#1d3a2c">Consulta<span style="color:#5cb98a">Já</span><span style="color:#8a948f;font-weight:normal">24h</span></div>
<div style="font-size:13px;color:#7b8781;margin-top:2px">Plataforma de atendimento médico</div>
<div style="height:1px;background:#e8ede9;margin:22px 0 24px"></div>
<div style="display:inline-block;background:#e9f5ee;color:#2f7d55;font-size:13px;padding:7px 14px;border-radius:99px">&#10003; Acesso profissional liberado</div>
<h1 style="margin:18px 0 6px;font-size:30px;line-height:1.15;color:#1d3a2c;letter-spacing:-.5px">Boas-vindas,<br>${nome}!</h1>
<p style="margin:0 0 24px;font-size:16px;color:#7b8781">É um prazer ter ${vc} conosco.</p>
<div style="font-size:15px;line-height:1.6;color:#26332d"><p style="margin:0 0 16px">${contratoModo==='eletronico'?'Seu credenciamento foi concluído e seu acesso à plataforma está liberado.':'Recebemos seu contrato e seu acesso à plataforma está liberado.'} Crie sua senha pelo botão abaixo. O link é pessoal e vale por ${validadeHoras===24?'24 horas':Math.round(validadeHoras/24)+' dias'}.</p>${pedidosTxt}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 22px"><tr><td align="center" style="background:#3c8462;border-radius:14px"><a href="${url}" style="display:block;padding:17px 20px;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold">Criar meu acesso</a></td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f8f5;border:1px solid #e3ece6;border-radius:16px"><tr><td style="padding:22px 24px 10px"><div style="font-size:16px;font-weight:bold;color:#1d3a2c;margin-bottom:16px">Seus primeiros passos</div><table role="presentation" cellpadding="0" cellspacing="0">
${passo(1,'Crie sua senha pelo botão acima.')}${passo(2,contratoModo?(contratoModo==='eletronico'?'No primeiro acesso, conheça o painel e aceite o contrato e as condições comerciais.':'No primeiro acesso, conheça o painel e confirme as condições comerciais.'):'Na aba <b>Agenda</b>, abra os horários em que pode atender.')}${passo(3,'Na aba <b>Atendimento</b>, veja os pacientes interessados e ofereça um horário.')}
</table></td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 8px"><tr><td style="border-left:2px solid #b9dcc7;padding:2px 0 2px 18px"><div style="font-size:11px;font-weight:bold;letter-spacing:1.5px;color:#3c8462">EM BREVE</div><div style="font-size:17px;color:#1d3a2c;margin:6px 0">Atendimento imediato</div><div style="font-size:14px;line-height:1.6;color:#7b8781">Estamos preparando a opção de atendimento imediato, para que ${vc} possa receber pacientes sempre que estiver disponível, sem agendamento prévio.</div></td></tr></table>
<p style="margin:22px 0 4px;font-size:15px;color:#26332d">Qualquer dúvida, estamos à disposição.</p>
<p style="margin:14px 0 0;font-size:15px;font-weight:bold;color:#1d3a2c">Equipe ConsultaJá24h</p>
<div style="height:1px;background:#e8ede9;margin:24px 0 14px"></div>
<p style="margin:0;font-size:12px;line-height:1.5;color:#98a29d">Se o botão não abrir, copie este endereço no navegador:<br><span style="word-break:break-all;color:#5f6d66">${url}</span><br>Se o link expirar, use "Esqueci minha senha" no painel médico.</p>
</td></tr></table></td></tr></table></body></html>`;
}

export function registrarOnboardingEspecialistaV4(app,{pool,checkAdmin,medicoBloqueado,sendMail=async()=>false,apiBaseUrl='https://triagem-api.onrender.com',env=process.env}) {
  let schemaPromise;
  const habilitado = () => env.ESPECIALISTAS_V4_ONBOARDING_LIBERADO === '1';
  const ready=()=>schemaPromise ||= ensureV4OnboardingSchema(pool).catch(e=>{schemaPromise=null;throw e;});
  function admin(req,res,next) {
    res.set('Cache-Control','no-store');
    if (req.query.senha !== undefined) return res.status(403).json({ok:false,error:'Acesso negado'});
    return checkAdmin(req,res,next);
  }
  app.get('/api/admin/especialistas/v4-onboarding',admin,async(_req,res)=>{
    if (!habilitado()) return res.json({ok:true,liberado:false});
    try { await ready(); return res.json({ok:true,liberado:true}); }
    catch { return res.status(503).json({ok:false,liberado:false}); }
  });
  // Direct first access for a signed, verified specialist without an existing account.
  // Only admin can trigger the email. Do not create public availability or a generalist profile.
  app.post('/api/admin/especialistas/v4-convidar',admin,async(req,res)=>{
    if(!habilitado())return res.status(503).json({ok:false,error:'Onboarding V4 ainda não liberado.'});
    const b=req.body||{}, email=normalizarEmail(b.email), nome=String(b.nome||'').trim(), nomeExibicao=String(b.nome_exibicao||nome).trim();
    const val=validarVinculoV4('1',{especialidade:b.especialidade,crm:b.crm,uf:b.uf,rqe:b.rqe,confirmado_cfm:b.confirmado_cfm});
    if(!val||!email||nome.length<3||nome.length>180||nomeExibicao.length>180||b.contrato_assinado!==true||medicoBloqueado({nome,email}))
      return res.status(400).json({ok:false,error:'Confira nome, e-mail, CRM/RQE no CFM e contrato assinado.'});
    let db, started=false, row, token;
    try{
      await ready();
      db=await pool.connect();await db.query('BEGIN');started=true;
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[email]);
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['v4-crm:'+val.uf+':'+val.crm]);
      const med=(await db.query("SELECT id FROM medicos WHERE lower(trim(email))=$1 OR (regexp_replace(crm,'^0+','')=$2 AND upper(trim(uf))=$3) LIMIT 1",[email,val.crm,val.uf])).rows[0];
      const existing=(await db.query("SELECT id,nome,crm,uf,rqe,especialidade,ativo,senha_hash,email,v4_convite_criado_em,senha_reset_solicitado_em FROM especialistas WHERE lower(trim(email))=$1 OR (regexp_replace(crm,'^0+','')=$2 AND upper(trim(uf))=$3) FOR UPDATE",[email,val.crm,val.uf])).rows;
      if(med||existing.length>1||(existing.length===1&&(!existing[0].v4_convite_criado_em||existing[0].senha_hash||!existing[0].ativo||normalizarEmail(existing[0].email)!==email||normalizeDigits(existing[0].crm)!==val.crm||existing[0].uf!==val.uf||normalizeDigits(existing[0].rqe)!==val.rqe||existing[0].especialidade!==val.especialidade))){
        await db.query('ROLLBACK');started=false;return res.status(409).json({ok:false,error:'Já existe um cadastro. Use a vinculação/recuperação existente.'});
      }
      if(existing[0]?.senha_reset_solicitado_em&&Date.now()-new Date(existing[0].senha_reset_solicitado_em).getTime()<120000){
        await db.query('ROLLBACK');started=false;return res.status(429).json({ok:false,error:'Aguarde dois minutos antes de reenviar.'});
      }
      if(!existing.length){
        row=(await db.query("INSERT INTO especialistas (nome,nome_exibicao,email,crm,uf,rqe,especialidade,valor_consulta,ativo,visivel,disponibilidade,v4_config,v4_rqe_verificado_em,v4_convite_criado_em,precisa_trocar_senha) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,false,'[]'::jsonb,$9::jsonb,NOW(),NOW(),false) RETURNING id,nome,email",[nome,nomeExibicao,email,val.crm,val.uf,val.rqe,val.especialidade,PREF_CONFIG.chatCentavos/100,JSON.stringify({...PREF_CONFIG,contratoConfirmadoEm:new Date().toISOString()})])).rows[0];
      }else row=existing[0];
      token=gerarTokenReset();
      await db.query("UPDATE especialistas SET senha_reset_hash=$2,senha_reset_expira_em=NOW()+INTERVAL '24 hours',senha_reset_solicitado_em=NOW(),senha_reset_tentativas=0 WHERE id=$1",[row.id,hashTokenReset(token)]);
      await db.query('COMMIT');started=false;
    }catch(e){if(db&&started)await db.query('ROLLBACK').catch(()=>{});return res.status(503).json({ok:false,error:'Não foi possível preparar o convite.'});}
    finally{db?.release();}
    let enviada=false;
    try{
      const link=apiBaseUrl.endsWith('/')?apiBaseUrl+'especialista/redefinir-senha#token='+token:apiBaseUrl+'/especialista/redefinir-senha#token='+token;
      let pedidos=0;try{pedidos=Number((await pool.query("SELECT count(*)::int n FROM solicitacoes_especialistas WHERE especialidade=$1 AND status<>'encerrada'",[row.especialidade||val.especialidade])).rows[0]?.n)||0}catch{}
      const html=htmlConviteEspecialista({nomeExibicao:row.nome_exibicao||nomeExibicao||row.nome,especialidade:row.especialidade||val.especialidade,link,pedidos,tratamento:['dr','dra'].includes(b.tratamento)?b.tratamento:undefined});
      enviada=await sendMail({to:row.email,subject:'Boas-vindas à ConsultaJá24h | Crie seu acesso profissional',html,key:'v4-convite-'+row.id+'-'+hashTokenReset(token).slice(0,16)})===true;
    }catch{}
    return res.json({ok:true,especialista_id:row.id,convite:enviada?'enviado':'falha',publicado:false});
  });
  app.patch('/api/admin/medico/:id/v4-vincular-especialista',admin,async(req,res)=>{
    if (!habilitado()) return res.status(503).json({ok:false,error:'Onboarding V4 ainda não liberado.'});
    const {contrato_assinado,...registro}=req.body||{};
    const data=validarVinculoV4(req.params.id,registro);
    if (!data||contrato_assinado!==true) return res.status(400).json({ok:false,error:'Confira contrato assinado e especialidade, CRM, UF e RQE confirmados no CFM.'});
    let client;
    let inTransaction = false;
    async function reject(code,error) { await client.query('ROLLBACK'); inTransaction=false; return res.status(code).json({ok:false,error}); }
    try {
      await ready();
      client=await pool.connect();
      await client.query('BEGIN'); inTransaction=true;
      const med=(await client.query(`SELECT id,nome,nome_exibicao,email,senha_hash,crm,uf,ativo,status,status_online,
        precisa_trocar_senha,cpf_medico,data_nascimento_medico FROM medicos WHERE id=$1 FOR UPDATE`,[data.id])).rows[0];
      if (!med) return await reject(404,'Cadastro não localizado.');
      const email=String(med.email||'').trim().toLowerCase();
      if (medicoBloqueado(med) || !email || !med.senha_hash || normalizeDigits(med.crm)!==data.crm || String(med.uf||'').trim().toUpperCase()!==data.uf) {
        return await reject(409,'Identidade ou credencial não corresponde ao cadastro. Revise antes de vincular.');
      }
      // Serialize concurrent attempts for the same account.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[email]);
      const existing=(await client.query(`SELECT ${PUBLIC_COLUMNS} FROM especialistas
        WHERE v4_origem_medico_id=$1 OR lower(trim(email))=$2 OR (crm=$3 AND upper(trim(uf))=$4)
        FOR UPDATE`,[data.id,email,med.crm,data.uf])).rows;
      if (existing.length) {
        const esp=existing[0];
        if (existing.length===1 && Number(esp.v4_origem_medico_id)===data.id && med.status===SOURCE_STATUS && med.ativo===false &&
            esp.especialidade===data.especialidade && normalizeDigits(esp.crm)===data.crm && esp.uf===data.uf && normalizeDigits(esp.rqe)===data.rqe) {
          await client.query('COMMIT'); inTransaction=false;
          return res.json({ok:true,especialista:esp,ja_vinculado:true});
        }
        return await reject(409,'Já existe uma identidade de especialista. Não foi sobrescrita.');
      }
      if (med.status!=='pendente' || med.ativo!==false || med.status_online===true) {
        return await reject(409,'Somente cadastros pendentes e inativos podem ser vinculados por este fluxo.');
      }
      const esp=(await client.query(`INSERT INTO especialistas
        (nome,nome_exibicao,email,senha_hash,crm,uf,rqe,especialidade,valor_consulta,ativo,visivel,disponibilidade,
        precisa_trocar_senha,cpf_medico,data_nascimento_medico,v4_config,v4_origem_medico_id,v4_rqe_verificado_em)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,false,'[]'::jsonb,$10,$11,$12,$13::jsonb,$14,NOW())
        RETURNING ${PUBLIC_COLUMNS}`,
        [med.nome,med.nome_exibicao||med.nome,email,med.senha_hash,med.crm,data.uf,data.rqe,data.especialidade,
         PREF_CONFIG.chatCentavos/100,!!med.precisa_trocar_senha,med.cpf_medico||null,med.data_nascimento_medico||null,
         JSON.stringify({...PREF_CONFIG,contratoModo:'externo',contratoConfirmadoEm:new Date().toISOString()}),data.id])).rows[0];
      await client.query(`UPDATE medicos SET ativo=false,status_online=false,status=$2 WHERE id=$1`,[data.id,SOURCE_STATUS]);
      await client.query('COMMIT'); inTransaction=false;
      return res.json({ok:true,especialista:esp,ja_vinculado:false});
    } catch {
      if (client && inTransaction) await client.query('ROLLBACK').catch(()=>{});
      return res.status(503).json({ok:false,error:'Não foi possível vincular o cadastro.'});
    } finally {client?.release();}
  });
}
