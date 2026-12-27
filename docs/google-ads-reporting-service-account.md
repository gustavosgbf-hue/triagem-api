# Google Ads: identidade exclusiva dos relatórios

**Não ativa envio de conversões, nem Margem, nem altera campanhas.** A conta de serviço deve ser adicionada como usuária somente leitura em Admin → Acesso e segurança da conta de anúncios correta. Não reutilize a conta de serviço de planilhas, não conceda acesso de administrador. Verifique aprovação multiparte se exigida.

- Criar a conta de serviço no projeto Google Cloud da API Ads já ativa.
- Plano Hobby no Render: usar uma chave JSON dedicada, guardada como segredo `GOOGLE_ADS_REPORTING_SERVICE_ACCOUNT_JSON`; nunca no Git, chat, logs ou shell history. Remover cópias locais após a instalação segura. Rotacionar/revogar a chave se exposta.
- Manter `GOOGLE_ADS_CUSTOMER_ID`. A leitura usa v26 (ou `GOOGLE_ADS_REPORTING_API_VERSION`), sem token de desenvolvedor, que foi desativado em 09/09/2026. A identidade direta não usa MCC; caso necessário, configurar `GOOGLE_ADS_REPORTING_LOGIN_CUSTOMER_ID` apenas para relatórios. Não modificar os tokens/chaves existentes para compra ou Data Manager. O app solicita o token de curta duração à biblioteca Google automaticamente.
- A falta do novo segredo mantém o método legado de relatórios; segredo presente e inválido falha sem cair no legado.
- Publicar somente com autorização; verificar uma coleta de relatório administrativo (GAQL SearchStream, somente dados agregados de campanha). Não acionar retry de compras nem testes de upload. Cancelar caso a identidade não esteja limitada a leitura.
- Em plano Pro ou superior, avaliar federação OIDC do Render para eliminar chaves permanentes; não é necessário pagar upgrade para este PR.

Referências: https://developers.google.com/google-ads/api/docs/oauth/service-accounts e https://render.com/docs/oidc
