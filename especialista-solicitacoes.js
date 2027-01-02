import rateLimit from 'express-rate-limit';
import {validateAttribution,registerAttributionReport} from './especialista-attribution.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SPECIALTIES = new Set(['endocrinologia', 'psiquiatria', 'ginecologia', 'ortopedia']);
const MODALITIES = new Set(['chat', 'video']);
const PREFERENCES = new Set(['manha', 'tarde', 'noite', 'qualquer']);
const STATUSES = new Set(['pendente', 'em_contato', 'encerrada']);
const FIELDS = ['especialidade', 'modalidade', 'nome', 'contato', 'preferencia', 'consentimento', 'request_id', 'especialista_id', 'ads_attribution'];
const COLUMNS = 'id,especialista_id,especialidade,modalidade,nome,contato,preferencia,status,created_at,updated_at,notificacao_status';

export function validateRequest(body, {dynamic=false}={}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !FIELDS.includes(k))) return null;
  if ((!SPECIALTIES.has(body.especialidade) && !(dynamic && typeof body.especialidade==='string' && /^[a-z][a-z0-9-]{2,89}$/.test(body.especialidade))) || !MODALITIES.has(body.modalidade) ||
      !PREFERENCES.has(body.preferencia) || body.consentimento !== true ||
      typeof body.request_id !== 'string' || !UUID.test(body.request_id) ||
      typeof body.nome !== 'string' || typeof body.contato !== 'string') return null;
  if (body.especialista_id!==undefined && (!Number.isSafeInteger(body.especialista_id)||body.especialista_id<1||body.especialista_id>2147483647)) return null;
  const attribution=body.ads_attribution===undefined?null:validateAttribution(body.ads_attribution);
  if(body.ads_attribution!==undefined&&!attribution)return null;
  const nome = body.nome.trim().replace(/ +/g, ' ');
  if (nome.length < 2 || nome.length > 120 || /[\x00-\x1f\x7f<>]/.test(nome) ||
      !/^[\p{L}\p{M} .'-]+$/u.test(nome) || !/\p{L}/u.test(nome)) return null;
  const raw = body.contato.trim();
  if (raw.length > 254) return null;
  let contato;
  if (/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(raw)) {
    contato = raw.toLowerCase();
  } else if (/^\+?[\d ().-]+$/.test(raw)) {
    let digits = raw.replace(/\D/g, '');
    if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) digits = digits.slice(2);
    if (!/^[1-9][0-9][2-9][0-9]{7,8}$/.test(digits)) return null;
    contato = '+55' + digits;
  } else return null;
  return {id: body.request_id.toLowerCase(), especialista_id:body.especialista_id??null, especialidade:body.especialidade, modalidade:body.modalidade, nome, contato, preferencia:body.preferencia, ...(attribution?{attribution}:{})};
}

