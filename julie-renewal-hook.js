// Isolated shared registration hook. Registration is OFF unless explicitly enabled.
import { makeJulieRenewalDelivery } from './julie-renewal-delivery.js';
let worker;
export async function registerJulieCompletedRenewal(pool, atendimentoId) {
  if(process.env.JULIE_RENEWAL_DOCUMENT_ENABLED!=='true')return {queued:false,reason:'disabled'};
  if(!worker) worker=makeJulieRenewalDelivery(pool,{
    enabled:true,token:process.env.JULIE_WHATSAPP_TOKEN||process.env.WHATSAPP_TOKEN,
    phoneId:process.env.JULIE_PHONE_NUMBER_ID,accountId:process.env.JULIE_WABA_ID
  });
  const {rows}=await pool.query(`SELECT m.id FROM mensagens m WHERE m.atendimento_id=$1
    AND m.autor='medico' AND lower(m.arquivo_tipo)='pdf' AND m.arquivo_url LIKE '%/chat/memed/%'
    ORDER BY m.id DESC LIMIT 1`,[atendimentoId]);
  if(!rows[0])return {queued:false,reason:'no_verified_memed_pdf'};
  const result=await worker.register(atendimentoId,rows[0].id);
  if(result.queued)await worker.dispatch();
  return result;
}
