# Roadmap de implementação do BudBoost

O BudBoost reúne planejamento e registro de treinos, acompanhamento de metas e incentivo à constância. O Buddy dá identidade ao produto e, em uma próxima fase, ajuda a pessoa a tomar decisões no dia a dia do treino.

As fases indicam a ordem proposta de implementação. Datas, preços, limites de créditos e responsáveis ainda precisam ser definidos.

## Agora · concluir a primeira versão

| Entrega | Situação | Critério de conclusão |
| --- | --- | --- |
| Identidade BudBoost | Implementada na web e no código dos apps | Nome e logo BudBoost na entrada e na instalação, Buddy na entrada e na tela de treinos, português do Brasil como idioma inicial, coral `#FF6B35`, marinho `#101826` e branco-gelo `#F5F7FA`. |
| Conta obrigatória | Ativa no servidor | Criar conta e entrar em `budboost.com.br` pelo Android e pelo navegador. O app já vem com o servidor configurado. Uma sessão anônima não pode consultar dados de perfil. |
| Sincronização do perfil | Validada no navegador | O cadastro foi testado no Android e em navegadores com tela de computador e celular. Uma pesagem criada no computador apareceu no celular após entrar e recarregar. Outra pesagem ficou no navegador durante uma queda de rede simulada e chegou ao servidor quando a conexão voltou. |
| Android | Build 66 validado no emulador | O APK assinado abriu em um perfil limpo do Android 16 com o servidor BudBoost predefinido e a tela de acesso em português. A versão pública inclui a evolução social dos desafios. |
| iPhone | Validado no simulador | O Expo gerou o BudBoost para o Simulator do Xcode. Para testar em iPhone, ainda é preciso gerar um build assinado com as credenciais da equipe Apple pelo perfil `ios-testflight` e instalar pelo convite do grupo interno no App Store Connect. O registro do aparelho por UDID se aplica à distribuição Ad Hoc do Expo. [Build do simulador](https://expo.dev/accounts/joaopaulomirandamatias/projects/budboost/builds/0e9a86b3-d9fd-4389-9824-abffa2d46d19) · [TestFlight interno](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) · [Distribuição Ad Hoc](https://docs.expo.dev/build/internal-distribution/#ios-ad-hoc-distribution) |
| Lembretes e metas | Configuração verificada | No emulador, o lembrete por dia de treino aceitou ativação e mostrou o campo de horário. Lembretes de academia e de registro aparecem no app. O menu web e a chave pública de notificações estão acessíveis. A entrega em segundo plano em aparelhos reais continua como teste de aceitação. |
| Central semanal | Publicada no Railway | A mesma conta abriu a central no domínio do BudBoost em navegadores com tela de computador e celular. A tela mostra o progresso da semana, o próximo treino, os marcos pessoais e o acesso aos lembretes. [Acompanhamento com o Buddy](BUDDY_ACOMPANHAMENTO.md) |

Na primeira abertura, a tela de entrada aguarda o idioma selecionado. O português do Brasil é o padrão do BudBoost. A última escolha feita na entrada vale para o dispositivo, inclusive quando um pacote solicitado antes termina de carregar depois da escolha mais recente. Se uma sessão expirar, a preferência do perfil fica com os dados locais da conta para quando o titular voltar. Outra conta começa com a preferência do dispositivo até carregar seu próprio perfil.

## Próximas entregas

### 1. Desafios em grupo

O piloto inclui convite com leitura do regulamento, check-in com foto, revisão e classificação. O atalho fica no treino registrado. O fluxo de convite, foto privada e aprovação já foi validado com duas contas no Railway. A meta coletiva soma os dias aprovados da turma. O organizador pode propor também uma meta individual, e cada pessoa vê seu próprio progresso com a mesma regra de fuso e pontuação do ranking.

- Criar um desafio privado, com convite por link, período, fuso horário e regulamento visível antes da adesão.
- Retomar a prévia do convite após cadastro ou login no navegador, inclusive no celular. A entrada no desafio exige confirmação depois da leitura do regulamento.
- Fazer check-in com uma foto da atividade. Os participantes veem os próprios envios e o conteúdo compartilhado com o grupo. Quem organiza pode validar ou rejeitar um envio com justificativa.
- Montar o ranking por **dias com check-in válido**, com até um ponto por participante por dia e posição compartilhada em caso de empate. O servidor calcula a classificação e atualiza o ranking ao mudar a validação.
- Permitir a retirada da foto e a saída do desafio. Exibir no envio quem verá a imagem, remover os metadados de localização e limitar o acesso aos participantes autorizados.
- Usar o treino registrado como atalho para o check-in, mantendo a publicação da foto sob controle da pessoa. Em desafios entre equipes, o organizador distribui os membros, e o ranking conta os dias aprovados da equipe em que a pessoa enviou a foto. Transferências valem para os próximos envios.

**Aceite do MVP.** Duas contas entram pelo convite, registram fotos, recebem a mesma classificação nos dispositivos e têm as fotos isoladas de usuários de fora do grupo. Enviar duas vezes no mesmo dia gera no máximo um ponto.

A referência funcional para desafios, atividade comprovada e regras de pontuação é o [GymRats](https://www.gymrats.app/).

#### Progresso e convivência no grupo

- **D7 · Atividade e conquistas.** Dividir o painel em Atividade, Ranking, Meu progresso e Detalhes. O mapa de treino usa tons de coral para mostrar a duração de cada treino vinculado a um check-in aprovado. O calendário pessoal inclui todo o período, mesmo quando o feed está paginado. Os selos marcam 7, 15 e 30 dias aprovados acumulados e 10 horas de treino. O tempo vem do início e do fim do treino no histórico sincronizado, incluindo pausas, fica visível apenas para a própria pessoa e fica fora da classificação. O esforço percebido está descrito na história D21.
- **D8 · Curtidas e comentários.** Participantes podem curtir e comentar os check-ins aprovados que o autor compartilhou com o grupo. Incluir incentivos rápidos como “Boa!” e “Bora juntos”. O autor pode retirar sua publicação, cada pessoa pode apagar o próprio comentário, e a organização pode ocultar conteúdo denunciado. Se uma foto voltar a ser privada, a conversa e as reações deixam de aparecer no grupo.
- **D9 · Seguir colegas.** Permitir seguir e deixar de seguir participantes dentro do próprio desafio. Um filtro no feed reúne a atividade que essas pessoas compartilharem. Bloquear alguém ou sair do grupo encerra o acompanhamento e o acesso aos registros daquele desafio. O calendário e a duração do treino de cada pessoa continuam privados.
- **D10 · Avisos para incentivar a turma.** Centralizar na caixa de entrada os check-ins aprovados e compartilhados, as metas atingidas e os selos publicados pelos colegas seguidos. Oferecer push opcional por grupo, com escolhas de aviso imediato ou resumo diário. Reaproveitar o horário silencioso, a pausa e o destino preferido. Agrupar reações, excluir a própria atividade e evitar chamar atenção para quem faltou. O aviso leva à atividade dentro do app, com acesso conferido ao abrir.

**Aceite da evolução social.** Duas pessoas do grupo conseguem reagir, comentar, seguir e ajustar os avisos. Uma pessoa de fora não vê a publicação, as interações ou o aviso. Retirar uma foto, bloquear um colega ou sair do desafio interrompe o acesso e os novos avisos. Reenvios do mesmo evento não geram notificações duplicadas.

**Publicação.** D8, D9 e D10 estão disponíveis no site e no APK 66. O teste no navegador verificou reações, comentários, denúncias, bloqueio e revogação de foto compartilhada. O Firefox recebeu Web Push real após aprovação de um check-in, e o bloqueio antes do envio suprimiu o aviso. [Site do BudBoost](https://budboost.com.br/) · [APK 66](https://expo.dev/artifacts/eas/qis56iOQ7B4NEWfzEPxZyHtvP1ku8sLB3VwBaFdN1XI.apk)

Para interagir, abra **Desafios → Atividade** e use **Curtir** ou **Comentários** em um check-in compartilhado. Em **Pessoas**, siga colegas e use o filtro **Seguindo** para ver o que eles publicaram. No site, em **Avisos**, escolha se quer novidades de quem segue, da turma toda ou só sobre interações com você. Com um navegador inscrito, você também pode receber avisos quando houver novidades ou em um resumo diário.

Os avisos ficam na caixa do desafio por até 30 dias. O push começa desativado em cada grupo. Ao ativar, o BudBoost usa o navegador preferido da pessoa ou a última inscrição identificada. O resumo diário pode sair a partir das 18h no fuso da conta, respeitando pausa e horário silencioso. A pessoa escolhe quais conquistas compartilha. O aviso na tela bloqueada traz uma mensagem genérica e leva à caixa do desafio, que confere o acesso antes de mostrar os registros.

#### Preferências de aviso, metas coletivas e duplas

- **D11 · Escolher os avisos de cada desafio.** Em **Avisos → Tipos de aviso**, cada participante escolhe as categorias de push que quer receber. As opções são check-ins, conquistas, curtidas e incentivos, e comentários. A escolha é privada e vale apenas naquele desafio. A caixa interna continua com todos os avisos permitidos. Desligar uma categoria suprime os envios pendentes dela. Reativá-la vale para atividades novas.
- **D12 · Celebrar a meta coletiva.** A aba **Atividade** mostra o progresso do grupo e comemora quando os dias aprovados atingem a meta. O primeiro cruzamento gera um aviso com push opcional na categoria Conquistas. O aviso omite fotos, nomes, horários e contribuições individuais. Se uma revisão reduzir a pontuação, o cartão volta ao progresso em andamento. Alcançar a meta outra vez mantém o aviso original.
- **D13 · Duplas de incentivo.** Na aba **Dupla**, duas pessoas do mesmo desafio podem formar uma parceria por convite e aceite. Uma propõe a meta semanal e a outra confirma. O progresso soma um dia por pessoa por dia com check-in aprovado e compartilhado desde o aceite, no fuso do desafio. A dupla pode trocar incentivos predefinidos em particular. Os avisos são privados e seguem a preferência Curtidas e incentivos. Bloqueio, saída ou encerramento da dupla interrompem as interações e os avisos. Fotos, duração e calendário pessoal continuam sujeitos às permissões atuais.

**Publicação.** D11, D12 e D13 estão disponíveis no site. O teste no Android 16 confirmou a meta coletiva, o convite e o aceite entre duas contas, e a opção de silenciar comentários. Essa validação usou uma versão de teste do app. [Site do BudBoost](https://budboost.com.br/)

#### Novidades, comentários e resumo semanal

- **D14 · Escolher de quem receber novidades.** Em **Desafio → Avisos**, manter **Quem eu sigo** como opção inicial e oferecer **Toda a turma** e **Só interações comigo**. A escolha vale para novos check-ins aprovados e compartilhados e conquistas publicadas no desafio. Ao publicar, a pessoa vê quem pode receber a novidade. Respostas, reações às próprias fotos, avisos de dupla e marcos coletivos seguem suas preferências atuais. Permitir silenciar um colega só naquele desafio, sem desfazer o acompanhamento. Antes de ativar o push para toda a turma, oferecer o resumo diário para reunir as novidades em um aviso.
  - **Aceite.** Três participantes com preferências diferentes recebem os avisos correspondentes. Trocar de opção não reenvia avisos antigos. Silenciar, bloquear, sair do grupo ou retirar uma publicação impede novos envios daquele conteúdo. Um treino no histórico privado nunca gera aviso para colegas.
- **D15 · Responder a um comentário.** Permitir uma resposta diretamente abaixo do comentário para que a pessoa consiga agradecer, incentivar ou continuar a conversa. O autor do comentário recebe um aviso na categoria **Comentários**. Manter os controles de exclusão, denúncia e bloqueio da publicação original.
  - **Aceite.** O autor do comentário recebe um único aviso ao repetir o envio por falha de rede. Apagar ou moderar o comentário original, revogar a foto compartilhada ou perder acesso impede a leitura das respostas e suspende os avisos pendentes vinculados.
- **D16 · Resumo semanal da turma.** Em **Atividade**, reunir os check-ins compartilhados e os marcos coletivos de segunda a domingo no fuso do desafio. A primeira publicação aprovada define a semana do check-in. A pessoa pode navegar pelas publicações da semana, abrir o feed ou ir a um check-in para enviar um incentivo. Cada página consulta as permissões atuais de quem a abre. Em **Avisos**, oferecer o resumo semanal no navegador a partir de segunda às 18h para a semana anterior, respeitando as preferências da pessoa, a pausa e o horário silencioso. O resumo preserva a privacidade das faltas, do calendário e da duração individual.
  - **Aceite.** Revalidar a visibilidade ao abrir e incluir publicações de toda a semana, mesmo quando a caixa de avisos já descartou eventos. Enviar no máximo um aviso semanal por participante e desafio. Se o resumo diário sair na mesma rodada, enviar um único aviso. Só enviar quando houver um destaque visível que a pessoa aceitou receber.

#### Incentivo a quem começa e conversas acompanhadas

- **D17 · Celebrar o primeiro check-in compartilhado.** Destacar o primeiro check-in aprovado que a pessoa escolher compartilhar no desafio e oferecer aos colegas o incentivo rápido **Boa estreia!**. Reaproveitar o aviso desse check-in e as preferências de quem o recebe. Identificar a estreia também quando o check-in aparecer no resumo semanal.
  - **Aceite.** Só a publicação original recebe a marca de estreia, mesmo se a aprovação for repetida ou a foto voltar a ser compartilhada. A publicação gera no máximo um aviso de check-in por destinatário. O primeiro treino privado permanece privado. Retirar o compartilhamento remove o destaque para o grupo.
- **D18 · Acompanhar a conversa de um check-in.** Em **Comentários**, permitir que um integrante acompanhe aquela publicação para receber avisos de novos comentários e respostas sem precisar participar da conversa. A inscrição é opcional e privada. A pessoa pode desfazer a escolha no mesmo local. O push respeita a categoria **Comentários**, o horário silencioso, a pausa e a preferência por aviso imediato ou resumo diário.
  - **Aceite.** Começar a acompanhar vale para comentários novos. Quem também é autor da publicação ou recebe uma resposta direta vê um único aviso por mensagem. Deixar de acompanhar cancela os avisos pendentes gerados pela inscrição. Revogar a foto, bloquear ou sair do desafio encerra as entregas ligadas ao conteúdo que perdeu a permissão.

Quando um bloqueio interrompe o acesso à conversa, os avisos de comentários e respostas que ainda estavam na fila deixam de ser enviados. Após o desbloqueio, as novas interações podem gerar avisos conforme a preferência de cada participante.

#### Próximas melhorias de incentivo

- **D19 · Incentivar direto dos avisos.** Oferecer **Boa!** nos avisos de check-in e no resumo semanal. Mostrar se a pessoa já reagiu e manter o atalho **Ver comentários** para quem quiser conversar. A ação acontece com a sessão BudBoost aberta e usa a mesma reação do feed.
  - **Aceite.** Enviar o incentivo pelos avisos atualiza o mesmo check-in no feed. Repetir a ação ou reenviar após falha de rede gera uma única reação e um único aviso ao autor. Uma reação já escolhida pela pessoa permanece. Foto retirada, bloqueio ou saída do desafio desabilitam a ação no servidor, mesmo se a tela ainda estiver aberta.
- **D20 · Mural de conquistas compartilhadas.** Na aba **Atividade**, reunir as metas e os selos que cada pessoa escolheu publicar. Antes de publicar, explicar quem pode ver a conquista no mural. Quem já compartilhou uma conquista por aviso pode escolher se quer colocá-la no mural também. Oferecer ao autor a opção **Retirar do mural** e manter o próprio histórico detalhado de treinos em **Meu progresso**.
  - **Aceite.** O mural mostra apenas conquistas publicadas e visíveis para aquele participante. Retirar uma conquista remove o cartão, impede a abertura pelo aviso antigo e suspende os envios pendentes. Bloquear ou sair do grupo corta o acesso. A publicação usa o aviso de conquista existente uma única vez, respeitando audiência, preferências e horário silencioso.
- **D21 · Esforço percebido no calendário pessoal.** No check-in, a pessoa pode indicar como o treino se sentiu, de 1 (muito leve) a 5 (muito intenso). Em **Meu progresso**, pode alternar entre o mapa de duração e o mapa de esforço dos dias aprovados, mesmo em check-ins sem treino vinculado. A nota fica visível só para quem a registrou.
  - **Aceite.** Um check-in aprovado mantém a nota depois de recarregar. O calendário distingue dia com nota, dia aprovado sem nota e dia sem check-in aprovado. A nota fica fora do feed, dos avisos, da classificação e dos selos. A retirada ou rejeição do check-in remove a nota do calendário.

No **Resumo semanal** e em **Avisos**, use **Boa!** para incentivar um colega ou **Ver comentários** para abrir a conversa. Em **Atividade → Mural de conquistas → Suas conquistas**, escolha uma meta ou um selo, confira a audiência e confirme a publicação. O mural mostra o nome da pessoa e o da conquista. Quem publicou pode retirar a conquista pela mesma seção. Se a pessoa sair, voltar e conquistar o mesmo selo de novo, a nova publicação tem seu próprio aviso. Os atalhos do aviso anterior deixam de abrir a conquista quando a participação original termina.

### 2. Chat com o Buddy

- O piloto reúne chat, fontes revisadas, busca local em português, consentimento, exclusão de histórico e painel administrativo de planos e créditos. O GPT-6 Luna foi validado com perguntas fictícias. A franquia Personal do Sandbox aceita cotas por aluno e redistribuição do saldo disponível. Grupos de amigos do piloto têm saldo próprio e são ativados pela administração. Cada pessoa pode escolher o saldo disponível no chat. [Arquitetura do Buddy](BUDDY_ARQUITETURA.md)
- Transformar o mascote em um parceiro de conversa sobre academia, treino, recuperação e nutrição voltada à atividade física. Começar em português do Brasil, com sugestões como adaptar um treino ao tempo disponível ou entender como progredir nas cargas.
- Com autorização específica, o Buddy considera os treinos registrados na semana até hoje. Inclui a meta numérica quando a pessoa tem uma rotação própria ativa. A pessoa pode desativar esse uso e apagar o histórico de chat. A interface identifica respostas que levaram o progresso em conta.
- Definir o que cada plano inclui. Mostrar saldo e custo antes de enviar quando houver cobrança. O servidor verifica o acesso, reserva o crédito e registra um débito único por resposta concluída. Falhas e reenvios da mesma mensagem não cobram em duplicidade.
- Oferecer orientação geral para atividade física e alimentação. Quando a conversa envolver sintomas, lesões ou condutas clínicas, orientar a buscar avaliação profissional.

**Aceite do MVP.** A pessoa conversa quando o plano e o saldo permitem, entende o motivo de um bloqueio e consegue acompanhar o consumo. Uma resposta com erro não reduz o saldo de forma definitiva.

#### Evolução do Buddy no acompanhamento de treino

Depois do piloto atual, adicionar feedback por exercício e ao finalizar o treino, análise semanal e mensal do histórico e avisos opcionais por push, e-mail e WhatsApp. A primeira etapa reaproveita a Central Semanal e a comparação de séries. Os resumos descritivos usam os registros do BudBoost. A interpretação com IA é solicitada pela pessoa e segue os créditos do chat. A proposta para o WhatsApp é reaproveitar a Evolution API após homologar a instância e o canal. [Fases, métricas e critérios de aceite](BUDDY_ACOMPANHAMENTO.md)

### 3. Central de metas e lembretes

- O resumo semanal do Buddy separa o total de treinos registrados do progresso da meta e sugere o próximo passo sem gastar créditos. A pessoa pode abrir a sessão pendente, retomar um treino ou revisar o plano. Os incentivos permanecem vinculados à preferência de lembretes.
- Horário silencioso com fuso, pausa até a meia-noite local ou por sete dias, retomada manual e prévia já têm controles e testes. A regra vale para treino, incentivos e check-ins. O APK 63 foi validado no emulador com a preferência sincronizada.
- Com o idioma do perfil no modo automático, os lembretes de treino, incentivo e check-in enviados pelo BudBoost usam o idioma padrão do servidor. No domínio oficial, esse idioma é português do Brasil. Quando a pessoa escolhe um idioma no perfil, os avisos traduzidos seguem essa preferência.
- O push da retrospectiva anual segue a mesma regra de idioma. Com sessão ativa e histórico disponível no plano, tocar no aviso abre a retrospectiva daquele ano em **Estatísticas**. Antes do disparo, o app atualizado pode trocar o texto de um aviso agendado pelo idioma selecionado e mantém a data original. A abertura da retrospectiva pelo aviso local confere o perfil em uso.
- O site permite escolher um navegador inscrito como destino exclusivo de treino, incentivo e check-in. Os aplicativos atualizados cancelam os avisos locais desses tipos na próxima sincronização. Cada tipo aceita frequência padrão, segunda a sexta ou dias escolhidos. A entrega em segundo plano em aparelhos reais segue para validação.
- Quando iOS ou Android executam a checagem em segundo plano, o app pode cancelar avisos locais que perderam a validade após mudanças feitas em outro dispositivo. A checagem considera as preferências vigentes e os treinos ou check-ins já registrados. A entrega com tela bloqueada continua como teste de aceitação em aparelho físico.
- Verificar entrega de notificações em equipamentos reais e navegador compatível antes de oferecer lembretes como recurso de um plano.
- No iPhone, conferir treino, incentivo e check-in com a tela bloqueada e o app em segundo plano. Em seguida, instalar o site na Tela de Início, autorizar o push, selecionar esse destino e sincronizar o app. Confirmar a entrega apenas no site instalado e repetir com pausa, horário silencioso e dias escolhidos. O sistema entrega os avisos locais já agendados e decide quando executar a checagem em segundo plano. [Notificações locais da Apple](https://developer.apple.com/documentation/usernotifications/scheduling-a-notification-locally-from-your-app) · [Web Push no iOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)

**Aceite do MVP.** A pessoa escolhe quando ser avisada, consegue pré-visualizar um alerta e pode desligar cada tipo de aviso. Treinos feitos no prazo ficam fora dos alertas de treino perdido.

### 4. BudBoost para personal trainers

O piloto inclui controle de vagas e vencimento, convite, consentimento do aluno, painel do personal, atribuição de treinos e acompanhamento. Os testes cobrem a última vaga disputada por dois alunos e a preservação do histórico quando o vínculo é encerrado. [Recursos técnicos de treinadores](TRAINERS.md)

**Modelo inicial de revenda.** O personal contrata um pacote de vagas por aluno ativo e define o preço do acompanhamento que vende. Na primeira fase, ele cobra o aluno pelo próprio canal, e o BudBoost cobra a mensalidade do personal. A margem do personal depende da diferença entre o preço de venda e os custos de vaga, cobrança e atendimento. Preços e faixas de vagas ficam para validar no piloto.

- **Ativação e controle de vagas.** O personal envia um convite. O aluno cria sua conta, aceita o vínculo e escolhe o que compartilha. Contabilizar a vaga após aceite, mostrar ocupação e vencimento, e liberar vagas encerradas no próximo ciclo definido pelo plano.
- **Prescrição e acompanhamento.** Criar rotinas, duplicar treinos para alunos, programar dias e comentar sessões. A revisão semanal mostra as datas dos dois períodos de sete dias concluídos e permite filtrar baixa frequência quando o aluno compartilha estatísticas. A meta de treino da semana aparece quando o aluno compartilha estatísticas e plano. O personal pode organizar alunos vinculados em turmas, acompanhar quem autorizou estatísticas e atribuir uma cópia de um modelo aos alunos autorizados na turma. [Revisão semanal por aluno](BUDDY_ACOMPANHAMENTO.md#revisão-semanal-por-aluno)
- Na ficha do aluno, abra **Plano → Editar plano semanal** para incluir ou retirar rotinas. Para mover uma rotina, selecione o novo dia e confira as alterações antes de confirmar. As rotinas continuam na biblioteca. Conforme a permissão, os novos dias entram na agenda ou chegam como sugestão para o aluno. Se a agenda daquele dia mudou desde que o Personal abriu o editor, o BudBoost pede que ele confira a versão atual antes de tentar novamente.
- Na aba **Você** da ficha do aluno, o Personal pode retirar uma sugestão que enviou enquanto ela aguarda resposta. A proposta fica marcada como **Retirada** no histórico e sai da caixa do aluno quando ela se atualiza. Se o aluno aceitou antes, a decisão prevalece e ele pode desfazer a mudança pela própria conta.
- Em **Configurações → Conta → Treinador e academia**, o aluno confere a agenda no momento da sugestão e a proposta para cada dia alterado. Ele pode aceitar ou recusar. Se a agenda tiver mudado ou a rotina proposta tiver sido excluída, o BudBoost encerra a sugestão ao tentar aceitá-la e orienta o aluno a pedir outra.
- Quando o aluno programa em outros dias ou na sequência uma cópia atribuída pelo Personal, **Desfazer** pede confirmação e informa que a cópia sairá também desses locais. Confirmar mantém as outras rotinas e os treinos que já foram registrados.
- **Compartilhamento por aluno.** O detalhe do aluno atualiza a autorização ao voltar à tela ou recuperar a conexão. Ao consultar treinos antigos, uma mudança de acesso faz o painel descartar os dados anteriores e carregar a lista autorizada. A revisão semanal continua disponível conforme as permissões da conta.
- **Limites de acesso.** Separar a vaga comercial do consentimento de dados. Cada personal vê somente o que o aluno autorizou. Ao sair da relação, o aluno mantém sua conta e o histórico. O personal perde acesso aos dados revogados.
- **Oferta comercial.** Usar o Asaas no piloto de mensalidades do personal pelo site. Manter a cobrança do aluno pelo personal no primeiro ciclo. A próxima fase pode permitir que o personal defina a mensalidade do aluno no BudBoost e receba sua parte pelo split do Asaas.

**Aceite do MVP.** Um personal com duas vagas convida alunos, publica um treino para cada um e acompanha somente os dados compartilhados. O terceiro aceite respeita o limite do pacote. Ao encerrar o vínculo, o aluno conserva seus treinos e o personal deixa de acessá-los.

### 5. Cobrança pelo Asaas

O primeiro fluxo implementado é a assinatura de vagas do personal com checkout hospedado em Sandbox. Ele aceita contas de teste habilitadas no servidor e um catálogo de valores de teste. A integração consulta o pagamento no provedor e registra o ciclo uma vez por cobrança. Em **Configurações → Conta → Assinatura do Personal**, o titular pode cancelar um checkout aberto ou a renovação. Se o pagamento for confirmado durante o cancelamento do checkout, a compra é preservada. Um ciclo pago permanece válido até o vencimento, sujeito ao acesso do personal. Um aviso de estorno ou contestação suspende as vagas daquele ciclo durante a conferência. Se o provedor ainda mostrar o estado anterior, o aviso pode ser reprocessado. Os vínculos dos alunos continuam sujeitos ao consentimento.

O piloto de recargas individuais tem um saldo separado da franquia mensal. A API usa a franquia primeiro e concilia cada compra e estorno pela referência do pedido. O checkout é restrito ao navegador e às contas de teste autorizadas. A validação com o Asaas Sandbox continua pendente.

O operador pode oferecer Pix com cartão nas novas recargas avulsas do piloto Sandbox. Cada pedido registra os meios oferecidos no checkout. Para Pix, a liberação depende de o Asaas mostrar o recebimento da cobrança no detalhe consultado pela API. [Roteiro do Sandbox](BUDBOOST_SPLIT.md#aceite-com-as-contas-do-asaas)

**A6 · Recargas compartilhadas do Grupo e do Personal.** Permitir que o titular autorizado compre uma recarga para o saldo que administra. O checkout mostra o destino antes do pagamento e recupera o pedido nesse mesmo destino ao voltar. Alunos e participantes autorizados usam a franquia primeiro e depois a recarga, respeitando as cotas definidas pelo titular. O avulso permanece vinculado ao saldo original e pode ser usado enquanto houver plano e vínculo ativos.

**Aceite.** No Sandbox, o titular do Grupo e o titular Personal compram uma recarga, conferem a concessão e redistribuem cotas. Um membro pode consumir dentro da própria cota e consultar o saldo disponível para ele. Reenvio, renovação, retirada de um membro e estorno preservam o saldo e os vínculos legítimos. Um pagamento sem destino válido vai para análise, sem mover créditos para outro saldo.

O piloto de assinatura do Buddy aceita um plano mensal individual e um plano para o titular de um grupo existente. O servidor consulta a cobrança no Asaas antes de liberar o saldo do ciclo, registra a renovação e identifica estornos. O cancelamento da renovação preserva um ciclo confirmado até o vencimento. A tela de contratação aparece no navegador somente para as contas autorizadas no Sandbox.

O piloto de repasse do Personal tem checkout, conciliação e extrato. O servidor confere a cobrança e o split liquidado antes de calcular o repasse, inclusive quando o aviso chega antes da atualização do detalhe da cobrança. O aceite ainda depende do teste de pagamento e renovação com duas carteiras autorizadas. [Roteiro de repasse do Personal](BUDBOOST_SPLIT.md)

| Oferta | Fluxo do piloto | Aceite |
| --- | --- | --- |
| Pacote de vagas do personal | Assinatura pelo site com checkout hospedado do Asaas. Começar com cartão recorrente e validar Pix e boleto conforme o fluxo escolhido. | Pagamento confirmado abre o ciclo contratado uma vez. Renovação estende a validade. Vencimento bloqueia novos vínculos e preserva as contas e os treinos dos alunos. |
| Acompanhamento vendido ao aluno | O personal cobra pelo canal que já usa. Após o piloto, testar assinatura com split e conta Asaas do recebedor identificada por `walletId`. | A conciliação mostra valor bruto, taxas, repasse e valor líquido para cada parte. O piloto de split cobre cancelamento, estorno e atraso. |
| Planos e créditos do Buddy | Checkout pelo site e saldo na conta BudBoost. Publicar compras digitais no iPhone e Android conforme os termos e a elegibilidade de cada loja. | Pagamento confirmado libera créditos uma vez. A conta mantém acesso nos dispositivos compatíveis. Estorno tem tratamento próprio e auditável. |

- Testar no Sandbox com pagamentos simulados. O backend associa a referência interna à cobrança e valida o token do webhook. Registrar o ID de cada evento e confirmar cobrança, valor e ciclo antes de liberar vagas ou créditos. Cobrir reenvio, eventos fora de ordem, vencimento, cancelamento e estorno. [Sandbox e API](https://docs.asaas.com/docs/visao-geral) · [Webhooks](https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook) · [Eventos de cobrança](https://docs.asaas.com/docs/webhook-para-cobrancas)
- Usar o checkout hospedado para coleta de cartão. Em assinaturas comuns, Pix e boleto geram uma cobrança por ciclo. O Pix Automático exige autorização do pagador e segue outro fluxo. Testar o split recorrente com as contas dos recebedores e repasse calculado sobre o valor líquido quando percentual. [Checkout recorrente](https://docs.asaas.com/docs/checkout-com-assinatura-recorrente) · [Assinaturas](https://docs.asaas.com/docs/faq-assinaturas) · [Pix Automático](https://docs.asaas.com/docs/pix-automatico) · [Split](https://docs.asaas.com/docs/split-em-assinaturas)
- Para oferta digital dentro da App Store brasileira, avaliar Compra no App e os requisitos do StoreKit para pagamento alternativo. No Google Play, conferir a inscrição e integração exigidas pelo programa de faturamento aplicável ao Brasil. A compra pelo site terá validação separada do fluxo nativo. [App Store no Brasil](https://developer.apple.com/br/support/payment-options-on-the-app-store-in-brazil/) · [Google Play no Brasil](https://support.google.com/googleplay/android-developer/answer/13821247?hl=pt-BR)
- Para liberar créditos de lojas, valide a transação na API da loja e associe-a à conta BudBoost antes de registrar o crédito. No iPhone, exercite as transações assinadas do StoreKit e as notificações V2. No Android, confira o token da compra no Google Play Developer API e reconheça o pagamento confirmado após liberar os créditos. Os testes das lojas incluem compras pendentes, renovação, restauração e estorno. [App Store Server API](https://developer.apple.com/documentation/appstoreserverapi) · [Verificação de compras no Google Play](https://developer.android.com/google/play/billing/security)
- As integrações Android e iOS de recarga avulsa estão preparadas para homologação. O piloto do Google Play exige uma versão instalada pela loja. O piloto iOS aceita provas do StoreKit Sandbox, registra estornos integrais e proporcionais e consulta o histórico de avisos quando as credenciais estão configuradas. As duas lojas ainda precisam de produtos e contas de teste. [Piloto Google Play](BUDBOOST_LOJAS.md) · [Piloto App Store](BUDBOOST_STOREKIT.md)

Os arquivos de imagem e animação do catálogo original têm condições próprias. Uma versão comercial que mantenha essas mídias depende da licença da Gym Visual. A opção de compilação `VITE_BUDBOOST_CATALOGUE_MEDIA=0` omite os arquivos do catálogo no pacote de distribuição. As instruções de exercício e as mídias do próprio usuário seguem disponíveis nessa opção. [Aviso do catálogo original](https://github.com/DuarteSantos8/openGym/blob/main/NOTICE.md) · [Condições da Gym Visual](https://gymvisual.com/content/3-terms-and-conditions-of-use)

Para o piloto sem custo de licenciamento, usar uma seleção do wger com autoria e licença verificadas por vídeo. A pesquisa de animações 3D, incluindo a referência do Doutor Treino, está em [Mídias dos exercícios](BUDBOOST_MIDIAS.md).

#### Acesso ao app por plano

**Proposta para o piloto.** No Grátis, oferecer uma seleção de exercícios básicos para casa e academia e permitir registrar até dois exercícios distintos por data de treino na conta. Séries e repetições do mesmo exercício ocupam uma única vaga no limite diário. A consulta ao histórico no app começa com uma janela proposta de 30 dias. No Essencial, a R$ 19,90 por mês na proposta comercial, liberar o catálogo disponível, o histórico completo e o registro sem limite diário comercial. O Plus e o Max incluem o mesmo acesso, com franquias maiores do Buddy.

Treinos manuais, histórico e sincronização funcionam de forma independente do chat e do saldo de IA. O roteiro de homologação do Essencial usa zero créditos para conferir o acesso ao app com o Buddy desligado. A franquia opcional de 60 créditos por mês segue como proposta comercial. Ao voltar ao Grátis, a pessoa mantém os treinos salvos e pode exportar o histórico completo. O acesso do plano acompanha a conta na troca de dispositivo. [Roteiro de homologação do Essencial](BUDBOOST_SPLIT.md#aceite-com-as-contas-do-asaas)

O seletor, a prévia e a tela de treino mostram a cota do Grátis conforme a data do registro. A contagem sincronizada reúne o que já chegou de todos os dispositivos. Quando houver diferenças ou a consulta estiver indisponível, o app identifica a contagem deste aparelho.

**Aceite proposto.** Informar as opções do catálogo e o saldo diário antes do registro. Com a mesma conta gratuita no navegador e no celular, registrar dois exercícios diferentes e consultar a contagem compartilhada. O terceiro é sinalizado, sem descartar o que já foi registrado. Conferir repetição do mesmo exercício, edição e troca de data, retorno da conexão e uso simultâneo nos dois aparelhos. Exercitar também o registro manual com zero créditos de IA, a volta ao Grátis e a reativação do Essencial, com recuperação do histórico completo.

### 6. Página pública do BudBoost

**Prioridade alta.** Criar uma página profissional para apresentar o BudBoost no domínio oficial, com acesso direto ao cadastro e à entrada. A página funciona em computador e celular, em português do Brasil.

- **Apresentação do produto.** Usar a marca coral e azul-marinho e o mascote Buddy. Mostrar telas reais e explicar os recursos em seções para quem treina, para personal trainers e para desafios em grupo. Deixar claro o caminho para criar uma conta.
- **Motion e efeitos.** Animar o Buddy, as transições entre seções e as demonstrações das telas. Usar efeitos que ajudem a entender os fluxos. Manter o conteúdo acessível por teclado e oferecer uma apresentação estática quando a pessoa preferir movimento reduzido.
- **Imagens e vídeo.** Produzir imagens com Nano Banana ou ChatGPT a partir do logo e do Buddy fornecidos. Criar um vídeo curto de demonstração com gravações do BudBoost, motion, efeitos, legendas em português e narração Google, quando usada. Montar o vídeo no Google Vids ou com o editor e os recursos disponíveis no computador. Incluir um pôster e iniciar a reprodução sob controle da pessoa.
- **Conversão e desempenho.** Usar **Criar conta** como ação principal e **Entrar** para quem já usa o produto. Oferecer atalhos para Android e iPhone conforme a disponibilidade de cada versão. Usar mídia otimizada para que a primeira tela e os botões carreguem antes do vídeo.

**Aceite.** A página pública está publicada no domínio oficial. As animações, o vídeo com legendas e os controles passam pela revisão em computador e celular. O cadastro funciona a partir da página, e a entrada abre a conta existente. O acesso também funciona com movimento reduzido.

A demonstração de 16 segundos traz narração em português do Brasil com a voz padrão do Google Cloud Text-to-Speech, legendas sincronizadas e trilha instrumental original. [Vozes do Google Cloud](https://cloud.google.com/text-to-speech/docs/list-voices-and-types?hl=pt-br)

## Melhorias para diferenciar o BudBoost

| Prioridade proposta | Melhoria | Resultado esperado |
| --- | --- | --- |
| Alta | **Treino que cabe no dia** | Ajustar a sessão ao tempo e aos equipamentos disponíveis, com alternativas para os exercícios. A pessoa revisa as trocas antes de salvar. |
| Alta | **Resumo semanal do Buddy** | Reunir treinos feitos, meta da semana e um próximo passo. Abrir o treino sugerido diretamente do resumo. |
| Média | **Metas de consistência no grupo** | Incentivar frequência e participação, com metas individuais dentro de uma meta coletiva. Comparar dias válidos sem privilegiar quem treina por mais horas ou tem acesso a equipamentos mais caros. |
| Média | **Turmas para academias e personal trainers** | Convidar alunos, distribuir rotinas e acompanhar adesão mediante compartilhamento autorizado pelo aluno. |
| Média | **Retomada de treino com conexão instável** | Permitir registro durante a sessão e mostrar claramente quando alterações locais chegaram ao servidor. Validar recuperação de sessão após fechar o app ou ficar sem rede. |

Em **Minha semana com Buddy → Treino que cabe no dia**, escolha a rotina, o tempo e os equipamentos de hoje. Na prévia, escolha uma alternativa disponível para cada exercício e confira as séries, as pausas, a nova duração e o que ficou de fora. O catálogo do seu plano limita as alternativas novas. Se o plano ou a rotina mudar antes de iniciar, o BudBoost pede que você confira a prévia atualizada. A sessão é salva no histórico como treino avulso e preserva a rotina original, inclusive quando foi atribuída pelo Personal.

**Esteira** tem opção própria na Biblioteca e no perfil de equipamentos. A adaptação e o Coach usam a disponibilidade da esteira para sugerir corridas e caminhadas no aparelho. Perfis antigos que registraram **Esteira** ou **Treadmill** na lista de equipamentos próprios conservam a disponibilidade até que a pessoa salve sua escolha na lista de equipamentos. A caminhada na esteira faz parte do catálogo Grátis.

Na web, se o navegador recusar a gravação do perfil, o BudBoost tenta guardar uma cópia de emergência do treino em andamento e das alterações no histórico, incluindo exclusões e restaurações. Quando o aviso confirma a cópia, é possível fechar e reabrir o app offline no mesmo navegador e na mesma conta. Quando a gravação alternativa falha, o aviso orienta a manter a aba aberta e tentar salvar de novo. Na volta da conexão, o treino concluído entra no histórico uma única vez e as exclusões pendentes chegam à conta.

Um treino em andamento guarda o nome e a forma de registrar os exercícios personalizados. Se a rotina do Personal e o exercício forem retirados em outro dispositivo, o treino que já começou mantém as séries e as notas. A instalação offline da versão web guarda também os textos, nomes e instruções de exercícios em português do Brasil. No teste com o Chromium, uma série de cardio foi marcada sem rede. A aba reabriu offline em português com a série registrada. Depois de reconectar, o BudBoost salvou uma única cópia no histórico. A retirada do exercício continuou valendo no catálogo.

Na recuperação de um backup completo do Railway, a API exige o volume aprovado quando o nome está configurado. A conferência fora do ar usa a relação autenticada de contas do volume anterior para preparar a limpeza no volume restaurado. [Roteiro de recuperação do volume](BUDBOOST_RECUPERACAO.md)

## Como medir

- **Ativação** · proporção de contas criadas que concluem o primeiro treino em até sete dias.
- **Constância** · dias com treino registrado por semana e retorno após quatro semanas.
- **Desafios** · convites aceitos, primeiro check-in, conclusão, fotos rejeitadas e retorno ao desafio em até sete dias após um aviso. Acompanhar respostas, incentivos enviados e quantas pessoas silenciaram os avisos para ajustar a frequência. Usar contagens agregadas, sem coletar o texto dos comentários nas métricas.
- **Buddy** · conversas iniciadas, respostas úteis, custo por conversa e divergências de crédito.
- **Confiabilidade** · sucesso no cadastro, tempo de sincronização, registros recuperados e lembretes duplicados.

No painel **Admin → Como medir**, o proprietário pode consultar a ativação e a constância. As taxas usam os cadastros dos últimos 90 dias com a janela de observação completa. A ativação considera os sete primeiros dias após o cadastro. O retorno considera os dias 28 a 34 após o cadastro, entre as contas que ativaram e já completaram 35 dias.

Em **Atividade semanal**, cada conta soma um dia por data de treino nas quatro semanas completas de segunda a domingo em UTC. Os cálculos usam treinos sincronizados com séries de trabalho concluídas. Um treino com data válida e sem horário verificável conta na atividade semanal. As taxas requerem horário de início ou conclusão válido. O painel indica quando a leitura dos registros foi parcial. As taxas exigem pelo menos três contas elegíveis e os números semanais exigem pelo menos três contas ativas naquela semana. A consulta exibe o horário da última geração e pode reaproveitar um resultado por até cinco minutos.

**Sucesso no cadastro** mostra quantas tentativas reconhecidas resultaram em uma nova conta gravada em até 15 minutos. A janela cobre os últimos 30 dias em horas completas de UTC com prazo de conclusão encerrado. Por senha, a tentativa começa com o envio do formulário ao servidor. Por chave de acesso, começa quando o servidor emite o desafio de cadastro. Na tela de criação com provedor de identidade, começa ao pedir o cadastro externo. O indicador desconsidera contas existentes reconhecidas pelo provedor e inclui desafios abandonados entre as tentativas que ficaram sem conclusão.

A taxa usa contagens anônimas por hora e método a partir da implantação do indicador. Cada total exige três tentativas e pelo menos três por desfecho que aparecer na amostra. A divisão por método só aparece quando todos os métodos observados atingem esse mínimo. Incrementos sem uma gravação de conta são salvos em lotes de até 15 segundos em operação normal.

**Tempo de sincronização** acompanha o envio confirmado e o recebimento de um documento de treino existente. O servidor mede do início da requisição até terminar de responder. A versão do BudBoost com coleta ativada mede do envio até interpretar a resposta JSON, incluindo a rede, e informa esse tempo em segundo plano. Consultas de revisão, leituras sem documento e o intervalo entre gravar offline e iniciar o envio ficam fora das medições de sucesso.

O painel usa os últimos 30 dias em horas completas de UTC com prazo de recebimento encerrado. Mostra mediana e P95 como limites de faixa. Conflitos de revisão, recusas, indisponibilidade e interrupções ficam nos desfechos separados. Receber outra operação do mesmo aparelho não amplia o número de contas da amostra. Cada medição e cada desfecho exibido exige pelo menos três contas distintas. A apuração guarda contagens por faixa, sem os documentos de treino ou comprovantes enviados pelos aparelhos.

**Registros recuperados** mostra quantas gravações recuperaram treinos após a volta da conexão, a importação de backup ou do espelho local, ou a detecção de uma cópia anterior no servidor. O app informa a origem e quais treinos ficaram pendentes. A API compara o documento que tinha com o que gravou e confirma somente treinos adicionados ou atualizados. Gravações recusadas, reenvios idênticos, remoções e alterações apenas de metadados ficam fora dessa contagem.

A janela é a mesma do tempo de sincronização. Uma gravação pode recuperar vários treinos, e um treino pode aparecer em recuperações diferentes. Cada origem e cada contagem positiva exigem três contas distintas. O relatório exibe totais, e o arquivo de métricas guarda os agregados e os marcadores pseudonimizados necessários para aplicar o limite de contas. Os treinos e seus identificadores ficam no fluxo normal de sincronização.

**Lembretes duplicados** acompanha o envio pelo navegador dos lembretes de treino, incentivo e check-in. Uma ocorrência conta quando pelo menos um serviço de push aceita o aviso. Cada aceitação além da primeira entra em **Envios extras**, inclusive quando a pessoa prefere receber em todos os dispositivos. **Envios no mesmo navegador** mostra quantos desses extras tinham um identificador de navegador já contado naquela ocorrência. Quando o serviço aceita o envio ao navegador escolhido, os outros cadastros com endereço de push válido que ficaram de fora entram em **Envios evitados**.

A janela usa os últimos 30 dias em horas completas de UTC. O painel exige três contas distintas no total e em cada contagem positiva. Avisos de teste, descanso e notificações locais do Android ou iPhone ficam fora da medida. A aceitação do push indica que o serviço recebeu a solicitação, e a exibição no aparelho ainda exige verificação própria. O painel mostra apenas totais.

O agendador guarda a última data local tratada e até sete datas anteriores por tipo de lembrete. Assim, voltar a uma dessas datas ao trocar de fuso ou ajustar o relógio preserva a decisão de envio que o servidor já gravou.

No painel **Admin → Indicadores dos Desafios**, o proprietário pode consultar o retrato atual dos grupos. Cada vínculo por convite ainda existente conta uma vez. A criação pelo organizador entra no total de participações. Uma participação com um ou mais check-ins aprovados conta uma vez, inclusive quando o registro é privado. A conclusão considera os grupos encerrados no fuso de cada desafio que têm meta coletiva. O painel mostra quantos ainda atingem a meta com a pontuação aprovada atual.

O painel soma as fotos ainda rejeitadas, as respostas e reações que continuam nas publicações e as pessoas que silenciaram pelo menos um participante. Cada pessoa com algum silenciamento conta uma vez na instância. A consulta oculta amostras pequenas e exibe apenas totais.

**Retorno após abrir aviso** acompanha as pessoas que abrem um aviso individual na caixa dos Desafios ou tocam no push do navegador e confirmam a abertura no BudBoost. Abrir a lista ou marcar todos como lidos não inicia a medição. A medição requer um aviso com origem verificável, portanto avisos antigos sem esse registro continuam abrindo normalmente e ficam fora do cálculo. O primeiro aviso elegível abre sete dias de observação por pessoa e desafio. Repetir o clique nesse intervalo preserva o prazo original. O painel só inclui janelas completas que cabiam no calendário do desafio. Cada janela conta como retorno quando há um novo check-in no mesmo desafio, registrado após a abertura e aprovado na hora da consulta.

A métrica usa os registros dos últimos 30 dias e os vínculos e permissões atuais. A amostra precisa ter pelo menos três pessoas elegíveis, e cada grupo incluído precisa ter pelo menos três contas ativas. O painel também oculta o resultado quando um dos dois resultados, com retorno ou sem retorno, tem apenas uma ou duas pessoas distintas. O indicador descreve a sequência observada e não atribui o check-in ao efeito da notificação.

Em **Admin → Indicadores do Buddy**, o proprietário pode consultar conversas iniciadas, respostas de chat concluídas e avaliações dos últimos 30 dias. Uma conversa começa no primeiro pedido de chat aceito ou depois de pelo menos 30 minutos sem outro pedido aceito. Repetir um envio com o mesmo identificador preserva a contagem. Análises de progresso ficam fora dos totais de conversa, mas suas respostas também podem ser avaliadas.

Quem recebe a resposta pode marcar se ela ajudou e alterar ou retirar a avaliação sem usar créditos. O painel só apresenta totais com amostra suficiente. A consulta usa os registros da própria função e exibe um aviso quando a leitura fica parcial. Apagar o histórico limpa a atividade e as avaliações da conta. Os indicadores começam a partir dos envios registrados com essa função.

O custo do Buddy considera as chamadas efetivamente enviadas ao provedor e mostra a cobertura dos registros de consumo. A estimativa em dólares usa a tarifa configurada pelo BudBoost para o modelo e a modalidade informados na resposta. A média por conversa considera as sessões encerradas com estimativa disponível para todas as chamadas da sessão. [Configuração e cálculo](BUDDY_ACOMPANHAMENTO.md#consumo-e-custo-do-buddy)

**Conciliação de créditos** compara a decisão de cobrar por uma resposta com o débito ou a liberação na carteira que financiou o pedido. O proprietário vê quantos pedidos foram conciliados, quantos aguardam liquidação, quantos divergiram e em quantos faltou comprovante. A consulta usa os pedidos aceitos durante os últimos 30 dias que já registram evidências para essa função. [Como funciona a conciliação](BUDDY_ACOMPANHAMENTO.md#conciliação-de-créditos-do-buddy)
