import test from 'node:test';
import assert from 'node:assert/strict';
import {permissoesPainelV4} from '../painel-unificado-acesso.js';
const med={id:1,crm:'14325',uf:'MA',email:'med@example.test',ativo:true};
const esp={id:90,crm:'14325',uf:'MA',email:'med@example.test',ativo:true};
const go=(x={})=>permissoesPainelV4({med,esp,...x});
test('generalista sem vínculo não ganha especialista',()=>assert.deepEqual(go({esp:null,senhaMed:true}),{generalista:true,especialista:false}));
test('perfil duplo autorizado pela credencial médica e CRM coincidente',()=>assert.deepEqual(go({senhaMed:true}),{generalista:true,especialista:true}));
test('especialista sozinho não ganha acesso à fila de clínicos',()=>assert.deepEqual(go({med:null,senhaEsp:true}),{generalista:false,especialista:true}));
test('especialista com senha própria não acessa geral automaticamente',()=>assert.deepEqual(go({senhaEsp:true}),{generalista:false,especialista:true}));
test('CRM divergente impede fusão entre identidades',()=>assert.deepEqual(go({esp:{...esp,crm:'88888'},senhaMed:true}),{generalista:true,especialista:false}));
test('email divergente impede fusão entre identidades',()=>assert.deepEqual(go({esp:{...esp,email:'outro@example.test'},senhaMed:true}),{generalista:true,especialista:false}));
test('especialista inativo é bloqueado',()=>assert.deepEqual(go({esp:{...esp,ativo:false},senhaMed:true,senhaEsp:true}),{generalista:true,especialista:false}));
test('generalista inativo pode ser apenas especialista',()=>assert.deepEqual(go({med:{...med,ativo:false},senhaMed:true}),{generalista:false,especialista:true}));
test('bloqueio administrativo respeitado nos dois perfis',()=>assert.deepEqual(go({senhaMed:true,senhaEsp:true,bloqueado:()=>true}),{generalista:false,especialista:false}));
test('sem senha válida nenhum modo é concedido',()=>assert.deepEqual(go(),{generalista:false,especialista:false}));

test('UF divergente impede fusão de CRMs numéricos iguais',()=>assert.deepEqual(go({esp:{...esp,uf:'SP'},senhaMed:true}),{generalista:true,especialista:false}));
