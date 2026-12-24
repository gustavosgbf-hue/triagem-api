// Optional manual-only upload of the owner's Meta DRAFT JSON; never publish.
// Usage with a scoped authorized credential in the process environment:
// JULIE_WHATSAPP_TOKEN=... JULIE_PILOT_FLOW_ID=... node scripts/upload-julie-pilot-flow.mjs
import {readFile} from 'node:fs/promises';
const token=process.env.JULIE_WHATSAPP_TOKEN||process.env.WHATSAPP_TOKEN;
const id=process.env.JULIE_PILOT_FLOW_ID;
if(!token||!/^[0-9]{8,30}$/.test(id||'')){
 console.error('Missing scoped token or JULIE_PILOT_FLOW_ID. No changes made.');
 process.exitCode=2;
}else{
 const data=await readFile(new URL('../julie-pilot-flow.json',import.meta.url));
 const form=new FormData();
 form.set('file',new Blob([data],{type:'application/json'}),'flow.json');
 form.set('name','flow.json');
 form.set('asset_type','FLOW_JSON');
 try{
  const response=await fetch('https://graph.facebook.com/v25.0/'+id+'/assets',{
   method:'POST',headers:{Authorization:'Bearer '+token},body:form,signal:AbortSignal.timeout(20000)
  });
  const json=await response.json().catch(()=>({}));
  const errors=Array.isArray(json.validation_errors)?json.validation_errors.map(x=>({
   error:String(x.error||''),message:String(x.message||'').slice(0,200),line:x.line_start
  })):[];
  console.log(JSON.stringify({status:response.status,success:json.success===true,
   errors,code:json.error?.code||null,subcode:json.error?.error_subcode||null}));
  if(!response.ok||json.success!==true||errors.length)process.exitCode=1;
 }catch(e){console.error('Upload failed:',e?.name||'Error');process.exitCode=1;}
}
