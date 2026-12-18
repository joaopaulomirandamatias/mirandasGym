# Acompanhamento de treino com o Buddy

Proposta de evolução · 12 de dezembro de 2026

O Buddy acompanha a pessoa durante o treino, resume o progresso e ajuda a escolher o próximo passo. A experiência começa dentro do BudBoost. E-mail e WhatsApp levam um aviso ou resumo breve a quem escolher recebê-lo.

## O que o BudBoost já tem

- O treino ativo registra séries e compara séries equivalentes à última execução. A finalização usa as séries concluídas para montar o registro. [Comparação de séries](../frontend/src/lib/set-trend.js) · [Registro da sessão](../frontend/src/lib/finish-workout.js)
- A Central Semanal mostra os treinos, o andamento da meta e o próximo passo. Com autorização específica, o chat do Buddy usa a contagem de treinos registrados na semana até hoje. A meta numérica acompanha a contagem quando há uma rotação própria ativa. [Central Semanal](../frontend/src/views/BudBoostWeek.jsx) · [Progresso no chat](../api/coach/buddy/progress.js)
- Os lembretes já têm preferências e horário silencioso. O resumo semanal dos Desafios tem envio por push, com regras próprias de participação. O resumo pessoal usa apenas o histórico da própria conta. [Lembretes](../api/reminder-policy.js) · [Avisos de desafios](../api/challenges/alerts.js)

## Revisão de vídeo no aparelho

O piloto técnico cobre o **desenvolvimento sentado com halteres (0405)**. A equipe deve validar o exercício com um profissional de educação física antes de convidar adultos. A lista de convites restringe o acesso por conta. Ela não verifica a idade. A revisão estima o tempo dos movimentos visíveis. A avaliação da técnica e as sugestões de correção continuam em estudo.

1. No treino, abra as opções da série e escolha **Filmar esta série**. Apoie a câmera de frente, sem cortes. Enquadre uma pessoa, da altura do quadril até as mãos no alto. O limite da análise é de 60 segundos ou o limite menor informado na tela.
2. **Manter este vídeo só neste aparelho** vem ativado para cada nova gravação do piloto. Se o servidor aceitar vídeos, a pessoa pode desativar a opção para sincronizar aquele arquivo com a própria conta. Isso preserva a preferência das outras gravações. Vídeos já salvos mantêm a configuração original.
3. Abra o vídeo e toque em **Analisar repetições**. A primeira execução carrega cerca de 12 MiB de arquivos do próprio BudBoost. Dá para cancelar a qualquer momento. A análise não usa o chat, não envia quadros a terceiros e não desconta créditos.
4. Toque na repetição para rever o trecho. A faixa coral marca a subida e a cinza marca a descida. A repetição mais longa da série define a escala. **Mostrar pontos no vídeo** exibe ombros, braços e quadril. **Ver demonstração do exercício** abre a referência do catálogo. Se a contagem for inconclusiva, siga a orientação de enquadramento e grave outra vez.
5. Se aparecer **Pausar em**, toque para ver onde o Buddy perdeu a referência. Confira se outra pessoa ou um reflexo entrou no quadro, se a câmera mudou de posição ou se um movimento ficou incompleto. O aviso diz como regravar. Se o Buddy não conseguir localizar o instante, ele apresenta só a orientação.
6. Ao fechar, o player descarta o resultado e os pontos. O arquivo de vídeo continua vinculado à série e pode ser removido no próprio player. Para guardar a série no histórico, registre o exercício como concluído antes de encerrar o treino. A revisão pode ser repetida no histórico quando o vídeo estiver disponível.

### Comparar duas séries no histórico

1. Abra os vídeos do exercício 0405 no histórico. Selecione **Comparar duas datas**, escolha uma gravação de cada treino e toque em **Comparar**. A mais recente vem primeiro. Os controles de reprodução e de velocidade funcionam mesmo fora do piloto.
2. Para quem recebeu convite, **Ritmo das séries** aparece quando os dois vídeos estão disponíveis no aparelho. Use gravações diferentes de dois treinos. Confirme que a variação, a vista frontal e o enquadramento são os mesmos. Confira as cargas registradas antes de interpretar uma diferença de tempo.
3. Selecione **Comparar com o Buddy**. O aparelho processa uma gravação por vez. Se a contagem de uma delas ficar inconclusiva, o Buddy identifica a série e orienta a regravação. **Pausar em** pausa os dois vídeos e desloca só o que está em revisão. O Buddy descarta os tempos parciais.
4. Escolha uma repetição de cada lado e toque em **Rever juntas**. Cada trecho começa no início da subida detectada e para ao terminar a própria descida. A velocidade de 0,5× muda só a reprodução. Os tempos da tabela continuam em segundos reais. **Mostrar pontos nos vídeos** permite acompanhar os dois movimentos.
5. A tabela mostra a contagem e as medianas da subida, da descida e do ciclo completo. O ciclo é calculado por repetição, antes de tirar a mediana. A variação é o tempo da repetição mais longa menos o da mais curta. Com menos de três repetições, ela aparece como um traço. Uma descida mais curta ou mais longa, isoladamente, não diz se a técnica melhorou.
6. **Descartar análise** limpa os tempos e pontos e mantém os vídeos. Fechar a comparação, perder o convite ou remover uma das gravações também encerra a análise. Nada é gravado no treino ou enviado ao Personal por esse recurso.

### Como ativar no ambiente de teste

Em `frontend/`, execute `npm ci --ignore-scripts`, `npm run prepare:buddy-video` e `VITE_BUDBOOST_VIDEO_PILOT=1 npm run build`. A imagem web faz a preparação quando recebe essa opção de compilação. A compilação comum exclui a pasta do modelo. No servidor, `BUDDY_VIDEO_PILOT_ACCOUNTS` recebe apenas os IDs internos das contas convidadas, separados por vírgula. Uma lista ausente, vazia ou inválida desativa os convites. Após alterar a lista, reimplante a API e renove a sessão para conferir a permissão em `/api/me`. A aplicação lê somente a permissão da conta conectada.

