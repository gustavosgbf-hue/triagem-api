import test from 'node:test';
import assert from 'node:assert/strict';
import {JULIE_PILOT_FLOW_JSON,JULIE_RENEW_FLOW_JSON,createPilotFlowMessage,parsePilotFlowResponse} from './julie-native-flow.js';
import {createQuizPilot} from './julie-quiz-pilot.js';
const owner='5598991344646';
const options={allowed:owner,enabled:true,flowId:'123456789012345',renewFlowId:'123456789012346',flowMode:'draft'};
test('3-screen static Flow per service, no endpoint',()=>{
 assert.equal(JULIE_PILOT_FLOW_JSON.version,'7.3');
 assert.equal(JULIE_PILOT_FLOW_JSON.screens.length,3);
 assert.deepEqual([...JULIE_PILOT_FLOW_JSON.screens,...JULIE_RENEW_FLOW_JSON.screens].map(x=>x.title),
 ['Consulta 1/3','Consulta 2/3','Consulta 3/3','Renovação 1/3','Renovação 2/3','Renovação 3/3']);
 assert.ok(!('data_api_version' in JULIE_PILOT_FLOW_JSON));
 for(const x of [...JULIE_PILOT_FLOW_JSON.screens,...JULIE_RENEW_FLOW_JSON.screens]){
  assert.equal(x.layout.type,'SingleColumnLayout');
  assert.ok(x.layout.children.some(c=>c.type==='Footer'));
  assert.equal(x.layout.children.at(-1)['on-click-action'].name,x.terminal?'complete':'navigate');
 }
 assert.equal(JULIE_PILOT_FLOW_JSON.screens[2].layout.children.at(-1)['on-click-action'].payload.queixa,'${screen.CONSULTA_UM.form.queixa}');
 assert.equal(JULIE_RENEW_FLOW_JSON.screens[2].layout.children.at(-1)['on-click-action'].payload.medicamento,'${screen.RENOVACAO_UM.form.medicamento}');
});
for(const kind of ['consulta','renovacao']){
 test('owner-only completion and payment selection for '+kind,()=>{
  const h=createQuizPilot();
  assert.equal(h('not_owner','teste julie',options),null);
  h(owner,'teste julie',options);
  const result=h(owner,kind,options),par=result.interactive.action.parameters;
  assert.equal(result.interactive.type,'flow');
  assert.equal(par.mode,'draft');
  assert.equal(par.flow_action_payload.screen,kind==='consulta'?'CONSULTA_UM':'RENOVACAO_UM');
  assert.match(h(owner,'__julie_flow_reply__',{...options,flowResponse:{flow_token:'a'.repeat(32),tipo:kind}}).reply,/não foi concluído/);
  const wrong={flow_token:par.flow_token,tipo:kind==='consulta'?'renovacao':'consulta'};
  assert.match(h(owner,'__julie_flow_reply__',{...options,flowResponse:wrong}).reply,/não foi concluído/);
  const correct={flow_token:par.flow_token,tipo:kind};
  const next=h(owner,'__julie_flow_reply__',{...options,flowResponse:correct});
  assert.match(next.reply,kind==='consulta'?/49,90/:/59,90/);
  assert.match(h(owner,'pix',{...options,flowResponse:null}).reply,/sem criar código pagável/);
 });
}
test('parse Flow response only from an interactive nfm_reply with valid fields',()=>{
 const flow_token='f'.repeat(32);
 const result={flow_token,tipo:'consulta',queixa:'Dor ficticia',duracao:'2d',alergia:'nao'};
 const msg={type:'interactive',interactive:{type:'nfm_reply',nfm_reply:{response_json:JSON.stringify(result)}}};
 assert.deepEqual(parsePilotFlowResponse(msg),{flow_token,tipo:'consulta'});
 assert.equal(parsePilotFlowResponse({...msg,interactive:{...msg.interactive,nfm_reply:{response_json:JSON.stringify({...result,alergia:'unknown'})}}}),null);
 assert.equal(parsePilotFlowResponse({type:'text',text:{body:JSON.stringify(result)}}),null);
 assert.equal(createPilotFlowMessage('consulta','invalid',flow_token),null);
});

test('blocked Meta Flow returns to synthetic quiz, never charging or opening a clinical queue',()=>{
 const h=createQuizPilot();h(owner,'teste julie',options);
 const initial=h(owner,'consulta',options);
 assert.equal(initial.interactive.type,'flow');
 const fallback=h(owner,'julie_pilot_flow_unavailable',{allowed:owner,enabled:true});
 assert.match(fallback.reply,/temporariamente indisponível/);
 assert.match(fallback.reply,/fictícios/);
 assert.equal(fallback.interactive,undefined);
 assert.match(h(owner,'Sintomas totalmente fictícios há dois dias',{allowed:owner,enabled:true}).reply,/49,90/);
 assert.match(h(owner,'julie_pilot_pix',{allowed:owner,enabled:true}).reply,/sem criar código pagável/);
});
