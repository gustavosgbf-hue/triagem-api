import test from 'node:test';
import assert from 'node:assert/strict';
import {renderJuliePixCard,juliePixCardSvg,pixDisplayName} from './julie-pix-card.js';
const details={code:'CJ24-DEMO-NOT-PAYABLE:'+'A'.repeat(220),firstName:'Gustavo',kind:'consulta',amount:4990,expiresAt:new Date('2026-12-24T22:33:00Z'),demo:true};
test('card renders reusable PNG with actual dimensions and test indicator',()=>{
 const svg=juliePixCardSvg(details); assert.match(svg,/Gustavo/); assert.match(svg,/R\$ 49,90/); assert.match(svg,/PRÉVIA/);
 const png=renderJuliePixCard(details); assert.equal(png.readUInt32BE(16),640);assert.equal(png.readUInt32BE(20),842);assert.ok(png.length<200000);
});
test('name is reduced to first name, untrusted markup never rendered',()=>{
 assert.equal(pixDisplayName('Gustavo Soares'),'Gustavo');assert.equal(pixDisplayName('<script>'),'');
 assert.doesNotMatch(juliePixCardSvg({...details,firstName:'<script>'}),/<script>/);
 assert.throws(()=>juliePixCardSvg({...details,code:''}),/invalid_card/);
});
