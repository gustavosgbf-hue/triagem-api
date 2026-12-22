import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const source=readFileSync(new URL("./server.js",import.meta.url),"utf8");

test("WhatsApp Pix remains disabled by default and isolated from legacy payment",()=>{
 assert.match(source,/JULIE_WHATSAPP_PIX_ENABLED\s*=\s*process\.env\.JULIE_WHATSAPP_PIX_ENABLED === "true"/);
 assert.match(source,/juliePixPilotPhones\.has\(julieTestNormalizePhone\(phone\)\)/);
 assert.match(source,/canStart:juliePixAllowed/);
 assert.match(source,/if\(!JULIE_WHATSAPP_PIX_ENABLED\)return res\.sendStatus\(404\)/);
 assert.match(source,/const waOwned = !!\(await julieWhatsappCheckout\.findPaidAtendimento\(at\.id\)\)/);
 assert.match(source,/if \(!waOwned && upd\.rows\[0\]\.tel\)/);
 assert.match(source,/if \(!waOwned && at\.tel\)/);
});
test("WhatsApp billing reuses clinic checks before creating a PagBank order",()=>{
 const at=source.indexOf("const julieWhatsappCheckout = createJulieWhatsappCheckout");
 const check=source.indexOf("canBill:async",at), order=source.indexOf("createOrder:async",at);
 assert.ok(check>at && order>check);
 const body=source.slice(check,order);
 assert.match(body,/buscarLimiteAtendimentos/);
 assert.match(body,/buscarAtendimentoPagoAtivoPorIdentidade/);
 assert.match(body,/pagbank_qr_expira_em>now\(\)/);
});
test("real payment confirmation reaches the session and doctor relay respects doctor authentication",()=>{
 assert.match(source,/await julieWhatsappCheckout\.onPaid\(at\.id\)/);
 assert.match(source,/await juliePromoverAtendimento\(at, pedido\.id\)/);
 assert.match(source,/await juliePromoverAtendimento\(at, req\.params\.id\)/);
 const routeStart=source.indexOf('app.post("/api/chat/enviar"'), routeEnd=source.indexOf('app.get("/api/chat/:atendimentoId"',routeStart);
 assert.ok(routeStart>0 && routeEnd>routeStart);
 const route=source.slice(routeStart,routeEnd);
 assert.ok(route.indexOf("medicoPodeEscreverNoAtendimento")<route.indexOf("relayDoctorMessage"));
 assert.ok(route.indexOf("INSERT INTO mensagens")<route.indexOf("relayDoctorMessage"));
});
test("all outgoing QR images require signed short-lived token and never expose raw PIX in URL",()=>{
 assert.match(source,/jwt\.sign\(\{scope:"julie_wa_pix_image",id\},JWT_SECRET,\{expiresIn:"35m"\}\)/);
 assert.match(source,/jwt\.verify\(req\.params\.token,JWT_SECRET,\{algorithms:\["HS256"\]\}\)/);
 assert.match(source,/const code=await julieWhatsappCheckout\.validQr\(token\.id\)/);
 assert.doesNotMatch(source,/api\/julie\/pix\/qr\/\$\{(?:code|pixText)\}/);
});
