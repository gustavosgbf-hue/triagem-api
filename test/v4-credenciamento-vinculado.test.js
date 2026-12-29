import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import { registrarOnboardingEspecialistaV4 } from '../v4-onboarding-especialista.js';
import { registrarCredenciamentoV4 } from '../v4-credenciamento.js';

// Exercita as rotas HTTP reais com um banco/scheme descartável. Nunca usa DATABASE_URL.
const conn = process.env.V4_VINCULO_TEST_DB;
test('PostgreSQL isolado: editar credenciamento do médico vinculado sem liberar duplicação ou trocar identidade', { skip: !conn }, async () => {
  const url = new URL(conn);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/cj24_test_v4_vinculado');
  const schema = 'v4_test_' + randomUUID().replaceAll('-', '');
  const isolated = new pg.Pool({ connectionString: conn });
  await isolated.query('CREATE SCHEMA ' + schema);
  const pool = new pg.Pool({ connectionString: conn, options: '-c search_path=' + schema });
  let server, sent = [];
  try {
    await pool.query(`CREATE TABLE medicos(id serial primary key,nome text,nome_exibicao text,email text,senha_hash text,crm text,uf text,ativo boolean,status text,status_online boolean,precisa_trocar_senha boolean,cpf_medico text,data_nascimento_medico date);
      CREATE TABLE especialistas(id serial primary key,nome text,nome_exibicao text,email text,crm text,uf text,rqe text,especialidade text,valor_consulta numeric,bio text,foto_url text,ativo boolean,visivel boolean,disponibilidade jsonb,v4_config jsonb,precisa_trocar_senha boolean,senha_hash text,senha_reset_hash text,senha_reset_expira_em timestamptz,senha_reset_solicitado_em timestamptz,senha_reset_tentativas integer default 0,cpf_medico text,data_nascimento_medico date);`);
    const app = express();
    app.use(express.json());
    const checkAdmin = (req,res,next) => req.get('x-test-admin') === 'ok' ? next() : res.sendStatus(403);
    const sendMail = async o => { sent.push(o); return true; };
    registrarOnboardingEspecialistaV4(app, { pool, checkAdmin, sendMail, medicoBloqueado:()=>false, env:{ ESPECIALISTAS_V4_ONBOARDING_LIBERADO:'1' } });
    registrarCredenciamentoV4(app, { pool, checkAdmin, sendMail, authEspecialista:(_q,r)=>r.sendStatus(401), config:()=>({chatCentavos:11990,videoCentavos:19990,chatImediatoCentavos:12990,videoImediatoCentavos:21990,repassePercentual:70}) });
    server = await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (method,path,body,admin=true) => {
      const r = await fetch(base+path,{method,headers:{'content-type':'application/json',...(admin?{'x-test-admin':'ok'}:{})},body:JSON.stringify(body)});
      return {status:r.status,d:await r.json().catch(()=>({}))};
    };
    const b={nome:'Médico Fictício',nome_exibicao:'Dr. Fictício',email:'ficticio@example.invalid',crm:'34038',uf:'PR',rqe:'23449',especialidade:'ortopedia',confirmado_cfm:true,contrato_modo:'externo',modalidades:['chat']};
    const link = {especialidade:b.especialidade,crm:b.crm,uf:b.uf,rqe:b.rqe,confirmado_cfm:true,contrato_assinado:true};
    const [src] = (await pool.query("INSERT INTO medicos(nome,nome_exibicao,email,senha_hash,crm,uf,ativo,status,status_online,precisa_trocar_senha) VALUES($1,$2,$3,'fixture-hash',$4,$5,false,'pendente',false,false) RETURNING id",[b.nome,b.nome_exibicao,b.email,b.crm,b.uf])).rows;
    const credPath='/api/admin/especialistas/v4/credenciamento';
    const linked = await call('PATCH','/api/admin/medico/'+src.id+'/v4-vincular-especialista',link);
    assert.equal(linked.status,200);
    const id = linked.d.especialista.id;
    assert.equal(linked.d.especialista.v4_config.contratoModo,'externo');
    assert.equal(linked.d.especialista.visivel,false);
    const originalDate = linked.d.especialista.v4_config.contratoConfirmadoEm;
    // Legado: antes da correção o vínculo tinha contrato confirmado mas nenhum modo.
    await pool.query("UPDATE especialistas SET v4_config=v4_config-'contratoModo' WHERE id=$1",[id]);
    let r = await call('POST',credPath,{...b,id,contrato_modo:undefined,bio:'Bio atualizada',concluir:true});
    assert.equal(r.status,200,JSON.stringify(r.d));
    assert.equal(r.d.especialista.contrato_modo,'externo');
    assert.equal(r.d.especialista.tem_acesso,true);
    assert.equal(r.d.especialista.visivel,false);
    assert.equal(r.d.convite,null);
    assert.equal(sent.length,0);
    const row=(await pool.query('SELECT * FROM especialistas WHERE id=$1',[id])).rows[0];
    assert.equal(row.v4_config.contratoConfirmadoEm,originalDate);
    assert.equal(row.senha_hash,'fixture-hash');
    assert.deepEqual(row.disponibilidade,[]);
    assert.equal(row.bio,'Bio atualizada');
    assert.equal(row.v4_origem_medico_id,src.id);
    assert.equal((await call('POST',credPath,{...b,id,bio:'Segunda edição'})).status,200);
    assert.equal((await call('POST',credPath,{...b})).status,409,'novo cadastro duplicado deve falhar');
    for (const patch of [{email:'novo@example.invalid'},{crm:'99999'},{uf:'SP'},{rqe:'99999'},{especialidade:'psiquiatria'}]) {
      assert.equal((await call('POST',credPath,{...b,id,...patch})).status,409,'identidade alterada deve falhar');
    }
    assert.equal((await call('POST',credPath,{...b,id},false)).status,403);
    await pool.query("UPDATE medicos SET ativo=true,status='aprovado' WHERE id=$1",[src.id]);
    assert.equal((await call('POST',credPath,{...b,id})).status,409,'origem ativa deve falhar');
    await pool.query("UPDATE medicos SET ativo=false,status='vinculado_v4_especialista',status_online=true WHERE id=$1",[src.id]);
    assert.equal((await call('POST',credPath,{...b,id})).status,409,'origem online deve falhar');
    await pool.query("UPDATE medicos SET status_online=false WHERE id=$1",[src.id]);
    await pool.query("INSERT INTO medicos(email,crm,uf,ativo,status,status_online) VALUES($1,'77777','PR',false,'pendente',false)",[b.email]);
    assert.equal((await call('POST',credPath,{...b,id})).status,409,'origem ambígua deve falhar');
    const ordinary = {...b,email:'comum@example.invalid',crm:'12345',rqe:'1234'};
    const ordinaryCreated=await call('POST',credPath,ordinary);
    assert.equal(ordinaryCreated.status,200);
    assert.equal((await call('POST',credPath,{...ordinary,id:ordinaryCreated.d.especialista.id,bio:'Outro cadastro'})).status,200);
    await pool.query("INSERT INTO medicos(email,crm,uf,ativo,status,status_online) VALUES($1,$2,$3,false,'pendente',false)",[ordinary.email,ordinary.crm,ordinary.uf]);
    assert.equal((await call('POST',credPath,{...ordinary,id:ordinaryCreated.d.especialista.id})).status,409,'e-mail generalista sem vínculo continua bloqueado');
    assert.equal(sent.length,0);
    assert.equal((await pool.query('SELECT count(*) FROM especialistas')).rows[0].count,'2');
  } finally {
    if(server) await new Promise(r=>server.close(r));
    await pool.end();
    await isolated.query('DROP SCHEMA '+schema+' CASCADE');
    await isolated.end();
  }
});
