import test from 'node:test';import assert from 'node:assert/strict';
import {previewAssistenteAgenda,montarInterpretadorAgenda} from '../v4-assistente-agenda.js';
const agora=Date.parse('2026-12-24T08:00:00-03:00'),body={texto:'abre amanhã no período da tarde',data:'2026-12-24'};
const plan={acao:'adicionar',data:'2026-12-25',inicio:'14:00',fim:'16:00'};
const input={body,slots:[],config:{},agora};
test('preview computes exactly bounded UTC slots without writing',async()=>{
 const r=await previewAssistenteAgenda({...input,interpretar:async()=>plan});assert.equal(r.ok,true);assert.equal(r.day,'2026-12-25');assert.equal(r.horarios.length,4);assert.equal(r.horarios[0],'2026-12-25T17:00:00.000Z');
 const r2=await previewAssistenteAgenda({...input,slots:[r.horarios[0]],interpretar:async()=>plan});assert.equal(r2.horarios.length,3);
 assert.equal((await previewAssistenteAgenda({...input,config:{agenda_dias_bloqueados:['2026-12-25']},interpretar:async()=>plan})).ok,false);
});
test('privacy filter, unsupported and invalid model plans fail closed',async()=>{
 let calls=0;const interpretar=async()=>{calls++;return plan};
 for(const texto of ['amanhã vídeo','todas as terças','bloquear amanhã','paciente Fulano','teste@exemplo.com','CPF 12345678900','telefone 99999999999']){
  assert.equal((await previewAssistenteAgenda({...input,body:{...body,texto},interpretar})).ok,false);
 }
 assert.equal(calls,0);
 for(const p of [{...plan,data:'2027-12-24'},{...plan,data:'2026-12-23'},{...plan,inicio:'14:15'},{...plan,fim:'25:00'},{...plan,acao:'cancelar'},{...plan,paciente:'x'}]){
  assert.equal((await previewAssistenteAgenda({...input,interpretar:async()=>p})).ok,false);
 }
 assert.equal((await previewAssistenteAgenda({...input,interpretar:async()=>{throw Error('network')}})).status,503);
});
test('model adapter sends only scheduling instruction, bounded output, no patient records',async()=>{
 let b;const f=montarInterpretadorAgenda({apiKey:'fixture-not-a-real-key',fetchImpl:async(_url,opt)=>{b=JSON.parse(opt.body);return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(plan)}}]})}}});
 const result=await previewAssistenteAgenda({...input,interpretar:f});assert(result.ok);assert.equal(b.max_tokens,120);assert.equal(b.messages[1].content,body.texto);assert.equal(b.response_format.type,'json_object');
});

test('real chat assistant rejects LLM weekday substitution and accepts actual weekday',async()=>{
 const b={...body,texto:'terça chat das 13 às 15'};
 const wrong=await previewAssistenteAgenda({...input,body:b,interpretar:async()=>({...plan,data:'2026-12-27',inicio:'13:00',fim:'15:00'})});assert.equal(wrong.ok,false);
 const right=await previewAssistenteAgenda({...input,body:b,interpretar:async()=>({...plan,data:'2026-12-29',inicio:'13:00',fim:'15:00'})});assert(right.ok);assert.equal(right.day,'2026-12-29');
});
