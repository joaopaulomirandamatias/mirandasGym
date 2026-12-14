# Repasse de mensalidades do Personal

O aluno paga a mensalidade do acompanhamento pelo checkout hospedado. O Asaas distribui o repasse ao personal e mantém na conta emissora a parte líquida que sobrar. Esse fluxo comercial é independente da assinatura de vagas que o personal paga ao BudBoost. O checkout web, a conciliação e o extrato foram testados com a API em um servidor local e respostas fictícias do Asaas. O piloto vem desligado por padrão.

## Assinatura e carteira de destino

No Sandbox, o desenho usa cartão recorrente e uma carteira recebedora por contrato. O servidor associa o contrato às contas BudBoost do aluno e do personal, valida o vínculo entre eles e registra a carteira conferida, a conta emissora, a regra de repasse e a referência interna. Cada contrato recebe a regra comercial que lhe foi atribuída. Taxa percentual e valor fixo são alternativas possíveis no piloto, com valores definidos caso a caso. A conta emissora usada no teste é a do BudBoost no Sandbox. A escolha da conta emissora e as condições comerciais para lançamento seguem como decisões de produto. [Checkout recorrente](https://docs.asaas.com/docs/checkout-com-assinatura-recorrente) · [Regras da divisão](https://docs.asaas.com/docs/split-de-pagamentos)

`GET /v3/wallets/` retorna a carteira da **conta autenticada**, que o servidor confere antes de criar o checkout. A conferência da carteira recebedora no Sandbox usa o identificador obtido na conta do personal ou registrado na criação da subconta. O servidor guarda o identificador conferido no contrato, sem coletar credencial do personal pelo app. O destino deve diferir da carteira emissora. Cada oferta também indica o ID do cliente de teste do aluno no Asaas. O servidor vincula esse cliente ao checkout e verifica o ID na assinatura e na cobrança. A mudança de carteira exige nova conferência e vale para contratos futuros. [Consultar a própria carteira](https://docs.asaas.com/reference/recuperar-walletid) · [Cliente no checkout](https://docs.asaas.com/reference/create-new-checkout)

`POST /v3/checkouts` combina `billingTypes: ["CREDIT_CARD"]`, `chargeTypes: ["RECURRENT"]`, `subscription`, `externalReference` e `splits`. O exemplo oficial do webhook de checkout mostra `RECURRENT` junto de `checkout.split`. A API de assinaturas também chama o modelo do repasse de `split`, no singular, e aplica esse modelo às novas cobranças. No piloto, a primeira cobrança e a seguinte precisam mostrar o mesmo recebedor e a mesma regra. Esse teste confirma como a configuração do checkout chega às renovações. [Checkout com split](https://docs.asaas.com/docs/checkout-com-split-de-pagamento) · [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Split em assinaturas](https://docs.asaas.com/docs/split-em-assinaturas)

O checkout aceita até 30 caracteres no título do item e 150 na descrição. O servidor abrevia o título quando necessário, prioriza o nome da oferta na descrição e mantém o nome original no BudBoost. [Contrato do checkout](https://docs.asaas.com/reference/criar-novo-checkout)

## Fluxo no Sandbox

```mermaid
flowchart TD
  A["Servidor vincula contrato, regra e carteira verificada"] --> B["Asaas Checkout recorrente com splits"]
  B --> C["Aluno conclui pagamento no Asaas"]
  C --> D["Webhook autenticado relaciona checkout, assinatura e cobrança"]
  D --> E["Servidor consulta a cobrança atual pelo ID"]
  E --> F["Conciliação grava cobrança e ID do evento juntos"]
  F --> G["Personal consulta o repasse do próprio contrato"]
  D --> H["Renovação gera nova cobrança"]
  H --> E
  D --> I["Atraso, liquidação, cancelamento ou estorno gera novo evento"]
  I --> E
```

O servidor guarda `checkout.id` e a referência interna. Quando o Asaas cria a assinatura, o servidor confirma a associação com a referência e o checkout antes de registrar `subscription.id`. A cobrança posterior precisa pertencer a essa assinatura. Quando `payment.externalReference` estiver presente, ela também precisa corresponder ao contrato. Cada ciclo tem seu próprio `payment.id`. O redirecionamento no navegador mostra o andamento do checkout. A confirmação financeira vem da consulta ao provedor. [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Checkout recorrente](https://docs.asaas.com/docs/checkout-com-assinatura-recorrente)

O webhook autentica o token e usa o evento para localizar o recurso. O servidor consulta `GET /v3/payments/{id}` para ler a cobrança atual. Quando `PAYMENT_SPLIT_DONE` traz `additionalInfo.splitId` e os dados da cobrança ainda não mostram a liquidação, o servidor consulta `GET /v3/payments/splits/paid/{id}`. O split precisa corresponder à cobrança, à carteira e à regra do contrato, com estado `DONE` e valor conciliável. Se a consulta falhar ou trouxer dados insuficientes, o mesmo ID de evento pode ser reprocessado. Para uma divergência já gravada, um novo evento ou uma reconsulta identificada pelo servidor atualiza a mesma cobrança. [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas) · [Consulta de cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca) · [Consulta de split pago](https://docs.asaas.com/reference/recuperar-um-unico-split-pago)

## Valores e estados

| Informação | Cálculo ou evidência |
| --- | --- |
| Valor bruto | `payment.value` em centavos. |
| Taxas da cobrança | Diferença entre `value` e `netValue` quando ambos forem válidos. |
| Valor esperado do personal | Valor fixo contratado ou percentual de `netValue`, calculado em centavos com até quatro casas no percentual. |
| Valor informado para o repasse | `payment.split[].totalValue` da carteira conferida. A prévia arredonda ao centavo mais próximo. Na conciliação percentual, qualquer um dos dois centavos adjacentes ao valor exato é aceito. |
| Saldo líquido do personal na cobrança | Repasse liquidado menos reversões confirmadas nesse split. |
| Saldo líquido da conta emissora na cobrança | Valor líquido menos o repasse liquidado e menos a parte dos estornos descontada da conta emissora. Um estorno integral pode deixar saldo negativo devido às taxas retidas pelo provedor. |

`CONFIRMED` confirma o pagamento, que ainda pode estar aguardando crédito. O estado do repasse é acompanhado à parte. O núcleo guarda o valor informado pelo provedor e preenche os saldos conciliados quando a cobrança e a liquidação dão suporte ao cálculo. Esses saldos descrevem a cobrança. Custódia, antecipação, disponibilidade para saque e tarifas lançadas separadamente devem ser conferidas no extrato antes de apresentar saldo disponível. Atraso, bloqueio por divergência, cancelamento, chargeback e estorno em progresso mantêm os dados de origem, sem consolidar valores incertos. [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas) · [Perguntas sobre split](https://docs.asaas.com/docs/split-faq) · [Extrato da conta](https://docs.asaas.com/reference/recuperar-extrato)

A conciliação soma os itens em `refunds` com estado `DONE`. Para atribuir parte do estorno ao personal, a reversão deve referenciar seu split em `refundedSplits` e ter `done: true`. A distribuição do estorno é lida da resposta e pode variar por cobrança. Se a devolução ao aluno estiver confirmada e ainda faltarem detalhes do repasse liquidado, o aviso permanece na fila e os saldos líquidos ficam em conferência. No teste, reinicie o serviço nesse intervalo e confira a atualização do extrato após a confirmação do Asaas, antes de reenviar o aviso. O cancelamento da recorrência e os lançamentos dos ciclos anteriores permanecem associados ao mesmo contrato. [Estornos e repasses](https://docs.asaas.com/docs/estornos) · [Tarifas em estornos](https://docs.asaas.com/reference/refund-payment)

## Operação do piloto

O piloto usa a sessão do navegador. A criação do checkout exige uma oferta cadastrada e um vínculo privado ativo com o personal. A retomada de um checkout também exige que a oferta mantenha o mesmo preço, cliente e regra de repasse do pedido. O aluno pode cancelar um checkout ou impedir novas cobranças da própria assinatura mesmo após sair do vínculo. O personal continua podendo consultar os lançamentos dos seus contratos. O vínculo de treino e as permissões sobre os dados do aluno seguem o fluxo de consentimento do BudBoost.

| Variável | Configuração |
| --- | --- |
| `ASAAS_PERSONAL_SPLIT_SANDBOX` | Use `1` apenas no piloto Sandbox. |
| `ASAAS_SANDBOX_API_KEY` | Chave da conta emissora Sandbox, armazenada no ambiente privado. |
| `ASAAS_SANDBOX_WEBHOOK_TOKEN` | Token de autenticação do webhook Sandbox da conta emissora. |
| `ASAAS_PERSONAL_SPLIT_SANDBOX_ISSUER_WALLET_ID` | Carteira da conta emissora Sandbox. |
| `ASAAS_PERSONAL_SPLIT_SANDBOX_OFFERS` | Array JSON privado das ofertas. |

Uma oferta inclui `id`, `label`, `learnerId` e `trainerId` no BudBoost, `customerId` da conta de teste do aluno no Asaas, `amountCents`, `walletId` do personal e uma regra `percentualValue` ou `fixedCents`. A conta emissora e o personal precisam ter carteiras Sandbox distintas. A reserva do checkout evita novas tentativas simultâneas para o mesmo par de aluno e personal.

Configure o webhook da conta emissora em `/api/billing/asaas/webhook` para eventos de checkout, assinatura, cobrança, liquidação de split e estorno. A API responde `200` depois de guardar o aviso autenticado na fila cifrada. A confirmação de cobrança consulta o checkout, a assinatura e o detalhe do pagamento em segundo plano. Se o vínculo ainda estiver incompleto, a fila do BudBoost volta a consultar o Asaas. Se a primeira cobrança tiver criado uma recorrência sem o split contratado, o servidor registra a divergência e tenta interromper os ciclos futuros. Cancelamentos automáticos pendentes são retomados periodicamente. [Recebimento de webhooks](https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook) · [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas) · [Encerramento de assinatura](https://docs.asaas.com/reference/remover-assinatura)

A fila usa `DATA_DIR/billing/asaas-inbox.enc` e o segredo persistente da instância. Preserve os dois juntos no backup e mantenha uma única réplica escritora. O `503` indica que o servidor ainda precisa de uma nova entrega. Use a tela do pedido, do saldo ou do extrato para verificar se a operação foi conciliada. A fila preserva os avisos pendentes durante reinícios e pode processar os avisos seguintes enquanto aguarda uma nova consulta para um pedido anterior. Se for preciso voltar a uma versão anterior à fila, preserve o arquivo e retome os avisos com uma versão que leia o diário. O Asaas considera entregues os avisos que já receberam `200`. [Tipos de envio do Asaas](https://docs.asaas.com/docs/tipos-de-envio)

Se faltar apenas a chave da API, preserve o token do webhook, os diários de cobrança e o segredo persistente. O BudBoost autentica e guarda avisos com a referência exata de um pedido já registrado ou com um identificador já associado. Um aviso suportado que ainda precise de associação recebe `503` para nova entrega. Os saldos, repasses e assinaturas mantêm o último estado confirmado até a retomada da conciliação. [Recebimento de webhooks no Asaas](https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook)

Para testar a retomada, guarde um estorno associado a uma cobrança existente e um aviso de checkout com a referência interna do pedido. Reinicie com o token válido e a chave ausente, confira o recebimento e o estado registrado, depois volte a configurar a chave. Compare a conciliação e os saldos antes e depois de reenviar os mesmos avisos. Confira em **Integrações → Webhooks** se ficou alguma entrega pendente no Asaas. [Fila pausada do Asaas](https://docs.asaas.com/docs/fila-pausada)

Para pausar novas contratações, retire a oferta ou desligue a flag do A4 e reinicie o serviço. Mantenha os arquivos de pedidos e lançamentos, as credenciais Sandbox e o webhook. O aluno pode consultar e cancelar seus pedidos, e o personal pode consultar seus repasses. Os eventos dos pedidos existentes usam a carteira e a regra registradas no pedido. Para parar cobranças futuras, confirme o cancelamento das recorrências no Asaas.

Se a API reiniciar sem a chave ou o token, o aluno ainda pode consultar sua cobrança e o personal pode abrir o próprio extrato. São exibidos os últimos registros disponíveis. Valores líquidos em conferência continuam pendentes. A API bloqueia novos checkouts e responde `503` a um novo pedido de cancelamento sem agendá-lo. Com a configuração restaurada, as solicitações já registradas voltam a ser processadas. [Retomada de entregas do Asaas](https://docs.asaas.com/docs/fila-pausada)

Ao excluir uma conta, o BudBoost dissocia a identidade local e o vínculo do histórico de repasses. A contraparte continua vendo os lançamentos que lhe pertencem. Os identificadores necessários à conciliação e ao encerramento da recorrência permanecem nos registros internos. Para testar, use contas fictícias, retire uma credencial, exclua a conta e verifique o extrato antes e depois de restaurar a configuração. Confira se a recorrência foi encerrada no Asaas e se eventuais estornos continuam associados à cobrança original.

Inclua `SUBSCRIPTION_SPLIT_DISABLED` no webhook do A4. O evento solicita uma consulta da assinatura vinculada. Se o Asaas confirmar a desativação do modelo de repasse fora de um bloqueio temporário, o servidor solicita a interrupção das próximas cobranças. Os repasses já registrados continuam no extrato e podem receber ajustes de estornos posteriores. [Eventos de assinatura](https://docs.asaas.com/docs/eventos-para-assinaturas) · [Consulta de assinatura](https://docs.asaas.com/reference/recuperar-uma-unica-assinatura)

Inclua também `SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK` e `SUBSCRIPTION_SPLIT_DIVERGENCE_BLOCK_FINISHED`. Durante o bloqueio temporário, o BudBoost mantém a mesma assinatura em conferência. O Asaas admite a regularização em até dois dias úteis. No teste, reinicie a API nesse intervalo, regularize a regra do repasse e confira a retomada quando a consulta confirmar a regra e a carteira do contrato. Em outro pedido de teste, deixe o prazo expirar e confirme a interrupção das próximas cobranças quando o Asaas comprovar que a recorrência voltou sem o repasse contratado. Compare o extrato antes e depois de cada cenário. [Bloqueio por divergência de split](https://docs.asaas.com/docs/fluxo-de-bloqueio-de-assinatura-por-diverg%C3%AAncia-de-split)

A consulta que confirma o split original ativo também permite concluir um aviso de fim de bloqueio recebido com atraso. Se o detalhe ainda estiver incompleto, a assinatura fica em conferência. Pedidos de cancelamento já gravados antes desta correção seguem o fluxo existente, pois o diário antigo registrava da mesma forma os pedidos manuais e automáticos.

Se o Asaas avisar que a cobrança voltou a ser confirmada após um chargeback e a consulta ainda mostrar a contestação, o aviso fica na fila e os valores líquidos ficam em conferência. Confira se o lançamento original volta a mostrar os valores após a confirmação, inclusive após reiniciar a API. Um estorno confirmado continua no extrato. [Fluxo de chargeback do Asaas](https://docs.asaas.com/docs/webhook-para-cobrancas#fluxo-de-chargeback)

Um aviso anterior à liquidação do repasse pode chegar quando o detalhe da cobrança ainda mostra o split como pendente. Para a mesma cobrança, com valores e vencimento preservados, o extrato mantém o repasse confirmado. Bloqueios, divergências e estornos confirmados continuam atualizando o extrato. [Eventos de cobrança e split do Asaas](https://docs.asaas.com/docs/webhook-para-cobrancas)

Quando o Asaas avisa que o bloqueio por divergência de uma cobrança expirou, a consulta pode ainda mostrar o estado anterior. A fila conserva o aviso até verificar o desfecho do mesmo repasse e retoma a consulta após reiniciar. O ajuste fica na cobrança vinculada e preserva os ciclos anteriores. [Expiração do bloqueio por divergência](https://docs.asaas.com/changelog/bloqueio-por-diverg%C3%AAncia-de-split)

Ao testar o cancelamento, confira que uma resposta inconclusiva do Asaas mantém o pedido em conferência e permite nova tentativa. O aviso autenticado de cancelamento ou expiração encerra o checkout. Se o checkout já foi pago, a confirmação da cobrança ainda passa pela conciliação. Se chegar `SUBSCRIPTION_DELETED` e a consulta ainda mostrar a assinatura ativa, o aviso permanece na fila local até uma nova consulta. O extrato permanece disponível quando a exclusão é confirmada. [Cancelar checkout](https://docs.asaas.com/reference/cancelar-um-checkout) · [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout)

As operações no navegador estão documentadas em [OpenAPI](../api/openapi.yaml) e no [guia de API](../website/api.html). A rota de retorno do checkout é `/#/personal-split`.

## Conciliação manual

`personalSplitRule(termos)` valida uma carteira e gera um item para o array do Asaas. `createPersonalSplitStore(arquivo).reconcile({ eventId, paymentId, contract, loadPayment })` recebe um contrato já autorizado e uma função que consulta a cobrança autenticada. As consultas e gravações da mesma cobrança são serializadas na instância do servidor. A projeção por cobrança e o registro do ID de evento são gravados juntos no volume. `getCharge(paymentId, reference)` é uma leitura interna por contrato. A integração deve limitar a leitura ao personal autorizado e devolver apenas os campos de conciliação necessários. Os IDs de carteira são internos.

Para conciliar uma cobrança **já existente** no Sandbox, prepare um JSON privado com a referência registrada, a assinatura Asaas e as carteiras conferidas. Este exemplo tem identificadores fictícios e usa 50% somente para ilustrar o campo. Para testar uma regra fixa, use `fixedCents` no lugar de `percentualValue`.

```json
{
  "reference": "bb-split-exemplo",
  "subscriptionId": "sub_sandbox_exemplo",
  "issuerWalletId": "00000000-0000-4000-8000-000000000001",
  "walletId": "00000000-0000-4000-8000-000000000002",
  "percentualValue": 50
}
```

Com `ASAAS_SANDBOX_API_KEY` já configurada no ambiente privado, execute o comando com o caminho do contrato e o ID da cobrança de teste. O comando consulta um único pagamento por GET e grava o diário `personal-split-sandbox.json` no diretório escolhido.

```bash
BUDBOOST_PERSONAL_SPLIT_DIR=/tmp/budboost-personal-sandbox \
  node api/billing/personal-split-reconcile.js /tmp/contrato-sandbox.json pay_sandbox_exemplo
```

Cada execução atualiza a mesma cobrança no diário e registra um identificador da consulta manual. O comando mantém um bloqueio enquanto consulta e grava. Se o processo for interrompido à força, confira o PID registrado em `personal-split-sandbox.json.lock` antes de remover o arquivo e tentar novamente. Guarde o contrato e o diário em um diretório privado.

O diário manual usa um arquivo separado. O checkout web e a conciliação automática usam os arquivos `personal-split-orders-sandbox.json` e `personal-split-ledger-sandbox.json` no volume da API, separados das vagas e dos créditos. A API pressupõe um processo escritor. Para várias réplicas, migre o registro de evento e cobrança para uma transação com chaves únicas.

## Aceite com as contas do Asaas

Antes de abrir o primeiro checkout, configure as credenciais e os catálogos de teste em um ambiente privado e confira a configuração em modo de leitura. Informe a origem HTTPS do BudBoost e selecione os pilotos. A1 corresponde ao pacote de vagas do Personal, A2 à recarga individual do Buddy, A3 à assinatura Buddy, A4 ao acompanhamento com split e A6 à recarga compartilhada. Os exemplos dos catálogos A1, A2, A3 e A6 ficam em `.env.example`.

Para homologar também a passagem do Grátis para o Essencial, use o plano individual `essencial` do catálogo de teste e inclua a mesma conta em `ASAAS_BUDDY_SUBSCRIPTIONS_SANDBOX_ACCOUNTS` e `BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS`. Com `credits` igual a zero, o ciclo confirmado libera o catálogo e o histórico completos. O plano `individual-teste` serve para verificar a assinatura com créditos do Buddy. [Critérios de acesso por plano](BUDDY_ACOMPANHAMENTO.md#piloto-de-acesso-por-plano)

Depois de confirmar o pagamento no navegador, volte ao aplicativo já conectado e confira o catálogo e o histórico. O app consulta o plano junto com a revisão dos treinos, mesmo quando a revisão permanece igual. Se um treino ficou no aparelho por exceder a cota do Grátis, confira se ele chega ao servidor após a confirmação. Repita após o estorno ou vencimento e verifique que os treinos anteriores continuam salvos.

Com dois exercícios já salvos no dia, entregue um aviso de estorno em processamento para a cobrança da vigência atual enquanto a consulta ao Asaas estiver indisponível ou ainda não apresentar o vínculo com a assinatura. Confira a volta temporária ao Grátis e tente salvar o terceiro exercício no navegador e no celular ao mesmo tempo. A revisão dos treinos e o histórico permanecem iguais. Reinicie a API e confirme se a fila encerra o mesmo aviso quando o Asaas comprovar o estorno. [Eventos para cobranças](https://docs.asaas.com/docs/webhook-para-cobrancas)

Com o diário `DATA_DIR/billing/buddy-subscriptions-sandbox.json` preservado, o BudBoost mantém o acesso do Essencial e a franquia do grupo original pelos períodos já confirmados, mesmo se a API reiniciar sem as credenciais do Sandbox. Valem o vencimento e as reversões já registrados. A tela da assinatura mostra o estado registrado e a data do ciclo. Durante a indisponibilidade das credenciais, o BudBoost suspende novos checkouts e solicitações de cancelamento pelo app.

No A1, o titular pode consultar o checkout e as vagas válidas do Personal mesmo se a API reiniciar sem as credenciais. Uma nova solicitação de cancelamento durante esse período retorna `503` sem agendar o cancelamento. Depois de restabelecer a configuração, atualize a tela e confirme a ação novamente. Uma solicitação registrada enquanto o Asaas estava configurado pode ser retomada quando o provedor voltar a responder. [Cancelamento de checkout no Asaas](https://docs.asaas.com/reference/cancelar-um-checkout)

No ambiente de homologação, reinicie a API com o mesmo diário depois de confirmar um ciclo de cada modalidade. Retire a chave, o token ou ambos e compare a cota de exercícios, o histórico do Essencial e o saldo do grupo com os registros anteriores. Restabeleça as credenciais antes de testar renovação e estorno. Consulte os eventos pendentes em **Integrações → Webhooks** se o Asaas tiver interrompido o envio enquanto as credenciais estavam indisponíveis. [Fila do Asaas](https://docs.asaas.com/docs/fila-pausada)

No A4, confira se a conta principal do Sandbox tem o Split habilitado. Quando o recurso estiver desativado, o titular pode habilitá-lo em **Integrações → Segurança → Habilitar Split de pagamento** e confirmar pelo SMS ou Token App. A habilitação se aplica também às subcontas. O Asaas devolve `invalid_action` quando a criação do split exige essa ativação. [Habilitar o Split no Asaas](https://docs.asaas.com/docs/split-de-pagamentos)

```sh
node api/billing/asaas-preflight.js https://budboost.com.br A1 A2 A3 A4 A6
```

Use o mesmo comando antes de cadastrar a chave e o token. A checagem local avalia os catálogos, as listas de contas e os destinos de crédito. Nessa etapa, `catalog: valido` indica que a configuração do catálogo passou. O resultado mantém `webhook: nao-verificado` e `ready: false` até a conferência do Sandbox.

O comando verifica os catálogos e lista a configuração do webhook no Sandbox. Para A4, confere também a carteira emissora e se cada cliente indicado nas ofertas pode ser consultado com a credencial do Sandbox. O relatório de clientes mostra apenas estados e contagens. Para verificar os eventos, considera registros no endereço exato do webhook, com fila ativa, API versão 3 e token cadastrado. A verificação funciona com as flags desligadas. A entrega ao BudBoost, a correspondência do token e a conciliação são verificadas no checkout hospedado com os cartões oficiais de teste. [Listagem de webhooks](https://docs.asaas.com/reference/listar-webhooks) · [Consulta de cliente](https://docs.asaas.com/reference/recuperar-um-unico-cliente) · [Cartões de teste do Sandbox](https://docs.asaas.com/docs/testando-pagamento-com-cart%C3%A3o-de-cr%C3%A9dito)

Para homologar primeiro a recarga individual (A2), prepare uma conta de teste do BudBoost com acesso ao Buddy e um pacote individual de créditos. Com a chave do Sandbox, o token do webhook, o pacote e o ID da conta configurados, mantenha novas recargas pausadas e execute a checagem acima com `A2` como único seletor. A consulta de webhooks requer `WEBHOOK:READ`. Após a checagem, habilite a oferta só para essa conta. No navegador, confirme uma recarga com cartão fictício, acompanhe a entrega do webhook, repita o aviso e confira o saldo após o estorno do mesmo lote. [Listagem de webhooks](https://docs.asaas.com/reference/listar-webhooks) · [Cartões de teste do Sandbox](https://docs.asaas.com/docs/testando-pagamento-com-cart%C3%A3o-de-cr%C3%A9dito)

No relatório do A4, `customers` conta os cadastros distintos do catálogo. `confirmed`, `missing` e `deleted` mostram os resultados confirmados pelo Asaas. `unverified` mostra o que resta verificar se a consulta for interrompida, inclusive quando o Sandbox limita a frequência das chamadas.

O A4 também confere se alguma carteira recebedora do catálogo pertence à conta emissora autenticada. Se `recipientWallets` indicar `carteira-recebedora-na-conta-emissora`, substitua a carteira dessa oferta pela conta Sandbox do Personal. No A3, `missingKinds` identifica a modalidade ausente quando o catálogo não cobre as assinaturas Individual e Grupo.

Para conferir a configuração do Essencial antes do ciclo, selecione a checagem dedicada. Ela usa os mesmos eventos de assinatura do A3 e também exige um plano individual Essencial com zero créditos e ao menos uma conta de teste presente nas duas listas. `appAccess.sharedAccounts` informa apenas a quantidade de contas em comum. O preflight verifica a configuração candidata mesmo com as flags desligadas. O aceite do ciclo exige pagar no Sandbox, confirmar a liberação no BudBoost e verificar a sincronização no aparelho.

Com a IA desligada, a conta presente nas duas listas pode contratar o Essencial individual de zero créditos em **Configurações → Conta → Meu plano**. A confirmação no Asaas libera o catálogo completo e o histórico no navegador e no dispositivo pareado. Os planos com créditos de IA ficam indisponíveis para novas compras enquanto o Buddy estiver desligado.

```sh
node api/billing/asaas-preflight.js https://budboost.com.br ESSENCIAL
```

### Recargas compartilhadas do Buddy

A6 usa o mesmo checkout e webhook do A2. A checagem de A6 verifica se o catálogo oferece os destinos Grupo e Personal. No catálogo, configure `sources` como `group`, `trainer` ou ambos em formato de lista. Pacotes sem esse campo continuam individuais. Inclua na lista de contas de teste os titulares que vão comprar e os membros ou alunos que vão usar os créditos. Use um grupo ativo do Buddy e um ciclo Personal com franquia Buddy vigente para testar os dois destinos.

No piloto A2 e A6, cartão avulso é a opção padrão. Com `ASAAS_BUDDY_TOPUPS_SANDBOX_PIX=1`, novos pedidos também oferecem Pix no checkout do Asaas. Cada pedido conserva os métodos disponíveis quando foi criado. O BudBoost libera o saldo do Pix quando a consulta ao Asaas confirma a cobrança como recebida (`RECEIVED`) e identifica o pedido e o valor originais. Boleto usa a API de cobranças do Asaas em um fluxo separado. [Checkout com Pix](https://docs.asaas.com/docs/checkout-para-pix) · [Formas de pagamento no checkout](https://docs.asaas.com/docs/faq-do-asaas-checkout)

Se a API reiniciar sem credenciais, o titular continua vendo a recarga registrada e as conferências pendentes do destino. A tela suspende novas compras e links de pagamento. Os créditos já confirmados continuam no saldo original e sujeitos às mesmas permissões de uso.

Em A2 e A6, se o Asaas criar o checkout e a resposta se perder, o aviso autenticado `CHECKOUT_CREATED` recupera o link original quando confirma um checkout avulso ativo com a referência exata e dentro do prazo. Atualize **Recargas de teste** e confira se o mesmo pedido pode ser aberto após o reinício e a reentrega do aviso. A liberação de créditos depende da confirmação da cobrança. Antes do primeiro pagamento A2, confirme que aparece a opção de recarga individual na sessão web da conta de teste com acesso ao Buddy. [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout)

1. Entre pelo site como titular e abra **Buddy → Recargas de teste**. Confira o destino e o pacote antes de abrir o checkout. Repita o acesso com a conta de um membro ou aluno sem saldo individual elegível e confira que ele não pode iniciar a compra compartilhada.
2. Pague no checkout de teste e volte ao BudBoost. Para homologar Pix, abra um novo pedido com a opção ativa e confirme o pagamento no painel Sandbox do Asaas. Confira que a situação e o destino correspondem ao pedido original. Repita a entrega do aviso e confira que o saldo avulso foi concedido uma vez. [Confirmação de Pix no Sandbox](https://docs.asaas.com/docs/como-adicionar-dinheiro-para-testes)
3. Distribua cotas e conclua respostas do Buddy com duas contas autorizadas. Confira que cada conta consome primeiro a franquia disponível e que o avulso cobre o restante dentro das cotas. Retire um vínculo e verifique que a conta perdeu o acesso àquele saldo.
4. Renove o plano e confira se o avulso disponível segue no saldo original. Depois, estorne uma recarga e confira que a API deixa de liberar os créditos restantes desse lote. Os consumos já concluídos, a franquia e as outras recargas continuam registrados.

Repita a distribuição com o titular fora da lista de teste da A6 e um aluno ou membro ainda autorizado, com vínculo ativo. O titular pode administrar as cotas da carteira compartilhada. Uma recarga confirmada e disponível cobre a cota do participante autorizado, e a franquia mensal do titular continua disponível na parte que sobra das cotas. Participantes fora da lista continuam limitados à franquia mensal. Confira que uma recarga pendente ou estornada fica fora do saldo distribuível.

No Grupo e no Personal, simule uma falha de gravação do débito depois de o Buddy registrar a resposta. Retire o vínculo, exclua a conta descartável do destinatário e reinicie a API com o mesmo diário. O histórico da conta é excluído e o BudBoost usa apenas o comprovante protegido da reserva para debitar uma vez no lote original. Confirme que uma reserva sem resposta volta a ficar disponível. Se a troca do arquivo do comprovante falhar, a API recupera a cópia temporária íntegra. Uma cópia incompleta deixa a carteira indisponível até a recuperação do comprovante válido.

Se o destino deixou de existir antes da confirmação, **Recargas de teste** mostra o pagamento confirmado em análise, separado de qualquer checkout novo. Confira a cobrança no Asaas para conciliar o pedido original. Após a resolução ou o estorno, ela sai da lista de pagamentos em análise. [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Eventos de cobrança e estorno](https://docs.asaas.com/docs/webhook-para-cobrancas)

Para testar a pausa das recargas A2 e A6, abra um checkout e desligue a flag de novas compras. Preserve o diário e as credenciais do Sandbox. Confirme que o pedido anterior ainda é conciliado no saldo escolhido, mesmo se o pagamento ou o estorno chegar durante a pausa. Se a consulta ao Asaas ainda estiver sem o vínculo inicial de um pagamento reconhecido, a fila local reconsulta o provedor. A lista de contas autorizadas continua definindo quem pode usar recargas compartilhadas com vínculo e cota ativos.

Se um aviso autenticado de contestação ou estorno em andamento identificar uma cobrança já vinculada, o saldo restante fica temporariamente suspenso enquanto a consulta ao Asaas estiver indisponível ou inconclusiva. A fila local preserva o aviso para uma nova consulta. Ela também preserva a confirmação mais recente de restabelecimento enquanto o Asaas ainda exibe a suspensão. Após confirmar a restauração, a API libera apenas o saldo ainda disponível da recarga. No teste, use parte da recarga antes da suspensão, reinicie a API e confira quanto voltou ao destino original antes de reenviar o aviso. [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas)

Para verificar a recuperação, mantenha pendente o vínculo da cobrança quando chegar o primeiro aviso de checkout pago. Quando o Asaas confirmar a cobrança, reinicie a API e confira o mesmo pedido antes de reenviar o aviso. Com o Sandbox configurado, a API reconsulta os checkouts conhecidos em conferência na inicialização e a cada cinco minutos. Ela usa a cobrança confirmada para conciliar uma única recarga no destino original.

Na primeira confirmação, a lista do checkout identifica as cobranças e pode estar atrasada. O BudBoost consulta o detalhe de cada candidata antes de liberar o saldo, inclusive quando o aviso de recebimento chega antes do aviso de checkout pago. Se faltarem dados para distinguir cobranças possíveis, a fila volta a consultar o Asaas. Dois pagamentos compatíveis mantêm o pedido em análise. Confirme no extrato do Sandbox os conflitos já registrados. [Consulta de cobranças por checkout](https://docs.asaas.com/reference/listar-cobrancas)

O servidor registra a cobrança escolhida antes de liberar o primeiro crédito. Se a API parar nesse intervalo, a retomada usa o mesmo pagamento. Uma contestação ou um estorno que suspenda essa decisão deixa a desativação pendente até a carteira confirmá-la. Para testar, interrompa a gravação do crédito no ambiente de teste e reinicie após a confirmação e, em outro pedido, após um estorno. Confira o mesmo destino, a ausência de duplicidade e o saldo indisponível após o estorno. [Eventos de cobrança e estorno](https://docs.asaas.com/docs/webhook-para-cobrancas)

Para homologar a exclusão da conta em A2 e A6, use uma conta descartável e abra o checkout antes de excluí-la. Confira no Sandbox se o checkout conhecido foi encerrado. Se o pagamento for confirmado durante a exclusão, confira a referência do pedido no diário interno e o estado `payment-review`. O diário perde o vínculo com a conta BudBoost, o destino e a URL. Reentregar o aviso mantém uma única conferência, sem conceder créditos ou iniciar estorno automático. A limpeza local também funciona com o piloto desligado.

Na recarga Pix individual (A2), confira também a chegada de um aviso de estorno integral enquanto a consulta ao Asaas ainda mostra um estorno parcial. Reinicie o BudBoost e confirme que o diário mantém `payment-review` até a consulta confirmar o valor integral devolvido. A fila conclui o mesmo aviso sem alterar o saldo ou iniciar outro estorno.

### Assinaturas Individual e Grupo do Buddy

Nas assinaturas A1 e A3, a confirmação autenticada de criação pode recuperar o checkout ativo quando a resposta original se perde. Reinicie a API, reentregue o aviso e confira que a mesma compra pode ser retomada. No A3, se a oferta sair do catálogo ou mudar de valor ou créditos, o link anterior fica indisponível. O titular pode cancelar o checkout existente antes de abrir outro. Uma confirmação que chegar para o pedido anterior segue os termos registrados naquele pedido.

Para testar a retomada do A3, faça o primeiro aviso de checkout pago chegar antes da associação da cobrança. Assim que a associação estiver disponível no Asaas, reinicie a API e confira a assinatura antes de reenviar o aviso. A conferência roda na inicialização e nas verificações periódicas. No Essencial, confirme também o acesso da conta pareada pelo celular.

Se o aviso de renovação identificar a assinatura vinculada e o detalhe da cobrança ainda estiver incompleto, o BudBoost volta a consultar pelo mesmo aviso após reiniciar. O novo ciclo depende da confirmação da cobrança e da assinatura. Um aviso de estorno de uma cobrança conhecida suspende a vigência associada enquanto o Asaas ainda não retorna o vínculo da cobrança. [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Em A1 e A3, teste a primeira cobrança com os avisos de recebimento e de checkout pago nas duas ordens. A lista do checkout identifica as candidatas. O servidor usa o detalhe de cada cobrança e da assinatura para conferir os termos. Se uma segunda candidata ainda for compatível ou inconclusiva, o pedido segue em conferência. Confira no extrato que o ciclo só aparece uma vez após a resolução. [Listagem de cobranças](https://docs.asaas.com/reference/listar-cobrancas) · [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

No A1 e no A3, um aviso posterior de retomada permanece na fila enquanto a mesma cobrança ainda estiver suspensa no Asaas. Para homologar, suspenda uma cobrança de teste, entregue a confirmação de retomada antes de o detalhe atualizar e reinicie a API. Quando o Asaas confirmar a mudança, confira as vagas, o acesso ou os créditos ainda disponíveis na vigência original antes de reenviar o aviso. Um estorno definitivo encerra essa recuperação. [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas)

No A3, repita com uma cobrança contestada antes da primeira liberação daquela vigência. Depois do fim do último ciclo, confirme a reversão da contestação com a assinatura ainda inativa no Asaas. O aviso continua em conferência até o Asaas confirmar a assinatura ativa. Em outro caso, use parte dos créditos de um ciclo já liberado e depois conteste a cobrança. Na reversão, confira que volta apenas o saldo ainda disponível. Registros antigos suspensos, sem prova de vigência paga no diário, também aguardam a confirmação da assinatura ativa. Faça as duas verificações nas modalidades Individual e Grupo.

No Grupo, entregue o aviso de inativação enquanto a consulta da mesma assinatura ainda mostra `ACTIVE`. Reinicie a API e entregue o recibo da nova vigência com a consulta ainda defasada. As vigências já pagas mantêm seus créditos e a vigência inédita aguarda a confirmação. Confira a retomada quando o Asaas mostrar a inativação seguida de reativação, ou quando um aviso posterior de reativação da mesma assinatura coincidir com a consulta ativa. Reentregue um aviso de inativação anterior a essa confirmação e confira o saldo do grupo original. Sem uma data válida no aviso, a inativação aguarda a confirmação da consulta. [Eventos de assinatura](https://docs.asaas.com/docs/eventos-para-assinaturas)

Para testar a reativação do A3, suspenda a assinatura de teste e reative o mesmo ID com outro dia de vencimento após o fim do último ciclo. Confirme o pagamento da nova cobrança, o acesso ou os créditos e o vencimento do ciclo seguinte após reiniciar a API. O primeiro pagamento segue o vencimento do checkout. Uma renovação em nova data exige a assinatura mensal já vinculada e uma cobrança com os termos registrados. Uma fatura pendente no dia antigo não impede a nova vigência. Se ambas forem pagas, o BudBoost coloca o pagamento sobreposto em análise. [Reativação e mudança de vencimento no Asaas](https://docs.asaas.com/reference/update-existing-subscription)

No A3, abra **Buddy → Assinaturas de teste**, crie um checkout e use **Cancelar checkout** antes de pagar. Confira no Asaas se ele foi cancelado ou expirou, depois crie outro checkout. Em caso de resposta inconclusiva, confira se o link anterior saiu da tela e se o pedido continua em conferência. Repita o cancelamento do mesmo pedido após restabelecer a comunicação. Se o pagamento chegar junto com o cancelamento, valide que o BudBoost só libera o ciclo após confirmar a cobrança com o Asaas. Para uma assinatura já vinculada, **Cancelar renovação** interrompe os ciclos futuros e preserva o ciclo confirmado até o vencimento. [Cancelar checkout](https://docs.asaas.com/reference/cancelar-um-checkout) · [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout)

Para conferir o encerramento do piloto, retire a conta titular da lista de novas contratações e reinicie o serviço. Confira que ela mantém a consulta e o cancelamento da própria assinatura pela web, com o acesso e os créditos já confirmados até o fim do ciclo. O catálogo e os links de pagamento ficam ocultos nessa conta. Se houver renovação pendente, cancele-a para interromper cobranças futuras. Ao desligar a flag do A3, preserve o diário e as credenciais do Sandbox para permitir cancelamento e conciliação dos pedidos existentes.

### Assinatura de vagas do Personal

No A1, abra **Configurações → Conta → Assinatura do Personal** com a conta titular. Use **Cancelar checkout** para encerrar uma tentativa de pagamento conhecida ou **Cancelar renovação** para encerrar cobranças futuras de uma assinatura vinculada. Confira o estado no Asaas, as vagas do ciclo pago até o vencimento e a ausência de nova cobrança. Em caso de falha de comunicação, confirme se a tentativa permanece em conferência e se o mesmo pedido pode ser concluído. Se o pagamento do checkout tiver acabado de ser confirmado, confira a conciliação antes de abrir outra tentativa. [Cancelar checkout](https://docs.asaas.com/reference/cancelar-um-checkout) · [Remover assinatura](https://docs.asaas.com/reference/remover-assinatura)

Para pausar novas contratações no A1, mantenha o diário de pedidos. Com as credenciais do Sandbox, o titular continua podendo cancelar uma renovação ou um checkout aberto, e a API continua conciliando cobranças e estornos. A consulta local mantém as vagas do último ciclo confirmado até o vencimento, sujeitas à validade do pagamento e ao vínculo com o Personal. Teste também se o painel apresenta zero vagas após vencimento ou estorno de um plano gerenciado.

No A1, a API localiza a cobrança pela lista do checkout e consulta o detalhe dela antes de aplicar o ciclo. Se o detalhe ainda estiver pendente, o pedido fica em conferência e é retomado pela fila e nas consultas periódicas, inclusive após reiniciar. No A4, a retomada também abrange os avisos de repasse já registrados. Para repetir o teste, confirme a associação no Sandbox e confira o ciclo ou o extrato antes de reenviar o webhook. A API verifica os valores, o vínculo da cobrança e, no A4, a carteira que recebeu o repasse. [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Quando um aviso de renovação identifica uma assinatura de vagas já vinculada e ainda faltam dados no detalhe da cobrança, a fila retoma o mesmo aviso após reiniciar. Uma renovação só abre vagas após a confirmação. As vagas de um ciclo vigente seguem disponíveis se um recibo posterior tiver apenas dados incompletos. Se um aviso de estorno identificar uma cobrança conhecida e o vínculo ainda estiver incompleto na consulta, a vigência associada fica suspensa até a confirmação do Asaas. Para testar a recuperação, faça o aviso posterior chegar enquanto a consulta ainda mostra a suspensão e omite o valor da cobrança. Após reiniciar, confira se as vagas voltam na vigência original quando o Asaas confirmar o pagamento e os termos. [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Para homologar a mudança do vencimento no A1, deixe o ciclo pago terminar, reative a mesma assinatura com outro dia e confirme o pagamento. Depois de reiniciar a API, teste uma renovação em mês curto e a seguinte. O BudBoost verifica o vínculo e os termos da assinatura quando precisa confirmar o novo dia. As vigências já gravadas mantêm suas datas, e uma cobrança que se sobreponha a outra fica em conferência. [Reativação e vencimento no Asaas](https://docs.asaas.com/reference/update-existing-subscription)

### Repasse do Personal

O próximo teste com contas de Sandbox deve confirmar a carteira recebedora, o checkout, a primeira cobrança e a renovação, incluindo o modelo `split` da assinatura. Se o checkout configurar apenas a primeira cobrança, teste a configuração do modelo da assinatura via API e verifique as cobranças geradas depois da alteração antes de aprovar o fluxo. Exercite checkout expirado, cobrança em atraso e posteriormente paga, cancelamento da assinatura, estorno parcial e integral, reenvio e eventos fora de ordem. Compare os valores e as taxas com o extrato, incluindo quando o estorno muda a informação de `netValue`. O código atual calcula os saldos usando `netValue` como valor líquido da cobrança antes do estorno. A disponibilidade do fluxo comercial depende dessa conferência e da decisão sobre valores e responsabilidades. [Atualização do split da assinatura](https://docs.asaas.com/docs/split-em-assinaturas) · [Extrato da conta](https://docs.asaas.com/reference/recuperar-extrato)

Se a listagem do checkout trouxer cobranças divergentes, confirme que a API consulta o detalhe das candidatas compatíveis antes de vincular a primeira cobrança. Com duas candidatas compatíveis, ou com evidência incompleta, o pedido fica em conferência. Para verificar a retomada de um pedido antigo em conferência e ainda sem primeira cobrança ou assinatura vinculada, corrija a listagem no ambiente de teste e reinicie a API. Confira se o lançamento aparece uma única vez quando a consulta identificar a cobrança compatível. [Listagem de cobranças](https://docs.asaas.com/reference/listar-cobrancas)

Repita o teste com o aviso de recebimento chegando antes do aviso de checkout pago. O BudBoost compara as candidatas do checkout mesmo nessa ordem. Se a lista ainda omitir a cobrança do aviso, o detalhe confirmado no Asaas entra na comparação. Se a consulta da lista falhar, a fila volta a tentar. [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Para testar um estorno de cobrança já lançada, faça a consulta omitir o cliente ou a assinatura após o aviso autenticado. O repasse fica em conferência enquanto faltam esses dados. Reinicie a API e confira que a fila aplica o estorno ao mesmo lançamento quando a consulta confirma o vínculo e o valor devolvido. [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Para testar um estorno em andamento ou uma contestação, envie um aviso autenticado de uma cobrança já liquidada e identificada pelo pedido ou pela assinatura. Faça a consulta falhar ou omitir o vínculo. Confira se o valor líquido aparece em conferência no extrato e se a fila retoma o aviso após reiniciar. Se a consulta seguinte já trouxer o estorno integral, confira se o lançamento só é concluído após a confirmação do valor devolvido e do estorno do repasse. [Eventos de cobrança do Asaas](https://docs.asaas.com/docs/webhook-para-cobrancas)

Na primeira confirmação de uma renovação, simule a consulta ao Asaas com dados incompletos do vínculo da cobrança. Quando o aviso e a consulta apontarem para o pedido ou a assinatura já vinculada, a fila aguarda os dados completos para registrar o repasse da renovação. [Detalhe da cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca)

Se for preciso antecipar a conferência da próxima cobrança no Sandbox, gere o carnê da assinatura de teste. Isso permite verificar vencimento, valor e configuração do repasse antes do pagamento. A renovação só é aceita após conferir o pagamento recorrente e o webhook correspondente. [Geração de cobranças da assinatura](https://docs.asaas.com/reference/gerar-carne-de-assinatura)
