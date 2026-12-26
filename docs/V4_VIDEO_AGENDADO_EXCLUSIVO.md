# Modo restritivo por profissional (pré-homologação)

O admin pode configurar `somenteVideoAgendado: true` junto aos preços e repasse em `PUT /api/admin/especialista/:id/v4-config`. Isso não cria perfil nem agenda nem ativa o vídeo público. A flag impede que esse perfil entre no catálogo de chat e aceite ofertas de chat, inclusive via chamadas diretas. Notificações de solicitações de chat ficam desabilitadas para o perfil. Upgrade não é permitido. Contas existentes sem a flag preservam o comportamento.

**O fluxo de vídeo agendado real permanece bloqueado.** A API de modalidades apresenta o vídeo restrito como indisponível; o catálogo público não lista o profissional. Não há alteração de flags globais, pagamentos, contas, agenda ou dados de pacientes.

Antes de lançar: homologar seleção de especialidade/modalidade (inclusive Cardiologia), preços por profissional, agendamento e checkout PIX/Stripe, confirmação idempotente, chamada privada, encerramento, registro, documentos e mensagens vinculados ao mesmo atendimento, iOS/Android/web, ajustes do painel para não renderizar chat/imediato, e autorização explícita para produção. Não usar no credenciamento público até assinatura, RQE e regularização. A manutenção da comunicação clínica e documentos após a chamada não habilita uma modalidade de consulta por chat.
