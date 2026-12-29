// Secure renewal document outbox. No historical backfill and no automatic retry after a send attempt.
import { normalizeJuliePhone } from './julie-postcare.js';

export function validMemedDocumentUrl(url, atendimentoId) {
  try {
    const parsed = new URL(url);
    const base = new URL(process.env.R2_PUBLIC_URL || 'https://arquivos.consultaja24h.com.br');
    return parsed.protocol === 'https:' && parsed.origin === base.origin && !parsed.username && !parsed.password &&
      !parsed.search && !parsed.hash && new RegExp(`^/chat/memed/${Number(atendimentoId)}/[A-Za-z0-9_-]+-[0-9a-f-]{36}\\.pdf$`, 'i').test(parsed.pathname);
  } catch { return false; }
}
export function eligibleRecipient(row) {
  if (!row || row.status !== 'encerrado' || row.pagamento_status !== 'confirmado' ||
    !String(row.tipo || '').startsWith('renovacao_') || row.reembolso_status) return null;
  const recipient = normalizeJuliePhone(row.tel);
  const documentsPhone = row.tel_documentos ? normalizeJuliePhone(row.tel_documentos) : recipient;
  if (!recipient || documentsPhone !== recipient) return null;
  if (!validMemedDocumentUrl(row.arquivo_url, row.id)) return null;
  return recipient;
}
export function makeJulieRenewalDelivery(pool, { enabled=false, token, phoneId, accountId, fetchFn=fetch, scanMs=60000 }={}) {
  let busy=false, schema=null;
  const configured=Boolean(enabled && token && phoneId && accountId);
  const ensure=()=> {
    if(!schema) schema=pool.query(`CREATE TABLE IF NOT EXISTS julie_renewal_delivery (
      atendimento_id integer PRIMARY KEY, mensagem_id integer NOT NULL,
      recipient text NOT NULL, document_url text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','sent','ambiguous','suppressed')),
      provider_id text, reason text, created_at timestamptz NOT NULL DEFAULT now(), attempted_at timestamptz,
      finished_at timestamptz
    )`).catch(e=>{schema=null;throw e});
    return schema;
  };
  async function register(atendimentoId,mensagemId) {
    if(!configured) return {queued:false,reason:'disabled'};
    await ensure();
    const {rows}=await pool.query(`SELECT f.id,f.status,f.pagamento_status,f.tipo,f.reembolso_status,
      f.tel,f.tel_documentos,m.id AS mensagem_id,m.arquivo_url
      FROM fila_atendimentos f JOIN mensagens m ON m.atendimento_id=f.id
      WHERE f.id=$1 AND m.id=$2 AND m.autor='medico' AND lower(m.arquivo_tipo)='pdf'
        AND m.arquivo_url LIKE '%/chat/memed/%'`,[atendimentoId,mensagemId]);
    const row=rows[0];
    const recipient=eligibleRecipient(row);
    if(!recipient)return {queued:false,reason:'ineligible'};
    // The origin link was created after the authenticated Memed prescription identity check.
    const result=await pool.query(`INSERT INTO julie_renewal_delivery(atendimento_id,mensagem_id,recipient,document_url)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING atendimento_id`,
      [row.id,row.mensagem_id,recipient,row.arquivo_url]);
    return {queued:result.rowCount===1,reason:result.rowCount?'queued':'already_registered'};
  }
  async function dispatch() {
    if(!configured||busy)return {disabled:!configured,processed:0};
    busy=true;let processed=0;
    try {
      await ensure();
      const {rows}=await pool.query(`SELECT d.atendimento_id,d.mensagem_id,d.recipient,d.document_url,
          f.status,f.pagamento_status,f.tipo,f.reembolso_status,f.tel,f.tel_documentos,
          m.arquivo_url,m.id AS document_message_id,
          c.allowed AS marketing_allowed,c.evidence_ref
        FROM julie_renewal_delivery d
        JOIN fila_atendimentos f ON f.id=d.atendimento_id
        JOIN mensagens m ON m.id=d.mensagem_id AND m.atendimento_id=d.atendimento_id
        LEFT JOIN julie_marketing_consent c ON c.phone_key=d.recipient
        WHERE d.status='pending' ORDER BY d.created_at LIMIT 10`);
      for(const row of rows) {
        const recipient=eligibleRecipient({...row,id:row.atendimento_id,arquivo_url:row.arquivo_url});
        if(recipient!==row.recipient || row.arquivo_url!==row.document_url) {
          await pool.query(`UPDATE julie_renewal_delivery SET status='suppressed',reason='identity_or_document_changed',finished_at=now() WHERE atendimento_id=$1 AND status='pending'`,[row.atendimento_id]);
          continue;
        }
        const meta=await fetchFn(`https://graph.facebook.com/v25.0/${encodeURIComponent(accountId)}/message_templates?fields=name,status,language,components&name=cj24_receita_avaliacao_v1&limit=20`, {headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(8000)}).catch(()=>null);
        const templates=meta?.ok?await meta.json().catch(()=>({})):{};
        const approved=templates.data?.some(t=>t.name==='cj24_receita_avaliacao_v1'&&t.status==='APPROVED'&&t.language==='pt_BR'&&t.components?.some(c=>c.type==='HEADER'&&c.format==='DOCUMENT')&&t.components?.some(c=>c.type==='BUTTONS'&&c.buttons?.some(b=>b.type==='URL'&&b.url==='https://consultaja24h.com.br/avaliar/')));
        if(!approved) continue; // Leave pending until an approved template exists; do not claim.
        const claim=await pool.query(`UPDATE julie_renewal_delivery SET status='claimed',attempted_at=now()
          WHERE atendimento_id=$1 AND status='pending' RETURNING atendimento_id`,[row.atendimento_id]);
        if(!claim.rowCount)continue;
        let status='ambiguous',providerId=null,reason=null;
        try {
          // Outbound business-initiated messages must use an approved template.
          {
            const response=await fetchFn(`https://graph.facebook.com/v25.0/${encodeURIComponent(phoneId)}/messages`,{
              method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
              body:JSON.stringify({messaging_product:'whatsapp',to:recipient,type:'template',
                template:{name:'cj24_receita_avaliacao_v1',language:{code:'pt_BR'},components:[
                  {type:'header',parameters:[{type:'document',document:{link:row.document_url,filename:'Receita_medica.pdf'}}]}
                ]}}),signal:AbortSignal.timeout(12000)
            });
            const body=await response.json().catch(()=>({}));
            if(response.ok&&body.messages?.[0]?.id){status='sent';providerId=body.messages[0].id}
            else reason='meta_'+String(body.error?.code||response.status);
          }
        }catch(e){reason=e?.name||'network_ambiguous'}
        await pool.query(`UPDATE julie_renewal_delivery SET status=$2,provider_id=$3,reason=$4,finished_at=now()
          WHERE atendimento_id=$1`,[row.atendimento_id,status,providerId,reason]);
        processed++;
        // No marketing invitation in this worker: existing post-care remains authoritative.
        // A dedicated PDF-header template is required for out-of-session proactive delivery.

      }
      return {disabled:false,processed};
    }finally{busy=false}
  }
  function start(){if(!configured)return; const timer=setInterval(()=>dispatch().catch(e=>console.warn('[JULIE_RENEWAL] Dispatch failed',e?.name)),scanMs);timer.unref?.()}
  return {configured,register,dispatch,start};
}
