// Atribuição do Apple Ads (AdServices) para o app iOS.
// O app envia o token uma vez por instalação; aqui trocamos o token pela
// campanha/grupo/palavra-chave na API da Apple e guardamos ligado ao install_id.
// O install_id já é ligado ao atendimento pelo evento ios_consulta_started,
// então dá para saber quantos pacientes pagantes vieram do Apple Ads.

const APPLE_ADSERVICES_URL = "https://api-adservices.apple.com/api/v1/";
const RETRY_DELAYS_MS = [5000, 10000, 20000];

export const ASA_SCHEMA_SQL = `
  ALTER TABLE app_attributions
    ADD COLUMN IF NOT EXISTS asa_token_recebido_em TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS asa_status TEXT,
    ADD COLUMN IF NOT EXISTS asa_attribution BOOLEAN,
    ADD COLUMN IF NOT EXISTS asa_org_id BIGINT,
    ADD COLUMN IF NOT EXISTS asa_campaign_id BIGINT,
    ADD COLUMN IF NOT EXISTS asa_adgroup_id BIGINT,
    ADD COLUMN IF NOT EXISTS asa_keyword_id BIGINT,
    ADD COLUMN IF NOT EXISTS asa_ad_id BIGINT,
    ADD COLUMN IF NOT EXISTS asa_conversion_type TEXT,
    ADD COLUMN IF NOT EXISTS asa_claim_type TEXT,
    ADD COLUMN IF NOT EXISTS asa_click_date TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS asa_country TEXT,
    ADD COLUMN IF NOT EXISTS asa_resolvido_em TIMESTAMPTZ;
  CREATE INDEX IF NOT EXISTS idx_app_attributions_asa_campaign
    ON app_attributions (asa_campaign_id) WHERE asa_attribution IS TRUE;
`;

