// Owner-only homologation. No patient delivery or database scan is enabled.
export const REVIEW_URL = "https://consultaja24h.com.br/avaliar/";
export const TEMPLATE_NAME = "cj24_receita_avaliacao_v1";
export const templateDefinition = {
 name:TEMPLATE_NAME, language:"pt_BR", category:"MARKETING",
 components:[
  {type:"HEADER",format:"DOCUMENT"},
  {type:"BODY",text:"Aqui está sua receita! 💚\n\nComo foi sua experiência com a ConsultaJá24h? Sua opinião nos ajuda a melhorar."},
  {type:"BUTTONS",buttons:[{type:"URL",text:"Avaliar atendimento",url:REVIEW_URL}]}
 ]
};
// Meta requires a synthetic sample document handle on template submission.
export function templateForSubmission(sampleHandle) {
 if(typeof sampleHandle!=="string"||!sampleHandle.trim())throw Error("sample_required");
 return {...templateDefinition,components:templateDefinition.components.map(c=>c.type==="HEADER"?{...c,example:{header_handle:[sampleHandle]}}:c)};
}
export function ownerTemplatePayload({ownerPhone,recipient,mediaId,approved=false,synthetic=false}) {
 const normalize=v=>String(v||"").replace(/\D/g,"");
 const owner=normalize(ownerPhone),to=normalize(recipient);
 if(!/^55\d{10,11}$/.test(owner)||!owner.endsWith("4646")||owner!==to)throw Error("owner_only");
 if(approved!==true||synthetic!==true)throw Error("pilot_not_ready");
 if(!/^\d+$/.test(String(mediaId||"")))throw Error("invalid_media_id");
 return {to,type:"template",template:{name:TEMPLATE_NAME,language:{code:"pt_BR"},components:[{type:"header",parameters:[{type:"document",document:{id:String(mediaId),filename:"teste-julie.pdf"}}]}]}};
}
