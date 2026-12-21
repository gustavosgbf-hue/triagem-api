// Homologação fechada: nenhuma autorização é concedida pelo cliente.
import jwt from 'jsonwebtoken';
const digits = v => String(v || '').replace(/\D/g, '');
const phone = v => { const n = digits(v); return n.length === 13 && n.startsWith('55') ? n.slice(2) : n; };
export function criarGateReviewEspecialistas({poolFn, env = process.env}){
  return async (req,res,next) => {
    res.set('Cache-Control','no-store, private');
    if (env.ESPECIALISTAS_REVIEW_ENABLED !== '1') return res.status(404).json({ok:false});
    let id;
    try {
      const raw = String(req.headers.authorization || '');
      if (!/^Bearer /i.test(raw) || !env.JWT_SECRET) throw Error('auth');
      const decoded = jwt.verify(raw.slice(7),env.JWT_SECRET,{algorithms:['HS256']});
      id = Number(decoded.id);
      if (decoded.tipo !== 'paciente' || !Number.isSafeInteger(id) || id <= 0) throw Error('auth');
    } catch { return res.status(401).json({ok:false}); }
    try {
      const {rows} = await poolFn().query('SELECT id,nome,tel FROM pacientes WHERE id=$1 LIMIT 1',[id]);
      const p = rows[0];
      const reviewId = Number(env.APP_REVIEW_PATIENT_ID || '5');
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0 || id !== reviewId || !p || Number(p.id)!==id || phone(p.tel)!==phone(env.APP_REVIEW_PHONE || '98900000000')) return res.status(403).json({ok:false});
      req.reviewEspecialistas = true;
      return next();
    } catch { return res.status(503).json({ok:false}); }
  };
}
