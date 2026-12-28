// Safe, public-facing WhatsApp reception. No payment, diagnosis, account lookup, or records.
export const JULIE_PUBLIC_LINKS = Object.freeze({
  app: "https://consultaja24h.com.br/baixar/",
  review: "https://consultaja24h.com.br/avaliar/",
  consultation: "https://consultaja24h.com.br/consulta/",
  renewal: "https://consultaja24h.com.br/renovacao-de-receita/"
});
export const JULIE_RECEPTION_IDLE_MS = 24*60*60*1000;
const explicitMenu = t => /^(menu|reiniciar|inicio|julie_menu)$/.test(t);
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
  ["julie_especialistas","Ver especialistas"],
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
function menu(alreadyGreeted=false) {
  return buttons(alreadyGreeted ? "Como posso ajudar agora? 💚" : "Oi! Sou a Julie, da ConsultaJá24h. 💚\n\nComo posso ajudar você hoje?","menu",menuButtons);
}
export function specialistReply(rows, specialty) {
  const title = specialty==="all" ? "especialistas" : (rows[0]?.area || specialty.replaceAll("-"," "));
  const format = new Intl.DateTimeFormat("pt-BR",{timeZone:"America/Fortaleza",day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
  const money = new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"});
  const profiles=rows.map(e=>({
    ...e,nome_exibicao:e.name||e.nome_exibicao,especialidade:e.area||e.especialidade,
    disponibilidade:e.agendavel===false?[]:(e.horarios||e.disponibilidade||[])
  }));
  if(!profiles.length)return buttons("Não encontrei profissionais de "+title+" publicados no catálogo neste momento.\n\nPode me dizer outra especialidade que procura.","specialists",[["julie_humano","Suporte humano"],["julie_menu","Menu principal"]]);
  const note="\n\nEscolha a especialidade escrevendo seu nome, ou abra os perfis pelo site: "+JULIE_PUBLIC_LINKS.consultation+"\nHorários apenas mediante confirmação.";
  let parts=[];
  if(specialty==="all"){
    const groups=new Map();
    for(const e of profiles){const a=e.especialidade||'Especialistas';if(!groups.has(a))groups.set(a,[]);groups.get(a).push(e.nome_exibicao);}
    parts=[...groups].map(([a,names])=>"*"+a+"*\n"+names.join("\n"));
    const full="Especialidades e profissionais da ConsultaJá24h: 💚\n\n"+parts.join("\n\n")+note;
    if(full.length>1024)parts=[...groups].map(([a,names])=>"• "+a+" ("+names.length+")");
    const prefix="Especialidades e profissionais da ConsultaJá24h: 💚\n\n";
    // Whole lines only; never cut names or imply all doctors are available now.
    const shown=[];for(const p of parts){if((prefix+[...shown,p].join("\n\n")+note).length>1024)break;shown.push(p);}
    const final=prefix+shown.join("\n\n")+note;
    return link(final,"specialists","Ver perfis",JULIE_PUBLIC_LINKS.consultation);
  }
  const sorted=[...profiles].sort((a,b)=>(a.disponibilidade?.[0]||"z").localeCompare(b.disponibilidade?.[0]||"z"));
  parts=sorted.map(e=>{
    const times=e.disponibilidade.filter(x=>Number.isFinite(new Date(x).getTime())&&new Date(x).getTime()>Date.now()).slice(0,3);
    const priceLines=e.prices?[
      e.prices.chat?"Chat: "+e.prices.chat:"",
      e.modalidades?.some(m=>m.id==="video" && m.agendavel===true) && e.prices.video?"Vídeo: "+e.prices.video:""
    ].filter(Boolean).join(" · "):Number(e.valor_consulta)>0?"Consulta: "+money.format(Number(e.valor_consulta)):"";
    return [
      "*"+e.nome_exibicao+"* · "+(e.specialty||e.especialidade),
      e.credentials||(e.crm?"CRM-"+(e.uf||"")+" "+e.crm+(e.rqe?" · RQE "+e.rqe:""):""),
      priceLines,
      times.length?"Próximos horários: "+times.map(x=>format.format(new Date(x))).join(" · "):
        "Perfil publicado; sem horários agendáveis confirmados no momento."
    ].filter(Boolean).join("\n");
  });
  const prefix="Estas são as opções que encontrei no catálogo: 💚\n\n";
  const shown=[];
  for(const part of parts){
    if((prefix+[...shown,part].join("\n\n")+note).length>1024)break;
    shown.push(part);
  }
  return link(prefix+shown.join("\n\n")+note,"specialists","Ver perfis",JULIE_PUBLIC_LINKS.consultation);
}
function reconhecerAreaPublicada(text,rows){
 const t=normalize(text).replace(/[^a-z0-9]+/g," ").trim();
 if(!t)return null;
 for(const row of rows){
   const terms=[row.key,row.area,row.specialty].filter(Boolean).map(v=>normalize(v).replace(/[^a-z0-9]+/g," ").trim()).filter(v=>v.length>=5);
   if(terms.some(v=>(" "+t+" ").includes(" "+v+" ")))return row.key;
 }
 return null;
}
export function publicJulieReply(input, paused=false, {greeted=false,whatsappEnabled=false,consultPrice=49.90,renewalPrice=59.90}={}) {
  const t=normalize(input);
  if (!t || t.length>1500) return {kind:"unsupported",reply:null,pause:false};
  if (explicitMenu(t)) return menu(greeted);
  if (paused) return {kind:"human_paused",reply:null,pause:true};
  if (/\b(dor no peito|falta de ar intensa|nao consigo respirar|avc|infarto|convulsao|suicid\w*|me matar|nao quero viver|desmaio|hemorragia)\b/.test(t))
    return {kind:"urgent",pause:true,reply:"Se há risco imediato, procure um pronto-socorro ou ligue 192 (SAMU). O WhatsApp não substitui atendimento de urgência."};
  if (/^(julie_humano)$|\b(humano|atendente|falar com alguem|falar com uma pessoa|reclamacao|reclamar|suporte humano)\b/.test(t))
    return {kind:"human",pause:true,reply:"Entendi. Vou pausar minhas respostas automáticas para que você converse com a equipe por aqui. Para voltar à Julie, escreva MENU. 💚"};
  if (/\b(domiciliar|domicilio|presencial|visita em casa|atende em casa)\b/.test(t))
    return buttons("Atendemos exclusivamente online, sem visitas domiciliares ou consultas presenciais. Você pode consultar pelo celular ou computador. 💚","modalities",menuButtons);
  if (/\b(preco|valor|quanto custa|quanto e)\b/.test(t) && /\b(renovacao|renovar|receita)\b/.test(t))
    return link("A renovação digital custa "+new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"}).format(renewalPrice)+". A emissão depende de avaliação médica.","renewal","Renovar receita",JULIE_PUBLIC_LINKS.renewal);
  if (/\b(formas? de pagamento|aceita pix|aceita cartao|como pagar|posso pagar)\b/.test(t) && !/\b(paguei|cobrou|pendente|reembolso|estorno)\b/.test(t))
    return buttons("Aceitamos Pix e cartão pelo site ou aplicativo. Escolha o serviço para começar.","payment_options",menuButtons);
  const buyingRenewal = /\b(renovar|renovacao|quero uma receita nova)\b/.test(t);
  const existingProblem = /\b(paguei|pagamento|cobrou|cobranca|estorno|reembolso|devolucao|atrasou|nao chegou|nao recebi|acompanhar|pendente|demora|ja solicitei|ja paguei)\b/.test(t);
  const support = existingProblem || (!buyingRenewal && /\b(meu atendimento|meu pedido|minha receita|meu atestado|preciso de ajuda com meu atendimento|julie_acompanhar)\b/.test(t));
  if (support)
    return {kind:"support",pause:true,reply:"Entendi que você precisa de ajuda com um atendimento existente. Não faça outro pagamento. Vou pausar minhas respostas para a equipe te atender por aqui. Para voltar à Julie, escreva MENU. 💚"};
  if (/\b(falar|conversar|chamar)\b.{0,24}\b(dr|dra|doutor|doutora|medico|medica)\b/.test(t))
    return buttons("É sobre uma consulta que você já realizou ou gostaria de iniciar um novo atendimento? 💚","doctor_contact",[["julie_acompanhar","Minha consulta"],["julie_consulta","Nova consulta"],["julie_menu","Menu principal"]]);
  if (/\b(dosagem|posologia|qual remedio|qual medicamento|sintomas?|diagnostico|febre|dor de|gravidez|prescrever|tratamento|receitar)\b/.test(t))
    return buttons("Questões clínicas devem ser avaliadas por um médico. Em caso de urgência, procure atendimento presencial. Deseja iniciar uma consulta?","medical",[["julie_consulta","Iniciar consulta"],["julie_humano","Suporte humano"]]);
  if (/\b(novidades|receber mensagens|receber ofertas|quero receber|promocoes)\b/.test(t))
    return {kind:"consent_prompt",pause:false,reply:"Se deseja receber mensagens ocasionais da ConsultaJá24h sobre aplicativo e serviços, responda exatamente:\n\nAUTORIZO MENSAGENS DA CONSULTAJÁ24H SOBRE APLICATIVO E SERVIÇOS\n\nÉ opcional. Para cancelar, envie PARAR."};
  if (/^(julie_renovacao)$|\b(renovar|renovacao|receita anterior|receita controlada|receita azul|receita amarela|receita medica)\b/.test(t))
    return link("Você pode solicitar renovação de receita pelo site, anexando a receita anterior quando necessário. A renovação depende da avaliação médica. 💚","renewal","Renovar receita",JULIE_PUBLIC_LINKS.renewal);
  if (/^(julie_especialistas)$|\b(especialista|psiquiatra|cardiologista|dermatologista|especialidades|agendamento|agendar|rqe)\b/.test(t))
    return buttons("Vou consultar os profissionais e horários disponíveis. 💚","specialists",[["julie_humano","Suporte humano"],["julie_menu","Voltar ao menu"]]);
  if (/\b(avaliar|avaliacao do aplicativo|avaliar app|deixar avaliacao)\b/.test(t))
    return link("Obrigada por compartilhar sua experiência! Sua avaliação ajuda a melhorar nosso aplicativo. 💚","review","Avaliar aplicativo",JULIE_PUBLIC_LINKS.review);
  if (/^(julie_app)$|\b(iphone|ios|android|baixar|instalar|aplicativo|app|play store|app store)\b/.test(t))
    return link("O aplicativo ConsultaJá24h é gratuito para instalar. Escolha a loja do seu celular pelo botão abaixo. 💚","app","Baixar aplicativo",JULIE_PUBLIC_LINKS.app);
  if (/^(julie_site)$|\b(pelo site|pelo navegador|consultar pelo site)\b/.test(t))
    return link("Pode começar pelo navegador, sem instalar nada. 💚","site","Consultar pelo site",JULIE_PUBLIC_LINKS.consultation);
  if (/^(julie_whatsapp|continuar por aqui)$|\b(tudo pelo whatsapp|pix aqui|consulta aqui)\b/.test(t))
    return buttons("Posso orientar você por aqui, mas o pagamento e a consulta médica ainda precisam começar pelo aplicativo ou pelo site. Não vou gerar Pix neste chat antes de termos o fluxo completo e seguro.","whatsapp_not_ready",[["julie_app","Baixar aplicativo"],["julie_site","Consultar pelo site"],["julie_menu","Voltar ao menu"]]);
  if (/^(julie_consulta)$|\b(preco|valor|quanto custa|consulta|consultar|medico online|atendimento online|pix|cartao|comecar)\b/.test(t))
    return buttons("A consulta clínica online custa "+new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"}).format(consultPrice)+", sem mensalidade. 💚\n\nComo prefere começar?","consultation",whatsappEnabled ? [["julie_app","Baixar aplicativo"],["julie_site","Consultar pelo site"],["julie_whatsapp","Continuar aqui"]] : [["julie_app","Baixar aplicativo"],["julie_site","Consultar pelo site"],["julie_menu","Voltar ao menu"]]);
  // An already greeted contact should never receive a generic menu for an unknown reply.
  return greeted ? {kind:"unrecognized",reply:null,pause:false} : menu(false);
}
// Only fresh, direct messages actually sent by staff from the WhatsApp Business app.
export function julieManualEchoes(change, senderId, normalizePhone, now=Date.now()) {
  const value=change?.value;
  if(change?.field!=="smb_message_echoes" || String(value?.metadata?.phone_number_id)!==String(senderId)) return [];
  const business=normalizePhone(value?.metadata?.display_phone_number);
  const messages=Array.isArray(value?.message_echoes) ? value.message_echoes : [];
  return messages.flatMap(m=>{
    const recipient=normalizePhone(m?.to);
    const source=normalizePhone(m?.from);
    const at=Number(m?.timestamp)*1000;
    if(!m?.id || !recipient || !source || (business && source!==business) || recipient===source || m?.group_id ||
       ["edit","revoke","reaction"].includes(m?.type) || !Number.isFinite(at) || now-at>300000 || at-now>60000) return [];
    return [{recipient,at}];
  });
}
export function createJuliePublicReception(pool, {lookupSpecialists,whatsappEnabled=false,consultPrice=49.90,renewalPrice=59.90} = {}) {
  let schema;
  const ensure = () => {
    if (!schema) schema = pool.query(`CREATE TABLE IF NOT EXISTS julie_public_reception (
      phone_key text PRIMARY KEY, paused boolean NOT NULL DEFAULT false,
      window_started_at timestamptz NOT NULL DEFAULT now(),
      reply_count integer NOT NULL DEFAULT 0, last_specialty text, greeted boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now()
    )`).then(()=>pool.query("ALTER TABLE julie_public_reception ADD COLUMN IF NOT EXISTS last_specialty text")).then(()=>pool.query("ALTER TABLE julie_public_reception ADD COLUMN IF NOT EXISTS greeted boolean NOT NULL DEFAULT false")).then(()=>pool.query("ALTER TABLE julie_public_reception ADD COLUMN IF NOT EXISTS last_control_at timestamptz")).catch(e=>{schema=null;throw e});
    return schema;
  };
  async function pauseForHuman(phoneKey, at=Date.now()) {
    await ensure();
    await pool.query(`INSERT INTO julie_public_reception(phone_key,paused,greeted,last_control_at)
      VALUES($1,true,true,to_timestamp($2/1000.0))
      ON CONFLICT(phone_key) DO UPDATE SET paused=true,greeted=true,last_control_at=EXCLUDED.last_control_at,updated_at=now()
      WHERE julie_public_reception.last_control_at IS NULL OR julie_public_reception.last_control_at < EXCLUDED.last_control_at`,[phoneKey,at]);
  }
  async function handle(phoneKey, text) {
    await ensure();
    await pool.query("INSERT INTO julie_public_reception(phone_key) VALUES($1) ON CONFLICT DO NOTHING",[phoneKey]);
    const row = (await pool.query("SELECT paused, window_started_at, reply_count, last_specialty, greeted, updated_at FROM julie_public_reception WHERE phone_key=$1",[phoneKey])).rows[0];
    if (!row) return {kind:"unavailable",reply:null};
    const enabledHere = typeof whatsappEnabled==="function" ? whatsappEnabled(phoneKey) : whatsappEnabled;
    const lastActivity=new Date(row.updated_at).getTime();
    // A new inbound message after 24h of real inactivity starts a fresh automated session.
    // Never release an explicit/manual human handoff on a timer.
    const idle=!row.paused && Number.isFinite(lastActivity) && Date.now()-lastActivity>=JULIE_RECEPTION_IDLE_MS;
    const currentSpecialty=idle ? null : row.last_specialty;
    let response = publicJulieReply(text, row.paused, {greeted:row.greeted && !idle,whatsappEnabled:enabledHere,consultPrice,renewalPrice});
    const said = normalize(text);
    const explicit = specialistIntent(text);
    const followup = currentSpecialty && /\b(agora|hoje|amanha|proximo|proximos|horario|horarios|tem vaga|quanto custa|preco|valor|rqe|crm|medico|medica)\b/.test(said);
    const genericQuestion = explicit === "all" && said !== "julie_especialistas" && !/\b(especialistas?|especialidades|agendar|agendamento)\b/.test(said);
    let specialty = (genericQuestion && followup ? currentSpecialty : explicit) || (followup ? currentSpecialty : null);
    let found;
    // A newly published area need not be manually added to the intent aliases.
    // Only look up free-text specialty in an existing catalog conversation, never in human pause/support.
    if(lookupSpecialists && !specialty && currentSpecialty==="all" && response.kind==="unrecognized"){
      try{
        const all=await lookupSpecialists("all");
        specialty=reconhecerAreaPublicada(said,all);
        if(specialty)found=all.filter(p=>p.key===specialty);
      }catch{/* Unknown message remains silent on lookup failure. */}
    }
    if (lookupSpecialists && specialty && ["specialists","menu","consultation","unrecognized"].includes(response.kind)) {
      try { response = specialistReply(found||await lookupSpecialists(specialty), specialty); } catch { response = buttons("Não consegui consultar a agenda agora. Você pode tentar novamente ou falar com a equipe.","specialists_unavailable",[["julie_especialistas","Tentar novamente"],["julie_humano","Suporte humano"]]); }
    }
    // Hard quota per number. It also avoids loops with accidental inbound echoes.
    const previousWindow = new Date(row.window_started_at).getTime();
    const fresh = !Number.isFinite(previousWindow) || Date.now()-previousWindow > 15*60*1000;
    const used = fresh ? 0 : Number(row.reply_count || 0);
    // Count inbound messages even when we intentionally remain silent.
    // Otherwise a long ongoing exchange could appear idle and get a spurious menu.
    const touch=()=>pool.query("UPDATE julie_public_reception SET updated_at=now() WHERE phone_key=$1",[phoneKey]);
    if (!response.reply) { await touch(); return response; }
    const resuming = explicitMenu(said);
    if (used >= 20 && !(row.paused && resuming) && !["human_paused","human","support","urgent"].includes(response.kind)) { await touch(); return {kind:"rate_limited",reply:null}; }
    if (response.kind !== "human_paused" && response.kind !== "unsupported") {
      const updated=await pool.query(`UPDATE julie_public_reception SET
        paused=$2, window_started_at=CASE WHEN $3 THEN now() ELSE window_started_at END,
        reply_count=CASE WHEN $3 THEN 1 ELSE reply_count+1 END,
        last_specialty=CASE WHEN $4::text IS NOT NULL THEN $4 WHEN $5::boolean THEN NULL ELSE last_specialty END, greeted=true, updated_at=now(),
        last_control_at=CASE WHEN $6 OR $2 THEN now() ELSE last_control_at END
        WHERE phone_key=$1 AND (NOT paused OR $6)`,[phoneKey,!!response.pause,fresh, specialty && ["specialists","specialists_unavailable"].includes(response.kind) ? specialty : null,response.kind==="menu"||idle,resuming]);
      if(updated.rowCount===0) return {kind:"human_paused",reply:null,pause:true};
    }
    return response;
  }
  return {handle,pauseForHuman};
}
