import jwt from 'jsonwebtoken';

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
const SCOPE = 'renovacao_endereco_residencial';
export function issueRenewalAddressToken(id, secret) {
  return jwt.sign({ tipo: SCOPE, id: Number(id) }, secret, { algorithm: 'HS256', expiresIn: '48h' });
}
export function addressTokenOwns(token, id, secret) {
  try {
    const c = jwt.verify(token, secret, { algorithms: ['HS256'] });
    return c.tipo === SCOPE && Number.isSafeInteger(c.id) && c.id > 0 && c.id === Number(id);
  } catch { return false; }
}
export function normalizeResidentialAddress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = (key, max) => typeof raw[key] === 'string' && raw[key].length <= max
    ? raw[key].trim().replace(/\s+/g, ' ') : '';
  const cep = clean('cep', 12).replace(/\D/g, '');
  const rua = clean('rua', 140), numero = clean('numero', 20), bairro = clean('bairro', 100);
  const cidade = clean('cidade', 100), uf = clean('uf', 2).toUpperCase(), complemento = clean('complemento', 100);
  if (!/^\d{8}$/.test(cep) || !rua || !numero || !bairro || !cidade || !UFS.has(uf)) return null;
  return [rua + ', ' + numero + (complemento ? ' · ' + complemento : ''), bairro, cidade + '/' + uf, 'CEP ' + cep].join(' · ');
}
export function installRenewalAddress(app, pool, { secret, enabled, rateLimit }) {
  app.post('/api/renovacao/:id/endereco-residencial', rateLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled || !secret) return res.sendStatus(404);
    const id = Number(req.params.id);
    const token = String(req.headers.authorization || '').match(/^Bearer (\S+)$/i)?.[1];
    if (!Number.isSafeInteger(id) || id <= 0 || !token || !addressTokenOwns(token, id, secret)) return res.sendStatus(404);
    const endereco = normalizeResidentialAddress(req.body?.endereco);
    if (!endereco) return res.status(400).json({ok:false,error:'Confira todos os campos do endereço.'});
    try {
      // Atomic, one-time, paid digital order only. Never mutate shipping or payment state.
      const update = await pool.query(`UPDATE fila_atendimentos
         SET questionario = (CASE WHEN jsonb_typeof(questionario)='object' THEN questionario ELSE '{}'::jsonb END)
              || jsonb_build_object('endereco_residencial', $2::text)
       WHERE id=$1 AND tipo='renovacao_digital' AND pagamento_status='confirmado'
         AND status IN ('aguardando','assumido')
         AND COALESCE(questionario->>'endereco_residencial','')=''
       RETURNING id`, [id, endereco]);
      if (update.rowCount) return res.json({ok:true});
      // Support repeated identical submissions without overwriting a saved address.
      const {rows} = await pool.query(`SELECT questionario->>'endereco_residencial' AS endereco FROM fila_atendimentos
         WHERE id=$1 AND tipo='renovacao_digital' AND pagamento_status='confirmado'`, [id]);
      if (rows[0]?.endereco === endereco) return res.json({ok:true});
      return res.status(409).json({ok:false,error:'Não foi possível atualizar este pedido. Fale com nossa equipe se precisar alterar o endereço.'});
    } catch {
      return res.status(503).json({ok:false,error:'Não foi possível salvar o endereço agora.'});
    }
  });
}
