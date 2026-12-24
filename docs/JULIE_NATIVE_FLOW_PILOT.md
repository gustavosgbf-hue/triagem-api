# Julie · WhatsApp Flow 1/3–3/3 — piloto do proprietário

**WABA:** 232148369989211 (ConsultaJá24h Operações). **Meta draft ID:** 1772228611123126, “CJ24 Julie Quiz Piloto 3 Etapas”, criado em 23/12/2026. O JSON de consulta foi validado na Meta sem erros e salvo como rascunho em 23/12/2026. A renovação usa `julie-renew-flow.json` e ainda precisa de novo Flow ID. **Não publicar** ou habilitar para pacientes reais.

## Experiência
Uma mensagem WhatsApp com botão “Abrir formulário”, três telas 1/3 → 2/3 → 3/3 dentro do WhatsApp, submissão consolidada por `interactive.nfm_reply.response_json`. Dois Flows independentes: consulta `CONSULTA_UM` e renovação `RENOVACAO_UM`, selecionados pelo backend após os botões iniciais. Apenas dados fictícios no piloto. Não usa data endpoint nem grava respostas.

## Contrato interno
`JULIE_TEST_PHONE`, `JULIE_TEST_MODE=true`, `JULIE_TEST_USE_PUBLIC != true` continuam sendo a única porta de entrada. Configuração opcional `JULIE_PILOT_FLOW_ID=1772228611123126`, `JULIE_RENEW_FLOW_ID=<ID do segundo Flow>` e `JULIE_PILOT_FLOW_MODE=draft` habilita a mensagem Flow **somente** para o número de teste. Sem ID, mantém o quiz textual atual. Se a Meta rejeitar envio, desative a variável para restaurar o fallback.

O `flow_token` é aleatório, vinculado exclusivamente à sessão em memória do número de teste, com validade de 15 minutos. O webhook já autenticado por assinatura da Meta verifica o número, estrutura e token antes de avançar para os botões **Pix teste** e **Cartão teste**; sem cobrança ou fila clínica. Nenhum dado de saúde é registrado ou respondido no chat. Em caso de reinício, o usuário recomeça com TESTE JULIE.

## Registro Meta
O rascunho de consulta foi criado, recebeu o JSON validado (zero erros) e foi salvo no WhatsApp Manager. O segundo Flow, para renovação, ainda precisa ser criado. `scripts/upload-julie-pilot-flow.mjs` permite o upload manual com o token já autorizado na variável de ambiente. **Nunca** imprimir ou salvar o token no repositório. Após upload, conferir `validation_errors=[]` no Meta Manager e o preview. A Meta informa que a conta empresarial Operações ainda não passou por verificação; não tentar publicação em produção antes da habilitação oficial.

## Contratos com V4
Sem novas tabelas, sem alterações nas APIs de pagamento, sem mexer no PagBank, Stripe, disponibilidade, reservas, fila clínica ou notificações. Apenas rotas de mensagens do piloto da Julie.
