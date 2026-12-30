// Julie post-care automation: DB-only outbox; deliberately NO outbound sender.
// All SQL is parameterized and only touches Julie-owned tables plus read-only fila_atendimentos.
const BLOCKED_REFUNDS = new Set(["processando", "concluido", "parcial_concluido", "manual_pendente", "erro"]);

export function normalizeJuliePhone(value) {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (!digits.startsWith("55") && /^\d{2}(?:9\d{8}|[2-9]\d{7})$/.test(digits)) digits = "55" + digits;
  if (/^55\d{2}9\d{8}$/.test(digits)) return digits.slice(0,4) + digits.slice(5);
  return /^55\d{2}[2-9]\d{7}$/.test(digits) ? digits : null;
}
export function isJulieOptOut(value) {
  const clean = String(value ?? "").trim().toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[!?.]+$/g, "").trim();
  return ["sair", "parar", "stop", "cancelar mensagens", "nao receber mensagens", "parar mensagens", "julie_optout"].includes(clean);
}
export function isJulieOptIn(value) {
  const clean = String(value ?? "").trim().toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[!?.]+$/g, "").trim();
  return clean === "julie_optin" || clean === "autorizo mensagens da consultaja24h sobre aplicativo e servicos";
}
export function julieMessageText(message) {
  if (message?.type === "text") return message.text?.body;
  if (message?.type === "button") return message.button?.payload || message.button?.text;
  if (message?.type === "interactive" && message.interactive?.type === "button_reply")
    return message.interactive.button_reply?.id || message.interactive.button_reply?.title;
  if (message?.type === "interactive" && message.interactive?.type === "list_reply")
    return message.interactive.list_reply?.id || message.interactive.list_reply?.title;
  return null;
}
function eligibleClosure(at) {
  if (!at || at.status !== "encerrado" || at.pagamento_status !== "confirmado") return null;
  if (BLOCKED_REFUNDS.has(String(at.reembolso_status ?? "").toLowerCase())) return null;
  // Renewal requires document-delivery confirmation, not merely an "encerrado" flag.
  if (String(at.tipo ?? "").toLowerCase().startsWith("renovacao_")) return null;
  const origin = String(at.origem_plataforma ?? "").trim().toLowerCase();
  if (["ios", "android"].includes(origin)) return "review_app";
  if (["web", "site", "website", "whatsapp"].includes(origin)) return "install_app";
  return null; // Do not guess the patient's platform.
}
export function createJuliePostcare(pool, { queueEnabled = true, scanMs = 60000 } = {}) {
  let schemaPromise, scanning = false;
  const ensureSchema = () => {
    if (!schemaPromise) schemaPromise = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_marketing_consent (
        phone_key text PRIMARY KEY, allowed boolean NOT NULL DEFAULT false,
        source text NOT NULL, evidence_ref text, event_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await pool.query(`ALTER TABLE julie_marketing_consent ADD COLUMN IF NOT EXISTS evidence_ref text`);
      await pool.query(`ALTER TABLE julie_marketing_consent ADD COLUMN IF NOT EXISTS event_at timestamptz`);
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_followup_queue (
        id bigserial PRIMARY KEY,
        atendimento_id text NOT NULL,
        phone_key text NOT NULL,
        event_kind text NOT NULL CHECK (event_kind IN ('review_app','install_app','services')),
        due_at timestamptz NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','suppressed')),
        reason text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(atendimento_id, event_kind)
      )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_julie_followup_due ON julie_followup_queue(status,due_at)`);
    })().catch(error => { schemaPromise = undefined; throw error; });
    return schemaPromise;
  };
  // Meta-signed event time, not delivery time: an old replay cannot reverse a later opt-out.
  const eventTime = timestamp => {
    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds) || seconds < 1577836800 || seconds > Date.now() / 1000 + 300) return null;
    return new Date(seconds * 1000).toISOString();
  };
  async function optIn(phone, messageId, timestamp) {
    const phoneKey = normalizeJuliePhone(phone);
    const when = eventTime(timestamp);
    if (!phoneKey || !messageId || !when) return false;
    await ensureSchema();
    await pool.query(`INSERT INTO julie_marketing_consent(phone_key,allowed,source,evidence_ref,event_at)
      VALUES ($1,true,'whatsapp_explicit_optin',$2,$3) ON CONFLICT(phone_key) DO UPDATE
      SET allowed=true,source='whatsapp_explicit_optin',evidence_ref=EXCLUDED.evidence_ref,
          event_at=EXCLUDED.event_at,updated_at=now()
      WHERE julie_marketing_consent.event_at IS NULL
        OR julie_marketing_consent.event_at < EXCLUDED.event_at`,
      [phoneKey,messageId,when]);
    return true;
  }
  async function optOut(phone, messageId, timestamp) {
    const phoneKey = normalizeJuliePhone(phone);
    const when = eventTime(timestamp);
    if (!phoneKey || !when) return false;
    await ensureSchema();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const changed = await client.query(`INSERT INTO julie_marketing_consent(phone_key,allowed,source,evidence_ref,event_at)
        VALUES ($1,false,'whatsapp_optout',$2,$3) ON CONFLICT (phone_key) DO UPDATE
        SET allowed=false, source='whatsapp_optout', evidence_ref=EXCLUDED.evidence_ref,
            event_at=EXCLUDED.event_at,updated_at=now()
        WHERE julie_marketing_consent.event_at IS NULL
          OR julie_marketing_consent.event_at <= EXCLUDED.event_at`, [phoneKey, messageId || null, when]);
      if (changed.rowCount) await client.query(`UPDATE julie_followup_queue SET status='suppressed',reason='optout',updated_at=now()
        WHERE phone_key=$1 AND status IN ('pending','ready')`, [phoneKey]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }
  async function schedule(at) {
    if (!queueEnabled) return { queued: false, reason: "disabled" };
    let primary = eligibleClosure(at);
    const phoneKey = normalizeJuliePhone(at?.tel);
    if (!primary || !phoneKey || !at?.id) return { queued: false, reason: "ineligible" };
    await ensureSchema();
    // Explicit documented marketing opt-in only; existing consultation/phone number is insufficient.
    const consent = await pool.query(`SELECT 1 FROM julie_marketing_consent
      WHERE phone_key=$1 AND allowed=true AND evidence_ref IS NOT NULL AND length(trim(evidence_ref))>0`, [phoneKey]);
    if (!consent.rowCount) return { queued: false, reason: "no_verified_optin" };
    if (primary === "install_app") {
      const history = await pool.query(`SELECT 1 FROM fila_atendimentos
        WHERE cpf=$1 AND lower(origem_plataforma) IN ('ios','android')
          AND pagamento_status='confirmado' AND status='encerrado' LIMIT 1`, [at.cpf]);
      if (history.rowCount && String(at.cpf ?? '').replace(/[^0-9]/g,'').length === 11) primary = "review_app";
    }
    await pool.query(`INSERT INTO julie_followup_queue(atendimento_id,phone_key,event_kind,due_at)
      VALUES ($1,$2,$3,now()+interval '10 minutes'), ($1,$2,'services',now()+interval '3 days')
      ON CONFLICT(atendimento_id,event_kind) DO NOTHING`, [String(at.id), phoneKey, primary]);
    return { queued: true };
  }
  async function scan() {
    if (!queueEnabled || scanning) return { processed: 0, disabled: !queueEnabled };
    scanning = true;
    try {
      await ensureSchema();
      // Re-evaluate status and consent at due time. No messages are dispatched here.
      const result = await pool.query(`WITH due AS (
        SELECT q.id,
          CASE WHEN c.allowed IS DISTINCT FROM true OR c.evidence_ref IS NULL THEN 'no_verified_optin'
               WHEN f.id IS NULL OR f.status IS DISTINCT FROM 'encerrado' OR
                    f.pagamento_status IS DISTINCT FROM 'confirmado' THEN 'consultation_not_completed'
               WHEN COALESCE(f.reembolso_status,'') <> '' THEN 'refund_or_dispute'
               WHEN COALESCE(f.tipo,'') LIKE 'renovacao_%' THEN 'document_delivery_unverified'
               WHEN EXISTS (SELECT 1 FROM julie_followup_queue older
                  WHERE older.phone_key=q.phone_key AND older.event_kind=q.event_kind
                    AND older.id<>q.id AND older.status IN ('pending','ready')
                    AND older.due_at > q.due_at - interval '90 days'
                    AND (older.due_at < q.due_at OR (older.due_at=q.due_at AND older.id<q.id))) THEN 'frequency_cap'
               ELSE NULL END AS block_reason
        FROM julie_followup_queue q
        LEFT JOIN fila_atendimentos f ON f.id::text=q.atendimento_id
        LEFT JOIN julie_marketing_consent c ON c.phone_key=q.phone_key
        WHERE q.status='pending' AND q.due_at<=now()
        ORDER BY q.due_at,q.id LIMIT 100
      )
      UPDATE julie_followup_queue q SET
        status=CASE WHEN due.block_reason IS NULL THEN 'ready' ELSE 'suppressed' END,
        reason=due.block_reason, updated_at=now()
      FROM due WHERE q.id=due.id RETURNING q.id`);
      return { processed: result.rowCount };
    } finally { scanning = false; }
  }
  async function stats() {
    await ensureSchema();
    const result = await pool.query(`SELECT event_kind,status,COUNT(*)::int AS quantidade,
      MIN(due_at) AS proximo_vencimento FROM julie_followup_queue
      GROUP BY event_kind,status ORDER BY event_kind,status`);
    return result.rows;
  }
  function start() {
    if (!queueEnabled) return;
    const interval = setInterval(() => scan().catch(e => console.warn("[JULIE_POSTCARE] Scan failed", e?.code || e?.name)), scanMs);
    interval.unref?.();
    // First scan can recover due jobs after a restart; Render Free may sleep between scans.
    scan().catch(e => console.warn("[JULIE_POSTCARE] Initial scan failed", e?.code || e?.name));
  }
  return { ensureSchema, optIn, optOut, schedule, scan, stats, start };
}
