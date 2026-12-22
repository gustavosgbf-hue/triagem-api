// Código de acesso pelo celular (WhatsApp primeiro, SMS como alternativa, e-mail opcional).
// Funções puras e de envio, separadas do preload para poderem ser testadas.
//
// WhatsApp: usa a mesma conta da API oficial da Meta já configurada no Render
// (WHATSAPP_TOKEN e WHATSAPP_PHONE_NUMBER_ID). Código de acesso exige um modelo de
// mensagem da categoria AUTENTICAÇÃO aprovado no WhatsApp Manager; o nome dele vai em
// WHATSAPP_OTP_TEMPLATE (idioma em WHATSAPP_OTP_TEMPLATE_LANG, padrão pt_BR), e o canal só liga com
// WHATSAPP_OTP_ATIVO=1. Sem isso, o app continua com o e-mail.
// SMS: nenhum provedor contratado ainda; o canal só liga quando houver um (SMS_PROVIDER).

export const CANAIS_OTP = ['whatsapp', 'sms', 'email'];

export function canaisDisponiveis(env = process.env) {
  return {
    // Só liga com o modelo aprovado E a chave explícita (depois do teste real de envio).
    whatsapp: env.WHATSAPP_OTP_ATIVO === '1' && Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_OTP_TEMPLATE),
    sms: false, // ligar quando houver provedor (ver enviarCodigoSms)
    email: true,
  };
}

export function canalPedido(valor, env = process.env) {
  const canal = String(valor || '').trim().toLowerCase();
  if (!CANAIS_OTP.includes(canal)) return 'email';
  return canaisDisponiveis(env)[canal] ? canal : null;
}

/** Celular brasileiro de 10 ou 11 dígitos no formato internacional do WhatsApp (55 + DDD + número). */
export function telefoneInternacional(telefone) {
  const n = String(telefone || '').replace(/\D/g, '');
  const local = n.startsWith('55') && n.length >= 12 ? n.slice(2) : n;
  if (local.length < 10 || local.length > 11) return null;
  return `55${local}`;
}

export function mascararTelefone(telefone) {
  const n = String(telefone || '').replace(/\D/g, '').slice(-11);
  if (n.length < 10) return '';
  return `(${n.slice(0, 2)}) •••••-${n.slice(-4)}`;
}

/** O modelo oficial pode ter apenas o código no corpo; parâmetro de botão URL é legado e opcional. */
export function payloadWhatsappOtp({ telefone, codigo, template, idioma = 'pt_BR', buttonMode = 'none' }) {
  const to = telefoneInternacional(telefone);
  if (!to) throw new Error('Celular inválido para WhatsApp');
  if (!/^\d{6}$/.test(String(codigo))) throw new Error('Código inválido');
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: template,
      language: { code: idioma },
      components: [
        { type: 'body', parameters: [{ type: 'text', text: String(codigo) }] },
        ...(buttonMode === 'url' ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: String(codigo) }] }] : []),
      ],
    },
  };
}

export async function enviarCodigoWhatsapp({ telefone, codigo, env = process.env, fetchImpl = fetch }) {
  const payload = payloadWhatsappOtp({
    telefone,
    codigo,
    template: env.WHATSAPP_OTP_TEMPLATE,
    idioma: env.WHATSAPP_OTP_TEMPLATE_LANG || 'pt_BR',
    buttonMode: env.WHATSAPP_OTP_BUTTON_MODE === 'url' ? 'url' : 'none',
  });
  const resposta = await fetchImpl(`https://graph.facebook.com/v25.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const dados = await resposta.json().catch(() => ({}));
  if (!resposta.ok || !dados?.messages?.[0]?.id) {
    // Nunca registrar o código nem o número completo.
    const erro = new Error(`Falha ao enviar pelo WhatsApp (${resposta.status}${dados?.error?.code ? `, ${dados.error.code}` : ''})`);
    erro.canal = 'whatsapp';
    throw erro;
  }
  return dados.messages[0].id;
}

export async function enviarCodigoSms() {
  const erro = new Error('SMS ainda não configurado');
  erro.canal = 'sms';
  throw erro;
}

/**
 * Decide o que fazer quando o paciente pede o código pelo celular.
 * Regras para não duplicar pacientes nem permitir tomar a conta de outra pessoa:
 * - celular já cadastrado: código vai para esse celular;
 * - celular com atendimentos: o CPF informado precisa ser de um desses atendimentos;
 * - CPF já cadastrado com OUTRO celular: só entra pelo e-mail daquele cadastro.
 */
export function decidirAcessoPorTelefone({ pacientePorTelefone, temHistorico, cpfInformado, cpfConfereHistorico, pacientePorCpf, telefone }) {
  if (pacientePorTelefone) return { acao: 'enviar', paciente: pacientePorTelefone };
  if (!cpfInformado) return { acao: 'pedir_dados', precisaCpf: true };
  if (String(cpfInformado).length !== 11) return { acao: 'erro', status: 400, erro: 'CPF inválido' };
  if (temHistorico && !cpfConfereHistorico) {
    return { acao: 'erro', status: 403, erro: 'O CPF não confere com os dados dos atendimentos vinculados a este celular.' };
  }
  if (pacientePorCpf) {
    const telCadastro = String(pacientePorCpf.tel || '').replace(/\D/g, '').slice(-11);
    if (telCadastro && telCadastro !== String(telefone)) {
      return pacientePorCpf.email
        ? { acao: 'usar_email_do_cadastro', paciente: pacientePorCpf }
        : { acao: 'erro', status: 409, erro: 'Este CPF já tem cadastro com outro celular. Fale com o suporte para atualizar o número.' };
    }
    return { acao: 'enviar', paciente: pacientePorCpf };
  }
  return { acao: 'enviar', paciente: null };
}
