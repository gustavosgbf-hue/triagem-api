// Safe, public-facing WhatsApp reception. No payment, diagnosis, account lookup, or records.
export const JULIE_PUBLIC_LINKS = Object.freeze({
  app: "https://triagem-api.onrender.com/baixar",
  review: "https://triagem-api.onrender.com/avaliar",
  consultation: "https://consultaja24h.com.br/consulta/",
  renewal: "https://consultaja24h.com.br/renovacao-de-receita/",
  specialists: "https://consultaja24h.com.br/especialistas/"
});
const normalize = text => String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
export function publicJulieReply(input, paused = false) {
  const t = normalize(input);
  if (!t || t.length > 1500) return {kind:"unsupported", reply:null, pause:false};
  if (/^(menu|reiniciar|inicio|julie_menu)$/.test(t)) return {kind:"menu",pause:false,reply:
    "Oi! Sou a Julie, assistente virtual da ConsultaJá24h. 💚\n\nPara consultar, o aplicativo é a opção mais prática: "+JULIE_PUBLIC_LINKS.app+
    "\n\nSe preferir pelo navegador: "+JULIE_PUBLIC_LINKS.consultation+
    "\n\nTambém posso orientar sobre renovação de receita e especialistas. Para falar com a equipe, escreva HUMANO."};
  if (paused) return {kind:"human_paused",reply:null,pause:true};
  if (/\b(dor no peito|falta de ar intensa|nao consigo respirar|avc|infarto|convulsao|suicid|me matar|nao quero viver|desmaio|hemorragia)\b/.test(t))
    return {kind:"urgent",pause:true,reply:"Se há risco imediato, procure um pronto-socorro ou ligue 192 (SAMU). O WhatsApp não substitui atendimento de urgência."};
  if (/\b(humano|atendente|falar com alguem|falar com uma pessoa|reclamacao|reclamar|suporte humano)\b/.test(t))
    return {kind:"human",pause:true,reply:"Entendi. Vou pausar minhas respostas automáticas para que você possa conversar com a equipe por aqui. Se quiser voltar a falar comigo, escreva MENU. 💚"};
  if (!/\b(renovar|renovacao|quero uma receita nova)\b/.test(t) && /\b(paguei|pagamento|cobrou|cobranca|estorno|reembolso|devolucao|atrasou|nao chegou|nao recebi|cad[eê]|meu atendimento|meu pedido|minha receita|meu atestado|acompanhar|pendente|demora|preciso de ajuda com meu atendimento)\b/.test(t))
    return {kind:"support",pause:true,reply:"Entendi que você precisa de ajuda com uma solicitação. Não vou pedir outro pagamento nem consultar dados pessoais por aqui. Vou deixar a conversa livre para a equipe te atender. Para voltar ao menu automático, escreva MENU. 💚"};
  if (/\b(dosagem|posologia|qual remedio|qual medicamento|sintomas?|diagnostico|febre|dor de|gravidez|prescrever|tratamento|receitar)\b/.test(t))
    return {kind:"medical",pause:false,reply:"Questões clínicas precisam ser avaliadas por um médico. Para iniciar uma consulta, acesse "+JULIE_PUBLIC_LINKS.app+" ou "+JULIE_PUBLIC_LINKS.consultation+". Em caso de urgência, procure atendimento presencial."};
  if (/\b(novidades|receber mensagens|receber ofertas|quero receber|promocoes)\b/.test(t))
    return {kind:"consent_prompt",pause:false,reply:"Se você deseja receber mensagens ocasionais da ConsultaJá24h sobre aplicativo e serviços, responda exatamente:\n\nAUTORIZO MENSAGENS DA CONSULTAJÁ24H SOBRE APLICATIVO E SERVIÇOS\n\nÉ opcional. Você pode cancelar quando quiser enviando PARAR."};
  if (/\b(renovar|renovacao|receita anterior|receita controlada|receita azul|receita amarela|receita medica)\b/.test(t))
    return {kind:"renewal",pause:false,reply:"Para solicitar uma renovação de receita, inclusive enviando a receita anterior, acesse: "+JULIE_PUBLIC_LINKS.renewal+"\n\nA renovação depende da avaliação do médico."};
  if (/\b(especialista|psiquiatra|cardiologista|dermatologista|especialidades|agendamento|agendar)\b/.test(t))
    return {kind:"specialists",pause:false,reply:"Você pode conhecer os especialistas, valores e horários disponíveis aqui: "+JULIE_PUBLIC_LINKS.specialists};
  if (/\b(avaliar|avaliacao do aplicativo|avaliar app|deixar avaliacao)\b/.test(t))
    return {kind:"review",pause:false,reply:"Obrigada por querer compartilhar sua experiência! 💚 Para avaliar o aplicativo: "+JULIE_PUBLIC_LINKS.review};
  if (/\b(iphone|ios|android|baixar|instalar|aplicativo|\bapp\b|play store|app store)\b/.test(t))
    return {kind:"app",pause:false,reply:"Você pode baixar gratuitamente o aplicativo oficial da ConsultaJá24h aqui: "+JULIE_PUBLIC_LINKS.app+"\n\nO link direciona para a loja correspondente ao seu celular."};
  if (/\b(preco|valor|quanto custa|consulta|consultar|medico online|atendimento online|pix|cartao|comecar)\b/.test(t))
    return {kind:"consultation",pause:false,reply:"A consulta clínica online custa R$ 49,90, sem mensalidade. 💚\n\nRecomendo começar pelo aplicativo: "+JULIE_PUBLIC_LINKS.app+"\n\nOu pelo site: "+JULIE_PUBLIC_LINKS.consultation+"\n\nO pagamento é feito somente na plataforma, não neste chat."};
  if (/^(oi+|oie+|ola+|bom dia|boa tarde|boa noite|hey|menu|julie|ajuda|hello|teste)[!.\s]*$/.test(t))
    return publicJulieReply("MENU");
  return {kind:"fallback",pause:false,reply:"Oi! Sou a Julie, da ConsultaJá24h. 💚 Posso te ajudar a iniciar uma consulta, renovar receita ou baixar o aplicativo. Se você precisa de ajuda com um atendimento que já começou, escreva HUMANO."};
}
export function createJuliePublicReception(pool) {
  let schema;
  const ensure = () => {
    if (!schema) schema = pool.query(`CREATE TABLE IF NOT EXISTS julie_public_reception (
      phone_key text PRIMARY KEY, paused boolean NOT NULL DEFAULT false,
      window_started_at timestamptz NOT NULL DEFAULT now(),
      reply_count integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now()
    )`).catch(e=>{schema=null;throw e});
    return schema;
  };
  async function handle(phoneKey, text) {
    await ensure();
    await pool.query("INSERT INTO julie_public_reception(phone_key) VALUES($1) ON CONFLICT DO NOTHING",[phoneKey]);
    const row = (await pool.query("SELECT paused, window_started_at, reply_count FROM julie_public_reception WHERE phone_key=$1",[phoneKey])).rows[0];
    if (!row) return {kind:"unavailable",reply:null};
    const response = publicJulieReply(text, row.paused);
    // Hard quota per number. It also avoids loops with accidental inbound echoes.
    const previousWindow = new Date(row.window_started_at).getTime();
    const fresh = !Number.isFinite(previousWindow) || Date.now()-previousWindow > 15*60*1000;
    const used = fresh ? 0 : Number(row.reply_count || 0);
    if (used >= 8 && response.kind !== "human_paused") return {kind:"rate_limited",reply:null};
    if (response.kind !== "human_paused" && response.kind !== "unsupported") {
      await pool.query(`UPDATE julie_public_reception SET
        paused=$2, window_started_at=CASE WHEN $3 THEN now() ELSE window_started_at END,
        reply_count=CASE WHEN $3 THEN 1 ELSE reply_count+1 END, updated_at=now()
        WHERE phone_key=$1`,[phoneKey,!!response.pause,fresh]);
    }
    return response;
  }
  return {handle};
}
