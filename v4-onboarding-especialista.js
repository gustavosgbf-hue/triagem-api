import { configurarModalidades } from './v4-modalidades.js';

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
const PREF_CONFIG = Object.freeze(configurarModalidades({chatCentavos:11990,videoCentavos:19990,repassePercentual:70}));
const PUBLIC_COLUMNS = 'id, especialidade, crm, uf, rqe, ativo, visivel, v4_origem_medico_id, v4_config';
const SOURCE_STATUS = 'vinculado_v4_especialista';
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
    ADD COLUMN IF NOT EXISTS v4_rqe_verificado_em TIMESTAMPTZ`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_esp_v4_origem_medico ON especialistas(v4_origem_medico_id)
    WHERE v4_origem_medico_id IS NOT NULL`);
}
export function registrarOnboardingEspecialistaV4(app,{pool,checkAdmin,medicoBloqueado,env=process.env}) {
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
  app.patch('/api/admin/medico/:id/v4-vincular-especialista',admin,async(req,res)=>{
    if (!habilitado()) return res.status(503).json({ok:false,error:'Onboarding V4 ainda não liberado.'});
    const data=validarVinculoV4(req.params.id,req.body);
    if (!data) return res.status(400).json({ok:false,error:'Informe a especialidade, CRM, UF e RQE confirmados no CFM.'});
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
         JSON.stringify({...PREF_CONFIG,aceitaUpgrade:false}),data.id])).rows[0];
      await client.query(`UPDATE medicos SET ativo=false,status_online=false,status=$2 WHERE id=$1`,[data.id,SOURCE_STATUS]);
      await client.query('COMMIT'); inTransaction=false;
      return res.json({ok:true,especialista:esp,ja_vinculado:false});
    } catch {
      if (client && inTransaction) await client.query('ROLLBACK').catch(()=>{});
      return res.status(503).json({ok:false,error:'Não foi possível vincular o cadastro.'});
    } finally {client?.release();}
  });
}
