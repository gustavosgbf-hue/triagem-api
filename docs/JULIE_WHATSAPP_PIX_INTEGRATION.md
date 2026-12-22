# Julie — Pix e consulta pelo WhatsApp

## Estado da implementação (22/12/2026)

**Integrado ao código, mas DESATIVADO em produção.** O recurso exige
`JULIE_WHATSAPP_PIX_ENABLED=true` e uma lista explícita de telefones de piloto
(`JULIE_WHATSAPP_PIX_PILOT_PHONES`; se ausente, usa apenas `JULIE_TEST_PHONE`).
Apenas ligar o primeiro flag não libera checkout ao público.

O fluxo é exclusivo da **consulta clínica por chat de R$ 49,90** para o próprio paciente.
Renovações, agendamentos de especialistas, pagamentos de terceiros e vídeo continuam
nos fluxos existentes.

1. O paciente escolhe **Continuar aqui**, informa nome e CPF válido. A Julie exige confirmação com código de 6 dígitos (5 minutos, uso único, até 6 tentativas), preferencialmente pelo WhatsApp, e por e-mail **já cadastrado** como alternativa. Apenas CPF com cadastro único e telefone correspondente pode utilizar este checkout: cadastros novos ou divergentes seguem para aplicativo/site ou equipe. O código não autentica sessão web nem cria/vincula contas.
2. Após confirmar o código, informa motivo resumido, confere dados, valor e termos e confirma explicitamente. A comprovação do código vale 15 minutos para iniciar o Pix.
3. O sistema cria uma pré-fila, verifica bloqueio/restrições e busca cobrança ativa
   ou atendimento já pago, antes de chamar o PagBank.
4. Uma atualização atômica bloqueia cobrança duplicada por mensagens simultâneas.
   Falhas incertas do gateway são encaminhadas à equipe, **sem repetir a cobrança**.
5. O Pix tem validade de 30 minutos, texto copia e cola e QR PNG em URL JWT assinada,
   de curta duração e apenas acessível enquanto a cobrança estiver pendente.
6. O webhook PagBank existente consulta a **API autenticada do PagBank** para atestar
   pagamento e promove o atendimento na fila; conciliação/consulta de status também
   acionam a integração. A sessão do WhatsApp é marcada como paga uma vez só.
7. A partir do pagamento, mensagens recebidas são inseridas no chat do atendimento
   com deduplicação pelo ID do evento Meta. Mensagens de texto do médico, após
   autenticação no painel, são retransmitidas ao mesmo WhatsApp com controle de
   idempotência. Quando o médico encerra, o atendimento é encerrado na sessão.

## Segurança e limites

- O bot não toma decisões clínicas. A triagem só usa os dados informados e
  identifica alergias, antecedentes e medicações desconhecidos como **não informados**.
- Bloqueios e limites atuais da clínica são validados antes do pagamento.
- A integração não altera o token/identidade do número legado nem o checkout do site.
- O telefone WhatsApp é canal de comunicação, **não prova identidade jurídica** nem
  autoriza acesso indiscriminado a dados de familiares. O OTP limita o fluxo ao CPF cadastrado com telefone correspondente, sem acesso a prontuário/documentos. Representantes legais, dependentes e números divergentes exigem fluxo separado de validação antes de ativar para pacientes reais.
- O envio pelo WhatsApp depende de um template de **autenticação** aprovado pela Meta no número da Julie, e das novas variáveis próprias `JULIE_WHATSAPP_OTP_ATIVO=1` e `JULIE_WHATSAPP_OTP_TEMPLATE=cj24_codigo_verificacao`. O código sai de `JULIE_PHONE_NUMBER_ID`, com o token já usado pela Julie, sem alterar o número legado do aplicativo. O template sugerido pela biblioteca oficial é `verify_code_1` (pt_BR), apenas um parâmetro no corpo, sem botão URL. Sem aprovação e sem ativação explícita, escolher e-mail cadastrado. Não habilitar automaticamente o piloto Pix.
- O relay atual cobre **mensagens de texto** da rota `/api/chat/enviar`; anexos,
  mídias, documentos e outros canais do médico ainda precisam de testes/integracão.
- Falta validar com o PagBank em homologação ou piloto controlado e testar
  o ciclo inteiro com o número WhatsApp oficial, incluindo QR, webhook, médico e
  encerramento. Não usar PIX de produção só para testes.
- Antes de ativar qualquer piloto, exigir teste de pagamento/estorno real
  autorizado, reconciliação, controle de suporte e avaliação de privacidade.
- `JULIE_TEST_USE_PUBLIC=true` faz o telefone do proprietário usar a recepção
  pública em vez do simulador administrativo. Não definir inadvertidamente.

## Testes locais

`node --test ./julie-*.test.js` — fluxos da Julie isolados, sem chamadas reais
ao banco, Graph ou PagBank. Testes de configuração asseguram que o
checkout está desligado por padrão, condicionado ao piloto, e que os eventos
de confirmação e chat permanecem conectados às rotas existentes.

**Nenhum Pix de produção nem mensagem clínica real foi enviado nesses testes.**
