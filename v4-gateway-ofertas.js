export function criarGatewayOfertaV4({stripe=null,stripeReady=()=>false,pagbankToken,pixReady=()=>!!pagbankToken,pagbankUrl="https://api.pagseguro.com",fetchImpl=globalThis.fetch,consultarPedido,apiUrl="https://triagem-api.onrender.com",siteUrl="https://consultaja24h.com.br"}={}){
return {
  ready:m=>m==='pix'?!!pagbankToken&&pixReady():m==='cartao'&&stripeReady(),
  async create(a){
    const cents=Math.round(Number(a.valor_cobrado)*100);
    const key='CJ24V4Oferta'+a.id;
    if(a.v4_oferta_meio==='pix'){
      const exp=new Date(+new Date(a.v4_oferta_checkout_ate)-3*3600000).toISOString().replace(/\.\d{3}Z$/,'-03:00');
      const body={reference_id:'CJ-ESP-'+a.id+'-'+String(+new Date(a.v4_oferta_checkout_ate)),customer:{name:a.paciente_nome,email:a.paciente_email,tax_id:a.paciente_cpf},items:[{name:'Consulta online',quantity:1,unit_amount:cents}],qr_codes:[{amount:{value:cents},expiration_date:exp}],notification_urls:[apiUrl.replace(/\/+$/,'')+'/api/especialistas/pagbank/webhook']};
      // Same body and key across retries. No healthcare specialty in payment item name.
      const r=await fetchImpl(pagbankUrl+'/orders',{method:'POST',headers:{Authorization:'Bearer '+pagbankToken,'Content-Type':'application/json',accept:'application/json','x-idempotency-key':key},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
      const d=await r.json();if(!r.ok||!d.id||!d.qr_codes?.[0]?.text)throw Error('Gateway indisponível');
      return {id:d.id,code:d.qr_codes[0].text};
    }
    const dest=siteUrl.replace(/\/+$/,'')+'/especialistas/confirmar/';
    const session=await stripe.checkout.sessions.create({mode:'payment',payment_method_types:['card'],line_items:[{price_data:{currency:'brl',product_data:{name:'Consulta online'},unit_amount:cents},quantity:1}],customer_email:a.paciente_email,success_url:dest+'?retorno=1',cancel_url:dest+'?retorno=1',expires_at:Math.floor(+new Date(a.v4_oferta_checkout_ate)/1000),metadata:{origem:'especialista_agendamento',agendamento_id:String(a.id)}},{idempotencyKey:key,apiVersion:'2025-04-30.basil'});
    if(!session.url||!session.id)throw Error('Gateway indisponível');return{id:session.id,code:session.url};
  },
  async status(a){
    if(a.v4_oferta_meio==='cartao'&&a.stripe_checkout_session_id&&stripe){
      const session=await stripe.checkout.sessions.retrieve(a.stripe_checkout_session_id,{},{apiVersion:'2025-04-30.basil'});
      if(session.id!==a.stripe_checkout_session_id)return null;
      return {paid:session.payment_status==='paid',expired:session.status==='expired'&&session.payment_status==='unpaid',session};
    }
    if(a.v4_oferta_meio==='pix'&&a.pagbank_order_id&&pagbankToken){
      const pedido=await consultarPedido(a.pagbank_order_id);
      if(pedido?.pago)return{paid:true,pedido};
      // Do not treat an expired local timer as evidence of an unpaid Pix.
      // Uncertain orders remain reserved and are surfaced for admin reconciliation.
      return null;
    }
    return null;
  }
};
}
