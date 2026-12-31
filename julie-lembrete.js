// Julie: um único lembrete para quem demonstrou interesse (consulta ou renovação) e parou sem concluir.
// Mensagem livre só dentro da janela de 24h do WhatsApp (contada da última mensagem da pessoa).
// Regras: 2h a 20h depois da última interação, das 8h às 21h (Fortaleza), no máximo 1 a cada 7 dias,
// nunca com conversa pausada para a equipe, nunca para quem pediu PARAR, nunca para quem já começou/pagou.
import { JULIE_PUBLIC_LINKS } from './julie-public.js';

export const INTENCOES_LEMBRETE = new Set(['consultation', 'whatsapp_not_ready', 'site', 'renewal']);

function comUtm(url) {
  try { const u = new URL(url); u.searchParams.set('utm_source', 'julie'); u.searchParams.set('utm_medium', 'whatsapp'); u.searchParams.set('utm_campaign', 'lembrete'); return u.toString(); }
  catch { return url; }
}

export function mensagemLembrete(kind) {
  if (kind === 'renewal') return {
    type: 'interactive', interactive: { type: 'cta_url',
      body: { text: 'Oi! Aqui é a Julie, da ConsultaJá24h. Vi que você queria renovar sua receita e não deu tempo de terminar. Se ainda precisar, é só tocar abaixo: você envia a receita anterior e um médico avalia o seu caso.\n\nSe não precisar mais, pode ignorar. Para não receber lembretes, envie PARAR.' },
      action: { name: 'cta_url', parameters: { display_text: 'Renovar receita', url: comUtm(JULIE_PUBLIC_LINKS.renewal) } } },
  };
  return {
    type: 'interactive', interactive: { type: 'cta_url',
      body: { text: 'Oi! Aqui é a Julie, da ConsultaJá24h. Vi que você começou a ver a consulta e não deu tempo de terminar. Se ainda precisar, um médico atende você por chat, por R$ 49,90, sem sair de casa.\n\nSe não precisar mais, pode ignorar. Para não receber lembretes, envie PARAR.' },
      action: { name: 'cta_url', parameters: { display_text: 'Começar consulta', url: comUtm(JULIE_PUBLIC_LINKS.consultation) } } },
  };
}

export function horarioPermitido(date = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Fortaleza', hour: '2-digit', hour12: false }).format(date));
  return h >= 8 && h < 21;
}

export function createJulieLembrete(pool, { enabled = false, send, now = () => new Date(), scanMs = 5 * 60000 } = {}) {
  let schema, busy = false;
  const ensure = () => {
    if (!schema) schema = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS julie_lembretes (
        phone_key text PRIMARY KEY, recipient text NOT NULL, kind text NOT NULL,
        intent_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz, status text, provider_id text,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
    })().catch(e => { schema = null; throw e; });
    return schema;
  };
  // Chamado depois de cada resposta da recepção. Só guarda intenção de compra.
  async function registrar(phoneKey, recipient, kind) {
    if (!INTENCOES_LEMBRETE.has(kind) || !phoneKey || !recipient) return;
    await ensure();
    await pool.query(`INSERT INTO julie_lembretes (phone_key,recipient,kind,intent_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (phone_key) DO UPDATE SET recipient=excluded.recipient, kind=excluded.kind, intent_at=now(), updated_at=now()`,
      [phoneKey, recipient, kind]);
  }
  async function enviarPendentes() {
    if (!enabled || !send || busy || !horarioPermitido(now())) return { sent: 0 };
    busy = true;
    let sent = 0;
    try {
      await ensure();
      // Tabelas de outros módulos podem ainda não existir (são criadas no primeiro uso).
      const ex = await pool.query(`SELECT to_regclass('julie_wa_sessions') IS NOT NULL AS s, to_regclass('julie_marketing_consent') IS NOT NULL AS c`);
      const temSessoes = !!ex.rows[0]?.s, temConsent = !!ex.rows[0]?.c;
      const { rows } = await pool.query(`
        SELECT l.phone_key, l.recipient, l.kind
          FROM julie_lembretes l
          JOIN julie_public_reception r ON r.phone_key = l.phone_key
         WHERE r.paused = false
           AND r.updated_at <= l.intent_at + interval '2 minutes'
           AND r.updated_at BETWEEN now() - interval '20 hours' AND now() - interval '2 hours'
           AND (l.sent_at IS NULL OR l.sent_at < now() - interval '7 days')
           ${temConsent ? `AND NOT EXISTS (SELECT 1 FROM julie_marketing_consent c WHERE c.phone_key = l.phone_key AND c.allowed = false)` : ''}
           ${temSessoes ? `AND NOT EXISTS (SELECT 1 FROM julie_wa_sessions s WHERE s.phone_key = l.phone_key
                            AND s.updated_at > l.intent_at - interval '1 hour')` : ''}
           AND NOT EXISTS (SELECT 1 FROM fila_atendimentos f WHERE f.criado_em > l.intent_at - interval '1 hour'
                            AND length(regexp_replace(coalesce(f.tel,''),'\\D','','g')) >= 8
                            AND right(regexp_replace(coalesce(f.tel,''),'\\D','','g'), 8) = right(l.phone_key, 8))
         ORDER BY l.intent_at LIMIT 20`);
      for (const row of rows) {
        // Reserva antes de enviar para nunca mandar duas vezes.
        const claim = await pool.query(`UPDATE julie_lembretes SET sent_at=now(), status='claimed', updated_at=now()
          WHERE phone_key=$1 AND (sent_at IS NULL OR sent_at < now() - interval '7 days') RETURNING phone_key`, [row.phone_key]);
        if (!claim.rowCount) continue;
        let status = 'failed', providerId = null;
        try { providerId = await send(row.recipient, mensagemLembrete(row.kind)); status = 'sent'; sent++; }
        catch (e) { status = 'failed:' + String(e?.message || e?.name || 'erro').slice(0, 60); }
        await pool.query(`UPDATE julie_lembretes SET status=$2, provider_id=$3, updated_at=now() WHERE phone_key=$1`, [row.phone_key, status, providerId]);
      }
      if (sent) console.info('[JULIE_LEMBRETE] enviados', { sent });
      return { sent };
    } finally { busy = false; }
  }
  function start() {
    if (!enabled) return;
    const t = setInterval(() => enviarPendentes().catch(e => console.warn('[JULIE_LEMBRETE] falhou', e?.code || e?.name, String(e?.message || '').slice(0, 120))), scanMs);
    t.unref?.();
  }
  return { registrar, enviarPendentes, start };
}
