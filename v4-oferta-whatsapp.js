// Julie: avisa no WhatsApp a paciente (só telefone) que o especialista reservou um horário.
// Mensagem iniciada pela empresa exige template aprovado na Meta. Sem chave ligada ou sem template aprovado,
// devolve false e o fluxo cai no aviso manual para o admin.
import { normalizeJuliePhone } from './julie-postcare.js';

export const TEMPLATE_OFERTA = 'cj24_horario_especialista_v1';

export function makeOfertaWhatsapp({ enabled = false, token, phoneId, accountId, fetchFn = fetch, cacheMs = 10 * 60000, now = Date.now } = {}) {
  const configured = !!(enabled && token && phoneId && accountId);
  let cache = { at: 0, ok: false };
  async function templateAprovado() {
    if (now() - cache.at < cacheMs) return cache.ok;
    let ok = false;
    try {
      const r = await fetchFn(`https://graph.facebook.com/v25.0/${encodeURIComponent(accountId)}/message_templates?fields=name,status,language&name=${TEMPLATE_OFERTA}&limit=20`,
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      const d = r.ok ? await r.json().catch(() => ({})) : {};
      ok = !!d.data?.some(t => t.name === TEMPLATE_OFERTA && t.status === 'APPROVED' && t.language === 'pt_BR');
    } catch { ok = false; }
    cache = { at: now(), ok };
    return ok;
  }
  async function enviar({ telefone, primeiro, medico, quando, ate, token: ofertaToken }) {
    if (!configured) return false;
    const to = normalizeJuliePhone(telefone);
    if (!to || !ofertaToken) return false;
    if (!(await templateAprovado())) return false;
    const txt = v => String(v ?? '').replace(/[\n\t]+/g, ' ').replace(/ {4,}/g, ' ').slice(0, 120) || '-';
    try {
      const r = await fetchFn(`https://graph.facebook.com/v25.0/${encodeURIComponent(phoneId)}/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp', to, type: 'template',
          template: {
            name: TEMPLATE_OFERTA, language: { code: 'pt_BR' },
            components: [
              { type: 'body', parameters: [txt(primeiro || 'tudo bem'), txt(medico), txt(quando), txt(ate)].map(text => ({ type: 'text', text })) },
              { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: ofertaToken }] },
            ],
          },
        }),
        signal: AbortSignal.timeout(12000),
      });
      const d = await r.json().catch(() => ({}));
      return !!(r.ok && d.messages?.[0]?.id);
    } catch { return false; }
  }
  enviar.configured = configured;
  return enviar;
}

// Texto para cadastrar o template na Meta (categoria UTILITY, pt_BR). Botão de URL com sufixo dinâmico.
export const TEMPLATE_OFERTA_META = {
  name: TEMPLATE_OFERTA, language: 'pt_BR', category: 'UTILITY',
  components: [
    { type: 'BODY', text: 'Olá, {{1}}! Aqui é da ConsultaJá24h. {{2}} reservou um horário para sua consulta por chat: {{3}} (Brasília). Para confirmar, preencha seus dados e faça o pagamento até {{4}}. Se não quiser mais, é só ignorar.',
      example: { body_text: [['Ana', 'Dr. Exemplo', '30/12/2026 18:00', '30/12/2026 16:00']] } },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Confirmar horário', url: 'https://consultaja24h.com.br/especialistas/confirmar/?t={{1}}', example: ['abc'] }] },
  ],
};
