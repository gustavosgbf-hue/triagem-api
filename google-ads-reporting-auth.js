// A identidade de relatórios é independente da autenticação para mutações/uploads.
import { JWT } from "google-auth-library";

export const REPORTING_CREDENTIAL = "GOOGLE_ADS_REPORTING_SERVICE_ACCOUNT_JSON";
const ADS_SCOPE = "https://www.googleapis.com/auth/adwords";

export function googleAdsReportingMissing(env = process.env) {
  const missing = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"].filter(k => !env[k]);
  if (!String(env[REPORTING_CREDENTIAL] || "").trim() && !env.GOOGLE_ADS_REFRESH_TOKEN) {
    missing.push(REPORTING_CREDENTIAL);
  }
  return missing;
}

export function createGoogleAdsReportingTokenProvider({
  env = process.env,
  fallback,
  createClient = opts => new JWT(opts)
} = {}) {
  let lastCredential, client;
  return async function getReportingAccessToken() {
    const raw = String(env[REPORTING_CREDENTIAL] || "").trim();
    // Não muda o comportamento de instalações ainda não migradas.
    if (!raw) {
      lastCredential = undefined;
      client = undefined;
      return fallback();
    }
    if (raw !== lastCredential || !client) {
      let credential;
      try { credential = JSON.parse(raw); }
      catch { throw new Error("google_ads_reporting_service_account_invalid"); }
      if (credential?.type !== "service_account" ||
          typeof credential.client_email !== "string" ||
          !credential.client_email.endsWith(".iam.gserviceaccount.com") ||
          typeof credential.private_key !== "string" ||
          !credential.private_key.includes("BEGIN PRIVATE KEY")) {
        throw new Error("google_ads_reporting_service_account_invalid");
      }
      try {
        // Nenhuma URL arbitrária, refresh token de usuário ou chave de outra integração.
        client = createClient({ email: credential.client_email, key: credential.private_key, scopes: [ADS_SCOPE] });
        lastCredential = raw;
      } catch {
        throw new Error("google_ads_reporting_service_account_invalid");
      }
    }
    try {
      const { token } = await client.getAccessToken();
      if (!token) throw new Error("missing_access_token");
      return token;
    } catch {
      // Não expor payload, chave, JWT ou corpo de erro ao painel/registro.
      // Credencial dedicada inválida nunca cai silenciosamente no OAuth legado.
      throw new Error("google_ads_reporting_service_account_auth_failed");
    }
  };
}