O [worker](../frontend/public/buddy-video/worker.js) usa [MoveNet MultiPose Lightning](https://github.com/tensorflow/tfjs-models/tree/master/pose-detection/src/movenet) e TensorFlow.js com WebAssembly. O [preparo](../frontend/scripts/prepare-buddy-video.mjs) confere o SHA-256 dos pesos. A página mantém sua política de scripts e só o worker ganha permissão para compilar WebAssembly. Ele amostra dez quadros por segundo. O [contador](../frontend/src/lib/buddy-video-reps.js) descarta os ciclos interrompidos quando perde a referência ou detecta uma mudança brusca. A marcação é aproximada e pode omitir repetições. Um teste em Chromium identificou um ciclo simulado com retorno invertido e considerou inconclusiva a demonstração editada com vários ângulos. Esses dois casos verificam o fluxo.

### Quando o Buddy pede outra gravação

O contador consegue retomar a leitura depois de uma falha. Antes de apresentar tempos ou comparar séries, o [controle da gravação](../frontend/src/lib/buddy-video-reps.js) examina o vídeo inteiro. O app e o avaliador usam as mesmas regras.

- Se o modelo indicar mais de uma pessoa, o Buddy pede outra gravação. Ele não devolve pontos das pessoas daquele quadro. Um reflexo também pode provocar esse aviso.
- Um salto de tempo ou uma mudança brusca de posição, escala ou movimento podem indicar um corte. A estimativa também pode falhar com a câmera em movimento.
- Perder os pontos no meio da subida ou da descida interrompe a análise. Uma falha breve durante uma pausa pode passar. O piloto recusa cinco amostras seguidas sem referência ou perdas em pelo menos 20% das amostras. A câmera é avaliada dez vezes por segundo.
- Duas amostras consecutivas no alto fora de um ciclo completo podem indicar que faltou o início ou o fim de uma repetição. Esse trecho também impede a comparação.

Esses limites são hipóteses para o exercício 0405 de frente. O aviso descreve a gravação. A avaliação da execução do exercício ainda depende de um profissional. O tempo indicado fica só na tela até o descarte da análise.

### Como comparar com a marcação profissional

Separe as gravações de avaliação das usadas para ajustar o contador. Faça a marcação independente antes de consultar o resultado do Buddy.

1. Abra o [marcador](../frontend/scripts/buddy-video-labeler/index.html) diretamente no navegador e siga o [guia de marcação](../frontend/scripts/buddy-video-labeler/README.md). Para cada caso, exporte um JSON com as repetições ou o motivo da recusa. Guarde os vídeos e as referências fora do repositório.
2. Na pasta `frontend`, com as dependências instaladas, execute `npm run prepare:buddy-video` e `node scripts/serve-buddy-video-evaluation.mjs`. A preparação pode baixar o modelo. Abra o endereço local exibido no terminal. O avaliador usa o mesmo detector do aplicativo e só serve os arquivos da ferramenta em `127.0.0.1`.
3. Selecione os JSONs e os vídeos originais de até 128 MiB cada. Use o número do caso como nome do vídeo, como `7.mp4` ou `007.mp4`. O marcador inclui o SHA-256 do arquivo em `videoSha256` na referência local. Esse dado permite reconhecer uma cópia idêntica. Restrinja o acesso à referência e à gravação.
4. Clique em **Processar lote**. Antes de analisar, o avaliador confere os arquivos e recusa trocas e cópias duplicadas, mesmo com nomes distintos. Se a referência antiga não tiver o identificador, o painel destaca o caso para conferência manual. O avaliador também recusa uma diferença de duração acima de 50 ms. Uma falha técnica interrompe o lote. Um movimento que o Buddy não pôde contar entra como inconclusivo. **Limpar** descarta o resultado da tela. Os arquivos baixados continuam no computador. Encerre o serviço com Ctrl+C.
5. Para reproduzir o relatório, clique em **Baixar JSON** antes de limpar. Use o [avaliador local](../frontend/scripts/check-buddy-video-benchmark.mjs) com `node frontend/scripts/check-buddy-video-benchmark.mjs /caminho/buddy-video-0405.json` na raiz do projeto. Registre apenas números de caso distintos e intervalos em segundos. Os campos `start`, `peak` e `end` indicam o início, o ponto mais alto e o fim. O exemplo é fictício.

```json
{
  "exerciseId": "0405",
  "samples": [
    {
      "caseNumber": 1, "durationSeconds": 4,
      "reference": {"status": "ok", "reps": [{"start": 0.2, "peak": 1.5, "end": 2.7}]},
      "buddy": {"status": "ok", "reps": [{"start": 0.3, "peak": 1.6, "end": 2.8}]}
    },
    {
      "caseNumber": 2, "durationSeconds": 5,
      "reference": {"status": "reject", "reason": "cut"},
      "buddy": {"status": "inconclusive", "reason": "incomplete", "reps": []}
    }
  ]
}
```

As recusas de referência admitem `cut`, `occlusion`, `angle`, `incomplete`, `multiple` ou `duration`. O Buddy usa `visibility` para o corpo encoberto (`occlusion`) e os mesmos códigos para os demais motivos. O JSON do lote exclui vídeos, nomes de arquivos, SHA-256, pontos corporais e trechos de falha.

### Leitura do relatório

- **Contagem.** A meta proposta é ficar a até uma repetição da referência em 90% das séries avaliáveis. As inconclusivas entram no denominador e aparecem separadas por motivo.
- **Recusas.** Entre os vídeos que o profissional descartou, confira quantos o Buddy aceitou por engano. Entre os recusados pelos dois, confira em quantos o motivo coincidiu. Isso distingue uma recusa correta de uma orientação de regravação adequada.
- **Cobertura e precisão.** A cobertura mede a fração das repetições da referência que encontrou par. A precisão mede a fração das detecções do Buddy que encontrou par nas séries avaliáveis. Cada repetição entra em no máximo um par. Os dois picos precisam cair no intervalo comum e a interseção precisa cobrir ao menos metade da união dos intervalos.
- **Tempos.** O erro médio absoluto em segundos aparece para o início, o pico e o fim, e também para a duração da subida, da descida e do ciclo. Apenas os pares entram nas médias. Uma taxa sem denominador aparece como `null` no relatório.

Para discussão com o profissional, propomos cobertura e precisão de pelo menos 90%, erro médio absoluto de até 0,3 s por instante e nenhum falso aceite nas gravações com mais de uma pessoa ou com cortes. Registre o tamanho da amostra por motivo. Os vídeos simulados servem para testar o fluxo. A decisão de convidar pessoas depende de uma avaliação independente com gravações reais.

## Entregas propostas

| Ordem | Entrega | O que a pessoa recebe | Como testar |
| --- | --- | --- | --- |
| 1 | Feedback por exercício e por treino | Ao concluir um exercício, um cartão discreto no próprio treino mostra séries, repetições e, quando houver registro comparável, a diferença em relação à última vez. Cardio usa tempo e distância quando disponíveis. Ao salvar o treino, o Buddy reúne duração, exercícios feitos e destaques. | Treino em andamento segue sem interrupção. Desmarcar e refazer uma série atualiza o cartão. Primeiro registro, mudança de equipamento, séries de aquecimento, exercícios combinados e registros incompletos recebem o tratamento adequado. |
| 2 | Resumo semanal e mensal | Em **Meu progresso**, a pessoa vê dias com treino registrado, sessões, minutos registrados, andamento da meta e períodos anteriores. O mensal mostra a distribuição dos dias e a evolução de exercícios selecionados. | Dois treinos no mesmo dia contam como um dia ativo e duas sessões. Edição, exclusão, sincronização tardia, mudança de fuso e viradas de semana ou mês atualizam a tela. |
| 3 | E-mail e push pessoal | Aviso com o período e um botão para abrir o resumo. No e-mail, quem escolher pode receber também os totais de dias e sessões. | Preferências e horários são respeitados após reinício. E-mail confirmado, cancelamento de envios, endereço inválido, tentativas duplicadas e abertura em outra conta passam em teste. |
| 4 | WhatsApp com Evolution API | Um número do BudBoost envia o resumo breve, ou um aviso com link autenticado, na frequência escolhida. A proposta é reutilizar a instância que a equipe informou já ter no servidor, após conferir versão e conexão com a WhatsApp Cloud API. | Testar primeiro com números autorizados. Validar modelo aprovado, entrega, pedido de saída, troca de número, atraso e retorno de status do provedor. O resumo continua disponível no app se o canal estiver indisponível. |
| 5 | Conversa sobre o progresso | A ação **Entender meu progresso** abre o chat no contexto do período escolhido. O Buddy pode explicar um padrão ou sugerir como encaixar a rotina na semana seguinte. | A pessoa vê o custo antes de pedir a análise, pode recusar o uso dos dados e pode revisar uma sugestão antes de alterar o plano. A resposta usa os totais calculados pelo BudBoost e uma tentativa repetida preserva o saldo. |

Exemplo de fechamento semanal no app. “Você registrou 4 treinos em 3 dias e alcançou sua meta de 3 dias ativos. Foram 2h15 de treino. Quer abrir o próximo treino do seu plano?”

Dias ativos contam datas distintas com treino registrado. Sessões contam treinos salvos. A meta usa a unidade escolhida na configuração, como sessões ou dias ativos, e o texto identifica essa unidade. A semana segue a preferência da conta. O mensal usa o mês civil no fuso da pessoa. Identificar períodos em andamento e comparar intervalos equivalentes. Na evolução de um exercício, identificar a variante, a unidade e o período. Onde faltarem dados comparáveis, o Buddy confirma o que foi registrado e deixa a tendência em aberto.

## Resumo ao salvar um treino

Durante um exercício de cardio, o cartão do Buddy mostra a distância ao concluir a série mesmo se o campo de duração estiver vazio. Se desmarcar a série, o cartão é atualizado. O cálculo funciona offline e fica disponível sem créditos do Buddy.

O cartão do Buddy usa o registro que acabou de ser salvo. Ele mostra a duração, a quantidade de exercícios com pelo menos uma série efetiva concluída, as séries marcadas e os recordes da sessão. Cada exercício distinto conta uma vez, inclusive quando foi feito em mais de uma parte de um treino combinado. O cartão mostra o volume quando há carga e apresenta o tempo de cardio registrado. A distância aparece quando o treino tem um único exercício de cardio com distância registrada. As séries de cada exercício ficam disponíveis no histórico.

As séries não marcadas ficam fora da contagem. O aquecimento entra no total de séries marcadas e fica fora da quantidade de séries efetivas. O aparelho calcula o resumo com o histórico disponível, mesmo sem conexão e sem consumir créditos. A prévia antes de salvar continua acompanhando as séries marcadas durante o treino.

## Revisão da rotina na Central Semanal

Na agenda fixa, a Central compara a programação atual da semana com os treinos registrados. Ela distingue sessões feitas, parcialmente feitas, em aberto e agendadas. Também mostra registros fora da agenda. O app considera apenas o histórico disponível no plano da conta.

Quando uma rotina ficou em aberto e há uma data livre na semana, o Buddy pode sugerir um encaixe para aquela sessão. Ele considera os dias em que a pessoa costuma registrar a rotina nas quatro semanas completas anteriores. É possível revisar a data ou abrir a adaptação por tempo e equipamento. Depois da confirmação, o app verifica se a data continua disponível e registra o ajuste para aquele dia.

## Volta ao treino na Central Semanal

A Central oferece um caminho de volta para quem já registrou um treino e está há pelo menos 14 dias sem um novo registro com série concluída. O cartão abre a adaptação do treino ou o plano e oferece um atalho para rever a meta semanal. Durante um treino ativo, a Central oferece a continuação da sessão.

A pessoa pode adiar por 7 ou 14 dias ou ocultar a sugestão até registrar um treino. A escolha fica na conta e vale para a pausa atual. O cartão funciona na Central, com os lembretes e a programação semanal sob controle da pessoa.

## Calendário e marcos pessoais

Em **Central → Meu progresso**, o calendário reúne sessões e tempo por data. A visão mensal também mostra a evolução dos exercícios com registros comparáveis. Os marcos acompanham quatro semanas com treino registrado e dez horas registradas, mesmo ao consultar outro período no calendário.

Cada semana vale uma vez, conforme o dia de início escolhido pela pessoa. As semanas podem ser espaçadas. Um treino sem horário válido conta para a semana. Para as horas, entram apenas durações calculadas com horários válidos. Os marcos usam a janela de histórico do plano, por isso mudam quando um registro é editado ou sai dessa janela.

## Revisão semanal por aluno

No painel do Personal, a revisão mostra as datas dos dois blocos de sete dias concluídos. Cada data com treino conta uma vez. Se o bloco anterior tem menos de dois dias registrados, a interface indica que o histórico é insuficiente para comparar a frequência.

Quando o aluno compartilha estatísticas e tem um fuso sincronizado nos lembretes, a revisão usa o dia atual do aluno. A lista, a turma, a academia, o detalhe e a prévia do aluno usam essa referência. Sem um fuso válido, a revisão segue a data de quem consulta.

Quando o aluno compartilha estatísticas e plano, o painel também mostra a meta da semana do aluno. A agenda fixa usa os dias recorrentes com treino previsto. Na rotação, vale a quantidade de sessões por semana configurada pelo aluno. O progresso conta sessões registradas até a data consultada. Uma sequência externa já iniciada pode abranger várias semanas e fica na aba do plano.

O aluno pode conferir os números na prévia de compartilhamento. As conversas com o Buddy e os contatos pessoais ficam privados.

## Ideias para depois do piloto
- **Resumo a pedido pelo WhatsApp.** Depois de validar os envios, avaliar comandos como “Minha semana” e “Meu próximo treino”. Vincular o número à conta e abrir detalhes no aplicativo.

## Dados, envio e custo

```mermaid
flowchart LR
    Treinos["Treinos registrados"] --> Resumo["Cálculo do resumo"]
    Resumo --> App["Resumo no app"]
    Resumo --> Fila["Fila de avisos autorizados"]
    Fila --> Canais["Push, e-mail e WhatsApp"]
    Resumo --> Contexto["Dados escolhidos pela pessoa"]
    Contexto --> Analise["Análise sob demanda do Buddy"]
```

- **Cálculo.** Usar os registros existentes como fonte. O cartão por exercício pode funcionar no aparelho enquanto a pessoa treina offline. O servidor monta os períodos com o histórico sincronizado e atualiza a consulta após correções. Tratar a data da sessão e os minutos registrados como dados distintos do horário do check-in ou de uma visita presencial.
- **Notificações.** Preferências independentes de canal e frequência, contato confirmado, fuso, horário silencioso e opção de cancelar. Na primeira ativação, sugerir semanal ou mensal. Quando ambos coincidirem, combinar os avisos para evitar duas mensagens no mesmo dia. Em períodos sem treino, manter o resumo no app e pular o envio externo por padrão.
- **Entrega.** Reaproveitar o agendamento do backend para preparar uma fila persistente de avisos. Identificar cada entrega por conta, período e canal. Revalidar o consentimento e o destino antes de enviar, conciliar o retorno do provedor e resolver envios de resultado incerto antes de reenviar. Mudanças tardias atualizam o app, com a opção de a pessoa consultar o novo resultado.
- **Piloto de push pessoal.** O servidor oferece a opção quando `BUDDY_PROGRESS_PUSH=1`. Em **Central → Avisos de resumo**, a pessoa escolhe um navegador e a frequência. A janela começa às 18h do primeiro dia após fechar o período no fuso escolhido. Pausa e horário silencioso valem também para esse aviso. Uma tentativa registrada evita duplicatas quando o resultado do envio é incerto. O clique abre o período correspondente no app autenticado.
- **Piloto de e-mail pessoal.** Configure um remetente com domínio verificado no Resend em `BUDDY_PROGRESS_EMAIL_FROM`, uma chave `RESEND_API_KEY` com permissão de envio nesse domínio e a origem HTTPS do BudBoost. Defina `BUDDY_PROGRESS_EMAIL_PILOT_ACCOUNTS` com os IDs das contas de teste separados por vírgula antes de ativar `BUDDY_PROGRESS_EMAIL=1`. O ID aparece em `user.id` na resposta autenticada de `GET /api/me`. Uma lista válida sempre restringe a oferta e os envios às contas indicadas. Para liberar a oferta geral, deixe a lista ausente e defina explicitamente `BUDDY_PROGRESS_EMAIL_ALL_ACCOUNTS=1`. Uma lista vazia ou inválida bloqueia a oferta e os envios, inclusive com a opção geral ativada. Com as duas variáveis de público ausentes, o envio fica pausado. As preferências salvas ficam preservadas e o descadastro continua disponível. Se o webhook estiver configurado, os recibos assinados também continuam chegando. O envio respeita o fuso, a pausa e o horário silencioso. A fila conserva a mesma chave e o mesmo conteúdo em tentativas dentro da janela de 24 horas do provedor. [Idempotência no Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)
- **Troca do remetente.** A fila grava uma impressão protegida do remetente, incluindo o nome de exibição. Se essa configuração mudar após uma tentativa com resultado incerto, o período fica encerrado sem um novo envio. Um recibo tardio ainda pode confirmar a entrega original enquanto a autorização e o endereço do destinatário corresponderem à tentativa. Tentativas gravadas antes dessa proteção seguem a regra anterior, pois o diário antigo não identifica o remetente usado. [Idempotência no Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)
- **WhatsApp.** A Evolution API oferece conexão com a Cloud API oficial. A Meta exige permissão do destinatário e um modelo aprovado para iniciar o envio programado. Confirmar esses recursos na instância existente, a categoria e o custo aprovados pela Meta. [Evolution API](https://github.com/evolution-foundation/evolution-api) · [Política do WhatsApp Business](https://whatsappbusiness.com/pt-br/policy/) · [Preços da Meta](https://whatsappbusiness.com/pt-br/products/platform-pricing/)
- **Privacidade.** O aviso abre o resumo em uma sessão autenticada. No e-mail, a pessoa pode marcar a opção de incluir dias ativos e sessões do período do link. A opção começa desligada e o aceite é separado da frequência. Desmarcar invalida tentativas pendentes com os totais, mesmo que a opção seja marcada novamente antes da próxima rodada. Desligar o canal, trocar o endereço ou excluir a conta invalida os envios pendentes. Nessas mudanças, o BudBoost também cancela a conexão de um envio afetado que ainda esteja em andamento. Uma mensagem já aceita pelo provedor pode chegar. Fotos, peso corporal, anotações e histórico detalhado ficam no app. O personal só recebe a visão que o aluno autorizou.
- **Cancelamento durante uma pausa.** Em **Minha semana com Buddy**, quem tem um vínculo anterior pode desligar o e-mail ou o WhatsApp mesmo quando o envio estiver indisponível ou a conta sair do piloto. O cancelamento invalida a confirmação anterior e os envios pendentes. Quando o canal voltar, a pessoa precisa confirmar o contato e escolher a frequência de novo se quiser receber os avisos.
- **Cancelamento durante a confirmação.** Se o cancelamento for gravado enquanto o servidor ainda recebe os dados de um pedido de confirmação por e-mail ou WhatsApp, o pedido é encerrado. Uma nova confirmação começa com um pedido feito após o cancelamento.
- **Planos.** Cartões e resumos descritivos no app são calculados sem IA e sem débito de créditos. No piloto Grátis, a Central mostra o resumo semanal e o histórico conforme a janela do plano. O Essencial e os planos superiores liberam a visão mensal e a comparação completa. Ao voltar para o Grátis, os avisos mensais ficam pausados e a preferência salva pode voltar a valer ao reativar o plano. Os avisos semanais continuam conforme a escolha da pessoa. A análise com IA é opcional e segue o saldo e o custo exibidos no chat.

## Validação do piloto

Verifique os cálculos com históricos de treino fictícios. Compare os totais no navegador e no celular, usando uma conta sem créditos e outra com histórico sincronizado. No app, acompanhe a abertura dos resumos, o uso do atalho e os treinos no histórico após a leitura. Após homologar os canais com destinatários de teste, confira cancelamentos, duplicidades e custo por entrega. Os resultados orientam quais canais e análises oferecer em cada plano.

Em **Admin → Indicadores do Buddy**, o proprietário acompanha as aberturas dos resumos semanal e mensal e os inícios de treino pelo atalho. A abertura conta quando pelo menos metade da área dos totais fica visível por 750 ms com a página em primeiro plano. O atalho conta quando a ação inicia um novo treino. Retomar um treino, abrir a prévia ou escolher outro treino fica fora desse indicador.

O evento enviado pelo app traz apenas a categoria da ação. O servidor registra as datas de uso em UTC com um identificador pseudonimizado por conta e categoria para eliminar contagens repetidas. O painel conta cada pessoa uma vez por categoria nos últimos 30 dias completos e exibe as contagens a partir de três contas distintas. A exclusão da conta retira os registros da consulta. A medida descreve o uso dentro do BudBoost, inclusive quando a IA está desativada. Os canais de envio têm homologação própria.

Em **Treinos após abrir o resumo**, o painel usa os últimos 30 dias de abertura para os quais já passaram sete dias completos de observação. Cada conta entra pela primeira abertura semanal ou mensal elegível. Por exemplo, uma abertura em 10 de dezembro UTC é acompanhada de 11 a 17 de dezembro e entra no painel a partir do dia 18. O indicador conta as contas que têm ao menos um treino com trabalho concluído no histórico durante esses sete dias. O cálculo usa o horário de término salvo ou o início quando um treino antigo não tem horário de término. Um treino sincronizado mais tarde passa a contar quando chega ao servidor.

O indicador usa as datas de abertura reunidas por conta e consulta o histórico que o BudBoost já guarda. A coleta começa nesta versão, funciona sem IA e usa zero créditos. O painel oculta os totais quando a base tem menos de três contas, quando um dos resultados tem uma ou duas contas ou quando falta acesso a um histórico necessário ao cálculo. Se a pessoa excluir a conta, as aberturas e o histórico saem da apuração.

Para registrar os recibos dos resumos, aponte o webhook do Resend para `https://budboost.com.br/api/buddy/progress/email/webhook`. Selecione `email.delivered`, `email.bounced`, `email.failed` e `email.suppressed` e configure o segredo de assinatura em `BUDDY_PROGRESS_EMAIL_RESEND_WEBHOOK_SECRET` na API. O endpoint continua recebendo recibos enquanto o envio estiver pausado. A fila guarda até quatro registros de entrega por conta. Um recibo só pode vincular uma mensagem pela primeira vez se o endereço, a confirmação, o fuso e a autorização dos períodos incluídos ainda corresponderem à tentativa. Resumos que incluíram totais também exigem a autorização original para esses dados. Adicionar um resumo mensal mantém o recibo tardio do aviso semanal quando a autorização semanal continua válida. Registros anteriores que guardavam a preferência inteira ainda exigem essa correspondência exata. Para conferir o recibo tardio, a fila conserva uma chave protegida após descartar a mensagem. O cancelamento impede novas associações mesmo se a limpeza da fila falhar ou a pessoa reconfirmar o mesmo endereço. Recibos de mensagens já vinculadas podem atualizar o histórico da conta existente. Tentativas antigas sem prova suficiente continuam com o período encerrado. O código de confirmação de endereço continua sendo verificado na caixa de teste e no painel do Resend. [Documentação de webhooks do Resend](https://resend.com/docs/webhooks/introduction) · [Reentrega de recibos](https://resend.com/docs/webhooks/retries-and-replays)

Cadastre o webhook em um time de envio dedicado ao BudBoost. A API de webhooks seleciona os tipos de evento no destino, sem filtro por domínio. Os recibos podem incluir endereços de remetentes e destinatários. Em um time compartilhado, esses dados de outros domínios também chegariam ao endpoint do BudBoost. [Cadastro de webhook](https://resend.com/docs/api-reference/webhooks/create-webhook) · [Exemplo de recibo de entrega](https://resend.com/changelog/headless-webhook-api)

Use o webhook em uma equipe dedicada ao BudBoost quando o provedor oferecer seleção apenas por tipo de evento. Em uma equipe compartilhada, confira os recibos do piloto diretamente no painel do Resend para manter os eventos dos outros projetos no provedor. [Cadastro de webhooks no Resend](https://resend.com/docs/api-reference/webhooks/create-webhook)

Antes do primeiro envio, confira a configuração local e o DNS do domínio exato do remetente. Use `--domain` para inspecionar o domínio pretendido quando `BUDDY_PROGRESS_EMAIL_FROM` ainda estiver ausente. No contêiner da API, o caminho começa em `coach/`. [Registros DNS no Hostinger](https://resend.com/docs/guides/dns/hostinger)

```sh
node api/coach/buddy/progress-email-preflight.js --domain notifica.budboost.com.br
```

Antes de ativar o piloto no Railway, confira se `pilotAccounts` mostra `restrito` e se `accountCount` corresponde ao número de contas de teste. O relatório mostra `geral-explicito` quando a opção geral foi ativada sem lista. Os estados `ausente` e `invalido` mantêm `outgoingConfigured` como `false`.

Por padrão, a checagem consulta os nomes padrão do DKIM e do retorno SPF/MX. Os resultados são indícios. Uma configuração com retorno personalizado ou Forge pode usar outros nomes e tipos de registro. Para comparar os valores exatos sem consultar o Resend, passe `--dns-records <arquivo JSON>` com `name` e `records` do mesmo domínio, conforme exibidos pelo provedor. A saída informa o resultado de cada consulta sem mostrar valores dos registros. [Retorno personalizado](https://resend.com/changelog/custom-return-path) · [Registros do Forge](https://resend.com/changelog/activate-forge-api)

Quando os nomes do Resend foram copiados como aparecem na zona da Hostinger, informe também `--dns-zone budboost.com.br`. Assim, `send.notifica` resolve para `send.notifica.budboost.com.br`. Nomes completos continuam aceitos, e a checagem exige que os registros pertençam ao subdomínio do remetente. Use a mesma opção com `--domain-id` se a resposta do Resend usar nomes relativos à zona. [Registros de subdomínios na Hostinger](https://resend.com/docs/guides/dns/hostinger)

Na zona `budboost.com.br`, o remetente `notifica.budboost.com.br` usa o TXT DKIM em `resend._domainkey.notifica` e os registros TXT SPF e MX em `send.notifica`. Copie os valores atuais do domínio no Resend, inclusive a prioridade do MX. O CNAME `rsend.notifica` pertence à ativação do Forge. O piloto de envio convencional usa o DKIM e o retorno SPF/MX. Depois de salvar os registros na Hostinger, confira os valores no DNS e solicite a verificação desse domínio no Resend. [Domínio do BudBoost no Resend](https://resend.com/domains/9f086276-782a-44a8-93b1-a53f3bce919b) · [Ativação do Forge](https://resend.com/changelog/activate-forge-api)

Opcionalmente, `--domain-id <ID Resend>` consulta a verificação desse domínio com a chave já disponível. Para uma chave com permissão só de envio, consulte o painel do Resend. O estado do domínio, a capacidade de envio, o formato local do webhook e a entrega a um destinatário autorizado são checagens distintas. O comando apenas consulta e retorna código zero ao gerar o relatório, mesmo quando há pendências. [Consulta do domínio no Resend](https://resend.com/docs/api-reference/domains/get-domain) · [Permissões das chaves](https://resend.com/docs/api-reference/api-keys/create-api-key)

1. No piloto de e-mail, mantenha a opção geral ausente, cadastre uma conta de teste com uma caixa controlada e inclua seu ID na lista. Depois de ativar o envio, confira que outra conta fica sem a opção e recebe 404 nas rotas de oferta e confirmação.
2. Em **Central → Avisos de resumo**, peça o código, confirme a chegada na caixa de teste e registre no painel do Resend o estado de entrega. Recarregue a Central antes de digitar o código e confira que a opção de cancelar continua disponível enquanto a confirmação estiver vigente. Informe o código no BudBoost e confirme que a frequência continua desligada. Escolha a frequência explicitamente.
3. Registre treinos fictícios em um período elegível e aguarde a primeira janela após o fechamento. Confira a chegada de um único aviso, o estado de entrega no Resend e o link para o período exato após login. Na conta que autorizou incluir totais, dois treinos na mesma data devem aparecer como um dia ativo e duas sessões. Na conta que escolheu só o aviso, confira o texto padrão com o link. Se o semanal e o mensal coincidirem, confira os totais do período aberto pelo link.
4. Desligue os avisos na Central e confira que a preferência foi salva. Ao encerrar a homologação, desligue `BUDDY_PROGRESS_EMAIL` antes de remover a lista de teste. Registre o resultado sem endereços, códigos ou conteúdo de mensagens. [Eventos de entrega do Resend](https://resend.com/docs/webhooks/emails/delivered)

## Acompanhamento dos avisos por canal

Em **Admin → Indicadores do Buddy → Avisos de resumo por canal**, o proprietário consulta os últimos 30 dias completos em UTC. O envio entra pela data da primeira tentativa. Um recibo tardio pode atualizar um aviso de um dia já encerrado. A coleta começa com esta versão. Desligamentos contam contas distintas que desativaram uma preferência ativa. Desvincular um canal ativo também conta. Excluir uma conta retira seu histórico da consulta.

- **Tentativas.** Um aviso semanal e mensal enviado em conjunto entra como uma tentativa. Reenviar com a mesma chave preserva o total.
- **Aceites extras.** O painel exige identificadores distintos do provedor para o mesmo aviso. Uma resposta perdida ou um recibo reenviado, por si só, não comprova duplicidade.
- **Entregas.** No e-mail, o recibo confirma o aceite pelo servidor de e-mail do destinatário. No WhatsApp, o painel usa o estado de entrega ou leitura vinculado ao aviso. O push registra apenas o aceite pelo serviço. [Resend](https://resend.com/guides/email/users-never-got-login-code) · [Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages)

O servidor guarda dias, estados e identificadores pseudonimizados. O painel oculta totais de uma ou duas contas e resultados que poderiam expor amostras pequenas por diferença. O registro de métricas é separado da fila de avisos e das preferências.

O **custo por entrega** divide o valor estimado dos avisos faturáveis pelas entregas confirmadas na mesma janela. Configure `BUDDY_PROGRESS_DELIVERY_RATES_JSON` apenas depois de verificar uma tarifa uniforme por mensagem aplicável à cobrança da conta. Cada entrada identifica o canal (`email` ou `whatsapp`), a unidade faturável (`accepted` ou `delivered`), a moeda (`BRL` ou `USD`), o início da vigência (`validFrom`, meia-noite UTC em milissegundos) e o preço unitário (`microsPerMessage`, em milionésimos da moeda). Quando a tarifa varia por categoria ou mercado, só use uma entrada uniforme se ela representar toda a configuração do piloto. O painel deixa o custo indisponível com tarifa ausente, mudança de vigência entre envio e recibo, observação incompleta ou amostra insuficiente. [Modelo de cobrança do WhatsApp](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing)

## Piloto de acesso por plano

| Recurso | Grátis | Essencial |
| --- | --- | --- |
| Catálogo para seleção | 50 exercícios, incluindo os dos planos iniciais e cinco opções de cardio | Catálogo completo |
| Registro de treinos | Até dois exercícios distintos com séries de trabalho concluídas por data, somando os treinos daquele dia | Sem cota diária de exercícios |
| Histórico exibido | Hoje e os 29 dias anteriores | Histórico completo |
| Créditos do Buddy | Conforme a oferta de IA ou a recarga da conta | O plano pode incluir zero créditos. O ciclo pago libera os recursos do app mesmo com saldo de IA zero. |

O servidor calcula o acesso a partir do ciclo individual pago. A cota compara os registros que já chegaram com o treino que está sendo gravado. Identificadores antigos do mesmo exercício contam uma vez. Séries de aquecimento ficam fora da cota. Dados anteriores continuam guardados e disponíveis para exportação e para consulta completa no Essencial.

Em **Configurações → Conta → Meu plano**, a pessoa consulta o catálogo, a janela do histórico, o limite de exercícios e o vencimento do acesso quando houver. No Grátis, a cota distingue a contagem confirmada no servidor da contagem no aparelho. O atalho para exportar o backup inclui os treinos anteriores. Se um treino aguardar ajuste para sincronizar, o painel leva ao histórico. O navegador oferece acesso às assinaturas de teste para as contas autorizadas, enquanto o app instalado mostra os direitos da sessão.

No piloto, use `BUDBOOST_APP_ACCESS_PILOT=1` e liste as contas de teste em `BUDBOOST_APP_ACCESS_PILOT_ACCOUNTS`. A API valida também os treinos registrados pelo personal ou por token. Se dois aparelhos ultrapassarem a cota juntos, a gravação fica pendente neste aparelho. O histórico oferece acesso aos treinos a ajustar, e a sincronização tenta de novo após editar ou usar **Sincronizar agora**. Para homologar, testar a alteração pelo personal, o registro offline em dois aparelhos e um ciclo Essencial confirmado sem créditos.

Quando a gravação excede a cota, **Treinos a ajustar** mostra os registros que acrescentaram exercícios à data em conflito. Os treinos já sincronizados continuam no histórico normal, sujeitos aos 30 dias de consulta do Grátis.

Os relatórios do Histórico, de Estatísticas e do resumo mensal calculam os totais do período disponível. O PDF só mostra a comparação quando todo o período anterior estiver dentro da janela de consulta. O relatório e os backups em **Configurações → Dados** mantêm o histórico completo para exportação.

## Entender meu progresso

Na área **Meu progresso**, a pessoa abre o período desejado e escolhe **Entender meu progresso**. O chat mostra o período, o saldo que será usado e o custo de um crédito antes de enviar. Cada pedido precisa de confirmação para compartilhar os totais desse período com a OpenAI. No piloto dos planos, o Essencial pode pedir a análise quando tiver crédito disponível. O Grátis continua com o resumo na Central e o acesso ao chat comum conforme o saldo.

O BudBoost calcula dias ativos, sessões e minutos registrados. Quando existe um período anterior equivalente, envia o total de sessões para comparação. O chat apresenta esses números ao lado da análise e permite voltar ao relatório. Uma repetição do mesmo pedido recupera a análise salva com um único débito. Falha do provedor ou revogação durante o pedido libera a reserva.

## Piloto de resumos pelo WhatsApp

Em **Central → Resumos por WhatsApp**, a pessoa informa o número com código do país e DDD. O BudBoost abre uma mensagem de confirmação no WhatsApp, e a própria pessoa escolhe enviá-la. Depois de confirmar o número, ela pode ativar a frequência escolhida. O envio respeita fuso, pausa e horário silencioso. Para parar, a pessoa pode desvincular o número na Central ou responder **SAIR**.

Se o número oficial do BudBoost mudar, os envios ficam suspensos até a pessoa confirmar seu número na conversa atual e ativar os avisos novamente. Isso vale também se o número oficial anterior voltar, ou se o vínculo antigo foi gravado antes da identificação do remetente. A Central permite remover o vínculo anterior. O histórico e os períodos já processados são preservados. Uma troca de chave ou de instância com o mesmo número oficial mantém o vínculo.

O **SAIR** vale para o vínculo que estava ativo quando a pessoa enviou a mensagem. Uma mudança de frequência ou fuso mantém esse vínculo. Se a pessoa vincular o número novamente, uma reentrega de **SAIR** registrada em um segundo anterior à nova solicitação vale apenas para o vínculo antigo.

O BudBoost recebe o código e os recibos de entrega no webhook assinado da Meta, em `/api/buddy/progress/whatsapp/webhook`. A Evolution API faz o envio do modelo aprovado pela Cloud API. O aviso deve levar à Central autenticada. Os totais do treino e o histórico ficam no aplicativo. A fila registra uma tentativa antes de chamar a Evolution e conserva esse registro se a confirmação do envio se perder. Se a API não conseguir consultar o vínculo ao receber um recibo de uma tentativa conhecida, o webhook responde `503` para permitir a reentrega do recibo. A reentrega atualiza a tentativa já registrada. [Webhooks da Meta](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/) · [Código da Evolution em uso](https://github.com/joaopaulomirandamatias/evolution-api/blob/cd800f2976e1e5b682fbf86a01ee4d85ae61f370/src/api/integrations/channel/meta/whatsapp.business.service.ts)

O callback processa confirmações, recibos e **SAIR** do número oficial configurado. Durante a troca, a Central é o caminho para remover um vínculo antigo. Os recibos anteriores que já foram confirmados continuam no histórico. Um recibo só atualiza uma tentativa enquanto a mesma confirmação do destinatário continua válida para o número oficial que enviou o aviso.

Para testar, envie **SAIR**, confirme de novo o mesmo número e ative os avisos. Um recibo do vínculo anterior deixa o status daquela tentativa como estava, inclusive se a revogação já foi gravada e a limpeza da fila ficou pendente. Confira que um aviso da nova confirmação recebe o próprio recibo. O mesmo cuidado vale para tentativas antigas em que o diário ainda não registrava qual confirmação as autorizou.

Confira também uma mudança de frequência enquanto a Evolution ainda responde. Acrescentar o resumo mensal mantém um aviso semanal em andamento quando o destino, a confirmação, o fuso e a autorização semanal continuam válidos. Retirar a frequência semanal ou enviar **SAIR** interrompe a espera pelo aviso em andamento. O período já registrado permanece encerrado. A Evolution pode já ter aceitado a mensagem antes da interrupção.

Para homologar, vincule um número BudBoost à Cloud API, aprove um modelo em português com link fixo para a Central e configure a Evolution e o callback original da Meta. O envio usa um modelo sem parâmetros. Preencha as chaves listadas em `.env.example` no ambiente da API. Use valores distintos para o segredo do app da Meta e o token de verificação do callback. [Transporte do BudBoost](../api/coach/buddy/progress-whatsapp-transport.js) · [Contrato da Evolution](https://github.com/joaopaulomirandamatias/evolution-api/blob/cd800f2976e1e5b682fbf86a01ee4d85ae61f370/src/validate/message.schema.ts#L28-L39)

Defina `BUDDY_PROGRESS_WHATSAPP_PILOT_ACCOUNTS` com os IDs das contas de teste separados por vírgula antes de ativar `BUDDY_PROGRESS_WHATSAPP=1`. O ID aparece em `user.id` na resposta autenticada de `GET /api/me`. A lista controla a opção na Central, a verificação do número e a fila. Uma lista ausente, vazia ou inválida impede novas confirmações e entregas. Durante a pausa, mantenha as credenciais do callback para processar **SAIR** e atualizar recibos de tentativas já registradas com o número que continua vinculado. [Política de mensagens da Meta](https://whatsappbusiness.com/policy/)

Antes de habilitar o piloto, execute a checagem com as variáveis do ambiente da API. Disponibilize `BUDDY_PROGRESS_WHATSAPP_PREFLIGHT_META_ACCESS_TOKEN` apenas ao processo da checagem, com um token autorizado a consultar o número na Meta. No contêiner da API, o caminho do script começa em `coach/`.

```sh
node api/coach/buddy/progress-whatsapp-preflight.js
```

O comando faz consultas de leitura. Confere se a instância da Evolution usa a Cloud API, tem estado `open` e corresponde aos IDs comerciais usados no callback. Depois procura o modelo aprovado no idioma configurado, com um link fixo para a Central em `ORIGIN` e `BASE_PATH`, quando houver. Se a primeira página da Evolution não trouxer o modelo, a checagem usa o token de leitura para buscar pelo nome na conta comercial da Meta. Essa consulta requer `whatsapp_business_management`. A Graph API v25.0 também verifica se o ID e o número de exibição da Meta correspondem a `BUDDY_PROGRESS_WHATSAPP_META_NUMBER_ID` e `BUDDY_PROGRESS_WHATSAPP_BUSINESS_NUMBER`. Veja os resultados separadamente nos campos `instance`, `template` e `metaNumber`. O relatório mostra apenas estados e a quantidade de contas da lista. Se faltar o token da Meta, as verificações da Evolution continuam disponíveis e o resultado geral fica pendente. [Consulta de instâncias na Evolution](https://github.com/joaopaulomirandamatias/evolution-api/blob/cd800f2976e1e5b682fbf86a01ee4d85ae61f370/src/api/routes/instance.router.ts#L57-L67) · [Consulta de modelos na Meta](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates) · [Consulta de número na Meta](https://www.postman.com/meta/whatsapp-business-platform/request/li0unxe/get-phone-number-by-id)

Para concluir o aceite, verifique o cadastro do callback na Meta e confirme, com um número autorizado, a prova do número, a seleção de frequência, a entrega e a saída.

## Consumo e custo do Buddy

Em **Admin → Indicadores do Buddy**, o proprietário consulta os últimos 30 dias. A cobertura compara as chamadas enviadas ao provedor com as que têm consumo observado e as que têm tarifa aplicável. Uma chamada pode entrar no custo estimado mesmo quando o Buddy não aproveita a resposta. Um envio cujo consumo se perdeu aparece no denominador de cobertura. O total conhecido inclui o chat e as análises. A média usa as conversas de chat encerradas após 30 minutos de inatividade, com todas as chamadas precificadas. A apuração só exibe amostras suficientes.

Configure `BUDDY_COST_RATES_JSON` na API quando houver tarifas confirmadas. A variável recebe uma lista de registros com os seguintes campos.

| Campo | Valor |
| --- | --- |
| `version` | Identificador da revisão da tarifa para esse modelo e modalidade. |
| `validFrom` | Início da vigência em milissegundos desde a época Unix. |
| `model` e `serviceTier` | Valores exatos informados pelo provedor na resposta. |
| `inputUsdMicrosPerMillion` | Milionésimos de dólar por milhão de tokens de entrada comum. |
| `cachedInputUsdMicrosPerMillion` | Milionésimos de dólar por milhão de tokens lidos do cache. |
| `cacheWriteUsdMicrosPerMillion` | Tarifa opcional por milhão de tokens escritos no cache. Omitir quando a escrita tiver a mesma tarifa da entrada comum. |
| `outputUsdMicrosPerMillion` | Milionésimos de dólar por milhão de tokens de saída. |

O cálculo usa o modelo, a modalidade e o horário de despacho. Os tokens lidos ou escritos em cache são separados da entrada comum sem somar a mesma parte duas vezes. Quando faltar um contador que poderia alterar o preço, a chamada permanece sem estimativa. Uma tarifa cadastrada posteriormente pode preencher observações retidas se a vigência confirmada cobrir a data da chamada. Estimativas já registradas conservam sua versão. [Referência da OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/) · [Contagem de cache](https://developers.openai.com/api/docs/guides/prompt-caching)

A instância pode coletar consumo com a lista vazia. O valor exibido é uma estimativa em USD, independente dos débitos de crédito dos usuários. A medição usa metadados de atividade no arquivo cifrado e segue a mesma limpeza do histórico.

## Conciliação de créditos do Buddy

Em **Admin → Indicadores do Buddy → Conciliação de créditos**, cada pedido de chat ou análise aceito entra uma vez, mesmo em caso de reenvio. A decisão de cobrar vem do registro do pedido. A evidência do débito vem da carteira efetivamente usada. Entram a concessão individual, a assinatura individual, as recargas individuais, as franquias e recargas do Personal, a assinatura e a recarga de grupo e a concessão ao grupo de amigos.

- **Conciliado** significa que o débito confirmado corresponde à decisão do pedido. Um cancelamento com a liberação confirmada também concilia.
- **Pendente** significa que o pedido aguarda uma decisão ou ainda tem reserva na carteira. O fluxo normal da carteira pode concluir a liquidação quando houver recuperação. Consultar o painel só lê os registros.
- **Divergência** significa que a evidência do débito ou da liberação é incompatível com a decisão do pedido.
- **Sem comprovação** significa que a decisão existe, mas falta evidência da carteira para confirmar a movimentação.

A janela cobre 30 dias a partir da aceitação do pedido. A apuração começa com os pedidos que já registram os dois lados da movimentação. O painel exige amostras de pelo menos três contas e oculta resultados detalhados quando as diferenças entre totais poderiam revelar amostras menores. O proprietário recebe apenas as contagens agregadas.

Os metadados da conciliação ficam nos registros cifrados de crédito. Apagar conversas limpa o conteúdo, a atividade e as avaliações. A conferência dos débitos continua disponível durante a janela. A remoção da conta tira seus registros da apuração. Nas carteiras compartilhadas, a prova da liquidação usa um identificador derivado, sem o conteúdo da conversa.
