import test from 'node:test';import assert from 'node:assert/strict';
import {previewRecorrencia,previewImediato,alterarImediato,estadoImediato} from '../v4-sandbox-rotinas.js';
import {previewSandboxModalidades,alterarSandboxModalidades} from '../v4-sandbox-modalidades.js';
const agora=Date.parse('2026-12-24T06:00:00-03:00'),row={disponibilidade:['2026-12-29T16:00:00.000Z'],disponibilidade_video:['2026-12-30T20:00:00.000Z']};
test('selected week, reversed word order, no calendar guessing', async()=>{
 const p=await previewSandboxModalidades({body:{texto:'vídeo das 8 às 12, nos dias terça e quinta',data:'2027-01-05',escopo:'semana'},row:{},agora});
 assert(p.ok,p.error);assert.equal(p.horarios.length,16);assert.deepEqual([...new Set(p.horarios.map(x=>x.slice(0,10)))],['2027-01-05','2027-01-07']);
 const q=await previewSandboxModalidades({body:{texto:'chat das 13 às 17 nos dias terça e quarta',data:'2026-12-29',escopo:'semana'},row:{},agora});assert(q.ok,q.error);assert.equal(q.horarios.length,16);
});
test('finite recurrence, duplicates, cap, blocked days, no changes on preview',()=>{
 const body={texto:'repete esses horários a cada 15 dias por três meses',data:'2026-12-29'};
 const p=previewRecorrencia({body,row,agora});assert(p.ok,p.error);assert.equal(p.passo_dias,15);assert.equal(p.grupos.length,2);assert.equal(p.grupos[0].horarios[0],'2027-01-13T16:00:00.000Z');assert(p.limite90);
 assert.equal(row.disponibilidade.length,1);
 let state=alterarSandboxModalidades(row,{acao:'adicionar_recorrencia',grupos:p.grupos},agora);assert(state.ok,state.error);const n=state.disponibilidade.length+state.disponibilidade_video.length;
 for(let i=0;i<100;i++)state=alterarSandboxModalidades(state,{acao:'adicionar_recorrencia',grupos:p.grupos},agora);
 assert.equal(state.disponibilidade.length+state.disponibilidade_video.length,n);
 assert.equal(previewRecorrencia({body:{...body,texto:'a cada 15 dias para sempre'},row,agora}).ok,false);
 assert.equal(previewRecorrencia({body:{...body,data:'2026-99-99'},row,agora}).ok,false);
 assert.equal(previewRecorrencia({body,row:{...row,dias_bloqueados:['2027-01-13']},agora}).ok,false);
 assert.equal(alterarSandboxModalidades(row,{acao:'adicionar_recorrencia',grupos:[{modalidade:'chat',horarios:Array(2001).fill('2027-01-13T16:00:00.000Z')}]},agora).ok,false);
});
test('immediate is independent and expires without queue or recurring jobs',()=>{
 const p=previewImediato({body:{texto:'disponível para chat agora por duas horas'},agora});assert(p.ok,p.error);assert.equal(p.ate,'2026-12-24T11:00:00.000Z');
 const s=alterarImediato(row,{acao:'imediato',modalidade:p.modalidade,ate:p.ate},agora);assert(s.ok);assert.deepEqual(estadoImediato(s,agora),{chat:p.ate});assert.deepEqual(estadoImediato(s,agora+2*3600000),{});
 assert.equal(previewImediato({body:{texto:'disponível chat por 30 horas'},agora}).ok,false);
 assert.deepEqual(alterarImediato(s,{acao:'encerrar_imediato',modalidade:'chat'},agora).imediato,{});
});
