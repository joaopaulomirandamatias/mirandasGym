# Homologação dos lembretes no iOS

## Simulator sem conta

Use um checkout e um iPhone Simulator descartáveis. Em macOS com Xcode, prepare o app em modo local e execute o caso selecionado. O argumento de teste instala os dados fictícios no espelho local do app e expõe a leitura de notificações pendentes somente em Debug do Simulator.

```sh
cd frontend
npm ci
VITE_BUDBOOST_ACCOUNT=0 VITE_BUDBOOST_CATALOGUE_MEDIA=0 npm run build:mobile
ruby ios/ci/add-ui-tests.rb
xcodebuild test -workspace ios/App/App.xcworkspace -scheme AppUITests \
  -configuration Debug -destination "id=$SIMULATOR_UDID" CODE_SIGNING_ALLOWED=NO \
  -only-testing:AppUITests/OpenGymUITests/test3ReminderAndNudgeArePendingNotifications \
  -only-testing:AppUITests/OpenGymUITests/test4ServerReminderChecksKeepUnchangedAndRescheduledNotifications
```

O primeiro teste carrega um treino fictício e configura um dia diferente para treino, incentivo e check-in. As datas e os IDs vêm da fila do `UNUserNotificationCenter`. O resultado inclui três anexos com os avisos antes da pausa, durante a pausa de sete dias e depois da retomada.

O segundo teste usa respostas HTTP simuladas dentro do Simulator e a fila real de avisos. Uma resposta válida remove apenas o tipo indicado. Depois de invalidar o plano e reagendar um ID, uma resposta atrasada preserva o aviso novo. O aceite em aparelho verifica também a execução em segundo plano quando o iOS concede uma janela.

Se a invalidação falhar, o app retira os avisos antigos e aguarda a próxima sincronização bem-sucedida para criar novos avisos com os mesmos IDs.

No Simulator sem assinatura, o Keychain pode recusar o acesso por falta de permissões de assinatura. O teste da fila local pode prosseguir depois que a tarefa anterior for invalidada e a leitura confirmar que o app do Simulator está sem acesso a um plano salvo. O teste de resposta do servidor usa dados fictícios em memória. Em aparelho físico, a rotina só libera o reaproveitamento dos IDs depois de excluir o plano do Keychain ou confirmar que ele já foi removido.

O perfil `ios-simulator` do Expo compila para `x86_64` por causa dos pods de leitura de código de barras. O runtime precisa aceitar a arquitetura usada no build. Os testes acima usam o bundle Debug em modo local.

O perfil `ios-simulator-smoke` abre a versão Release e verifica a tela inicial. Ele precisa de um runtime universal com identificador próprio. Se for preciso baixar esse runtime, informe uma versão oferecida ao runner em `BUDBOOST_IOS_SIMULATOR_RUNTIME_VERSION`. O XCUITest de notificações usa o procedimento anterior com o bundle Debug.

A checagem Release da CI usa iOS 26.2 quando o runtime Intel está disponível. Ao terminar a checagem, o GitHub recebe o artefato `budboost-ios-simulator-qa` com a saída do comando em `qa.log`. Quando disponíveis, `entry.png` registra a tela de entrada e `entry-startup.log` registra os eventos do WebView. O registro do simulador usa um argumento de teste e aceita apenas eventos predefinidos de inicialização e falha.

A checagem só passa quando a leitura de uma captura do simulador atual reconhece **BudBoost**, **Entrar** e **Criar conta**. Se o comando de abertura exceder o tempo limite, o teste tenta abrir uma vez mais e confere a tela mesmo quando a confirmação do comando continua pendente. Um erro explícito de abertura encerra a etapa. Se a leitura de imagem exceder o tempo limite, o teste tenta ler a mesma captura novamente. Quando a etapa falhar, confira em `qa.log` onde o teste parou e compare a última captura completa, quando disponível, com os eventos `bridge-available` e `root-rendered` de `entry-startup.log`.

