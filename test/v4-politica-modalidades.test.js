import test from 'node:test';
import assert from 'node:assert/strict';
import {somenteVideoAgendadoV4,permiteChatAgendadoV4,configurarPoliticaModalidadeV4,configurarModalidades,calcularRepasse} from '../v4-modalidades.js';
test('legacy policy unchanged and video-only specialist has no chat',()=>{
 assert.equal(permiteChatAgendadoV4({}),true);
 assert.equal(permiteChatAgendadoV4({v4_config:{somenteVideoAgendado:false}}),true);
 assert.equal(permiteChatAgendadoV4({v4_config:{somenteVideoAgendado:true}}),false);
 assert.equal(somenteVideoAgendadoV4({v4_config:{somenteVideoAgendado:true}}),true);
 assert.deepEqual(configurarPoliticaModalidadeV4({}),{});
 assert.deepEqual(configurarPoliticaModalidadeV4({somenteVideoAgendado:true}),{somenteVideoAgendado:true,aceitaUpgrade:false});
 assert.throws(()=>configurarPoliticaModalidadeV4({somenteVideoAgendado:'true'}));
 const c=configurarModalidades({chatCentavos:11990,videoCentavos:29990,repassePercentual:70});
 assert.equal(c.videoCentavos,29990);
 assert.equal(calcularRepasse({totalPagoCentavos:c.videoCentavos,repassePercentual:c.repassePercentual}),20993);
});
