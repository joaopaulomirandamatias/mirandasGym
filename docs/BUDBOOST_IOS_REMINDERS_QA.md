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
  -only-testing:AppUITests/OpenGymUITests/test3ReminderAndNudgeArePendingNotifications
```

O teste carrega um treino fictício e configura um dia diferente para treino, incentivo e check-in. As datas e os IDs vêm da fila do `UNUserNotificationCenter`. O resultado inclui três anexos com os avisos antes da pausa, durante a pausa de sete dias e depois da retomada. O perfil `ios-simulator` do Expo compila para `x86_64` por causa dos pods de leitura de código de barras. O runtime precisa aceitar a arquitetura usada no build. O teste acima usa o bundle Debug em modo local.

O perfil `ios-simulator-smoke` abre a versão Release e verifica a tela inicial. Ele precisa de um runtime universal com identificador próprio. Se for preciso baixar esse runtime, informe uma versão oferecida ao runner em `BUDBOOST_IOS_SIMULATOR_RUNTIME_VERSION`. O XCUITest de notificações usa o procedimento anterior com o bundle Debug.

O workflow [BudBoost iOS Simulator QA](../.github/workflows/budboost-ios-simulator.yml) usa o runner Intel do GitHub para executar a tela inicial e o teste Debug de lembretes. Ele guarda a captura da tela inicial e os registros da fixture fictícia por três dias.

## Aceite em aparelho

- **App nativo.** Confira treino, incentivo e check-in com a tela bloqueada e o app em segundo plano. Teste a pausa e a retomada em horários futuros. Separe a entrega de alertas já agendados da consulta em segundo plano, cuja execução o iOS decide.
- **Safari PWA.** Em iOS 16.4 ou superior, instale o site de QA em HTTPS na Tela de Início, abra pelo ícone e autorize os avisos por um toque. Confira a entrega com a tela bloqueada. Se o navegador for escolhido como destino exclusivo, sincronize também o app nativo e verifique que só a PWA recebe.
