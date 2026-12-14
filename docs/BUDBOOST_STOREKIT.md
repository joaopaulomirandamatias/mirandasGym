# Recarga Buddy no StoreKit Sandbox

O piloto vincula compras de consumíveis StoreKit 2 à conta BudBoost que está aberta no aplicativo iOS. O preço vem da App Store. O servidor define quantos créditos cada produto de teste concede. A configuração começa desativada e o verificador aceita somente o ambiente `Sandbox`.

## Configuração do servidor

Use o bundle iOS registrado no App Store Connect. A configuração do projeto usa `com.mirandastech.budboost`. Prepare produtos consumíveis e contas de teste dedicadas para evitar misturar créditos de teste com saldos de usuários.

| Variável | Valor |
| --- | --- |
| `APPLE_STORE_PILOT` | `1` habilita novas compras de teste em origem HTTPS. |
| `APPLE_STORE_BUNDLE_ID` | Identificador do bundle iOS. |
| `APPLE_STORE_ACCOUNTS` | IDs das contas de teste BudBoost, separados por vírgula. |
| `APPLE_STORE_PRODUCTS` | Array JSON com `{ "productId": "buddy.credits.exemplo", "credits": 24 }`. O identificador e a quantidade são ilustrativos. |
| `APPLE_STORE_ISSUER_ID`, `APPLE_STORE_KEY_ID`, `APPLE_STORE_PRIVATE_KEY` | Credenciais da App Store Server API para recuperar avisos perdidos. Configure as três juntas. Guarde a chave privada no gerenciador de segredos do servidor. |

