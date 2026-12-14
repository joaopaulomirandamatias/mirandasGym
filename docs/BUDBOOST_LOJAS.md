# Compras do Buddy pelas lojas

## Links de Desafios e Rotinas nos apps instalados

Os novos links de `budboost.com.br` usam `/abrir/desafios` e `/abrir/rotina`. O convite ou a rotina fica no fragmento. Quando o aparelho entrega o link ao app, o BudBoost mostra a prévia e aguarda a confirmação da pessoa. No navegador, o endereço redireciona para a mesma prévia. Os links antigos continuam utilizáveis no navegador.

Configure os identificadores públicos no **serviço web** do Railway. Cada documento é publicado na raiz de `.well-known` após o deploy do serviço quando o respectivo valor é válido.

| Variável | Valor esperado |
| --- | --- |
| `BUDBOOST_ANDROID_APP_LINK_SHA256` | SHA-256 do certificado que assina o app distribuído com o pacote `com.mirandastech.budboost`. Use o certificado de assinatura do Play para a instalação pela loja. Para uma distribuição direta autorizada, use o certificado do APK distribuído. Separe fingerprints com vírgula e preserve os dois-pontos de cada SHA-256. |
| `BUDBOOST_IOS_APP_LINK_IDENTIFIER` | Valor completo de `application-identifier` do BudBoost assinado, incluindo o prefixo antes de `com.mirandastech.budboost`. O perfil precisa incluir `applinks:budboost.com.br` nos domínios associados. |

