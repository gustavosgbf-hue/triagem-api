import {test} from 'node:test';
import assert from 'node:assert/strict';
import {REPORT_SQL,validateAttribution,validateReportQuery} from './especialista-attribution.js';
import pg from 'pg';
test('restrict input to numeric resources and opt-in, never click or search ids',()=>{
 const a={source:'google_ads',campaign_id:'123',ad_group_id:'456',keyword_id:'kwd-789',consent:true};
 assert.ok(validateAttribution(a));
 for(const b of [{...a,keyword_id:'depressao'},{...a,email:'test@example.invalid'},{...a,campaign_id:'123;DROP'},{...a,consent:false},{...a,gclid:'abc'}])assert.equal(validateAttribution(b),null);
 assert.ok(validateReportQuery({campaign_id:'123',start:'2026-12-01',end:'2026-12-31'}));
 assert.equal(validateReportQuery({campaign_id:'123',start:'2026-12-01',end:'2027-03-01'}),null);
 assert.equal(validateReportQuery({campaign_id:'123',start:'2026-02-31',end:'2026-12-31'}),null);
});
test('real PostgreSQL isolated cohort counts unique paid requests, excludes canceled and suppresses tiny groups', {skip:!process.env.CJ_ATTRIB_TEST_PG},async()=>{
 const url=process.env.CJ_ATTRIB_TEST_PG;
 if(!url.startsWith('postgresql://127.0.0.1:')||!url.endsWith('/cj_attribution_test'))throw Error('Only local disposable database allowed');
 const db=new pg.Client({connectionString:url});await db.connect();
 try {
 await db.query(`BEGIN;
 CREATE TEMP TABLE solicitacoes_especialistas(id uuid PRIMARY KEY, ads_attribution jsonb,created_at timestamptz);
 CREATE TEMP TABLE agendamentos_especialistas(id serial PRIMARY KEY,v4_solicitacao_id uuid,valor_cobrado numeric,pagamento_status text,pagamento_confirmado_em timestamptz,status text);
 CREATE TEMP TABLE marketing_gasto_diario(canal text,campanha_id text,dia date,custo_centavos bigint);
 INSERT INTO solicitacoes_especialistas SELECT ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
 jsonb_build_object('source','google_ads','campaign_id','123','ad_group_id','456','keyword_id',CASE WHEN i<6 THEN 'kwd-789' ELSE 'kwd-999' END,'consent',true),'2026-12-20T15:00:00Z'
 FROM generate_series(1,6)i;
 INSERT INTO solicitacoes_especialistas VALUES('00000000-0000-4000-8000-000000000007',null,'2026-12-20T15:00:00Z');
 INSERT INTO agendamentos_especialistas(v4_solicitacao_id,valor_cobrado,pagamento_status,pagamento_confirmado_em,status) VALUES
 ('00000000-0000-4000-8000-000000000001',119.90,'confirmado','2026-12-22T15:00:00Z','confirmado'),
 ('00000000-0000-4000-8000-000000000001',119.90,'confirmado','2026-12-23T15:00:00Z','confirmado'),
 ('00000000-0000-4000-8000-000000000002',119.90,'confirmado','2026-12-22T15:00:00Z','cancelado'),
 ('00000000-0000-4000-8000-000000000003',119.90,'pendente',null,'pendente'),
 ('00000000-0000-4000-8000-000000000007',119.90,'confirmado','2026-12-22T15:00:00Z','confirmado');
 INSERT INTO marketing_gasto_diario VALUES('google_ads','123','2026-12-20',1000),('google_ads','123','2026-12-21',1000),('google_ads','999','2026-12-20',5000);`);
 const {rows}=await db.query(REPORT_SQL,['123','2026-12-01','2026-12-31']);
 assert.equal(rows.length,2);
 assert.deepEqual(rows[0],{nivel:'campanha',grupo:null,palavra:null,solicitacoes:6,pagos:1,bruto_centavos:'11990',gasto_centavos:'2000'});
 assert.deepEqual(rows[1],{nivel:'palavra',grupo:'456',palavra:'kwd-789',solicitacoes:5,pagos:1,bruto_centavos:'11990',gasto_centavos:null});
 const empty=await db.query(REPORT_SQL,['999','2026-12-01','2026-12-31']);assert.equal(empty.rows[0].pagos,0);
 await db.query('ROLLBACK');
 }finally{await db.end();}
});
