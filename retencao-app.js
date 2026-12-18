// Telemetria de retenção do app (pedido de avaliação nas lojas e pedido de permissão de avisos).
// Sem dados pessoais: só um id aleatório da instalação, a plataforma, a origem e o atendimento.
// Importante: "review_prompt_requested" significa que o app PEDIU ao sistema para mostrar a janela
// da loja. Apple e Google não informam se a janela apareceu nem se o paciente avaliou.

export const RETENCAO_EVENTOS = new Set([
  'review_prompt_requested',   // app chamou requestReview() (tentativa, não avaliação)
  'review_prompt_unavailable', // loja indisponível no aparelho; nada foi pedido
  'review_store_page_opened',  // paciente abriu a página da loja pelo perfil (também não é avaliação)
  'consent_prompt_shown',      // cartão de permissão de avisos apareceu
  'consent_prompt_accepted',   // paciente tocou em "Sim"
  'consent_prompt_dismissed',  // paciente tocou em "Agora não" (não é recusa registrada)
]);

export const RETENCAO_PLATAFORMAS = new Set(['ios', 'android']);

export const RETENCAO_ORIGENS = new Set([
  'pos_encerramento', // consulta acabou com o app aberto
  'retorno_7d',       // paciente reabriu o app até 7 dias depois da consulta
  'paciente_antigo',  // inclusão gradual de quem consultou antes da funcionalidade
  'perfil',           // botão voluntário no perfil
]);

const ID_RE = /^[A-Za-z0-9._~-]{8,160}$/;

/** Valida o corpo e devolve o registro a gravar, ou { erro }. Função pura, testável. */
export function normalizarEventoRetencao(body = {}, agora = new Date()) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const evento = String(src.event_name || '').trim().slice(0, 80);
  if (!RETENCAO_EVENTOS.has(evento)) return { erro: 'evento_invalido' };
  const plataforma = String(src.platform || '').trim().toLowerCase();
  if (!RETENCAO_PLATAFORMAS.has(plataforma)) return { erro: 'plataforma_invalida' };
  const installId = String(src.install_id || '').trim().slice(0, 160);
  if (!ID_RE.test(installId)) return { erro: 'install_id_invalido' };
  const origem = String(src.origem || '').trim();
  if (!RETENCAO_ORIGENS.has(origem)) return { erro: 'origem_invalida' };
  const atendimentoId = Number.parseInt(String(src.atendimento_id ?? ''), 10);
  const atendimento = Number.isSafeInteger(atendimentoId) && atendimentoId > 0 ? atendimentoId : null;
  const bruto = new Date(String(src.captured_at || ''));
  // Aceita o horário do aparelho só se for plausível (até 3 dias atrás, até 10 min no futuro).
  const plausivel = !Number.isNaN(bruto.getTime())
    && bruto.getTime() <= agora.getTime() + 10 * 60 * 1000
    && bruto.getTime() >= agora.getTime() - 3 * 24 * 60 * 60 * 1000;
  const capturadoEm = (plausivel ? bruto : agora).toISOString();
  const versaoApp = String(src.app_version || '').trim().slice(0, 30) || undefined;
  // Uma linha por evento, instalação, origem, atendimento e minuto: reenvios não duplicam.
  const chave = [evento, installId, origem, atendimento || '', capturadoEm.slice(0, 16)].join(':');
  return {
    evento,
    installId,
    atendimentoId: atendimento,
    capturadoEm,
    chave,
    metadata: { platform: plataforma, origem, app_version: versaoApp },
  };
}

export function registrarRotaRetencao(app, { pool, rateLimiter, sha256Hex, schemaReady }) {
  app.post('/api/tracking/app-retention-event', rateLimiter, async (req, res) => {
    try {
      let body = req.body;
      if (typeof body === 'string' && body.length <= 4096) body = JSON.parse(body);
      const r = normalizarEventoRetencao(body);
      if (r.erro) return res.status(400).json({ ok: false, error: r.erro });
      await schemaReady;
      await pool.query(
        `INSERT INTO app_attribution_events (event_key,event_name,install_id,atendimento_id,metadata,captured_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)
         ON CONFLICT (event_key) DO NOTHING`,
        [sha256Hex(r.chave), r.evento, r.installId, r.atendimentoId, JSON.stringify(r.metadata), r.capturadoEm],
      );
      return res.json({ ok: true });
    } catch (e) {
      console.warn('[APP-RETENCAO] Falha ao registrar evento:', e.message);
      return res.status(400).json({ ok: false, error: 'payload_invalido' });
    }
  });
}

/** Versões do texto do consentimento de avisos. v1: chave "Novidades e ofertas" no perfil. */
export const VERSOES_CONSENTIMENTO = new Set(['v1', 'v2']);
export function versaoConsentimento(valor) {
  const v = String(valor || '').trim();
  return VERSOES_CONSENTIMENTO.has(v) ? v : 'v1';
}