O workflow [BudBoost iOS Simulator QA](../.github/workflows/budboost-ios-simulator.yml) usa o runner Intel do GitHub. No push, os arquivos alterados determinam se a execução verifica a tela inicial Release, os lembretes ou as compras locais do StoreKit. Quando os dois XCTest rodam no mesmo lote, usam simuladores descartáveis separados e registram resultados distintos. O disparo manual, quando o workflow estiver disponível na branch padrão, permite ativar `test_reminders`. O teste Debug pode ser executado localmente com o comando acima. O artefato `budboost-ios-reminders-qa` reúne o log, o resultado do XCTest e as capturas dos lembretes. As evidências do CI ficam disponíveis por três dias.

O workflow [BudBoost iOS Device Archive QA](../.github/workflows/budboost-ios-device.yml) usa o Xcode no runner Intel para arquivar para o SDK de iPhone sem assinatura. O relatório confere o bundle, a arquitetura ARM64, o vínculo com StoreKit e os textos de permissões em português incluídos no app compilado. Uma etapa anterior verifica a exclusão de backup das configurações locais de lembrete por academia, inclusive ao substituir o arquivo. A instalação em iPhone continua sendo uma etapa do TestFlight.

### Preservação de treino offline durante uma atualização

A etapa de atualização instala a versão 84 em um Simulator descartável e registra pela interface um treino com uma série de 37 kg e 13 repetições e uma nota de teste. O XCTest confere o texto antes de salvar e abre a ficha do treino no histórico. Se o primeiro toque apenas fechar o teclado, o teste pode tocar em **Salvar** novamente com o formulário ainda aberto. O script verifica o treino gravado e instala a versão 85 sobre a anterior. A etapa compara o arquivo local antes de abrir a versão nova, confirma o mesmo identificador após a abertura e verifica as exclusões de backup. [Script da atualização](../frontend/ios/ci/check-offline-upgrade.sh)

O artefato `budboost-ios-offline-upgrade` reúne o `qa.log` e os resultados do XCTest. No caso de falha, confira primeiro a última versão instalada no log. Se a falha ocorrer na entrada de texto, o diagnóstico registra o valor que chegou ao campo. Uma falha dessa etapa deixa a preservação do treino em aberto.