function inteiro(valor) {
  const n = Number(valor);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function texto(valor, max = 40) {
  const s = String(valor ?? "").trim().slice(0, max);
  return s || null;
}

function data(valor) {
  if (!valor) return null;
  const d = new Date(String(valor));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Converte a resposta da Apple só nos campos que interessam. Nada pessoal.
export function parseAsaResponse(body) {
  const src = body && typeof body === "object" ? body : {};
  return {
    attribution: src.attribution === true,
    orgId: inteiro(src.orgId),
    campaignId: inteiro(src.campaignId),
    adGroupId: inteiro(src.adGroupId),
    keywordId: inteiro(src.keywordId),
    adId: inteiro(src.adId),
    conversionType: texto(src.conversionType),
    claimType: texto(src.claimType),
    clickDate: data(src.clickDate),
    country: texto(src.countryOrRegion, 8),
  };
}

export function tokenValido(token) {
  const t = String(token || "").trim();
  return t.length >= 20 && t.length <= 4096 && /^[A-Za-z0-9+/=_-]+$/.test(t) ? t : "";
}

const APPLE_TIMEOUT_MS = 5000;

async function consultarApple(token, fetchImpl, timeoutMs = APPLE_TIMEOUT_MS) {
  const resp = await fetchImpl(APPLE_ADSERVICES_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: token,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (resp.status === 200) return { status: "ok", body: await resp.json() };
  if (resp.status === 404) return { status: "pendente" };
  if (resp.status === 400) return { status: "token_invalido" };
  return { status: "erro_" + resp.status };
}

async function tentarUmaVez(token, fetchImpl) {
  try {
    return await consultarApple(token, fetchImpl);
  } catch (e) {
    return { status: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "erro_rede" };
  }
}

// Grava o resultado. Nunca rebaixa uma instalação já resolvida ("ok").
async function gravarResultado(pool, installId, resultado) {
  if (resultado.status !== "ok") {
    await pool.query(
      `UPDATE app_attributions SET asa_status=$2, updated_at=NOW()
       WHERE install_id=$1 AND COALESCE(asa_status,'') <> 'ok'`,
      [installId, resultado.status]
    );
    return resultado;
  }
  const a = parseAsaResponse(resultado.body);
  await pool.query(
    `UPDATE app_attributions SET
       asa_status='ok', asa_attribution=$2, asa_org_id=$3, asa_campaign_id=$4,
       asa_adgroup_id=$5, asa_keyword_id=$6, asa_ad_id=$7, asa_conversion_type=$8,
       asa_claim_type=$9, asa_click_date=$10::timestamptz, asa_country=$11,
       asa_resolvido_em=NOW(), updated_at=NOW()
     WHERE install_id=$1 AND COALESCE(asa_status,'') <> 'ok'`,
    [installId, a.attribution, a.orgId, a.campaignId, a.adGroupId, a.keywordId, a.adId,
      a.conversionType, a.claimType, a.clickDate, a.country]
  );
  return { status: "ok", attribution: a };
}

// Tenta resolver com novas tentativas (a Apple pode responder 404 nos primeiros segundos).
export async function resolverAsa({ pool, installId, token, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), delays = RETRY_DELAYS_MS }) {
  let resultado = { status: "pendente" };
  for (let i = 0; i <= delays.length; i++) {
    resultado = await tentarUmaVez(token, fetchImpl);
    if (resultado.status === "ok" || resultado.status === "token_invalido") break;
    if (i < delays.length) await sleep(delays[i]);
  }
  return gravarResultado(pool, installId, resultado);
}

const emAndamento = new Set();

// Rota: idempotente por install_id. Responde "resolved: true" só quando a Apple
// confirmou (com ou sem atribuição). Nos outros casos o app tenta de novo depois.
export async function processarEnvioAsa({ pool, installId, token, capturedAt, fetchImpl = fetch, sleep, delays }) {
  const atual = await pool.query(
    `SELECT asa_status FROM app_attributions WHERE install_id=$1`,
    [installId]
  );
  if (atual.rows?.[0]?.asa_status === "ok") return { resolved: true, status: "ok" };

  await pool.query(
    `INSERT INTO app_attributions (install_id, platform, package_name, captured_at, updated_at, asa_token_recebido_em, asa_status)
     VALUES ($1,'ios','com.consultaja24h.app',COALESCE($2::timestamptz,NOW()),NOW(),NOW(),$3)
     ON CONFLICT (install_id) DO UPDATE SET
       asa_token_recebido_em=COALESCE(app_attributions.asa_token_recebido_em, NOW()),
       updated_at=NOW()`,
    [installId, capturedAt, token ? "pendente" : "sem_token"]
  );
  if (!token) return { resolved: false, status: "sem_token" };

  const primeira = await gravarResultado(pool, installId, await tentarUmaVez(token, fetchImpl));
  if (primeira.status === "ok") return { resolved: true, status: "ok" };
  if (primeira.status === "token_invalido") return { resolved: false, status: "token_invalido" };

  // Pendente ou falha temporária: segue tentando em segundo plano, uma vez por instalação.
  if (!emAndamento.has(installId)) {
    emAndamento.add(installId);
    resolverAsa({ pool, installId, token, fetchImpl, sleep, delays })
      .catch((e) => console.warn("[ASA] Falha ao resolver token:", e.message))
      .finally(() => emAndamento.delete(installId));
  }
  return { resolved: false, status: primeira.status };
}

export function registrarAsaAttribution(app, { pool, rateLimiter, trackingBody, trackingId, trackingIsoDate, schemaReady }) {
  const asaSchemaReady = Promise.resolve(schemaReady)
    .then(() => pool.query(ASA_SCHEMA_SQL))
    .catch((e) => console.warn("[ASA] Falha ao preparar colunas:", e.message));

  app.post("/api/tracking/ios-attribution", rateLimiter, async (req, res) => {
    try {
      const body = trackingBody(req.body);
      const installId = trackingId(body.install_id);
      if (!installId || !installId.startsWith("ios_")) {
        return res.status(400).json({ ok: false, error: "install_id_invalido" });
      }
      await asaSchemaReady;
      const r = await processarEnvioAsa({
        pool,
        installId,
        token: tokenValido(body.token),
        capturedAt: trackingIsoDate(body.captured_at),
      });
      return res.json({ ok: true, resolved: r.resolved, status: r.status });
    } catch (e) {
      console.warn("[ASA] Falha ao registrar token:", e.message);
      if (!res.headersSent) res.status(400).json({ ok: false, error: "tracking_payload_invalido" });
    }
  });
}
