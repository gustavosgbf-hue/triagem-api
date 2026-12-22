// Safe, public-facing WhatsApp reception. No payment, diagnosis, account lookup, or records.
export const JULIE_PUBLIC_LINKS = Object.freeze({
  app: "https://consultaja24h.com.br/baixar/",
  review: "https://consultaja24h.com.br/avaliar/",
  consultation: "https://consultaja24h.com.br/consulta/",
  renewal: "https://consultaja24h.com.br/renovacao-de-receita/",
  specialists: "https://consultaja24h.com.br/especialistas/"
});
const normalize = text => String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
export function specialistIntent(input) {
  const t=normalize(input);
  if (t==="julie_especialistas") return "all";
  const aliases={cardiologia:/cardio/,psiquiatria:/psiquiatr/,gastroenterologia:/gastro/,dermatologia:/dermato/,endocrinologia:/endocrino/,neurologia:/neurolog/,ginecologia:/gineco/,urologia:/urolog/,geriatria:/geriatr/,ortopedia:/ortoped/,pediatria:/pediatr/,oftalmologia:/oftalmo/,otorrinolaringologia:/otorrino/};
  for(const [key,re] of Object.entries(aliases)) if(re.test(t)) return key;
  return /\b(especialistas?|especialidades|rqe|agendar|agendamento)\b/.test(t) ? "all" : null;
}
const menuButtons = [
  ["julie_consulta","Iniciar consulta"],
  ["julie_especialistas","Especialistas"],
  ["julie_renovacao","Renovar receita"]
];
function buttons(reply, kind, opts) {
  return {kind,pause:false,reply,interactive:{
    type:"button",body:{text:reply},
    action:{buttons:opts.map(([id,title])=>({type:"reply",reply:{id,title}}))}
  }};
}
function link(reply, kind, title, url) {
  return {kind,pause:false,reply,interactive:{
    type:"cta_url",body:{text:reply.slice(0,1024)},
    action:{name:"cta_url",parameters:{display_text:title,url}}
  }};
}
function menu() {
  return buttons("Oi! Sou a Julie, da ConsultaJá24h. 💚\n\nComo posso ajudar você hoje?","menu",menuButtons);
}
export function specialistReply(rows, specialty) {
  const title = specialty==="all" ? "especialistas" : specialty;
  const format = new Intl.DateTimeFormat("pt-BR",{timeZone:"America/Fortaleza",day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
  const money = new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"});
  const sorted=[...rows].sort((a,b)=>(a.disponibilidade?.[0]||"z").localeCompare(b.disponibilidade?.[0]||"z"));
  const parts=sorted.slice(0,3).map(e=>{
    const times = (e.disponibilidade||[]).filter(x=>Number.isFinite(new Date(x).getTime()) && new Date(x).getTime()>Date.now()).slice(0,3);
    return [
      "*"+e.nome_exibicao+"* · "+e.especialidade,
      e.crm ? "CRM "+(e.uf||"")+" "+e.crm : "CRM: consulte o perfil",
      e.rqe ? "RQE informado no cadastro: "+e.rqe : "RQE não informado no cadastro",
      Number(e.valor_consulta)>0 ? "Valor cadastrado: "+money.format(Number(e.valor_consulta)) : "",
      times.length ? "Próximos horários: "+times.map(x=>format.format(new Date(x))).join(" · ") : "Sem horários agendáveis disponíveis no momento."
    ].filter(Boolean).join("\n");
  });
  const prefix=parts.length
    ? "Encontrei estes profissionais de "+title+": 💚\n\n"+parts.join("\n\n")
    : "Não encontrei profissionais de "+title+" publicados no catálogo neste momento.";
  const note=parts.length?"\n\nHorários de Brasília, sujeitos a reserva. Disponibilidade imediata não confirmada.":"\n\nVocê pode conhecer as demais especialidades no catálogo.";
  const reply=(prefix+note).slice(0,1024);
  const url = sorted.length>0 && specialty!=="all" ? JULIE_PUBLIC_LINKS.specialists + specialty + "/" : JULIE_PUBLIC_LINKS.specialists;
  return link(reply,"specialists","Ver especialistas",url);
}
export function publicJulieReply(input, paused=false) {
  const t=normalize(input);
  if (!t || t.length>1500) return {kind:"unsupported",reply:null,pause:false};
  if (/^(menu|reiniciar|inicio|julie_menu)$/.test(t)) return menu();
  if (paused) return {kind:"human_paused",reply:null,pause:true};
  if (/\b(dor no peito|falta de ar intensa|nao consigo respirar|avc|infarto|convulsao|suicid\w*|me matar|nao quero viver|desmaio|hemorragia)\b/.test(t))
    return {kind:"urgent",pause:true,reply:"Se há risco imediato, procure um pronto-socorro ou ligue 192 (SAMU). O WhatsApp não substitui atendimento de urgência."};
  if (/^(julie_humano)$|\b(humano|atendente|falar com alguem|falar com uma pessoa|reclamacao|reclamar|suporte humano)\b/.test(t))
    return {kind:"human",pause:true,reply:"Entendi. Vou pausar minhas respostas automáticas para que você converse com a equipe por aqui. Para voltar à Julie, escreva MENU. 💚"};
  const buyingRenewal = /\b(renovar|renovacao|quero uma receita nova)\b/.test(t);
  const existingProblem = /\b(paguei|pagamento|cobrou|cobranca|estorno|reembolso|devolucao|atrasou|nao chegou|nao recebi|acompanhar|pendente|demora|ja solicitei|ja paguei)\b/.test(t);
  const support = existingProblem || (!buyingRenewal && /\b(meu atendimento|meu pedido|minha receita|meu atestado|preciso de ajuda com meu atendimento|julie_acompanhar)\b/.test(t));
  if (support)
    return {kind:"support",pause:true,reply:"Entendi que você precisa de ajuda com um atendimento existente. Não faça outro pagamento. Vou pausar minhas respostas para a equipe te atender por aqui. Para voltar à Julie, escreva MENU. 💚"};
  if (/\b(dosagem|posologia|qual remedio|qual medicamento|sintomas?|diagnostico|febre|dor de|gravidez|prescrever|tratamento|receitar)\b/.test(t))
    return buttons("Questões clínicas devem ser avaliadas por um médico. Em caso de urgência, procure atendimento presencial. Deseja iniciar uma consulta?","medical",[["julie_consulta","Iniciar consulta"],["julie_humano","Falar com equipe"]]);
  if (/\b(novidades|receber mensagens|receber ofertas|quero receber|promocoes)\b/.test(t))
    return {kind:"consent_prompt",pause:false,reply:"Se deseja receber mensagens ocasionais da ConsultaJá24h sobre aplicativo e serviços, responda exatamente:\n\nAUTORIZO MENSAGENS DA CONSULTAJÁ24H SOBRE APLICATIVO E SERVIÇOS\n\nÉ opcional. Para cancelar, envie PARAR."};
  if (/^(julie_renovacao)$|\b(renovar|renovacao|receita anterior|receita controlada|receita azul|receita amarela|receita medica)\b/.test(t))
    return link("Você pode solicitar renovação de receita pelo site, anexando a receita anterior quando necessário. A renovação depende da avaliação médica. 💚","renewal","Renovar receita",JULIE_PUBLIC_LINKS.renewal);
  if (/^(julie_especialistas)$|\b(especialista|psiquiatra|cardiologista|dermatologista|especialidades|agendamento|agendar|rqe)\b/.test(t))
    return link("Vou consultar nosso catálogo de profissionais e os horários disponíveis. 💚","specialists","Ver especialistas",JULIE_PUBLIC_LINKS.specialists);
  if (/\b(avaliar|avaliacao do aplicativo|avaliar app|deixar avaliacao)\b/.test(t))
    return link("Obrigada por compartilhar sua experiência! Sua avaliação ajuda a melhorar nosso aplicativo. 💚","review","Avaliar aplicativo",JULIE_PUBLIC_LINKS.review);
  if (/^(julie_app)$|\b(iphone|ios|android|baixar|instalar|aplicativo|app|play store|app store)\b/.test(t))
    return link("O aplicativo ConsultaJá24h é gratuito para instalar. Escolha a loja do seu celular pelo botão abaixo. 💚","app","Baixar aplicativo",JULIE_PUBLIC_LINKS.app);
  if (/^(julie_site)$|\b(pelo site|pelo navegador|consultar pelo site)\b/.test(t))
    return link("Pode começar pelo navegador, sem instalar nada. 💚","site","Consultar pelo site",JULIE_PUBLIC_LINKS.consultation);
  if (/^(julie_whatsapp|continuar por aqui)$|\b(tudo pelo whatsapp|pix aqui|consulta aqui)\b/.test(t))
    return buttons("Posso orientar você por aqui, mas o pagamento e a consulta médica ainda precisam começar pelo aplicativo ou pelo site. Não vou gerar Pix neste chat antes de termos o fluxo completo e seguro.","whatsapp_not_ready",[["julie_app","Baixar aplicativo"],["julie_site","Consultar pelo site"],["julie_menu","Voltar ao menu"]]);
  if (/^(julie_consulta)$|\b(preco|valor|quanto custa|consulta|consultar|medico online|atendimento online|pix|cartao|comecar)\b/.test(t))
    return buttons("A consulta clínica online custa R$ 49,90, sem mensalidade. 💚\n\nEscolha como prefere começar:","consultation",[["julie_app","Baixar aplicativo"],["julie_site","Consultar pelo site"],["julie_menu","Voltar ao menu"]]);
  if (/^(oi+|oie+|ola+|bom dia|boa tarde|boa noite|hey|julie|ajuda|hello|teste)[!.\s]*$/.test(t)) return menu();
  return menu();
}
export function createJuliePublicReception(pool, {lookupSpecialists} = {}) {
  let schema;
  const ensure = () => {
    if (!schema) schema = pool.query(`CREATE TABLE IF NOT EXISTS julie_public_reception (
      phone_key text PRIMARY KEY, paused boolean NOT NULL DEFAULT false,
      window_started_at timestamptz NOT NULL DEFAULT now(),
      reply_count integer NOT NULL DEFAULT 0, last_specialty text, updated_at timestamptz NOT NULL DEFAULT now()
    )`).then(()=>pool.query("ALTER TABLE julie_public_reception ADD COLUMN IF NOT EXISTS last_specialty text")).catch(e=>{schema=null;throw e});
    return schema;
  };
  async function handle(phoneKey, text) {
    await ensure();
    await pool.query("INSERT INTO julie_public_reception(phone_key) VALUES($1) ON CONFLICT DO NOTHING",[phoneKey]);
    const row = (await pool.query("SELECT paused, window_started_at, reply_count, last_specialty FROM julie_public_reception WHERE phone_key=$1",[phoneKey])).rows[0];
    if (!row) return {kind:"unavailable",reply:null};
    let response = publicJulieReply(text, row.paused);
    const said = normalize(text);
    const explicit = specialistIntent(text);
    const followup = row.last_specialty && /\b(agora|hoje|amanha|proximo|proximos|horario|horarios|tem vaga|quanto custa|preco|valor|rqe|crm|medico|medica)\b/.test(said);
    const genericQuestion = explicit === "all" && said !== "julie_especialistas" && !/\b(especialistas?|especialidades|agendar|agendamento)\b/.test(said);
    const specialty = (genericQuestion && followup ? row.last_specialty : explicit) || (followup ? row.last_specialty : null);
    if (lookupSpecialists && specialty && ["specialists","menu","consultation"].includes(response.kind)) {
      try { response = specialistReply(await lookupSpecialists(specialty), specialty); } catch { response = link("Não consegui consultar a agenda agora. Você pode conferir os especialistas diretamente no site.","specialists_unavailable","Ver especialistas",JULIE_PUBLIC_LINKS.specialists); }
    }
    // Hard quota per number. It also avoids loops with accidental inbound echoes.
    const previousWindow = new Date(row.window_started_at).getTime();
    const fresh = !Number.isFinite(previousWindow) || Date.now()-previousWindow > 15*60*1000;
    const used = fresh ? 0 : Number(row.reply_count || 0);
    if (used >= 20 && !["human_paused","human","support","urgent"].includes(response.kind)) return {kind:"rate_limited",reply:null};
    if (response.kind !== "human_paused" && response.kind !== "unsupported") {
      await pool.query(`UPDATE julie_public_reception SET
        paused=$2, window_started_at=CASE WHEN $3 THEN now() ELSE window_started_at END,
        reply_count=CASE WHEN $3 THEN 1 ELSE reply_count+1 END,
        last_specialty=CASE WHEN $5::boolean THEN NULL WHEN $4::text IS NOT NULL THEN $4 ELSE last_specialty END, updated_at=now()
        WHERE phone_key=$1`,[phoneKey,!!response.pause,fresh, specialty && ["specialists","specialists_unavailable"].includes(response.kind) ? specialty : null,response.kind==="menu"]);
    }
    return response;
  }
  return {handle};
}
