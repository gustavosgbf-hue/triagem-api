# Julie — piloto financeiro real do proprietário

Este piloto é separado de **TESTE JULIE** (simulação original). Por padrão permanece desativado e não afeta a recepção pública. Não usa a fila médica, documentos, pacientes, agenda, renovação clínica ou as métricas de conversão internas. Transações reais continuam aparecendo no extrato dos gateways e podem ter taxas.

## Uso somente após habilitação
1. No WhatsApp do proprietário já configurado em `JULIE_TEST_PHONE`, enviar **TESTE JULIE REAL**.
2. Selecionar consulta (R$ 49,90) ou renovação (R$ 59,90), Pix ou cartão, e confirmar geração.
3. Pix: se não houver pagador de teste previamente configurado, a Julie solicita somente os dados do próprio dono. O CPF, nome e e-mail são encaminhados ao PagBank, mantidos apenas em memória pelo curto período de confirmação e não persistidos na tabela piloto. Não usar dados de pacientes. O PNG é servido por URL JWT temporária e o copia e cola é enviado em texto.
4. Cartão: checkout Stripe em modo live, com metadados exclusivos do piloto, sem atendimento_id.
5. Pagar é opcional e exclusivamente uma ação do proprietário. Antes de pagar, conferir valor e recebedor. A Julie consulta o gateway automaticamente e aceita **VERIFICAR PAGAMENTO REAL**.
6. Pagamento confirmado não cria atendimento. Não existe aceite médico real nesse piloto; homologar vínculo à fila de teste em etapa separada.

## Configuração e segurança
- `JULIE_OWNER_PAYMENT_REAL_ENABLED=true` somente após aprovação; `JULIE_TEST_MODE=true` e `JULIE_TEST_USE_PUBLIC` diferente de true.
- Credenciais já configuradas de produção de PagBank/Stripe. Stripe exige chave live. O valor não vem do usuário.
- Opcionalmente, configure `JULIE_OWNER_PAYMENT_NAME`, `JULIE_OWNER_PAYMENT_CPF` e `JULIE_OWNER_PAYMENT_EMAIL` usando o painel seguro do Render. Nunca copiar para logs, Git ou chat.
- Tabela isolada, chave de idempotência de cada gateway, uma tentativa ativa por proprietário, limite de duas por 24 horas, confirmação em botão de duração limitada. Falha ambígua bloqueia novas cobranças; investigar o gateway antes de qualquer reset.
- O prefixo PagBank CJ-JULIE-OWNER e metadado Stripe julie_owner_pilot não correspondem às rotas clínicas existentes.
- Rollback: desligar flag; conferir no gateway qualquer cobrança já criada. Não desabilitar ou alterar o checkout clínico.

## Testes
`node --test julie-*.test.js` com PostgreSQL descartável local para cenário integrado. Nenhuma chamada externa e nenhuma cobrança real durante os testes. O teste financeiro real será realizado somente pelo proprietário após habilitação.
