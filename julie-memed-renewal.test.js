import test from "node:test";
import assert from "node:assert/strict";
import {ownerTemplatePayload,templateForSubmission,templateDefinition,REVIEW_URL} from "./julie-memed-renewal.js";
const good={ownerPhone:"5598990004646",recipient:"5598990004646",mediaId:"12345",approved:true,synthetic:true};
test("one template, document header, static review button",()=>{const p=ownerTemplatePayload(good);assert.equal(p.type,"template");assert.equal(p.template.components[0].parameters[0].document.id,"12345");assert.equal(templateDefinition.components[2].buttons[0].url,REVIEW_URL);});
test("blocks other recipients, real PDFs, unapproved template and invalid media",()=>{for(const bad of [{recipient:"5598990004647"},{synthetic:false},{approved:false},{mediaId:"https://example.com"}])assert.throws(()=>ownerTemplatePayload({...good,...bad}));});
test("requires synthetic sample handle for submission",()=>{assert.throws(()=>templateForSubmission(""));assert.deepEqual(templateForSubmission("sample").components[0].example.header_handle,["sample"]);});
