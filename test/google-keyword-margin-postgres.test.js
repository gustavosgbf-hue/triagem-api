import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import {AGGREGATE_SQL} from "../google-keyword-margin.js";

test("Postgres isolado: primeira compra, janela, estorno e margem estimada", {skip:!process.env.CJ24_KEYWORD_TEST_PG},async()=>{
 const db=new pg.Client({connectionString:process.env.CJ24_KEYWORD_TEST_PG});
 await db.connect();
 try {
  await db.query("BEGIN");
  await db.query("CREATE TEMP TABLE fila_atendimentos(id integer,ads_gclid text,pagamento_confirmado_em timestamptz); CREATE TEMP TABLE consulta_margem(atendimento_id integer,contribuicao_centavos int,bruto_centavos int,reembolso_centavos int,completo bool,taxa_gateway_centavos int,imposto_centavos int,gateway text,metodo text,repasse_centavos int,encerrado_em timestamptz,pendencias text)");
  await db.query(`INSERT INTO fila_atendimentos VALUES
    (1,'click-a','2026-12-20T14:00:00Z'),(2,'click-a','2026-12-22T14:00:00Z'),
    (3,'click-b','2026-12-28T00:00:00Z'),(4,'click-c','2026-12-22T14:00:00Z'),
    (5,'click-d','2026-12-20T14:00:00Z'),(6,'click-e','2026-12-20T14:00:00Z'),
    (7,'click-a-before','2026-12-19T14:00:00Z'),(8,'click-a-before','2026-12-22T14:00:00Z')`);
  await db.query(`INSERT INTO consulta_margem VALUES
    (1,2245,4990,0,false,238,NULL,'stripe','cartao',2745,'2026-12-20T15:00:00Z','imposto_nao_configurado'),
    (2,4990,4990,0,true,0,0,'stripe','cartao',0,'2026-12-22T15:00:00Z',''),
    (3,4990,4990,0,true,0,0,'stripe','cartao',0,'2026-12-28T01:00:00Z',''),
    (4,2000,4990,0,false,NULL,NULL,'desconhecido','desconhecido',2990,'2026-12-22T15:00:00Z',''),
    (5,-238,4990,4990,true,238,0,'stripe','cartao',0,'2026-12-20T15:00:00Z',''),
    (6,4990,4990,0,true,100,100,'pix','pix',0,'2026-12-20T15:00:00Z','repasse_estimado_regra_atual')`);
  const clicks=['click-a','click-b','click-c','click-d','click-e','click-a-before'].map(gclid=>({gclid,dia:'2026-12-20',campaign_id:'1',group_id:'2',keyword_id:'5'}));
  const {rows}=await db.query(AGGREGATE_SQL,[JSON.stringify(clicks),"America/Fortaleza"]);
  assert.equal(rows.length,3);
  const kw=rows.find(r=>r.nivel==="palavra");
  // a, c, d, e: one purchase each; late b and prior first purchase excluded.
  assert.equal(kw.pagamentos,4);
  assert.equal(kw.estimaveis,2);
  assert.equal(kw.confirmadas,1);
  assert.equal(Number(kw.margem_min),2245-238-Math.round(4990*0.16)-238-238);
  assert.equal(Number(kw.margem_max),2245-238-Math.round(4990*0.13)-238-238);
  assert.equal(JSON.stringify(rows).includes("click-a"),false);
 }finally{await db.query("ROLLBACK");await db.end()}
});
