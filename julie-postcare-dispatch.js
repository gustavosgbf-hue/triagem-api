// Consent-gated Meta template sender. Disabled by default.
// No clinical documents or account data are included in these messages.
const TEMPLATES = Object.freeze({
  review_app:"julie_avaliacao_app",
  install_app:"julie_baixar_app",
  services:"julie_renovacao_especialistas"
});
export function isJulieDispatchEligible(row) {
  if (!row || row.status!=="ready" || row.allowed!==true || !row.evidence_ref) return false;
  if (row.consult_status!=="encerrado" || row.payment_status!=="confirmado") return false;
  if (row.refund_status || String(row.consult_type || "").startsWith("renovacao_")) return false;
  return Boolean(TEMPLATES[row.event_kind]);
}
// Only pre-approved branded URLs may appear in automated outbound invitations.
// The older Meta marketing templates still contain hosting-provider URLs.
export function hasJulieBrandedTemplateLinks(components) {
  if (!Array.isArray(components)) return false;
  const buttons = components.filter(c => c?.type === "BUTTONS").flatMap(c => Array.isArray(c.buttons) ? c.buttons : []);
  const urlButtons = buttons.filter(b => b?.type === "URL");
  if (!urlButtons.length) return false;
  return urlButtons.every(button => {
    try {
      const u = new URL(button.url);
      return u.protocol === "https:" && !u.username && !u.password &&
        ["consultaja24h.com.br", "www.consultaja24h.com.br"].includes(u.hostname) &&
        !/^\/especialistas(?:\/|$)/i.test(u.pathname);
    } catch { return false; }
  });
}
export function createJulieTemplateDispatcher(pool,{token,phoneId,accountId,enabled=false,fetchFn=fetch,scanMs=60000}={}) {
  let schema, busy=false;
  const configured = enabled && !!token && !!phoneId && !!accountId;
  const ensure = () => {
    if(!schema) schema=pool.query(`CREATE TABLE IF NOT EXISTS julie_outbound_log(
      queue_id bigint PRIMARY KEY REFERENCES julie_followup_queue(id),
      phone_key text NOT NULL, event_kind text NOT NULL,
      status text NOT NULL CHECK(status IN ('claimed','sent','ambiguous','suppressed')),
      provider_id text, reason text,
      attempted_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz
    )`).catch(e=>{schema=null;throw e});
    return schema;
  };
  async function approved(name) {
    const uri="https://graph.facebook.com/v25.0/"+encodeURIComponent(accountId)+
      "/message_templates?fields=name,status,language,components&name="+encodeURIComponent(name)+"&limit=20";
    const response=await fetchFn(uri,{headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(8000)});
    if(!response.ok)return false;
    const data=await response.json().catch(()=>({}));
    return Array.isArray(data.data) && data.data.some(x=>x.name===name&&x.language==="pt_BR"&&x.status==="APPROVED"&&hasJulieBrandedTemplateLinks(x.components));
  }
  async function dispatch() {
    if(!configured||busy)return {disabled:!configured,processed:0};
    busy=true;
    let processed=0;
    try {
      await ensure();
      // Never send without a current verified opt-in and a completed, paid, non-disputed consultation.
      const result=await pool.query(`SELECT q.id,q.phone_key,q.event_kind,q.status,
        c.allowed,c.evidence_ref,
        f.status AS consult_status,f.pagamento_status AS payment_status,
        f.reembolso_status AS refund_status,f.tipo AS consult_type
        FROM julie_followup_queue q
        JOIN julie_marketing_consent c ON c.phone_key=q.phone_key
        JOIN fila_atendimentos f ON f.id::text=q.atendimento_id
        WHERE q.status='ready' AND q.due_at<=now()
        AND NOT EXISTS(SELECT 1 FROM julie_outbound_log d WHERE d.queue_id=q.id)
        ORDER BY q.due_at,q.id LIMIT 15`);
      for(const row of result.rows) {
        if(!isJulieDispatchEligible(row)) continue;
        const name=TEMPLATES[row.event_kind];
        // Recheck current template approval before every transmission.
        let ok=false;
        try{ok=await approved(name)}catch(e){console.warn("[JULIE_DISPATCH] Template check unavailable",e?.name)}
        if(!ok)continue;
        // Prevent retries on ambiguous errors, so no duplicated marketing messages on restarts.
        const claimed=await pool.query(`INSERT INTO julie_outbound_log(queue_id,phone_key,event_kind,status)
          SELECT $1,$2,$3,'claimed'
          WHERE EXISTS(SELECT 1 FROM julie_marketing_consent
            WHERE phone_key=$2 AND allowed=true AND evidence_ref IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM julie_outbound_log prior
            WHERE prior.phone_key=$2 AND prior.event_kind=$3 AND prior.status='sent'
              AND prior.attempted_at>=now()-interval '90 days')
          ON CONFLICT DO NOTHING RETURNING queue_id`,[row.id,row.phone_key,row.event_kind]);
        if(!claimed.rowCount)continue;
        let status="ambiguous",providerId=null,reason=null;
        try {
          const response=await fetchFn("https://graph.facebook.com/v25.0/"+encodeURIComponent(phoneId)+"/messages",{
            method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
            body:JSON.stringify({messaging_product:"whatsapp",to:row.phone_key,type:"template",
              template:{name,language:{code:"pt_BR"}}}),
            signal:AbortSignal.timeout(10000)
          });
          const body=await response.json().catch(()=>({}));
          if(response.ok && body.messages?.[0]?.id){status="sent";providerId=body.messages[0].id}
          else reason="meta_"+String(body.error?.code||response.status);
        }catch(e){reason=e?.name||"network_ambiguous"}
        await pool.query(`UPDATE julie_outbound_log
          SET status=$2,provider_id=$3,reason=$4,finished_at=now() WHERE queue_id=$1`,
          [row.id,status,providerId,reason]);
        console.info("[JULIE_DISPATCH] Template attempt",{event:row.event_kind,status});
        processed++;
      }
      return {disabled:false,processed};
    }finally{busy=false}
  }
  function start(){
    if(!configured)return;
    const timer=setInterval(()=>dispatch().catch(e=>console.warn("[JULIE_DISPATCH] Worker error",e?.name)),scanMs);
    timer.unref?.();
    dispatch().catch(e=>console.warn("[JULIE_DISPATCH] Initial error",e?.name));
  }
  return {configured,dispatch,start};
}
