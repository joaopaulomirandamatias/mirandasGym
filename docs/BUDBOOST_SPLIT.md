# Repasse de mensalidades do Personal

O aluno paga a mensalidade do acompanhamento pelo checkout hospedado. O Asaas distribui o repasse ao personal e mantém na conta emissora a parte líquida que sobrar. Esse fluxo comercial é independente da assinatura de vagas que o personal paga ao BudBoost. O núcleo está testado com respostas fictícias da API. A etapa seguinte liga o fluxo web a contas de teste no Sandbox.

## Assinatura e carteira de destino

No Sandbox, o desenho usa cartão recorrente e uma carteira recebedora por contrato. O servidor associa o contrato às contas BudBoost do aluno e do personal, valida o vínculo entre eles e registra a carteira conferida, a conta emissora, a regra de repasse e a referência interna. Cada contrato recebe a regra comercial que lhe foi atribuída. Taxa percentual e valor fixo são alternativas possíveis no piloto, com valores definidos caso a caso. A conta emissora usada no teste é a do BudBoost no Sandbox. A escolha da conta emissora e as condições comerciais para lançamento seguem como decisões de produto. [Checkout recorrente](https://docs.asaas.com/docs/checkout-com-assinatura-recorrente) · [Regras da divisão](https://docs.asaas.com/docs/split-de-pagamentos)

`GET /v3/wallets/` retorna a carteira da **conta autenticada**. A conferência no Sandbox usa o identificador obtido na conta do personal ou registrado na criação da subconta. O servidor guarda o identificador conferido no contrato, sem coletar credencial do personal pelo app. O destino deve diferir da carteira emissora. A mudança de carteira exige conferência e vale para contratos ou cobranças futuras conforme o fluxo comercial aprovado. [Consultar a própria carteira](https://docs.asaas.com/reference/recuperar-walletid)

`POST /v3/checkouts` combina `billingTypes: ["CREDIT_CARD"]`, `chargeTypes: ["RECURRENT"]`, `subscription`, `externalReference` e `splits`. O exemplo oficial do webhook de checkout mostra `RECURRENT` junto de `checkout.split`. A API de assinaturas também chama o modelo do repasse de `split`, no singular, e aplica esse modelo às novas cobranças. No piloto, a primeira cobrança e a seguinte precisam mostrar o mesmo recebedor e a mesma regra. Esse teste confirma como a configuração do checkout chega às renovações. [Checkout com split](https://docs.asaas.com/docs/checkout-com-split-de-pagamento) · [Eventos de checkout](https://docs.asaas.com/docs/eventos-para-checkout) · [Split em assinaturas](https://docs.asaas.com/docs/split-em-assinaturas)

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

O webhook autentica o token e usa o evento para localizar o recurso, sem gravar os valores recebidos no corpo do aviso. O servidor consulta `GET /v3/payments/{id}` para ler a cobrança atual. Em `PAYMENT_SPLIT_DONE`, `additionalInfo.splitId` permite conferir a linha do repasse. Se a cobrança vier com detalhes insuficientes, o servidor pode consultar pontualmente `GET /v3/payments/splits/paid/{id}` ou a listagem de splits pagos filtrada por `paymentId`. Quando `loadPayment` falha, inclusive se detectar que a consulta ainda não reflete a transição esperada, o núcleo deixa o mesmo ID de evento disponível para reprocessamento. Para uma divergência já gravada, um novo evento ou uma reconsulta identificada pelo servidor atualiza a mesma cobrança. A integração prevê reconsultas pontuais para pendências, em especial no cancelamento de splits pela validação de saque, que pode ocorrer sem webhook de cancelamento. [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas) · [Consulta de cobrança](https://docs.asaas.com/reference/recuperar-uma-unica-cobranca) · [Consulta de split pago](https://docs.asaas.com/reference/recuperar-um-unico-split-pago)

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

A conciliação soma os itens em `refunds` com estado `DONE`. Para atribuir parte do estorno ao personal, a reversão deve referenciar seu split em `refundedSplits` e ter `done: true`. A distribuição do estorno é lida da resposta e pode variar por cobrança. Quando um split já liquidado aparece com estorno sem detalhes, o registro fica para conferência. O cancelamento da recorrência e os lançamentos dos ciclos anteriores permanecem associados ao mesmo contrato. [Estornos e repasses](https://docs.asaas.com/docs/estornos) · [Tarifas em estornos](https://docs.asaas.com/reference/refund-payment)

## Limite da etapa atual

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

A ligação HTTP pode ser testada com um cliente Asaas injetado no processo local. Ela precisa montar o checkout a partir de preço e regra armazenados no servidor, validar o webhook e a associação da assinatura, manter a trilha de cancelamento e chamar o reconciliador. Use persistência separada das vagas e dos créditos. Enquanto houver um único processo escritor, reutilize o volume da API. Para várias réplicas, migre a gravação do evento e da cobrança para a mesma transação com chaves únicas.

O próximo teste com contas de Sandbox deve confirmar a carteira recebedora, o checkout, a primeira cobrança e a renovação, incluindo o modelo `split` da assinatura. Se o checkout configurar apenas a primeira cobrança, teste a configuração do modelo da assinatura via API e verifique as cobranças geradas depois da alteração antes de aprovar o fluxo. Exercite checkout expirado, cobrança em atraso e posteriormente paga, cancelamento da assinatura, estorno parcial e integral, reenvio e eventos fora de ordem. Compare os valores e as taxas com o extrato, incluindo quando o estorno muda a informação de `netValue`. O código atual calcula os saldos usando `netValue` como valor líquido da cobrança antes do estorno. A disponibilidade do fluxo comercial depende dessa conferência e da decisão sobre valores e responsabilidades. [Atualização do split da assinatura](https://docs.asaas.com/docs/split-em-assinaturas) · [Extrato da conta](https://docs.asaas.com/reference/recuperar-extrato)
