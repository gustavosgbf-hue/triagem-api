// Cliente mínimo da Daily (vídeo) para consultas.
// Regras:
//  - A API key vive só em process.env.DAILY_API_KEY, no backend. Nunca é logada nem devolvida.
//  - Salas privadas (só entram com token), no máximo 2 participantes, com expiração.
//  - Gravação não é habilitada em nenhum momento (nenhuma propriedade de gravação é enviada).
//  - Tokens individuais, curtos e presos a uma sala.

export const DAILY_API = "https://api.daily.co/v1";

const PROPS_OPCIONAIS = ["geo", "enable_prejoin_ui", "enable_knocking", "enable_chat", "enable_screenshare"];

export function nomeSala(prefixo, id) {
  const p = String(prefixo || "cj24").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20) || "cj24";
  const n = Math.abs(Number(id));
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("ID de sala inválido");
  return `${p}-${n}`;
}

export function limparNomeUsuario(nome) {
  return String(nome || "Participante").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60) || "Participante";
}

export function criarDailyCliente({ apiKey = process.env.DAILY_API_KEY, fetchImpl = globalThis.fetch, agora = () => Date.now() } = {}) {
  const configurado = Boolean(apiKey && String(apiKey).trim());

  async function chamar(metodo, caminho, corpo) {
    if (!configurado) { const e = new Error("Vídeo indisponível: DAILY_API_KEY não configurada"); e.status = 503; throw e; }
    const r = await fetchImpl(`${DAILY_API}${caminho}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    let dados = null;
    try { dados = await r.json(); } catch { dados = null; }
    if (!r.ok) {
      // Só a mensagem da Daily, sem cabeçalhos (a key nunca aparece em erro ou log).
      const e = new Error(`Daily ${metodo} ${caminho.split("/").slice(0, 2).join("/")}: ${r.status} ${String(dados?.info || dados?.error || "").slice(0, 160)}`);
      e.status = r.status; e.daily = dados;
      throw e;
    }
    return dados;
  }

  async function obterSala(nome) {
    try { return await chamar("GET", `/rooms/${encodeURIComponent(nome)}`); }
    catch (e) { if (e.status === 404) return null; throw e; }
  }

  async function criarSala(nome, { minutos = 180, geo = process.env.DAILY_GEO || "" } = {}) {
    const exp = Math.floor(agora() / 1000) + minutos * 60;
    const props = {
      exp,
      eject_at_room_exp: true,
      max_participants: 2,
      enable_prejoin_ui: false, // o paciente já aceitou o convite: entra direto
      enable_knocking: false,
      enable_chat: false, // o chat clínico continua no prontuário da plataforma
      enable_screenshare: true,
    };
    if (geo) props.geo = geo; // região do servidor (ex.: sa-east-1); depende do plano da Daily
    try {
      return await chamar("POST", "/rooms", { name: nome, privacy: "private", properties: props });
    } catch (e) {
      if (e.status !== 400) throw e;
      // Se alguma propriedade opcional não for aceita pelo plano/domínio, tenta o mínimo seguro.
      const minimo = { ...props };
      PROPS_OPCIONAIS.forEach((k) => delete minimo[k]);
      return await chamar("POST", "/rooms", { name: nome, privacy: "private", properties: minimo });
    }
  }

  async function garantirSala(nome, opts = {}) {
    const atual = await obterSala(nome);
    const agoraS = Math.floor(agora() / 1000);
    if (atual && (!atual.config?.exp || atual.config.exp > agoraS + 15 * 60)) return atual;
    if (atual) await excluirSala(nome);
    return criarSala(nome, opts);
  }

  async function excluirSala(nome) {
    try { await chamar("DELETE", `/rooms/${encodeURIComponent(nome)}`); return true; }
    catch (e) { if (e.status === 404) return false; throw e; }
  }

  async function criarToken({ sala, nomeUsuario, idUsuario, dono = false, minutos = 120, expSala }) {
    let exp = Math.floor(agora() / 1000) + minutos * 60;
    if (expSala && expSala < exp) exp = expSala;
    const { token } = await chamar("POST", "/meeting-tokens", {
      properties: {
        room_name: sala,
        exp,
        eject_at_token_exp: true,
        is_owner: Boolean(dono),
        user_name: limparNomeUsuario(nomeUsuario),
        user_id: String(idUsuario || "").slice(0, 36) || undefined,
      },
    });
    return { token, exp };
  }

  async function diagnostico() {
    const d = await chamar("GET", "/");
    const c = d?.config || {};
    return {
      dominio: d?.domain_name || null,
      gravacao_no_dominio: c.enable_recording || null,
      hipaa: Boolean(c.hipaa),
      intelligence: Boolean(c.enable_transcription || c.enable_transcription_storage),
    };
  }

  return { configurado, obterSala, criarSala, garantirSala, excluirSala, criarToken, diagnostico };
}