A rodada de 14 de dezembro de 2026 passou na atualização e nas verificações de exclusão de backup no simulador. O aceite dos lembretes na tela bloqueada segue no roteiro de aparelho. [Execução no GitHub Actions](https://github.com/joaopaulomirandamatias/mirandasGym/actions/runs/49199486281) · [Evidência da atualização](https://github.com/joaopaulomirandamatias/mirandasGym/actions/runs/49199486281/artifacts/16714639793)

### Inscrições de push do navegador

Os testes da API confirmam que uma recusa atrasada do serviço de push preserva a inscrição renovada no mesmo endereço. Se o navegador cancelar a inscrição enquanto o aviso aguarda na fila, a API deixa de iniciar aquele envio. A entrega na tela bloqueada é conferida no aparelho.

## Aceite em aparelho

### Teste rápido com a tela bloqueada

Abra **Configurações → Lembretes → Notificações → Testar com tela bloqueada**. Depois de confirmar o agendamento, bloqueie a tela e confira se apareceu **Lembrete de teste do BudBoost**. O teste é agendado para 20 segundos depois da confirmação de permissão. No Android sem permissão para alarmes exatos, o sistema pode entregá-lo mais tarde.

No app instalado, o próprio aparelho agenda o aviso. No navegador, o servidor envia apenas para a inscrição que estava ativa nesse navegador ao agendar. Ao reabrir, o estado **Aceito pelo serviço** confirma o envio pelo Web Push. A chegada na tela bloqueada é conferida no aparelho. O botão **Cancelar teste** retira um teste que ainda está agendado. O teste não muda o destino preferido, o horário, a pausa ou os avisos de treino já agendados.

Para verificar a retomada na PWA, agende o teste, feche o site instalado e reabra pelo mesmo ícone dentro de cinco minutos. Abra a tela de notificações com a mesma sessão e confira o estado do teste antes de agendar outro. Se ainda estiver pendente, confira que **Cancelar teste** continua disponível. Repita sem cancelar e compare o estado do serviço com o aviso que apareceu na tela bloqueada.

Registre o aparelho, a versão do BudBoost, se era app instalado ou site adicionado à Tela de Início e o que apareceu na tela bloqueada. Depois, execute os cenários de treino, incentivo e check-in abaixo para validar as regras de agendamento e destino.

### Instalação e regras de entrega

O perfil `ios-testflight` usa o alvo App em Release e empacota a mídia do wger. O verificador do archive confere se a configuração de pacotes hospedados pela Apple acompanha a extensão de download. A compilação que usa pacotes hospedados adiciona a extensão e as chaves correspondentes pelo mesmo script. [Pacotes hospedados pela Apple](https://developer.apple.com/documentation/BackgroundAssets/downloading-apple-hosted-asset-packs)

Depois de vincular a equipe Apple ao Expo, confira se o perfil do app inclui o grupo `group.com.mirandastech.budboost`. Confira também o identificador `com.mirandastech.budboost` e o número de build disponível no App Store Connect. Gere a versão no diretório `frontend` e informe o ID da build concluída em `BUDBOOST_IOS_BUILD_ID` quando houver autorização para enviar ao TestFlight. [App Groups](https://developer.apple.com/documentation/xcode/configuring-app-groups) · [Distribuir no TestFlight](https://docs.expo.dev/submit/testflight/)

```sh
eas build --platform ios --profile ios-testflight
eas submit --platform ios --id "$BUDBOOST_IOS_BUILD_ID"
```

- **Instalação.** Instale pelo grupo interno do TestFlight. Abra o BudBoost, confirme o português, o servidor integrado e o primeiro login com uma conta de QA do BudBoost.
- **Entrada com rede lenta.** Em uma instalação sem sessão, atrase a consulta à configuração da conta no ambiente de QA. A tela de entrada deve aparecer depois da leitura local do app. Abra **Criar conta** antes de a consulta responder e confira que o formulário aguarda a regra de convite. Quando a resposta chegar, verifique se o campo de convite aparece quando exigido.
- **Recuperação do cadastro.** Faça a primeira consulta à configuração falhar, restabeleça a rede e toque em **Tentar novamente** na tela de cadastro. Confira se o formulário aparece com a regra de convite do servidor, sem precisar voltar à tela de entrada.
- **App nativo.** Confira treino, incentivo e check-in com a tela bloqueada e o app em segundo plano. Teste a pausa e a retomada em horários futuros. Separe a entrega de alertas já agendados da consulta em segundo plano, cuja execução o iOS decide.
- **Academia salva.** Depois de atualizar sem apagar o app, confira se a academia configurada continua disponível. Reinicie o iPhone, desbloqueie uma vez e bloqueie de novo antes de testar o lembrete por localização.
- **Alterações em outro aparelho.** Agende treino, incentivo e check-in no iPhone. Com o app em segundo plano, altere a pausa, o horário silencioso, os dias permitidos ou o destino em outra sessão. Quando o iOS conceder uma consulta em segundo plano, o app deve suprimir apenas os avisos afetados que ainda estavam na fila. Registre quando a consulta ocorreu e quais avisos restaram.
- **Descanso pelo navegador.** Com o destino nativo ativo, agende dois treinos em datas diferentes. Pelo navegador, com a mesma conta, marque descanso em uma das datas. Quando ocorrer a próxima consulta do iPhone, confira que o aviso de treino e o incentivo daquele dia saíram da fila. O treino da outra data e o check-in que ainda estiver devido continuam agendados.
- **Safari PWA.** Em iOS 16.4 ou superior, instale o site de QA em HTTPS na Tela de Início e abra pelo ícone. Em **Configurações → Lembretes → Notificações**, aguarde a opção ficar disponível e toque para autorizar. Se a preparação falhar, toque em **Tentar de novo**. Quando a opção estiver disponível, ative os avisos. Use **Testar neste navegador** e confirme o aviso no próprio iPhone. [Ativação de Web Push no Safari](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)
- **Destino exclusivo.** Selecione a PWA como destino dos lembretes, sincronize o app nativo e marque um horário futuro. Bloqueie a tela e registre o horário e qual app entregou o aviso. Repita com treino, incentivo e check-in, considerando a frequência, a pausa e o horário silencioso.
- **Reinscrição da PWA escolhida.** No ambiente de QA, mantenha o destino preferido e outro navegador inscrito enquanto retira a inscrição de push da PWA. Reinscreva a mesma PWA durante a janela do aviso. Confira uma única entrega, exclusivamente na PWA escolhida. Repita a reinscrição após fechar a janela e confira que o aviso daquele horário ficou encerrado.