export function registerSolicitacoesEspecialistas(app, {pool, checkAdmin, fetchImpl = globalThis.fetch, env = process.env, limiter, onNew, validarDestino=async()=>false,validarEspecialidade} = {}) {
  let schemaPromise;
  function ensureSchema() {
    if (!schemaPromise) schemaPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS solicitacoes_especialistas (
        id UUID PRIMARY KEY,
        especialidade TEXT NOT NULL CONSTRAINT solicitacoes_especialistas_especialidade_slug_check CHECK (especialidade ~ '^[a-z][a-z0-9-]{2,89}$'),
        modalidade TEXT NOT NULL CHECK (modalidade IN ('chat','video')),
        nome VARCHAR(120) NOT NULL,
        contato VARCHAR(254) NOT NULL,
        preferencia TEXT NOT NULL CHECK (preferencia IN ('manha','tarde','noite','qualquer')),
        consentimento BOOLEAN NOT NULL CHECK (consentimento IS TRUE),
        status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','em_contato','encerrada')),
        notificacao_status TEXT NOT NULL DEFAULT 'pendente' CHECK (notificacao_status IN ('pendente','enviada','falha')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      DO $migration$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conrelid='solicitacoes_especialistas'::regclass
            AND conname='solicitacoes_especialistas_especialidade_slug_check'
        ) THEN
          LOCK TABLE solicitacoes_especialistas IN ACCESS EXCLUSIVE MODE;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conrelid='solicitacoes_especialistas'::regclass
              AND conname='solicitacoes_especialistas_especialidade_slug_check'
          ) THEN
            ALTER TABLE solicitacoes_especialistas
              DROP CONSTRAINT IF EXISTS solicitacoes_especialistas_especialidade_check,
              ADD CONSTRAINT solicitacoes_especialistas_especialidade_slug_check
                CHECK (especialidade ~ '^[a-z][a-z0-9-]{2,89}$');
          END IF;
        END IF;
      END $migration$;
      ALTER TABLE solicitacoes_especialistas ADD COLUMN IF NOT EXISTS especialista_id INTEGER;
      ALTER TABLE solicitacoes_especialistas ADD COLUMN IF NOT EXISTS ads_attribution JSONB;
      CREATE INDEX IF NOT EXISTS idx_solicitacoes_especialista_destino ON solicitacoes_especialistas(especialidade,especialista_id,created_at) WHERE status<>'encerrada';
    `).catch(err => { schemaPromise = null; throw err; });
    return schemaPromise;
  }
  const noStore = (req,res,next) => { res.set('Cache-Control','no-store'); next(); };
  const limit = limiter || rateLimit({windowMs: 15*60*1000, max: 10, standardHeaders:true, legacyHeaders:false, message:{ok:false,error:'Muitas tentativas. Aguarde e tente novamente.'}});
  async function notify(id) {
    let status = 'falha';
    try {
      if (env.RESEND_API_KEY) {
        const response = await fetchImpl('https://api.resend.com/emails', {
          method:'POST',
          headers:{'Content-Type':'application/json', Authorization:`Bearer ${env.RESEND_API_KEY}`, 'Idempotency-Key':`solicitacao-especialista-${id}`},
          signal:AbortSignal.timeout(6000),
          body:JSON.stringify({
            from:'ConsultaJá24h <contato@consultaja24h.com.br>',
            to:['gustavosgbf@gmail.com'],
            subject:'ConsultaJá24h | Nova solicitação',
            html:`<p>Uma nova solicitação foi recebida.</p><p>Protocolo: ${id}</p><p><a href="https://painel.consultaja24h.com.br/#solicitacoes-especialistas">Consultar no painel administrativo</a></p>`
          })
        });
        if (response.ok && (await response.json()).id) status = 'enviada';
      }
    } catch { /* no sensitive logs */ }
    try {
      await pool.query('UPDATE solicitacoes_especialistas SET notificacao_status=$2 WHERE id=$1 AND notificacao_status=\'pendente\'', [id,status]);
    } catch { console.warn('[SOLICITACOES] Falha ao registrar estado da notificação.'); }
  }
  const invalid = res => res.status(400).json({ok:false,error:'Confira os dados informados e o consentimento.'});
  const unavailable = res => res.status(503).json({ok:false,error:'Serviço temporariamente indisponível. Tente novamente.'});
  app.get('/api/especialistas/solicitacoes', noStore, (_req,res) => res.sendStatus(404));
  app.post('/api/especialistas/solicitacoes', noStore, limit, async (req,res) => {
    const data = validateRequest(req.body,{dynamic:typeof validarEspecialidade==='function'});
    if (!data) return invalid(res);
    try {
      await ensureSchema();
      if(!SPECIALTIES.has(data.especialidade)&&!await validarEspecialidade(data.especialidade,data.modalidade))return invalid(res);
      const vals = [data.id,data.especialidade,data.modalidade,data.nome,data.contato,data.preferencia,data.especialista_id];
      const campaigns=String(env.ESPECIALISTAS_ATTRIBUTION_CAMPAIGN_IDS||'').split(',').map(x=>x.trim());
      const attribution=env.ESPECIALISTAS_ATTRIBUTION_ENABLED==='true'&&data.attribution&&campaigns.includes(data.attribution.campaign_id)?JSON.stringify(data.attribution):null;
      if(data.especialista_id!==null&&!await validarDestino(data))return res.status(409).json({ok:false,code:'ESPECIALISTA_INDISPONIVEL',error:'Este especialista não está disponível para novas solicitações.'});
      const result = await pool.query(`INSERT INTO solicitacoes_especialistas
        (id,especialidade,modalidade,nome,contato,preferencia,consentimento,especialista_id,ads_attribution)
        VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8::jsonb) ON CONFLICT(id) DO NOTHING RETURNING id`, [...vals,attribution]);
      if (!result.rows.length) {
        const existing = await pool.query(`SELECT id FROM solicitacoes_especialistas
          WHERE id=$1 AND especialidade=$2 AND modalidade=$3 AND nome=$4 AND contato=$5 AND preferencia=$6 AND especialista_id IS NOT DISTINCT FROM $7::integer`, vals);
        if (!existing.rows.length) return res.status(409).json({ok:false,error:'Protocolo já utilizado.'});
      } else {
        await notify(data.id);
        // Optional V4 clinician notification, never include patient identity or symptoms.
        if(onNew)Promise.resolve().then(()=>onNew({id:data.id,especialidade:data.especialidade,modalidade:data.modalidade,especialista_id:data.especialista_id})).catch(()=>{});
      }
      return res.json({ok:true,id:data.id,status:'pendente'});
    } catch { console.warn('[SOLICITACOES] Falha ao registrar solicitação.'); return unavailable(res); }
  });
  // Existing admin gate; disallow query-string passwords on this sensitive route.
  const headerOnlyAdmin = (req,res,next) => {
    if (req.query.senha !== undefined) return res.status(403).json({ok:false,error:'Acesso negado'});
    checkAdmin(req,res,next);
  };
  registerAttributionReport(app,{pool,headerOnlyAdmin,noStore,ensureSchema,unavailable});
  // Privacy withdrawal: remove only optional marketing linkage; never modify the
  // medical request, its payment, the assigned doctor or the clinical record.
  app.delete('/api/admin/especialistas/solicitacoes/:id/atribuicao',noStore,headerOnlyAdmin,async(req,res)=>{
    if(!UUID.test(req.params.id))return invalid(res);
    try {
      await ensureSchema();
      const r=await pool.query('UPDATE solicitacoes_especialistas SET ads_attribution=NULL WHERE id=$1 RETURNING id',[req.params.id]);
      if(!r.rows.length)return res.status(404).json({ok:false,error:'Solicitação não encontrada.'});
      return res.json({ok:true});
    } catch {return unavailable(res);}
  });
  app.get('/api/admin/especialistas/solicitacoes', noStore, headerOnlyAdmin, async (req,res) => {
    try {
      await ensureSchema();
      const {rows} = await pool.query(`SELECT ${COLUMNS} FROM solicitacoes_especialistas
        WHERE status <> 'encerrada' ORDER BY created_at DESC LIMIT 500`);
      return res.json({ok:true,solicitacoes:rows});
    } catch { return unavailable(res); }
  });
  app.patch('/api/admin/especialistas/solicitacoes/:id', noStore, headerOnlyAdmin, async (req,res) => {
    const {id} = req.params;
    if (!UUID.test(id) || !req.body || Object.keys(req.body).length !== 1 || !STATUSES.has(req.body.status)) return invalid(res);
    try {
      await ensureSchema();
      const {rows} = await pool.query(`UPDATE solicitacoes_especialistas SET status=$2,updated_at=NOW()
        WHERE id=$1 RETURNING ${COLUMNS}`, [id,req.body.status]);
      if (!rows.length) return res.status(404).json({ok:false,error:'Solicitação não encontrada.'});
      return res.json({ok:true,id:rows[0].id,status:rows[0].status,solicitacao:rows[0]});
    } catch { return unavailable(res); }
  });
  return {ensureSchema};
}
