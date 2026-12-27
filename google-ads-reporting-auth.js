// A identidade de relatórios é independente da autenticação para mutações/uploads.
import { JWT } from "google-auth-library";

export const REPORTING_CREDENTIAL = "GOOGLE_ADS_REPORTING_SERVICE_ACCOUNT_JSON";
const ADS_SCOPE = "https://www.googleapis.com/auth/adwords";

export function googleAdsReportingMissing(env = process.env) {
  // Developer tokens foram desativados em 09/09/2026; o projeto GCP determina acesso.
  const missing = ["GOOGLE_ADS_CUSTOMER_ID"].filter(k => !env[k]);
  if (!String(env[REPORTING_CREDENTIAL] || "").trim() && !env.GOOGLE_ADS_REFRESH_TOKEN) {
    missing.push(REPORTING_CREDENTIAL);
  }
  return missing;
}

// O endpoint legado v22 retornou UNSUPPORTED_VERSION; v26 foi homologado
// com leitura real. Não altere versão/configuração de uploads ou mutações.
export function googleAdsReportingConfig(env = process.env) {
  const digits = value => String(value || "").replace(/\D/g, "");
  const serviceAccount = !!String(env[REPORTING_CREDENTIAL] || "").trim();
  const requestedVersion = String(env.GOOGLE_ADS_REPORTING_API_VERSION || "v26").trim();
  if (!/^v[0-9]{2,3}$/.test(requestedVersion)) throw new Error("google_ads_reporting_api_version_invalid");
  return {
    customerId: digits(env.GOOGLE_ADS_CUSTOMER_ID),
    loginCustomerId: digits(env.GOOGLE_ADS_REPORTING_LOGIN_CUSTOMER_ID || (!serviceAccount ? env.GOOGLE_ADS_LOGIN_CUSTOMER_ID : "")),
    apiVersion: requestedVersion
  };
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
