# Ficha do BudBoost no Google Play

Rascunho salvo no Play Console em 14/12/2026. As descrições em português do Brasil estão disponíveis para revisão. Confira os textos, os dados e o acesso em uma instalação da variante Android `play` do pacote `com.mirandastech.budboost` antes de enviar a ficha para análise. [Ficha no Play Console](https://play.google.com/console/u/0/developers/8104322136932275939/app/4973011290897697339/store-listings) · [Roteiro de lojas](BUDBOOST_LOJAS.md)

## Descrições em português do Brasil

- **Nome** — BudBoost
- **Idioma padrão proposto** — Português (Brasil)
- **Categoria proposta** — Saúde e fitness
- **Site** — [budboost.com.br](https://budboost.com.br)

### Descrição curta

Planeje e registre seus treinos, acompanhe seu progresso e participe de desafios

### Descrição completa

Com o BudBoost, você pode montar seu plano de treino, registrar suas sessões e acompanhar sua evolução. Organize os treinos da semana, consulte os exercícios e anote séries, repetições e cargas. Veja o histórico para acompanhar sua frequência e retomar seu plano de onde parou.

Nos desafios em grupo, faça check-ins, compartilhe fotos com os participantes e acompanhe o ranking e as conquistas. Veja a frequência e o tempo de treino ao longo do desafio.

O Buddy é o parceiro de treino com IA do BudBoost. Nos planos com acesso ao chat, use seus créditos para conversar sobre organização dos treinos e recuperação.

Se você é personal trainer, use o painel do treinador para organizar seus alunos e compartilhar rotinas conforme as permissões de cada aluno.

O nome tem 8 de 30 caracteres, a descrição curta tem 80 de 80 e a descrição completa tem 758 de 4.000. Confirme no candidato Android as opções exibidas por plano, função e configuração antes de enviar a ficha para análise. [Limites da ficha](https://support.google.com/googleplay/android-developer/answer/9859152?hl=pt-BR)

## App access

O acesso por senha aparece quando o servidor habilita essa opção. Use perfis exclusivos de análise e dados fictícios. O responsável deve confirmar as credenciais e os recursos liberados no candidato à análise. Disponibilize acesso reutilizável, válido em qualquer região, sem código descartável ou autenticação dependente de outro dispositivo. Garanta a inspeção de funções restritas sem que o analista precise pagar. [Requisitos de acesso do Google Play](https://support.google.com/googleplay/android-developer/answer/15748846?hl=en)

### Instructions for the reviewer

1. Open BudBoost and tap **Entrar** (Sign in). This opens the **Entrar com senha** (Sign in with password) form.
2. Enter the supplied review account identifier in **Nome ou e-mail** (Name or email) and the supplied password in **Senha** (Password). Submit the form. If Android shows an optional notification prompt, you may dismiss it.
3. Open **Plano** (Plan) to view a sample routine. Open **Estatísticas** (Statistics) to view the sample training activity.
4. From the home screen, tap **Desafios em grupo** (Group challenges) and open the prepared sample challenge to view its ranking and check-ins.
5. From the home screen, tap **Conversar com o Buddy** (Chat with Buddy). Review the consent screen and send a test question if you want to inspect the chat. The review account must have usable test credits.
6. To inspect the trainer workspace, sign in with the separate trainer review account. From the home screen, open the gear icon for **Configurações** (Settings), open **Conta** (Account), select **Painel do treinador** (Trainer dashboard), and open the prepared sample student.
7. To inspect optional Android health integration on a compatible device, open **Configurações → Integrações → Health Connect**. The sample workout log can be reviewed without granting Health Connect permissions.

### Campos para o responsável

| Campo | Preenchimento pendente |
| --- | --- |
| Conta comum de análise | Identificador e senha inseridos pelo responsável no formulário do Console, além do nome do desafio de teste nas instruções. |
| Conta de análise do treinador | Identificador e senha em instruções próprias no Console, além do nome do aluno fictício e das permissões da equipe. |
| Disponibilidade | Acesso por senha, desafios, Buddy com créditos de teste, painel do treinador e cenário de amostra conferidos em uma instalação limpa da variante Play. Ajustar o roteiro se algum recurso da minuta ficar fora do envio. |
| Contato e identidade pública | Confirmar e-mail de suporte, canal de privacidade e identificação do responsável pelo tratamento. Confirmar o telefone se for divulgado ou solicitado para a conta. |

O login, os botões da tela inicial e as rotas do painel podem ser conferidos em [Login](../frontend/src/views/Login.jsx), [autenticação por senha](../frontend/src/components/PasswordAuth.jsx), [Início](../frontend/src/views/Home.jsx) e [Configurações](../frontend/src/views/Settings.jsx).

## Ícone, banner e capturas

| Material | Arquivo ou origem | Verificação para a ficha |
| --- | --- | --- |
| Símbolo coral e logotipo | [Símbolo](../frontend/public/budboost-mark.png) e [logotipo](../frontend/public/budboost-wordmark.png) | Artes do BudBoost disponíveis como fonte para os exports. |
| Ícone da ficha | `output/google-play/BudBoost-icone-512.png` | PNG RGBA de 512×512 e 185.932 bytes. Preserva os pixels da [arte do app](../frontend/public/icon-512.png). |
| Gráfico de destaque | `output/google-play/BudBoost-destaque-1024x500.png` | PNG RGB de 1.024×500 e 339.414 bytes. Mostra o Buddy e o logotipo BudBoost. |
| Capturas da entrada e tela inicial | `BudBoost - entrada Android 16 - 26862bd51.png`, `BudBoost coral no Android.png`, `Android 65 - tela inicial.png` e `Android 66 - tela inicial.png` | 1.080×2.400, RGBA. Servem de referência. Recapturar na variante Play em um aparelho ou emulador com resolução de 1.080×1.920. |
| Captura dos Desafios | `Desafios no Android - teste do primeiro acesso.png` | 1.080×1.920, RGBA. Dimensões válidas inclusive para o formato recomendado. Exportar sem alfa se a tela ainda representar o candidato. |
| Telas de demonstração da home | [Plano](../frontend/public/budboost-site/plano.webp), [Buddy](../frontend/public/budboost-site/chat.webp), [Desafios](../frontend/public/budboost-site/desafios.webp) e [Personal](../frontend/public/budboost-site/personal.webp) | Referências para selecionar as cenas. Capturar a interface Android e exportar no formato da loja. |

As capturas Android estão na pasta de visualizações do chat `2026/12/05/01a243b7-cfcf-7e50-8b46-2fd2b62af52e`. Para os telefones, o editor da ficha do BudBoost pede de duas a oito imagens em 9:16 ou 16:9, com até 8 MB cada e lados entre 320 e 3.840 px. Prepare quatro imagens de 1.080×1.920 em JPEG ou PNG de 24 bits sem alfa para a ficha em retrato. Use a variante Play e dados fictícios nas telas de plano, registro, desafios e Buddy. O ícone de 512×512 tem limite de 1.024 KB. [Editor do BudBoost](https://play.google.com/console/u/0/developers/8104322136932275939/app/4973011290897697339/store-listings/default/edit) · [Especificações do Google Play](https://support.google.com/googleplay/android-developer/answer/9866151?hl=pt-BR)

O ícone e o gráfico de destaque estão na pasta de revisão local. O Console ainda solicita os dois recursos e as capturas de telefone. Para o texto alternativo do gráfico de destaque, use “Buddy ao lado do logotipo BudBoost e da frase Treinos, progresso e desafios em grupo”.

Em 14/12/2026, a checagem local do AAB Play sem assinatura da revisão `196760e58` confirmou a API-alvo 36, o `versionCode` 66, a Play Billing Library 9.1.0 e o alinhamento de 16 KiB nas três bibliotecas nativas de 64 bits verificadas. O emulador de teste estava sem o pacote Play instalado. As capturas finais aguardam uma instalação da variante Play. [Checagem do AAB](BUDBOOST_LOJAS.md#piloto-android)

## Segurança dos dados

Use a matriz para revisar coletas, finalidades, opções do usuário, compartilhamentos e exclusão no pacote e no ambiente de análise. O formulário considera dados que saem do dispositivo, inclusive por SDKs. As situações de processamento local e de prestadores que tratam dados por conta do desenvolvedor devem ser avaliadas conforme as definições do Google. A dispensa do formulário vale enquanto o app estiver ativo exclusivamente no teste interno. [Orientações de Segurança dos dados](https://support.google.com/googleplay/android-developer/answer/10787469?hl=pt-BR)

| Área | Comportamento documentado no código | Confirmar antes de declarar |
| --- | --- | --- |
| Perfil e login | Identificador da conta, nome do perfil e e-mail opcional de login. A senha é tratada pelo servidor para autenticar e o registro de senha usa hash. [Formulário de senha](../frontend/src/components/PasswordAuth.jsx) e [hash de senha](../api/password.js) | Métodos de login ativos, finalidade, dados obrigatórios e opcionais, registros operacionais e retenção. |
| Diário, treinos e saúde | O diário sincroniza registros do perfil. Pesagens, frequência cardíaca dos treinos e atividades importadas podem fazer parte dele. Composição corporal, sono importado, frequência cardíaca em repouso, variabilidade cardíaca e passos ficam no arquivo local da integração. Uma anotação de sono incorporada ao diário pode sincronizar. [Importação](../frontend/src/lib/health-read.js), [sincronização](../frontend/src/lib/health-sync.js) e [roteiro de saúde](BUDBOOST_LOJAS.md#política-de-privacidade-saúde-e-desafios) | Variações por permissão, retenção no servidor e nos backups, e visibilidade de dados do aluno conforme consentimento e escopo do treinador. |
| Fotos, vídeos e áudio | Fotos e vídeos vinculados a exercícios ou treinos podem sincronizar com o servidor. Clipes de voz têm fluxo próprio de sincronização. [Mídia](../frontend/src/lib/media-sync.js) e [clipes de voz](../frontend/src/lib/voice-clips.js) | Tipos habilitados no candidato, remoção, retenção, acesso aos arquivos e trilhas de áudio presentes em vídeos enviados. |
| Desafios e treinador | Desafios aceitam publicações com fotos, comentários e reações e têm fluxos de moderação. O painel do treinador usa escopos de acesso e projeções de dados dos alunos. [Desafios](../api/challenges/routes.js), [interações](../api/challenges/social-routes.js), [escopos do treinador](../api/trainers/scopes.js) e [projeções](../api/trainers/projections.js) | Categorias de dados, público autorizado, retenção do conteúdo e tratamento de denúncias e contas excluídas. |
| Buddy | Após o aceite, envia pergunta e até seis mensagens recentes à OpenAI. Há consentimentos separados para progresso e análise de período com métricas agregadas de treinos. O histórico pode ser apagado na conta. [Consentimentos e rotas do Buddy](../api/coach/buddy/routes.js) | Provedor e recursos ativos, enquadramento dos prestadores, prazos e exclusão nas integrações, finalidades e campos da declaração do Play. |
| Lembretes e comunicações | O app tem lembretes locais. Há implementação de Web Push e fluxos de resumo por e-mail e WhatsApp. [Lembretes nativos](../frontend/src/lib/mobile.js), [Web Push](../frontend/src/lib/push.js), [e-mail](../api/coach/buddy/progress-email-delivery.js) e [WhatsApp](../api/coach/buddy/progress-whatsapp-delivery.js) | Distinguir o que sai do dispositivo, os canais habilitados, os contatos e identificadores usados e quais prestadores efetivamente os recebem. |
| Créditos pelo Google Play | A variante Play inclui cobrança. A confirmação do piloto usa produto, identificador de pedido e token da compra no fluxo de conciliação. [Cobrança Android](../frontend/android/app/build.gradle) e [rotas do piloto](../api/billing/store-google-routes.js) | Disponibilidade do piloto, dados retidos para conciliação e estorno e prazos vigentes. |
| Scanner e SDKs | O build Play inclui o scanner ML Kit. O Google documenta coleta de diagnóstico e identificadores pela biblioteca. [Variantes Android](../frontend/android/app/build.gradle) e [orientação do ML Kit](https://developers.google.com/ml-kit/android-data-disclosure) | Versões e dependências resolvidas no AAB final, tipos de dados correspondentes e outros SDKs efetivamente presentes. |

Na checagem pública de 14/12/2026, [a URL prevista para a política](https://budboost.com.br/privacidade.html) respondeu HTTP 404 e a [página de exclusão](https://budboost.com.br/excluir-conta.html) respondeu HTTP 200. O responsável deve confirmar a identificação, o canal de privacidade e os prazos de retenção na minuta antes de publicar a política. Conferir a URL pública no Console, no app e no atalho do Health Connect. Para exclusão, verificar o percurso com conta de teste desde **Abrir minha conta** até **Excluir minha conta**. [Dados do usuário](https://support.google.com/googleplay/android-developer/answer/10144311?hl=pt-BR) e [exclusão de conta](https://support.google.com/googleplay/android-developer/answer/13327111?hl=pt-BR)

## Declaração de apps de saúde

**Atividade e condicionamento físico** (*Activity and Fitness*) é a categoria proposta para revisão. O BudBoost registra exercícios, treinos e peso e oferece integração opcional com o Health Connect. O manifesto Android tem permissões para gravar treinos, peso e calorias ativas. Tem permissões de leitura de atividades, frequência cardíaca, peso, composição corporal, sono, frequência cardíaca em repouso, variabilidade, passos e histórico. [Manifesto Android](../frontend/android/app/src/main/AndroidManifest.xml), [integração com Health Connect](../frontend/src/lib/health-connect.js) e [categorias de saúde do Google Play](https://support.google.com/googleplay/android-developer/answer/14738291?hl=pt-BR)

O responsável deve validar as permissões que entram no manifesto do AAB, sua finalidade e os avisos exibidos ao usuário. Conferir se os recursos de sono e qualquer função ligada à alimentação exposta pelo Buddy na versão enviada exigem categorias adicionais, considerando as definições do formulário. A seleção das categorias, as declarações legais e o uso da política publicada dependem dessa revisão. [Requisitos do Health Connect](https://developer.android.com/health-and-fitness/health-connect/get-started#show-privacy-policy)
