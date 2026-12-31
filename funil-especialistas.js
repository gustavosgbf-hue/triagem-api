// Funil anônimo da vitrine de especialistas: quem abriu, viu médico, clicou "Quero me consultar" e enviou.
// Sem dados pessoais: só etapa, área, médico (chave pública), origem e um id de sessão aleatório do navegador.
const ETAPAS = new Set(['area', 'medico', 'quero', 'enviou']);
const limpa = (v, n = 64) => String(v ?? '').replace(/[^\w\-.:]/g, '').slice(0, n);

export function registrarFunilEspecialistas(app, pool, rateLimit, textBody = (q, r, n) => n()) {
  let pronto;
  const garantir = () => (pronto ||= pool.query(`CREATE TABLE IF NOT EXISTS funil_especialistas (
    id bigserial PRIMARY KEY, criado_em timestamptz NOT NULL DEFAULT now(),
    sessao text NOT NULL, etapa text NOT NULL, area text, medico text, pagina text, origem text)`)
    .then(() => pool.query(`CREATE INDEX IF NOT EXISTS funil_esp_criado ON funil_especialistas (criado_em)`))
    .catch(e => { pronto = null; throw e; }));
  const rl = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
  app.post('/api/especialistas/funil', rl, textBody, async (req, res) => {
    try {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const etapa = limpa(b.etapa, 12), sessao = limpa(b.s, 40);
      if (!ETAPAS.has(etapa) || sessao.length < 8) return res.status(204).end();
      await garantir();
      await pool.query(`INSERT INTO funil_especialistas (sessao, etapa, area, medico, pagina, origem) VALUES ($1,$2,$3,$4,$5,$6)`,
        [sessao, etapa, limpa(b.area, 40) || null, limpa(b.medico, 60) || null, limpa(b.pagina, 40) || null, limpa(b.origem, 40) || null]);
      res.status(204).end();
    } catch { res.status(204).end(); }
  });
}