No domínio HTTPS, confira `/.well-known/assetlinks.json` e `/.well-known/apple-app-site-association`. Cada arquivo configurado deve responder `200` com `application/json` no próprio endereço. Na homologação, abra um convite e uma rotina em um aparelho com a versão assinada, com o app fechado e já aberto. Confira a prévia antes e depois do login. Repita em um aparelho sem o app para validar o caminho pelo navegador. [Verificar Android App Links](https://developer.android.com/training/app-links/verify-applinks) · [Domínios associados no iPhone](https://developer.apple.com/documentation/xcode/supporting-associated-domains)

Os endereços HTTPS antigos do domínio `opengym.ch` seguem para o site de origem. Para abrir diretamente no BudBoost, use um link compartilhado pelo próprio BudBoost.

### Etiquetas NFC do BudBoost

As novas etiquetas gravam um endereço como `https://budboost.com.br/nfc#/nfc?do=start`. A ação fica no fragmento e chega ao navegador depois do redirecionamento para a entrada do app. Quem ainda estiver fora da conta pode entrar e confirmar a ação quando o perfil estiver pronto. Abrir um exercício, iniciar o treino e mostrar o check-in usam os mesmos registros da conta.

Em **Configurações**, use a opção de ler a etiqueta dentro do app para recuperar adesivos antigos. O leitor interpreta os links já gravados, inclusive os que apontam para `opengym.ch`, no próprio aparelho. A leitura aceita a URI NDEF da etiqueta do BudBoost.

O Android 16 entrega etiquetas com URL HTTPS como links comuns. O App Link verificado inclui `/nfc`, e o filtro NDEF também aceita essa rota nas versões anteriores do Android. No iPhone, `/nfc` entra no documento de associação quando o identificador do app assinado estiver configurado no Railway. Até essa configuração, o navegador pode abrir a URL do BudBoost e oferecer a mesma ação após o login. [NFC no Android](https://developer.android.com/develop/connectivity/nfc/nfc) · [Leitura em segundo plano no iPhone](https://developer.apple.com/documentation/CoreNFC/adding-support-for-background-tag-reading)

Para homologar no aparelho, grave uma etiqueta e leia com o app aberto e fechado. Repita com uma etiqueta antiga pela opção de leitura. Confira a abertura em outro navegador, a espera pelo login, o descarte depois de cancelar e o endereço associado da versão assinada. Use um cartão de check-in fictício e verifique se o identificador permanece no fragmento.

## Piloto Android

O BudBoost aceita recargas consumíveis individuais de teste do Google Play. A tela exige uma sessão de app pareado, permissão no piloto e a variante Play. A distribuição padrão exige uma instalação pela loja. O piloto inicia desligado. O aceite de ponta a ponta com uma conta licenciada para testes continua pendente.

### Perfil de pagamentos e produtos

No Play Console, abra **Monetizar com o Google Play → Produtos → Produtos únicos**. Essa página exige um perfil de pagamentos do Google Payments vinculado. Na conferência de 14 de dezembro de 2026, o Console do BudBoost solicitava criar ou selecionar esse perfil. O responsável pela conta pode fazer isso em **Configurações → Perfil para pagamentos**. Depois, os produtos consumíveis podem ser preparados para a homologação. [Perfil de pagamentos no Console](https://play.google.com/console/u/0/developers/8104322136932275939/paymentssettings) · [Ajuda do Google sobre o perfil de pagamentos](https://support.google.com/googleplay/android-developer/answer/7161426)

### Configuração do servidor

| Variável | Valor esperado |
| --- | --- |
| `GOOGLE_PLAY_STORE_PILOT` | `1` habilita novas compras de teste em uma origem HTTPS. |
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

Para cada recarga, configure uma única opção de compra regular com preço na região do testador. O BudBoost exibe esse preço e espera uma opção regular por produto. [Opções de compra e ofertas do Google Play](https://developer.android.com/google/play/billing/one-time-product-multi-purchase-options-offers)

### Verificar catálogo e acesso a estornos antes do teste

No ambiente privado que já tem as variáveis do servidor, execute a consulta com a origem HTTPS do BudBoost, a região a conferir e a moeda esperada. O resultado mostra como `GOOGLE_PLAY_STORE_PILOT` está configurada. A leitura de catálogo também funciona com novas compras pausadas.

```sh
node api/billing/store-google-preflight.js https://budboost.com.br BR BRL
```

No contêiner da API no Railway, o caminho começa em `billing`.

```sh
node billing/store-google-preflight.js https://budboost.com.br BR BRL
```

Compare o pacote do relatório com o pacote do AAB. A consulta confirma o SKU, a existência de uma única opção de compra direta ativa e disponível na região informada, a quantidade unitária e o preço na moeda esperada. Ela usa a conta de serviço já configurada para ler o catálogo. O resultado distingue acesso negado de produto que não pôde ser localizado. [Consulta de produto no Google Play](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts/get) · [Opções e disponibilidade por região](https://developers.google.com/android-publisher/api-ref/rest/v3/monetization.onetimeproducts)

O campo `publisherVoidedPurchasesAccess` confirma se a conta de serviço tem acesso à consulta usada para recuperar estornos. A chamada pede apenas informações de paginação. Se a consulta retornar `acesso-negado`, confira a permissão **Ver relatórios financeiros** no Play Console. [Permissão para consultar estornos](https://developers.google.com/android-publisher/voided-purchases)

O comando retorna código de saída 1 se faltar a confirmação de algum SKU, o acesso à consulta de estornos ou a validação do formato local de RTDN. A região efetiva do testador, o licenciamento, a entrega da notificação e o fluxo de compra, consumo e estorno exigem testes separados. [Ambiente de teste do Google Play](https://developer.android.com/google/play/billing/test/setup) · [Notificações do Google Play](https://developer.android.com/google/play/billing/rtdn-reference)

O diário cifrado fica sob `billing/google-play/` no volume de dados. Quando o Google Play confirma que um pedido vinculado ainda aguarda pagamento, o servidor registra o produto e a quantidade de créditos da oferta. A API retoma esse pedido ao iniciar e novamente durante a execução. Após a confirmação do pagamento, o titular ainda autorizado recebe a quantidade registrada, inclusive se a oferta mudar ou sair do catálogo. O preço continua definido pelo Play. A exclusão da conta remove o vínculo com a compra mesmo com o piloto desligado e conserva identificadores protegidos que impedem um crédito duplicado. [Ciclo de compra no Google Play](https://developer.android.com/google/play/billing/lifecycle/one-time)

### Fluxo esperado no aplicativo

1. No Android, consulte `GET /api/config` com a sessão de app. Quando `billing.googlePlayStorePilot` estiver presente, consulte `GET /api/billing/store/google-play`.
2. O app consulta a Play Billing Library e exibe o preço no formato e na moeda que o Google Play retorna. Ao tocar em **Comprar**, o BudBoost confere se o produto e a quantidade de créditos continuam disponíveis para a conta. Se o catálogo mudou, confira a oferta atual antes de confirmar. A ponte do Google Play também confere o preço e a moeda e, ao abrir a compra, passa `obfuscatedAccountId` em `setObfuscatedAccountId`.
3. O app envia `productId` e `purchaseToken` para `POST /api/billing/store/google-play/purchases`. A tela acompanha o pagamento pendente e oferece **Verificar compras** para retomar uma entrega interrompida com o mesmo token. Ao voltar ao app, ela consulta novamente as compras abertas.
4. O servidor confirma a compra e consome o produto após registrar a recarga. Se o Play deixar de listar uma compra que estava em acompanhamento, o app consulta o saldo do Buddy. A confirmação na tela continua vinculada a um resultado confirmado da compra. [Consulta da compra](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2/getproductpurchasev2) · [Consumo](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/consume)

Para o aceite externo, cadastre o testador tanto no BudBoost quanto no licenciamento de testes do Play. Confirme no diálogo do Play que o pagamento é de teste. Exercite compra pendente, conclusão, reabertura após falha, repetição do token e revogação. Confira que o saldo sobe uma vez e que o estorno remove apenas os créditos ainda disponíveis daquela recarga. [Testes no Google Play](https://developer.android.com/google/play/billing/test)

Se a primeira consulta ao Google Play ainda não localizar o recibo e retornar `404`, o BudBoost mantém a possibilidade de tentar novamente em **Verificar compras**. Confira que o saldo só aumenta depois de a consulta confirmar a compra e que repetir a verificação mantém uma única concessão. [Consulta da compra](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.productsv2/getproductpurchasev2)

Repita **Verificar compras** quando a resposta se perder após o BudBoost gravar os créditos e consumir o produto. Em uma falha temporária da consulta ao Google, o app pode recuperar a confirmação registrada para a mesma conta, o mesmo produto e a mesma compra. Confira que o saldo só aumenta uma vez, inclusive após reiniciar a API. Repita com um cancelamento em apuração e confira que o app aguarda o resultado antes de exibir a confirmação. [Ciclo de compra no Google Play](https://developer.android.com/google/play/billing/lifecycle/one-time)

Quando chega `ONE_TIME_PRODUCT_CANCELED` com um token e um produto já vinculados, o BudBoost grava a pendência antes de consultar a compra no Google Play. Isso bloqueia novas concessões e consumo daquela compra enquanto o cancelamento estiver em apuração. Para um token novo, o vínculo exige a confirmação da conta e do produto pelo Google. Se a consulta falhar, retornar `404` ou indicar que a compra ainda está paga ou pendente, o saldo permanece como está. A API volta a consultar os cancelamentos registrados após reiniciar e durante a execução. O webhook retorna `503` enquanto a apuração estiver em andamento para que o Pub/Sub também possa repetir o aviso. Uma pendência da versão anterior sem token pode recuperá-lo com a reentrega. Para esse aviso, o saldo só é ajustado quando o Google confirma `CANCELLED` ou a quantidade reembolsável da recarga unitária cai a zero. O token fica cifrado enquanto a consulta for necessária e sai do diário após essa confirmação ou a exclusão da conta. [Cancelamento no Google Play](https://developer.android.com/google/play/billing/lifecycle/one-time#handle-canceled-transactions) · [Reentregas do Pub/Sub](https://docs.cloud.google.com/pubsub/docs/push#receive_push_messages)

Um aviso de cancelamento para uma compra já vinculada fica registrado também quando outra consulta ao Google está em andamento. Se o consumo já estiver em curso, a API mantém a pendência e o token cifrado sem confirmar a entrega ao aplicativo. No reinício, ela retoma a apuração a partir desse registro. O saldo que já entrou só muda quando o cancelamento for confirmado pelo Google.

O BudBoost consulta a Voided Purchases API para conciliar estornos de recargas avulsas caso o aviso do Play atrase ou se perca. A conta de serviço do piloto precisa da permissão **Ver relatórios financeiros** no Play Console. A consulta usa os identificadores protegidos de compras já reconhecidas e registra o avanço depois de aplicar todas as páginas. O Google fornece até 30 dias de histórico. Para homologar, faça uma recarga de teste, revogue a compra com o aviso em tempo real indisponível e aguarde a conciliação. Ao entregar posteriormente o aviso original, confira que o saldo sofre um único ajuste. [Voided Purchases API](https://developers.google.com/android-publisher/voided-purchases)

Para pausar novas compras, use `GOOGLE_PLAY_STORE_PILOT=0`. Preserve o identificador do pacote, o diário e as credenciais de consulta e de push. Com essa configuração, a API retoma a apuração de cancelamentos conhecidos mesmo se a conta ou o produto sair do piloto. Para homologar, simule uma falha na consulta após o aviso, reinicie a API com as compras pausadas e restabeleça a consulta. Verifique que a confirmação do Google ajusta o saldo uma única vez, antes mesmo de o Pub/Sub repetir o aviso. [Cancelamentos no Google Play](https://developer.android.com/google/play/billing/lifecycle/one-time#handle-canceled-transactions) · [Confirmação de avisos no Pub/Sub](https://docs.cloud.google.com/pubsub/docs/push)

Repita a pausa com a tela de recargas ainda aberta no Android. Ao tocar em uma oferta exibida antes da pausa, confira que a tela pede uma atualização e que o diálogo do Google Play não abre. Use **Verificar compras** para consultar as compras já conhecidas pela tela.

O projeto usa a Play Billing Library 9.1.0 no flavor `play`. No diretório `frontend`, o perfil `play-internal` do Expo gera e verifica a assinatura de `BudBoost-Play.aab` para o pacote `com.mirandastech.budboost`. Use a chave de upload aprovada no Play Console em `frontend/credentials.json`. Guarde o arquivo e a chave no ambiente privado de compilação. O perfil usa essa credencial explícita para assinar o pacote da loja. [Credenciais locais do Expo](https://docs.expo.dev/app-signing/local-credentials/)

```sh
eas build --platform android --profile play-internal
```

Antes de enviar, compare o SHA-256 do certificado da keystore usada pelo Expo com o certificado de upload registrado no Play Console. Confira também o maior `versionCode` já usado no app, incluindo as faixas de teste. Envie o AAB assinado à faixa interna e instale pelo link de adesão com uma conta licenciada para testar compras. Se o Google Play assinar a versão de teste com um certificado incompatível com o APK público, use outro aparelho ou um emulador separado para preservar a instalação atual. [Assinatura no Google Play](https://developer.android.com/studio/publish/app-signing#app-signing-google-play) · [Versionamento](https://developer.android.com/studio/publish/versioning) · [Testes internos do Google Play](https://support.google.com/googleplay/android-developer/answer/9845334)

Antes de disponibilizar o AAB, o perfil `play-internal` confere a assinatura e usa o Bundletool com versão e SHA-256 fixos. A checagem valida o pacote do BudBoost, o manifesto da variante Play e o alinhamento de 16 KiB solicitado para os APKs que o Play gerar. Também confere o alinhamento dos segmentos de carga em cada biblioteca nativa de 64 bits. A mesma verificação de conteúdo funciona com um AAB local sem assinatura, usando Java e `unzip`. [Bundletool 1.18.1](https://github.com/google/bundletool/releases/tag/1.18.1) · [Alinhamento de 16 KiB no Android](https://developer.android.com/guide/practices/page-sizes)

A verificação local mostra a API-alvo e o `versionCode` do manifesto compilado. Para o BudBoost, ela exige API-alvo 36 ou superior e um `versionCode` entre 1 e 2.100.000.000. Antes do envio, confira se o código é superior ao da versão anterior e ainda está disponível no Play Console. [API-alvo exigida pelo Google Play](https://support.google.com/googleplay/android-developer/answer/11926878) · [Versionamento no Android](https://developer.android.com/studio/publish/versioning)

```sh
node scripts/verify-play-android-aab.mjs caminho/para/BudBoost-Play.aab caminho/para/bundletool-all-1.18.1.jar
```

Os perfis do Expo recusam certificados de assinatura desativados para novas distribuições. No APK direto, a verificação também confere o certificado efetivo na versão mínima do Android e exige a prova de rotação que conserva os dados instalados e bloqueia o retorno à assinatura anterior. [Verificação e rotação de assinaturas](https://developer.android.com/tools/apksigner)

O perfil `preview` pode incorporar uma prova de rotação já aprovada. O ambiente de compilação recebe o arquivo em `BUDBOOST_ANDROID_APK_LINEAGE_FILE` e o Expo injeta a credencial da chave sucessora. O processo automático exige API mínima 28, a primeira versão do Android que verifica a linhagem. O projeto ainda declara API mínima 24. Aparelhos nas APIs 24 a 27 exigem o certificado anterior para atualizar a instalação existente, e esse certificado está bloqueado. [Variáveis de arquivo no Expo](https://docs.expo.dev/eas/environment-variables/) · [Rotação de chaves no Android](https://source.android.com/docs/security/features/apksigning/v3)

### Configurações da ficha do Android

Na conferência de 13/12/2026, o BudBoost estava classificado como **App** e a categoria ainda aparecia como **Não selecionados**. No Play Console, abra **Presença na loja → Configurações da loja**. Para a revisão da ficha, a categoria proposta é **Saúde e fitness** e o site é `https://budboost.com.br`. Os campos de e-mail, telefone e site estavam em branco. Confirme qual e-mail de suporte deve aparecer na ficha antes de preencher os dados públicos. [Configurações da loja do BudBoost](https://play.google.com/console/u/0/developers/8104322136932275939/app/4973011290897697339/store-settings) · [Ajuda do Play Console](https://support.google.com/googleplay/android-developer/answer/9859673?hl=pt-Br)

Em 14/12/2026, o painel marcava **0 de 12 itens da ficha** e **0 de 3 etapas do teste interno**. A ficha lista política de privacidade, detalhes de login, anúncios, classificação, público-alvo, segurança dos dados, apps governamentais, recursos financeiros, saúde, status de comerciante, categoria e contato, e detalhes do app. O teste interno lista a seleção de testadores, a criação da versão e sua conferência antes da distribuição. [Painel do BudBoost no Play Console](https://play.google.com/console/u/0/developers/8104322136932275939/app/4973011290897697339/app-dashboard) · [Preparação da ficha para análise](https://support.google.com/googleplay/android-developer/answer/9859455)

### Exclusão da conta no site

Use o endereço público **Excluir conta do BudBoost** no campo de exclusão de conta do Play Console. O botão **Abrir minha conta** leva à página **Conta** no navegador. Se for preciso entrar, faça login e depois selecione **Excluir minha conta**. O fluxo usa a sessão e a confirmação que o BudBoost já exige para essa operação. Para verificar o endereço antes de enviar, abra-o em uma janela privada e faça o percurso com uma conta de teste. [Página pública de exclusão](https://budboost.com.br/excluir-conta.html) · [Requisitos do Google Play](https://support.google.com/googleplay/android-developer/answer/13327111?hl=pt-BR)

O acesso termina após o servidor registrar a solicitação de exclusão. Se o processamento ainda estiver em curso, a tela informa a pendência. Ao reiniciar, o servidor retoma a limpeza, inclusive se precisar usar a cópia local da base de contas. Para restaurar uma cópia completa do volume, use o roteiro de conferência antes de liberar o acesso. [Recuperação do volume do BudBoost](BUDBOOST_RECUPERACAO.md) · [Orientações da Apple sobre exclusão de conta](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion)

Se a pessoa já tem um código de redefinição, **Perdeu o acesso? → Usar código de redefinição** abre o formulário no navegador e no app BudBoost. Ao começar por **Abrir minha conta** no site de exclusão, a página **Conta** continua sendo o destino após entrar. O código da senha é separado do código para adicionar um dispositivo com chave de acesso.

### Política de privacidade, saúde e Desafios

Publique a política do BudBoost em português, com a identificação do responsável pelo tratamento, um canal de privacidade atendido e os prazos de retenção aplicáveis. Use a mesma URL HTTPS no Play Console, no app e no atalho de informações do Health Connect. Confira os três caminhos, incluindo a abertura do atalho com o Android fechado. O endereço de exclusão de conta é preenchido no campo próprio. [Dados do usuário no Google Play](https://support.google.com/googleplay/android-developer/answer/10144311?hl=pt-BR) · [Política do Health Connect](https://developer.android.com/health-and-fitness/health-connect/get-started#show-privacy-policy)

Para teste fechado, teste aberto ou produção, preencha **Segurança dos dados** e a declaração de apps de saúde de acordo com a variante Play a ser enviada. A dispensa do formulário de Segurança dos dados vale enquanto o app estiver ativo exclusivamente no teste interno. Confira dados de conta, atividade física, saúde, mídia e áudios sincronizados, conteúdo de Desafios, mensagens do Buddy, notificações e compras. Inclua os fluxos dos SDKs em uso, como os diagnósticos e os identificadores descritos pelo scanner de códigos do Google. [Segurança dos dados](https://support.google.com/googleplay/android-developer/answer/10787469?hl=pt-BR) · [Declaração de saúde](https://support.google.com/googleplay/android-developer/answer/14738291?hl=pt-BR) · [Dados do scanner](https://developers.google.com/ml-kit/android-data-disclosure)

No Health Connect e no app Saúde, confira o aviso antes dos controles de importação. Frequência cardíaca dos treinos, pesagens e atividades podem compor o diário sincronizado. Composição corporal, duração do sono, frequência cardíaca em repouso, variabilidade cardíaca e passos ficam no arquivo local da integração. Se o usuário iniciar o treino com uma nota de sono no check-in, essa nota pode acompanhar o diário. No Android, o arquivo local da integração é excluído pelas regras do sistema. O diário continua elegível ao backup e à transferência de aparelho. [Importação de saúde](../frontend/src/lib/health-sync.js) · [Regras de backup do Android](https://developer.android.com/identity/data/autobackup?hl=pt-BR)

No simulador do iPhone, duas execuções da atualização da versão 84 para a 85 preservaram o mesmo treino fictício. Os testes compararam o arquivo local antes de abrir a versão 85 e confirmaram o identificador do treino após a abertura. A checagem encontrou a exclusão de backup nos dois diretórios de LocalStorage e no contêiner do WebKit. A validação de watch, widget e instalação assinada depende dos respectivos testes. [Primeira prova](https://github.com/joaopaulomirandamatias/mirandasGym/actions/runs/49241036332/artifacts/16736281747) · [Repetição](https://github.com/joaopaulomirandamatias/mirandasGym/actions/runs/49256668416/artifacts/16744006617)

O aceite das regras de publicação fica na conta BudBoost, com a versão do texto e a data registrada pelo servidor. A interface mostra a versão atual antes de enviar uma publicação. Para testar com o APK anterior, faça o aceite em **Desafios → Regras da comunidade** no navegador e volte ao app com a mesma conta. Confira criação de desafio, foto, comentário, conquista e atualização de item na Biblioteca. Treino, leitura, retirada, bloqueio e denúncia continuam disponíveis a quem ainda não aceitou.

Em **Administração → Moderação dos Desafios**, a equipe pode revisar denúncias de participantes, fotos compartilhadas e comentários. Denúncias contra quem organiza seguem diretamente para essa fila. Quem denuncia também pode escolher a equipe ao reportar um check-in ou comentário. A interface omite a identidade de quem denunciou. O organizador continua responsável pelas denúncias normais do próprio desafio.

A triagem local sinaliza comentários e respostas para análise humana. Eles ficam fora da conversa e dos avisos até aprovação. Antes de distribuir, confirme que a equipe atende o canal de suporte e revise, com duas contas de teste, a denúncia contra um organizador, a aprovação de comentário e a retirada do conteúdo. Verifique que integrantes sem permissão ficam sem acesso à fila e à visualização administrativa da foto. [Conteúdo dos usuários no Google Play](https://support.google.com/googleplay/android-developer/answer/9876937?hl=pt-BR) · [Diretriz 1.2 da Apple](https://developer.apple.com/app-store/review/guidelines/#user-generated-content)

## APK interno para o emulador Android

No diretório `frontend`, o perfil a seguir gera `BudBoost-Android-emulador.apk` com a variante de depuração `fdroidDebug` e o servidor do BudBoost preconfigurado. A verificação do APK exige o identificador `com.mirandastech.budboost.test`, a opção de depuração e uma assinatura válida. O aparelho pode instalar o APK ao lado da versão pública. O Gradle usa sua assinatura de depuração, sem solicitar a chave da Play Store. [APKs de teste no Expo](https://docs.expo.dev/build-reference/apk/)

```sh
eas build --platform android --profile android-emulator
```

O APK serve para testar a conta BudBoost, a sincronização e os recursos do app no Android. Para reproduzir a instalação de distribuição e o fluxo de compra, use o AAB assinado na faixa interna.

## APK local para teste de licença do Google Play

Quando o BudBoost e o produto consumível estiverem configurados no Play Console, o testador de licença pode testar uma versão nova instalada localmente com o mesmo pacote, sem enviar esse APK ao Google. A configuração inicial na loja é uma etapa separada. O roteiro do Console pede uma versão em faixa de teste ou de produção e produtos publicados. [Ambiente de teste do Google Play Billing](https://developer.android.com/google/play/billing/test/setup?hl=pt-br) · [Licenciamento de teste no Play Console](https://support.google.com/googleplay/android-developer/answer/6062777?hl=pt-BR)

Execute a partir de `frontend`, com o JDK 21 e o Android SDK disponíveis.

```sh
VITE_BUDBOOST_ACCOUNT=1 npm run build:mobile
cd android
./gradlew :app:assemblePlayDebug -PbudboostApplicationId=com.mirandastech.budboost -PbudboostPlayLicenseTest=true
```

O APK de depuração sai em `app/build/outputs/apk/play/debug/`. Como ele usa o mesmo pacote com outra assinatura, instale-o em um aparelho separado ou em um emulador com a imagem **Google Play**. Entre com a conta Google licenciada e com uma conta BudBoost do piloto. Confirme que o diálogo da loja identifica o pagamento como teste antes de prosseguir. A API ainda exige uma compra confirmada como teste pelo Google e vinculada à conta BudBoost. A prova final da instalação pela faixa interna continua separada. [Contas e pagamentos de teste](https://developer.android.com/google/play/billing/test/setup?hl=pt-br)

## Piloto iOS

A compilação Release da revisão `b6cd0d26f` abriu no iPhone 16 simulado com iOS 26.2. A checagem confirmou o nome BudBoost e as opções **Entrar** e **Criar conta** em português. O teste via TestFlight exige uma compilação assinada e um iPhone físico. [Captura da entrada no Simulator](https://github.com/joaopaulomirandamatias/mirandasGym/actions/runs/49272458628/artifacts/16744589067)

A recarga de créditos já tem integração StoreKit 2 e verificação do Sandbox no servidor. O roteiro do iPhone detalha a vinculação da compra, estornos, recuperação e o que verificar em TestFlight. [Piloto StoreKit](BUDBOOST_STOREKIT.md)

No perfil `ios-testflight`, o Expo EAS lê as permissões de assinatura pelo link simbólico `frontend/ios/App/App.entitlements`. O link aponta para `frontend/ios/App/App/App.entitlements`, o mesmo arquivo que o Xcode usa para App Groups, HealthKit, NFC e domínios associados. [Permissões de assinatura no Expo](https://docs.expo.dev/build-reference/ios-capabilities/)