Os certificados raiz públicos do piloto acompanham a API em `api/billing/apple-certs/`. O SDK oficial verifica a cadeia e consulta o estado dos certificados via OCSP. Revise as raízes locais quando a Apple atualizar a cadeia de assinatura. O app usa a mesma origem HTTPS que recebe notificações V2 no App Store Connect. [Apple PKI](https://www.apple.com/certificateauthority/) · [SignedDataVerifier](https://apple.github.io/app-store-server-library-node/classes/SignedDataVerifier.html)

A API usa a sessão Bearer pareada nas rotas do aplicativo. O indicador `billing.appleStorePilot` aparece para uma conta que pode comprar ou verificar uma recarga própria já registrada. A conciliação roda na inicialização da API e a cada minuto. A exclusão de conta remove o vínculo do diário, inclusive quando o piloto estiver desativado. O diário criptografado usa `DATA_DIR/billing/apple-store/<bundle>.enc` e uma chave derivada do segredo persistente da API. Preserve os dois juntos no backup e use um único processo escritor para o diário e a carteira.

Para pausar compras novas, use `APPLE_STORE_PILOT=0` e preserve o bundle configurado e o diário. A API continua verificando notificações assinadas de compras conhecidas e de produtos que o catálogo já apresentou à mesma conta. Assim, um estorno integral impede a primeira concessão mesmo se a compra ainda não tiver chegado ao servidor. Uma reversão registrada durante a pausa pode alterar a decisão sem abrir uma concessão. Uma conta pareada com uma recarga própria pode verificar a pendência. O catálogo retorna os IDs recuperáveis com a lista de novas ofertas vazia. Se a configuração de histórico estiver incompleta, o recebimento de avisos assinados continua disponível para o diário existente. A recuperação de avisos perdidos precisa das três credenciais. [Tipos de notificação da Apple](https://developer.apple.com/documentation/appstoreservernotifications/notificationtype)

Com as credenciais da App Store Server API, a recuperação roda na inicialização e a cada cinco minutos. Ela consulta as notificações V2 já enviadas no Sandbox, valida novamente os avisos assinados e retoma páginas interrompidas pelo cursor criptografado `DATA_DIR/billing/apple-history/<bundle>.enc`. O cursor guarda as janelas ainda pendentes e os totais de falhas. Recibos e chaves ficam fora do cursor e dos logs. A Apple mantém o histórico do Sandbox por 30 dias. Lacunas fora desse prazo e casos que exigem revisão devem ser tratados antes de considerar a conciliação completa. [Histórico de notificações](https://developer.apple.com/documentation/appstoreserverapi/get-notification-history)

Se a recuperação registrar um aviso inválido que exige revisão, o alerta continua aparecendo nos logs da API depois do reinício, mesmo em uma consulta que não encontra avisos novos. O alerta é genérico. Confira a entrega no App Store Connect e compare o estado da transação no Sandbox antes de concluir a homologação do estorno.

### Conferir a configuração antes de habilitar o piloto

Execute no contêiner da API no Railway, com as variáveis do ambiente de testes. A consulta também funciona com `APPLE_STORE_PILOT=0`.

```sh
node billing/store-apple-preflight.js https://budboost.com.br
```

No repositório, o caminho é `api/billing/store-apple-preflight.js`. O relatório verifica o formato do bundle, da lista de testadores, dos produtos, dos certificados raiz e das credenciais. Com um bundle e credenciais válidos, consulta apenas a primeira página de avisos `TEST` de uma janela recente no Sandbox, sem reprocessar avisos nem escrever no diário. Uma página vazia também confirma o acesso. O relatório exibe a quantidade de contas e os IDs dos produtos configurados. Chaves, IDs dos testadores e dados retornados pela Apple ficam fora da saída. [Consulta de histórico no SDK](https://apple.github.io/app-store-server-library-node/classes/AppStoreServerAPIClient.html#getNotificationHistory)

O código de saída 1 indica que falta comprovar um dos itens do servidor. Após a checagem, valide o catálogo no aparelho, a conta de teste, a entrega V2 e o ciclo de compra e estorno. [Disponibilidade dos produtos no Sandbox](https://developer.apple.com/documentation/technotes/tn3186-troubleshooting-in-app-purchases-availability-in-the-sandbox)

## Contrato do aplicativo

| Chamada | Entrada e resultado |
| --- | --- |
| `GET /api/billing/store/apple/products` | Bearer da conta BudBoost autorizada a comprar ou recuperar recargas próprias. Retorna `{ mode: "sandbox", appAccountToken, products: [{ productId, credits }], recoveryProductIds }`. |
| `POST /api/billing/store/apple/purchase` | Mesmo Bearer e corpo `{ signedTransactionInfo }` com o JWS original do StoreKit. Retorna `200` com `{ status: "granted" }` ou `{ status: "revoked" }`. |
| `POST /api/billing/store/apple/notifications` | Apple encaminha `{ signedPayload }` em V2. Após a verificação e conciliação, o servidor responde `200` com `{ ok: true }`. |

1. Busque os produtos na Apple usando os IDs retornados e apresente o preço localizado do StoreKit. Passe `.appAccountToken(UUID)` no `Product.purchase` da conta que iniciou a compra. O catálogo e o UUID vêm do servidor e requerem sessão nativa elegível. [Opção appAccountToken](https://developer.apple.com/documentation/storekit/product/purchaseoption/appaccounttoken(_:))
2. Envie `jwsRepresentation` de uma transação verificada. Chame `finish()` depois de receber `granted` ou `revoked`. Para falha temporária, mantenha a transação pendente e tente novamente com a conta que iniciou a compra. `400` indica prova inválida ou vínculo incompatível, `404` significa indisponível para a sessão e `429` informa o tempo de espera em `Retry-After`.
3. Trate `Transaction.updates` e `Transaction.unfinished` ao abrir o app ou retomar o pareamento. Uma nova tentativa usa o mesmo ID e a quantidade de créditos registrada na validação do recibo ou na primeira concessão. Se `finish()` falhar após um estorno, consulte novamente a API antes de tentar finalizar. Uma reversão pode tornar a recarga elegível à primeira concessão mesmo quando o aparelho apresenta o mesmo JWS. Nunca persista o JWS em métricas, logs ou relatórios de erro. [Atualizações da transação no StoreKit](https://developer.apple.com/documentation/storekit/transaction/updates)
4. Use `recoveryProductIds` para concluir compras de produtos retirados do catálogo quando o BudBoost já tiver registrado a validação do recibo, a concessão ou a revogação. Esses IDs aparecem na recuperação de compras. Mantenha a oferta ativa até confirmar as compras do piloto que ainda não chegaram à API.

Se o catálogo de ofertas falhar, verifique uma compra já iniciada e depois reconecte o iPhone com a tela de recargas aberta. A lista de produtos e os preços devem voltar sem reabrir a compra. Repita usando o botão **Verificar compras** após restabelecer a conexão.

Ao tocar em **Comprar**, o aplicativo confirma na API a conta vinculada, o produto e a quantidade de créditos exibida. O StoreKit confere o preço localizado antes de abrir o pagamento. Para testar a pausa, deixe a tela com uma oferta aberta e desative novas compras. Toque na oferta anterior e confirme que o pagamento não abre. A conta ainda pode usar **Verificar compras** para concluir um recibo conhecido.

## Concessões, estornos e privacidade

A API valida ambiente, bundle, produto permitido, tipo consumível, quantidade unitária, identificador, datas e `appAccountToken`. O valor dos créditos só vem do catálogo do servidor. A API guarda a intenção antes de alterar a carteira. O mesmo identificador de concessão permite repetir a operação em caso de falha de armazenamento. Junto ao vínculo da conta, o diário guarda os identificadores protegidos de até 48 produtos oferecidos mais recentemente. Eles servem para reconhecer estornos e reversões de uma compra que ainda não chegou à carteira. A exclusão da conta remove esse vínculo. Registros antigos ganham a associação na próxima consulta de um catálogo com ofertas. Se um aviso anterior passou pelo cursor antes de existir esse vínculo, trate a transação pendente com uma nova entrega do aviso assinado ou na revisão da conciliação.

O servidor verifica a assinatura do envelope V2 e a assinatura do JWS interno. O `signedDate` do envelope ordena os avisos da mesma transação. Um estorno integral bloqueia a concessão. Com estorno parcial, a confirmação nativa concede somente os créditos restantes. A concessão inicial requer confirmação nativa mesmo quando um aviso já chegou. `CONSUMPTION_REQUEST` recebe uma resposta de entrega. O consumo fica na carteira do BudBoost. [Ordem dos avisos](https://developer.apple.com/documentation/appstoreservernotifications/signeddate) · [Recebimento de notificações](https://developer.apple.com/documentation/appstoreservernotifications/responding-to-app-store-server-notifications)

Se o estorno integral chegar depois da validação do recibo e antes da primeira gravação dos créditos, a revogação fica registrada no diário. O estorno só desativa lotes que existem na carteira. Ao testar a reversão, retire a conta da lista do piloto e reinicie a API. A decisão pode mudar no diário enquanto o primeiro crédito ainda aguarda uma conta autorizada. Para uma compra já validada que continua autorizada, a pausa de novas vendas permite concluir o saldo devido, aplicando eventual estorno parcial.

Com a App Store Server API configurada, o BudBoost registra o vínculo e a quantidade de créditos quando valida o recibo assinado. O diário dispensa o JWS bruto. A API ainda precisa confirmar a transação atual no Sandbox antes de gravar a primeira recarga na carteira. Se a consulta falhar ou perder as credenciais, a API responde `503` e mantém o vínculo para uma nova tentativa. O titular ainda autorizado pode concluir essa mesma transação com a quantidade original após pausar novas compras, trocar a quantidade de créditos ou retirar a oferta. Um estorno parcial confirmado reduz a recarga, e um estorno integral impede a concessão. Na homologação, confira a retomada do mesmo recibo após uma falha temporária e um estorno que já aparece na consulta enquanto o aviso correspondente ainda está pendente. [Consulta de uma transação à Apple](https://developer.apple.com/documentation/appstoreserverapi/get-transaction-info)

O diário continua no formato `v1`. Uma versão anterior da API lê a entrada, mas ignora a quantidade reservada enquanto o recibo aguarda a confirmação da Apple. A garantia de retomada com o valor original depende da versão atual.

O percentual assinado vai de 0 a 100000. O BudBoost multiplica os créditos originais pela fração estornada e arredonda para baixo. Em uma recarga de 24 créditos, um estorno de 67,932% retira até 16 créditos daquele lote. O saldo disponível tem piso zero e os créditos já consumidos continuam registrados. Uma resposta pendente é cancelada se o lote original já não cobrir sua reserva. Cada aviso traz o percentual total refletido na transação. Uma reversão autenticada restaura o saldo disponível no lote original, mesmo se o titular ativo saiu da lista de teste. Se a concessão inicial ainda não chegou à carteira, a confirmação segue as regras do piloto. [Percentual de estorno da Apple](https://developer.apple.com/documentation/appstoreservernotifications/revocationpercentage) · [Notificações da App Store](https://developer.apple.com/documentation/AppStoreServerNotifications/notificationType?changes=l_1_1)

### Manifesto de privacidade do app iOS

O manifesto do alvo BudBoost declara nome, e-mail opcional, IDs da conta e da instalação, treinos e dados de saúde sincronizados, fotos e vídeos enviados, conteúdo do usuário e histórico de compras. A categoria `Contacts` descreve as relações dentro dos Desafios. A categoria `ProductInteraction` inclui os eventos de autenticação guardados para auditoria de segurança. Os dados são vinculados à conta e usados para operar o app, sem rastreamento publicitário. Dados de treino também podem personalizar o Buddy quando a pessoa autoriza. [Manifesto do app](../frontend/ios/App/App/PrivacyInfo.xcprivacy) · [Categorias da Apple](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacycollecteddatatypes/nsprivacycollecteddatatype)

O CI compara o manifesto incluído no archive de iPhone com o arquivo do repositório e lista os manifestos adicionais das dependências e extensões empacotadas. Use **Generate Privacy Report** no Xcode Organizer para conferir a declaração agregada antes de preencher os campos de privacidade e o link da política no App Store Connect. [Archive de validação](../.github/workflows/budboost-ios-device.yml) · [Relatório de privacidade do Xcode](https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests)

O iOS aplica o atributo de exclusão de backup às pastas gerenciadas do BudBoost, incluindo o espelho dos treinos, as cópias automáticas e a pasta `Library/WebKit` do app. A marca na pasta abrange o armazenamento local da WebView quando o WebKit retira a exclusão aplicada a uma origem específica. A fila do relógio e o arquivo do widget também recebem o atributo após a gravação. Os arquivos existentes permanecem nos mesmos caminhos, e a exportação manual continua no seletor de compartilhamento. O CI tem uma verificação Foundation de arquivos existentes e de substituição atômica. Confira o backup e a restauração em um iPhone antes do envio para revisão. [Diretriz 5.1.3 da Apple](https://developer.apple.com/app-store/review/guidelines/#health-and-health-research) · [Exclusão por origem no WebKit](https://github.com/WebKit/WebKit/blob/WebKit-7622.2.11/Source/WebKit/NetworkProcess/storage/NetworkStorageManager.cpp#L356-L405)

O teste de atualização em modo local registra um treino pela interface na revisão anterior à exclusão de backup e instala a compilação candidata por cima. Como o iOS pode mudar o caminho absoluto do contêiner, o roteiro consulta o caminho atual e compara o arquivo do treino byte a byte antes de abrir a nova versão. Depois de conferir o treino na interface, consulta novamente o contêiner e verifica o identificador, a série e a anotação no arquivo persistido. Também confere a marca na pasta do WebKit e a presença do armazenamento local sob essa pasta. A fila do relógio, o widget e a restauração do iCloud exigem suas próprias verificações. [Workflow do simulador](../.github/workflows/budboost-ios-simulator.yml) · [Dados durante a atualização do iOS](https://developer.apple.com/library/archive/technotes/tn2285/)

## Validação do piloto

```sh
cd api
node --test --test-concurrency=1 test/store-apple.test.js
```

Os testes locais usam transações e notificações fictícias com os campos do contrato da Apple, repetição, estados fora de ordem, troca de conta, exclusão e retomada de escrita persistente. Também verificam que o SDK oficial rejeita um JWS sem assinatura válida, sem rede.

### Compra local no simulador

O workflow [BudBoost iOS Simulator QA](../.github/workflows/budboost-ios-simulator.yml) usa um produto consumível fictício de configuração local do Xcode. O teste nativo verifica preço, vínculo com a conta, retomada e finalização da transação após confirmação de teste. A configuração do produto fica no alvo de XCTest. A API pública valida recibos do Sandbox da App Store e rejeita os ambientes locais `Xcode` e `LocalTesting`. [StoreKit Testing no Xcode](https://developer.apple.com/documentation/xcode/setting-up-storekit-testing-in-xcode)

Enquanto a compra estiver pendente, a pessoa pode voltar ao Buddy pelo botão próximo ao status. A Apple ainda pode aprovar o pedido. Ao reabrir as recargas, o BudBoost consulta transações pendentes antes de habilitar outra compra. O XCTest de recusa cobre o caso em que o StoreKit deixa de aguardar autorização e a consulta volta vazia. [Testar pedidos de autorização no Xcode](https://developer.apple.com/documentation/storekit/testing-ask-to-buy-in-xcode)

### Homologação na App Store Sandbox

Antes do teste, confirme com o titular da equipe que o **Paid Apps Agreement** está ativo no App Store Connect e que os dados bancários e fiscais exigidos foram enviados. Use o App ID explícito `com.mirandastech.budboost` e um perfil de assinatura que conceda a capacidade **In-App Purchase**. Esses pré-requisitos também valem para o catálogo de teste do Sandbox. [Configuração de compras na Apple](https://developer.apple.com/help/app-store-connect/configure-in-app-purchase-settings/overview-for-configuring-in-app-purchases/) · [Diagnóstico do catálogo Sandbox](https://developer.apple.com/documentation/technotes/tn3186-troubleshooting-in-app-purchases-availability-in-the-sandbox)

Para homologar, use um build iOS conectado à App Store Sandbox ou TestFlight, os produtos consumíveis cadastrados, uma URL HTTPS de notificações V2 do Sandbox e as credenciais de histórico. O perfil `ios-testflight` já resolve a configuração Release de loja no Expo. A mesma versão interna pode servir ao teste de compra, abertura e lembretes no aparelho. Verifique a confirmação e a retomada após perda de rede em um dispositivo, os estornos parcial e integral, a reversão, a recuperação de um aviso perdido e o saldo depois de cada etapa. Inclua um estorno integral de uma oferta já apresentada cuja compra ainda aguarda confirmação no BudBoost. Recupere o aviso com o piloto pausado e confira que o recibo anterior ao estorno continua sem conceder créditos após reabrir o piloto. [Build de teste para iPhone](BUDBOOST_IOS_REMINDERS_QA.md#aceite-em-aparelho) · [Testes de estorno no Sandbox](https://developer.apple.com/documentation/storekit/testing-refund-requests)
