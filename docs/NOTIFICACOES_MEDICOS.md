# Notificações de novas consultas generalistas

## Escopo e proteção
- Fila imediata real, clinico/chat ou vídeo, paga, com triagem concluída, ainda aguardando e sem médico responsável. Reserva prioritária limita o destinatário até vencer; nenhuma mudança na distribuição, assunção ou push atual.
- Só o evento inicial e liberação de prioridade recebem o novo dispatcher. Renovação, especialistas, agendamentos, simulações, atendimentos assumidos/cancelados e replay antigo não entram no dispatcher.
- E-mail inicialmente ligado; WhatsApp desligado. Os canais são independentes. O WhatsApp só é enviado quando médico ativo/aprovado/online verificou o número cadastrado e ativou expressamente os avisos. Mudar o número invalida prova/consentimento.
- Novos avisos externos são genéricos. Não incluem nome/telefone/queixa/triagem/id do paciente, links assinados ou tokens de assunção. O médico abre o painel autenticado e assume normalmente.
- Cada atendimento + médico + canal recebe no máximo uma tentativa persistida. O WhatsApp entra em outbox durável e worker assíncrono, recuperável após reinício (pendentes vencem em cinco minutos); nunca bloqueia a requisição do paciente esperando a Meta. Falha do provedor não impede os demais canais; falhas ambíguas não são reenviadas automaticamente (risco de duplicidade). Provedor aceito não é prova de entrega.
- OTP é isolado do login de pacientes e do bot Julie; vai apenas ao telefone registrado (não informado no corpo), código e telefone vinculados por HMAC, expiração cinco minutos, consumo único, máximo cinco tentativas, três solicitações por hora e intervalo mínimo um minuto. Não loga número, código ou conteúdo do atendimento.
- Em caso de falha de armazenamento no novo fluxo, não contornamos as preferências ou checagem de fila. A fila e o push/painel continuam operando sem o aviso externo. Flag geral off mantém o legado.

## Rollout (desligado por padrão)
Primeiro validar o código, API e painel integrados num staging com banco separado. Em produção, só ativar após homologação:
1. MEDICO_NOTIFICACOES_ATIVAS=1 e MEDICO_NOTIFICACOES_DESDE=<timestamp UTC ISO-8601 da liberação, ex. 2026-12-24T12:00:00Z>. Nenhuma requisição paga antes dessa data migra para o novo dispatcher; continua no fluxo legado. E-mail padrão ativo funciona sem WhatsApp.
2. A conta operacional de WhatsApp precisa estar aprovada para envio. NÃO usar número piloto Julie nem o remetente legado 995813820290180 (Test WhatsApp Business Account, confirmado apenas leitura). O número Julie 203977262809054 está associado à conta revisada como Approved, mas a integração piloto não comprova envio/billing de produção; futuramente poderá compartilhar o mesmo número após promoção e isolamento validado. Não é necessário contratar outro número agora. Registrar no WhatsApp Manager, na MESMA conta do número remetente, os templates já aprovados:
   - Categoria Utility, nome sugerido: medico_nova_consulta, idioma pt_BR. Corpo estático: "Nova consulta disponível na ConsultaJá24h. Abra o painel para assumir." Botão URL estático: "Abrir painel" -> https://painel.consultaja24h.com.br/ . Não inserir variáveis no corpo nem botão dinâmico.
   - Categoria Authentication, nome sugerido: medico_codigo_confirmacao, idioma pt_BR, código de 6 dígitos; configuração do botão conforme o modelo real aprovado. Não reutilizar template se foi aprovado sob outro remetente/conta.
3. Configurar MEDICO_WHATSAPP_PHONE_NUMBER_ID explicitamente (diferente de JULIE_PHONE_NUMBER_ID), MEDICO_WHATSAPP_TOKEN (ou credencial operacional WHATSAPP_TOKEN com acesso comprovado ao número indicado), MEDICO_WHATSAPP_TEMPLATE=medico_nova_consulta, MEDICO_WHATSAPP_OTP_TEMPLATE=medico_codigo_confirmacao. MEDICO_WHATSAPP_OTP_BUTTON_MODE=url apenas se o template aprovado exige parâmetro URL.
4. Só depois de verificar o remetente e a aprovação dos dois modelos, ativar MEDICO_WHATSAPP_NOTIFICACOES_ATIVO=1 e MEDICO_WHATSAPP_VERIFICACAO_ATIVA=1. Testar aprovação/OTP/entrega num único destinatário de teste autorizado, sem contato com médicos/pacientes reais. Nenhum ajuste de provider ou envio foi feito durante a implementação.
5. O médico acessa sino > verifica seu número cadastrado > digita o código > ativa os avisos por WhatsApp. E-mail independente, opção de ambos e painel permanente. Flag geral off reverte o dispatch legado; para suspender apenas WhatsApp, desligar as duas flags WhatsApp.

## API autenticada
- GET/PATCH /api/medico/notificacoes/preferencias
- PATCH: email e whatsapp booleanos; whatsapp_consentimento=true necessário somente ao ativar canal novo. GET retorna preferencias_disponiveis, email, whatsapp, whatsapp_disponivel, whatsapp_verificacao_disponivel, whatsapp_verificado, telefone_mascarado.
- POST /api/medico/notificacoes/whatsapp/verificar {consentimento:true}
- POST /api/medico/notificacoes/whatsapp/confirmar {codigo:"123456"}
Todos usam checkMedico, req.medico.id e Cache-Control:no-store. Nenhuma alteração via rota aberta.

## Testes
node --test medico-notificacoes.test.js (3 unitários, integração opcional só em banco PostgreSQL de teste vazio). Execute CJ24_TEST_MEDICO_PG_URL apontando para banco dedicado e vazio para checar as transações/SQL, com fetch e Resend simulados. Não usar nenhum banco de produção.

