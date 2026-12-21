// Julie's server-only routing hints. Phone possession NEVER grants access to patient data.
// Relationships follow the existing clinic contract: patient CPF, paying CPF and patient account.
const digits = value => String(value ?? '').replace(/\D/g, '');
export function phoneVariants(value) {
  const d = digits(value);
  if (!/^55\d{2}(?:9\d{8}|[2-9]\d{7})$/.test(d)) return [];
  const local = d.slice(2);
  const short = local.length === 11 ? local.slice(0,2)+local.slice(3) : local;
  return [...new Set([short,short.slice(0,2)+'9'+short.slice(2), '5'+short])];
}
export function classifyJulieLinks(rows) {
  if (!rows.length) return { kind: 'unknown', blockAI: false, verified: false };
  // Do not infer relationships from telephone alone; only explicit payer/account links.
  const validCPF = x => /^\d{11}$/.test(digits(x));
  const owners = rows.filter(r => validCPF(r.payer_cpf) || validCPF(r.patient_cpf));
  const ownerIds = new Set(rows.map(r => r.account_id).filter(x => x !== null && x !== undefined).map(String));
  const payerCpfs = new Set(owners.map(r=>digits(r.payer_cpf || r.patient_cpf)).filter(validCPF));
  const allAccountLinked = ownerIds.size === 1 && rows.every(r => r.account_id != null && String(r.account_id) === [...ownerIds][0]);
  const allPayerLinked = payerCpfs.size === 1 && owners.length === rows.length && ownerIds.size <= 1;
  const known = rows.length <= 50 && (allAccountLinked || allPayerLinked);
  const active = rows.some(r => r.status === 'assumido' &&
    (!r.assumido_em || (Number.isFinite(Date.parse(r.assumido_em)) && Date.now() - Date.parse(r.assumido_em) < 72 * 60 * 60 * 1000)));
  return { kind: known ? 'linked' : 'ambiguous', blockAI: active, verified: false,
    // No IDs, names, CPF or clinical data leave this resolver until identity verification.
    patientChoiceRequired: known && new Set(rows.map(r=>digits(r.patient_cpf))).size > 1,
    count: rows.length };
}
export async function resolveJulieIdentity(pool, sender) {
  const variants = phoneVariants(sender);
  if (!variants.length) return { kind: 'unknown', blockAI: false, verified: false };
  const result = await pool.query(`SELECT status,assumido_em,
    regexp_replace(coalesce(cpf,''),'[^0-9]','','g') AS patient_cpf,
    regexp_replace(coalesce(pagador_cpf,''),'[^0-9]','','g') AS payer_cpf,
    conta_paciente_id AS account_id
    FROM fila_atendimentos
    WHERE RIGHT(regexp_replace(COALESCE(tel,''), '\\D', '', 'g'), 11) = ANY($1::text[])
    ORDER BY (status='assumido') DESC NULLS LAST, criado_em DESC NULLS LAST LIMIT 51`,
    [variants]);
  return classifyJulieLinks(result.rows);
}
