# Compras do Buddy pelas lojas

## Piloto Android

O BudBoost aceita recargas consumíveis individuais de teste do Google Play. A tela exige uma sessão de app pareado, permissão no piloto e a variante Play instalada pela loja. O piloto inicia desligado. O aceite de ponta a ponta com uma conta licenciada para testes continua pendente.

### Configuração do servidor

| Variável | Valor esperado |
| --- | --- |
| `GOOGLE_PLAY_STORE_PILOT` | `1` habilita o piloto em uma origem HTTPS. |
| `GOOGLE_PLAY_STORE_ACCOUNTS` | IDs das contas BudBoost de teste, separados por vírgulas. |
| `GOOGLE_PLAY_STORE_PACKAGE` | O identificador da versão instalada pelo testador e cadastrada no Play Console. Verifique o pacote gerado pelo perfil do EAS. |
| `GOOGLE_PLAY_STORE_PRODUCTS` | Array JSON de objetos com `productId` do Play e `credits` da recarga. Cadastre cada produto como consumível de quantidade única. O Play fornece título e preço ao aplicativo. |
| `GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_EMAIL` | Conta de serviço autorizada a consultar e consumir compras do aplicativo. |
| `GOOGLE_PLAY_STORE_SERVICE_ACCOUNT_PRIVATE_KEY` | Chave PEM correspondente, armazenada em segredo no servidor. |
| `GOOGLE_PLAY_STORE_PUSH_AUDIENCE` | Audiência exata configurada na entrega autenticada do Pub/Sub. |
| `GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_EMAIL` | E-mail da conta de serviço que autentica a entrega do Pub/Sub. |
| `GOOGLE_PLAY_STORE_PUSH_SERVICE_ACCOUNT_SUBJECT` | Identificador numérico da conta de serviço do Pub/Sub, esperado no claim `sub`. |
| `GOOGLE_PLAY_STORE_PUSH_SUBSCRIPTION` | Nome completo da assinatura Pub/Sub no formato `projects/…/subscriptions/…`. |

Configure a entrega autenticada em `POST /api/billing/store/google-play/rtdn`. O servidor confere assinatura, conta de serviço, audiência e assinatura Pub/Sub antes de aplicar um evento. As chamadas de verificação de compra usam a conta de serviço do servidor. [Autenticação de push](https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions) · [Notificações do Play](https://developer.android.com/google/play/billing/rtdn-reference)

O diário cifrado fica sob `billing/google-play/` no volume de dados. O servidor tenta completar operações pendentes ao iniciar e novamente durante a execução. A exclusão da conta remove o vínculo com a compra mesmo com o piloto desligado e conserva identificadores protegidos que impedem um crédito duplicado.

### Fluxo esperado no aplicativo

1. No Android, consulte `GET /api/config` com a sessão de app. Quando `billing.googlePlayStorePilot` estiver presente, consulte `GET /api/billing/store/google-play`.
2. O app consulta a Play Billing Library e exibe o preço no formato e na moeda que o Google Play retorna. Consulte novamente a oferta se o preço ou a disponibilidade mudarem. Ao abrir a compra, o app passa `obfuscatedAccountId` em `setObfuscatedAccountId`.
3. O app envia `productId` e `purchaseToken` para `POST /api/billing/store/google-play/purchases`. A tela acompanha o pagamento pendente e oferece **Verificar compras** para retomar uma entrega interrompida com o mesmo token. Ao voltar ao app, ela consulta novamente as compras abertas.
4. O servidor confirma a compra e consome o produto após registrar a recarga. Consulte o saldo do Buddy para atualizar a carteira. [Consulta da compra](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2/getproductpurchasev2) · [Consumo](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/consume)

Para o aceite externo, cadastre o testador tanto no BudBoost quanto no licenciamento de testes do Play. Confirme no diálogo do Play que o pagamento é de teste. Exercite compra pendente, conclusão, reabertura após falha, repetição do token e revogação. Confira que o saldo sobe uma vez e que o estorno remove apenas os créditos ainda disponíveis daquela recarga. [Testes no Google Play](https://developer.android.com/google/play/billing/test)

O projeto usa a Play Billing Library 9.1.0 no flavor `play`. O bundle desse flavor pode ser verificado localmente com `:app:bundlePlayRelease` e `-PbudboostApplicationId` igual ao pacote da listagem, após preparar os assets móveis. A versão local valida a compilação. O fluxo de pagamento exige instalação pela faixa de teste do Google Play. [Versões da Play Billing Library](https://developer.android.com/google/play/billing/release-notes)

## Validação prevista para iPhone

O servidor deverá associar um UUID estável à conta BudBoost e o app deverá enviá-lo ao StoreKit 2 como `appAccountToken`. Na validação, use a biblioteca oficial para verificar a transação assinada, o bundle, o ambiente e o produto. Recuse transações cujo `appAccountToken` esteja ausente ou pertença a outra conta. Confira a vigência atual na App Store Server API. Vincule `originalTransactionId` à conta e contabilize cada `transactionId` apenas uma vez. Use App Store Server Notifications V2 para conciliar renovação, estorno e expiração. A implementação e o aceite do iPhone continuam pendentes. [Vínculo de conta](https://developer.apple.com/documentation/appstoreserverapi/appaccounttoken) · [Situação de assinaturas](https://developer.apple.com/documentation/appstoreserverapi/get-all-subscription-statuses) · [Notificações da App Store](https://developer.apple.com/documentation/appstoreservernotifications/receiving-app-store-server-notifications)
