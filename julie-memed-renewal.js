// Pilot-only renewal delivery. This module never sends unless explicitly enabled.
// Memed's patient-sharing URL is distinct from the internal PDF URL.
export const JULIE_RENEWAL_REVIEW_URL = "https://consultaja24h.com.br/avaliar/";
export function validMemedShareUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && !url.username && !url.password &&
      url.hostname === "assistant.memed.com.br" && /^\/p\/[a-zA-Z0-9_-]{5,128}\/?$/.test(url.pathname) &&
      !url.search && !url.hash;
  } catch { return false; }
}
export function renewalEligible(row) {
  return !!row && /^renovacao_(digital|fisica)$/.test(String(row.tipo || "")) &&
    row.pagamento_status === "confirmado" && row.status !== "cancelado" &&
    row.status !== "expirado" && !row.reembolso_status && !!row.tel &&
    validMemedShareUrl(row.memed_share_url);
}
export function renewalDeliveryText(url) {
  if (!validMemedShareUrl(url)) throw Error("invalid_memed_share_url");
  return "Aqui está sua receita! Insira os últimos 4 dígitos do celular para baixar o arquivo 💚\n\n" + url;
}
export const renewalReviewText = "Como foi sua experiência com a ConsultaJá24h? Sua opinião é muito importante para nós! 💚\n\nAvalie aqui: " + JULIE_RENEWAL_REVIEW_URL;
export function createJulieMemedRenewal(pool, { enabled = false, send, scanMs = 60000 } = {}) {
  let schema, busy = false;
  async function ensureSchema() {
    if (!schema) schema = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_memed_renewal_delivery (
        atendimento_id bigint PRIMARY KEY REFERENCES fila_atendimentos(id),
        memed_share_url text NOT NULL,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','sent','ambiguous','suppressed')),
        delivery_provider_id text, review_provider_id text,
        claimed_at timestamptz, sent_at timestamptz, review_attempted_at timestamptz,
        reason text, created_at timestamptz NOT NULL DEFAULT now()
      )`);
    })().catch(e => { schema = null; throw e; });
    return schema;
  }
  async function register({ atendimentoId, shareUrl }) {
    if (!Number.isSafeInteger(Number(atendimentoId)) || Number(atendimentoId) <= 0 || !validMemedShareUrl(shareUrl)) {
      return { registered: false, reason: "invalid_data" };
    }
    await ensureSchema();
    const at = await pool.query(`SELECT id,tipo,pagamento_status,status,reembolso_status,tel
      FROM fila_atendimentos WHERE id=$1 LIMIT 1`, [Number(atendimentoId)]);
    if (!renewalEligible({ ...at.rows[0], memed_share_url: shareUrl })) return { registered: false, reason: "ineligible" };
    const result = await pool.query(`INSERT INTO julie_memed_renewal_delivery (atendimento_id,memed_share_url)
      VALUES ($1,$2) ON CONFLICT (atendimento_id) DO NOTHING RETURNING atendimento_id`, [Number(atendimentoId), shareUrl]);
    return { registered: !!result.rowCount };
  }
  async function dispatch() {
    if (!enabled) return { disabled: true, processed: 0 };
    if (busy) return { disabled: false, processed: 0 };
    busy = true;
    let processed = 0;
    try {
      await ensureSchema();
      const rows = await pool.query(`SELECT d.atendimento_id,d.memed_share_url,f.tipo,f.pagamento_status,
        f.status,f.reembolso_status,f.tel
        FROM julie_memed_renewal_delivery d
        JOIN fila_atendimentos f ON f.id=d.atendimento_id
        WHERE d.status='pending' AND d.created_at>now()-interval '48 hours'
        ORDER BY d.created_at LIMIT 20`);
      for (const row of rows.rows) {
        const eligible = renewalEligible(row);
        const claimed = await pool.query(`UPDATE julie_memed_renewal_delivery
          SET status=$2,claimed_at=now(),reason=$3
          WHERE atendimento_id=$1 AND status='pending' RETURNING atendimento_id`,
          [row.atendimento_id, eligible ? "claimed" : "suppressed", eligible ? null : "ineligible"]);
        if (!claimed.rowCount || !eligible) continue;
        // A provider timeout has an ambiguous outcome. Never automatically retry it.
        let providerId;
        try {
          providerId = await send(row.tel, renewalDeliveryText(row.memed_share_url));
          if (!providerId) throw Error("provider_unconfirmed");
          await pool.query(`UPDATE julie_memed_renewal_delivery
            SET status='sent',delivery_provider_id=$2,sent_at=now() WHERE atendimento_id=$1`,
            [row.atendimento_id, String(providerId)]);
        } catch (error) {
          await pool.query(`UPDATE julie_memed_renewal_delivery
            SET status='ambiguous',reason=$2 WHERE atendimento_id=$1`,
            [row.atendimento_id, error?.name || "delivery_unconfirmed"]);
          continue;
        }
        // Immediately after confirmed acceptance of the prescription message.
        // Never re-attempt a review whose provider outcome is uncertain.
        const reviewClaim = await pool.query(`UPDATE julie_memed_renewal_delivery
          SET review_attempted_at=now() WHERE atendimento_id=$1 AND review_attempted_at IS NULL
          RETURNING atendimento_id`, [row.atendimento_id]);
        if (!reviewClaim.rowCount) continue;
        try {
          const reviewId = await send(row.tel, renewalReviewText);
          if (reviewId) await pool.query(`UPDATE julie_memed_renewal_delivery
            SET review_provider_id=$2 WHERE atendimento_id=$1`, [row.atendimento_id, String(reviewId)]);
        } catch (error) {
          console.warn("[JULIE_MEMED] Review not confirmed", error?.name || "unknown");
        }
        processed++;
      }
      return { disabled: false, processed };
    } finally { busy = false; }
  }
  function start() {
    if (!enabled) return;
    const timer = setInterval(() => dispatch().catch(e => console.warn("[JULIE_MEMED] Worker error", e?.name)), scanMs);
    timer.unref?.();
    dispatch().catch(e => console.warn("[JULIE_MEMED] Initial error", e?.name));
  }
  return { ensureSchema, register, dispatch, start };
}
