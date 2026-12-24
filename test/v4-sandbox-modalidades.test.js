import test from 'node:test';import assert from 'node:assert/strict';
import {previewSandboxModalidades,alterarSandboxModalidades,montarInterpretadorSandbox} from '../v4-sandbox-modalidades.js';
const agora=Date.parse('2026-12-24T05:35:00-03:00'),body={texto:'terça a quinta video das 8 as 11 sexta chat das 13 as 16',data:'2026-12-24'};
const day=s=>new Date(+new Date(typeof s==='string'?s:s.iso)-10800000).toISOString().slice(0,10);
test('exact owner command: 18 video + 6 chat slots in chronological concrete dates; no model required',async()=>{
 let called=0;const p=await previewSandboxModalidades({body,row:{},agora,interpretar:async()=>{called++;throw Error('should not call');}});
 assert(p.ok);assert.equal(called,0);assert.equal(p.origem,'regra');assert.equal(p.horarios.length,24);
 const v=p.grupos.find(g=>g.modalidade==='video'),c=p.grupos.find(g=>g.modalidade==='chat');
 assert.equal(v.horarios.length,18);assert.deepEqual([...new Set(v.horarios.map(day))],['2026-12-29','2026-12-30','2026-12-31']);
 assert.equal(v.horarios[0],'2026-12-29T11:00:00.000Z');assert.equal(c.horarios.length,6);assert.equal(c.horarios[0],'2027-01-01T16:00:00.000Z');
 let r=alterarSandboxModalidades({}, {acao:'adicionar_lote',grupos:p.grupos},agora);
 assert.equal(r.disponibilidade.length,6);assert.equal(r.disponibilidade_video.length,18);
 for(let i=0;i<1000;i++)r=alterarSandboxModalidades(r,{acao:'adicionar_lote',grupos:p.grupos},agora);
 assert.equal(r.disponibilidade.length,6);assert.equal(r.disponibilidade_video.length,18);
 const blocked=alterarSandboxModalidades(r,{acao:'bloquear_dia',data:'2026-12-29'},agora);assert.equal(blocked.disponibilidade_video.length,18);assert.deepEqual(blocked.dias_bloqueados,['2026-12-29']);
 const rr=alterarSandboxModalidades(blocked,{acao:'desbloquear_dia',data:'2026-12-29'},agora);assert.equal(rr.disponibilidade_video.length,18);
 assert.equal(alterarSandboxModalidades(rr,{acao:'repetir_dia',data:'2026-12-29'},agora).disponibilidade_video.length,24);
 assert.equal(alterarSandboxModalidades(rr,{acao:'remover',modalidade:'video',horarios:[v.horarios[0]]},agora).disponibilidade_video.length,17);
 assert.equal(alterarSandboxModalidades(rr,{acao:'resetar'},agora).disponibilidade_video.length,0);
});
test('whole batch fails on blocked date, past/invalid time, unknown modality or more than seven dates',async()=>{
 const p=await previewSandboxModalidades({body,row:{dias_bloqueados:['2026-12-30']},agora});
 assert.equal(p.ok,false);const slot='2026-12-29T11:00:00.000Z';
 for(const g of [
  [{modalidade:'video',horarios:[slot]},{modalidade:'chat',horarios:['2026-12-23T11:00:00.000Z']}],
  [{modalidade:'foo',horarios:[slot]}],
  [{modalidade:'video',horarios:Array(337).fill(slot)}],
  [{modalidade:'video',horarios:Array.from({length:8},(_,i)=>new Date(+new Date(slot)+i*86400000).toISOString())}],
  [{modalidade:'video',horarios:['2026-12-29T11:01:00.000Z']}]
 ])assert.equal(alterarSandboxModalidades({}, {acao:'adicionar_lote',grupos:g},agora).ok,false);
 assert.equal(alterarSandboxModalidades({dias_bloqueados:['2026-12-29']},{acao:'adicionar_lote',grupos:[{modalidade:'video',horarios:[slot]}]},agora).ok,false);
 for(const texto of ['toda semana terça vídeo das 8 as 11','paciente teste terça chat das 8 as 11','não abra terça chat das 8 as 11'])assert.equal((await previewSandboxModalidades({body:{...body,texto},row:{},agora})).ok,false);
});
test('AI fallback validates concrete periods and respects limits; no sensitive data forwarded',async()=>{
 let req;const interpretar=montarInterpretadorSandbox({apiKey:'fixture',fetchImpl:async(_u,opt)=>{req=JSON.parse(opt.body);return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({acao:'adicionar',periodos:[{data:'2026-12-25',modalidade:'video',inicio:'10:00',fim:'11:00'},{data:'2026-12-26',modalidade:'chat',inicio:'14:00',fim:'15:00'}]})}}]})}}});
 const texto='amanhã vídeo entre dez e onze e sábado chat entre quatorze e quinze';
 const result=await previewSandboxModalidades({body:{...body,texto},row:{},agora,interpretar});
 assert(result.ok);assert.equal(result.origem,'ia');assert.equal(result.horarios.length,4);assert.equal(req.messages[1].content,texto);
 assert.equal((await previewSandboxModalidades({body:{...body,texto},row:{},agora,interpretar:async()=>({acao:'adicionar',periodos:[{data:'2026-12-25',modalidade:'invalida',inicio:'10:00',fim:'11:00'}]})})).ok,false);
});
