// Reconexão do Google Ads (conversões do servidor) sem copiar token à mão.
// O administrador abre o link, autoriza no Google e o refresh token fica guardado criptografado no banco.
// Ele passa a valer no lugar das variáveis de ambiente quando o client_id coincide.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

export const ESCOPOS_GOOGLE_ADS = [
  "https://www.googleapis.com/auth/datamanager",
  "https://www.googleapis.com/auth/adwords",
];

function chave(segredo) { return createHash("sha256").update(String(segredo || "") + "|google-oauth").digest(); }

export function cifrar(texto, segredo) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", chave(segredo), iv);
  const enc = Buffer.concat([c.update(String(texto), "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}

export function decifrar(pacote, segredo) {
  const [iv, tag, enc] = String(pacote || "").split(".");
  const d = createDecipheriv("aes-256-gcm", chave(segredo), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]).toString("utf8");
}

export function createGoogleOauthReconexao(pool, { segredo, clientId, clientSecret, apiUrl, redirect, jwt, fetchImpl = fetch, aoConectar = () => {} }) {
  let atual = null; // { clientId, refreshToken }
  // Client do tipo "Computador" só aceita retorno em 127.0.0.1; um redirecionador local repassa para o callback.
  const redirectUri = redirect || `${apiUrl}/api/google-oauth/callback`;
  async function garantir() {
    await pool.query(`CREATE TABLE IF NOT EXISTS google_oauth_tokens (
      id text PRIMARY KEY, client_id text NOT NULL, refresh_token_enc text NOT NULL, escopos text, updated_at timestamptz NOT NULL DEFAULT now())`);
  }
  async function carregar() {
    await garantir();
    const { rows } = await pool.query(`SELECT client_id, refresh_token_enc FROM google_oauth_tokens WHERE id='ads'`);
    if (!rows[0]) return null;
    try { atual = { clientId: rows[0].client_id, refreshToken: decifrar(rows[0].refresh_token_enc, segredo) }; }
    catch { atual = null; console.warn("[GOOGLE_OAUTH] token guardado ilegível"); }
    return atual;
  }
  // Token salvo pela reconexão, se for do mesmo client; senão, o da variável de ambiente.
  function refreshTokenPara(idCliente, padrao) {
    return atual && atual.clientId === idCliente ? atual.refreshToken : padrao;
  }
  function credencial() {
    return atual && atual.clientId === clientId ? { clientId, clientSecret, refreshToken: atual.refreshToken } : null;
  }
  function urlAutorizacao() {
    if (!clientId || !clientSecret) throw new Error("client_google_nao_configurado");
    const state = jwt.sign({ g: "ads" }, segredo, { expiresIn: "15m" });
    const p = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code",
      scope: ESCOPOS_GOOGLE_ADS.join(" "), access_type: "offline", prompt: "consent",
      include_granted_scopes: "true", login_hint: "consultaja24@gmail.com", state,
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
  }
  async function concluir(code, state) {
    jwt.verify(String(state || ""), segredo);
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: String(code || ""), client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.refresh_token) throw new Error("troca_falhou_" + (data.error || res.status));
    await garantir();
    await pool.query(`INSERT INTO google_oauth_tokens (id, client_id, refresh_token_enc, escopos, updated_at) VALUES ('ads',$1,$2,$3,now())
      ON CONFLICT (id) DO UPDATE SET client_id=excluded.client_id, refresh_token_enc=excluded.refresh_token_enc, escopos=excluded.escopos, updated_at=now()`,
      [clientId, cifrar(data.refresh_token, segredo), String(data.scope || "")]);
    atual = { clientId, refreshToken: data.refresh_token };
    aoConectar();
    return { escopos: String(data.scope || "") };
  }
  function registrar(app, checkAdmin) {
    app.post("/api/admin/google-oauth/link", checkAdmin, (req, res) => {
      try { res.json({ url: urlAutorizacao(), redirectUri }); }
      catch (e) { res.status(500).json({ error: e.message }); }
    });
    app.get("/api/google-oauth/callback", async (req, res) => {
      const pagina = (t) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;padding:32px;max-width:520px;margin:auto"><h2>${t}</h2><p>Pode fechar esta aba.</p></body>`;
      if (req.query.error) return res.status(400).send(pagina("Autorização cancelada no Google."));
      try { await concluir(req.query.code, req.query.state); res.send(pagina("Google Ads reconectado. As conversões voltam a ser enviadas.")); }
      catch (e) { console.warn("[GOOGLE_OAUTH] callback falhou", e.message); res.status(400).send(pagina("Não deu certo. Gere um novo link e tente de novo.")); }
    });
  }
  return { carregar, refreshTokenPara, credencial, urlAutorizacao, concluir, registrar, redirectUri };
}
