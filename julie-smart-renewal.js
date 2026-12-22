// Read-only first stage. Never expose clinical history before patient authentication.
import jwt from 'jsonwebtoken';
export const renewalHistorySql = `SELECT f.id, f.renovacao_receita_pronta_em AS completed_at
FROM fila_atendimentos f JOIN pacientes p ON p.id=$1
WHERE f.tipo='renovacao_digital' AND f.pagamento_status='confirmado'
AND f.status='encerrado' AND f.renovacao_receita_pronta_em IS NOT NULL
AND COALESCE(f.reembolso_status,'')=''
AND length(regexp_replace(COALESCE(p.cpf,''),'[^0-9]','','g'))=11
AND regexp_replace(COALESCE(f.cpf,''),'[^0-9]','','g')=regexp_replace(p.cpf,'[^0-9]','','g')
AND f.conta_paciente_id::text=p.id::text
ORDER BY f.renovacao_receita_pronta_em DESC LIMIT 20`;
export function installSmartRenewal(app,pool,{enabled=false,secret}={}) {
  app.get('/api/paciente/smart-renewal/history',async(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!enabled || !secret) return res.sendStatus(404);
    let id;
    try {
      const m=String(req.headers.authorization||'').match(/^Bearer (\S+)$/i);
      if(!m) throw Error('auth');
      const claims=jwt.verify(m[1],secret,{algorithms:['HS256']});
      id=Number(claims.id);
      if(claims.tipo!=='paciente'||!Number.isSafeInteger(id)||id<=0||!claims.exp) throw Error('auth');
    } catch {return res.status(401).json({ok:false,error:'Entre na sua conta para continuar.'});}
    try {
      const {rows}=await pool.query(renewalHistorySql,[id]);
      return res.json({ok:true,pedidos:rows.map(r=>({id:r.id,completed_at:r.completed_at})),valorCentavos:5990});
    } catch {return res.status(503).json({ok:false,error:'Histórico temporariamente indisponível.'});}
  });
}
