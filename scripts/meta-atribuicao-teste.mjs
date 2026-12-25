// Teste da descriptografia do Install Referrer da Meta, SOMENTE LEITURA.
// Não grava nada (transação READ ONLY), não chama a Meta e imprime só contagens agregadas por campanha.
// A chave e a URL do banco vêm do ambiente e nunca são impressas.
//
// Uso:  META_INSTALL_REFERRER_KEY=... DATABASE_URL=... node scripts/meta-atribuicao-teste.mjs
import pg from "pg";
import { chaveValida, interpretarReferrer } from "../meta-atribuicao.js";

const chave = process.env.META_INSTALL_REFERRER_KEY;
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL ausente"); process.exit(1); }
console.log("Chave presente:", !!chave, "| formato válido:", chaveValida(chave));
if (!chaveValida(chave)) process.exit(1);

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === "0" ? false : { rejectUnauthorized: false } });
const c = await pool.connect();
try {
  await c.query("BEGIN TRANSACTION READ ONLY");
  const inst = (await c.query(`SELECT install_id, raw_referrer FROM app_attributions WHERE utm_source IN ('apps.facebook.com','apps.instagram.com')`)).rows;
  const pagos = (await c.query(
    `SELECT app_install_id, customer_type, tipo, COALESCE(valor_recebido_centavos, valor_cobrado_centavos, 0) v
       FROM fila_atendimentos
      WHERE app_install_id IS NOT NULL AND pagamento_confirmado_em IS NOT NULL
        AND COALESCE(pagamento_metodo,'') NOT IN ('beta_test','admin_manual') AND COALESCE(pagamento_status,'') <> 'isento_admin'`)).rows;
  const iniciou = new Set((await c.query(`SELECT DISTINCT app_install_id FROM fila_atendimentos WHERE app_install_id IS NOT NULL`)).rows.map(r => r.app_install_id));
  await c.query("ROLLBACK");

  const status = {}, camp = new Map();
  for (const r of inst) {
    const x = interpretarReferrer(r.raw_referrer, chave);
    status[x.status] = (status[x.status] || 0) + 1;
    if (x.status !== "ok") continue;
    const k = `${x.campanha_nome || "?"} › ${x.conjunto_nome || "?"} › ${x.anuncio_nome || "?"}`;
    const a = camp.get(k) || { instalacoes: 0, iniciaram: 0, pagantes_novos: 0, pagamentos: 0, receita: 0 };
    a.instalacoes++; if (iniciou.has(r.install_id)) a.iniciaram++;
    const p = pagos.filter(z => z.app_install_id === r.install_id);
    if (p.some(z => z.customer_type === "new")) a.pagantes_novos++;
    a.pagamentos += p.length; a.receita += p.reduce((s, z) => s + Number(z.v), 0);
    camp.set(k, a);
  }
  console.log("Instalações Meta:", inst.length, "| resultado:", status);
  console.table([...camp].sort((a, b) => b[1].instalacoes - a[1].instalacoes).map(([k, a]) => ({ "campanha › conjunto › anúncio": k, ...a, receita: (a.receita / 100).toFixed(2) })));
} finally { c.release(); await pool.end(); }
