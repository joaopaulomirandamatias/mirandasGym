# Mídias dos exercícios do BudBoost

## Piloto com wger

O wger fornece demonstrações filmadas. O piloto usa vídeos com autoria identificada e licença conferida por arquivo. A licença CC BY-SA 4.0 permite reutilização comercial com crédito, link para a licença e indicação das alterações. Versões adaptadas são disponibilizadas sob a mesma licença. [Documentação do wger](https://wger.readthedocs.io/en/latest/changelog.html) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.pt-br)

Cada demonstração deve corresponder ao movimento e ao equipamento do exercício do BudBoost. O vínculo usa o ID que o aplicativo já grava em treinos e históricos. Exercícios sem correspondência continuam com suas instruções e podem receber mídias do próprio usuário.

A primeira seleção tem 13 exercícios. Os clipes MP4 e as capas WebP vão no pacote web e no bundle do aplicativo. O modo padrão dessas compilações é `VITE_BUDBOOST_CATALOGUE_MEDIA=wger`. Use `0` para compilar sem imagens e vídeos do catálogo. [Créditos por arquivo](../frontend/public/budboost-wger/NOTICE.md)

## Revisão das demonstrações próprias

A pasta de entrada recebe as versões em revisão. A automação consulta a pasta a cada duas horas neste chat. Para identificar a versão avaliada, registre o ID do arquivo no Drive, a data de modificação em UTC e a soma SHA-256 do original baixado antes de converter o vídeo. [Pasta BudBoost](https://drive.google.com/drive/folders/1XTFZaRKc2cA0PUPMvI5tgDZImS8sfdwV)

1. Assista ao original com áudio. Confirme a variante, o equipamento e o ângulo de câmera. Confira a preparação, uma repetição completa e o retorno ou, em exercícios isométricos, a entrada, a sustentação e a saída. Compare apoios, estabilidade e trajetória com uma referência técnica da mesma variante. Confira a correspondência entre o movimento, a fala, as legendas e as setas anatômicas. Apresente os ângulos da animação como ilustração.
2. Use a grade de quadros abaixo para localizar trechos que exigem atenção. Quando houver divergência ou uma fase essencial estiver encoberta, registre no chat o arquivo, a versão, o intervalo `MM:SS–MM:SS`, o que aparece, o ajuste concreto e a referência. A versão fica pendente até uma nova revisão. O original permanece na pasta de entrada.
3. Prepare o MP4 e a capa WebP numa pasta de trabalho. Preserve a narração e as legendas do original. Confirme o equipamento, a região, os músculos e as instruções da ficha do exercício existente. Use um nome novo, como `0274-crunch-floor-v2`, ao substituir uma versão, pois o navegador pode conservar o arquivo anterior em cache.
4. Na raiz do repositório, execute `node frontend/scripts/check-exercise-tutorials.mjs --describe <id> <nome-base> [pasta de trabalho]`. O nome-base é o nome comum do MP4 e do WebP, sem extensão. O comando mostra os dados da ficha candidata e as somas SHA-256 do vídeo, da capa e da ficha. Use a saída para registrar a aprovação após a revisão técnica. A consulta deixa o registro de aprovações intacto.
5. Vincule o ID ao nome-base aprovado em `frontend/src/lib/budboost-exercise-tutorials.json` e coloque os dois arquivos em `frontend/public/budboost-exercises/`. Registre a entrada no [registro de aprovações](../frontend/scripts/exercise-tutorial-reviews.json), usando o nome-base como chave. Preencha `exerciseId`, `source.fileId`, `source.modifiedAt`, `source.sha256`, `videoSha256`, `posterSha256` e `cardSha256`. O campo `source.sha256` recebe a soma do original baixado do Drive.
6. Execute `node frontend/scripts/check-exercise-tutorials.mjs` para validar a associação, a ficha e os arquivos que serão publicados. A compilação padrão do Vite aplica a mesma verificação, e a checagem do bundle móvel também confere os arquivos empacotados. Teste a reprodução, o áudio e a ficha no navegador e em tela móvel.
7. Publique o lote web no Railway. Confira se `/budboost-exercises/tutorials-v1.json` aponta do ID para o nome-base aprovado, compare as somas SHA-256 do MP4 e do WebP servidos com o registro de aprovação e abra a ficha publicada. Registre o resultado e a versão do deploy junto à revisão. Antes de mover o original, confira de novo o ID e a data de modificação no Drive e compare a soma SHA-256 do arquivo dessa versão. Mova apenas a versão revisada e publicada. [Pasta Aprovados](https://drive.google.com/drive/folders/1S5Fn32-XgNCoRsJJEO7p7YHO_xq3CRu-)

Os registros de `0274-crunch-floor` e `0405-seated-dumbbell-press` incluem os IDs, horários de modificação e somas SHA-256 confirmados nos metadados dos originais que estão na pasta Aprovados do Drive. Em cada registro, a soma do original fica ao lado das somas do MP4 de reprodução, da capa e da ficha que entram no build.

O app instalado, a partir de uma versão compatível com o índice, consulta as demonstrações aprovadas em `budboost.com.br` sem enviar dados da conta. A consulta ocorre ao abrir a ficha e é reutilizada por cinco minutos. Os vídeos da cópia instalada continuam disponíveis na primeira abertura sem internet. Um tutorial incluído depois usa a conexão do aparelho. Exercícios criados pela equipe que ainda não existem no catálogo instalado dependem de atualização do próprio catálogo.

### Grade de quadros para revisão

Na raiz do repositório, com Node.js, FFmpeg e FFprobe, passe o vídeo original e o caminho de uma pasta de saída nova. Abra `index.html` para ver os quadros com os instantes extraídos do vídeo. O `review.json` registra esses instantes, a soma SHA-256 da origem e a presença de faixas de áudio e legendas. Uma legenda gravada na imagem pode existir mesmo sem faixa própria.

```sh
node scripts/catalogue/review-video.mjs caminho/video.mp4 /tmp/revisao-video
node scripts/catalogue/review-video.mjs caminho/video.mp4 /tmp/revisao-video-detalhe 12 16 0.25
```

O segundo comando amostra o intervalo de 12 a 16 segundos, com espaçamento mínimo de 0,25 segundo entre os quadros. Confirme o trecho indicado na reprodução contínua do original. Para preparar referências do Buddy, registre também a variante, o ângulo e o intervalo da repetição demonstrada. A validação dessas referências integra o piloto. [Roadmap do Buddy](ROADMAP_BUDBOOST.md#buddy--análise-da-execução-por-vídeo)

### Revisão de 12 de dezembro de 2026

| Versão do Drive (UTC) | Exercício e decisão | Correção ou vínculo |
| --- | --- | --- |
| [abdominal.mp4](https://drive.google.com/file/d/1YRG3azuaj0OxfU_54VusCpLOJE535b_Q/view) · 22:51:20 | **Aprovado.** Abdominal no chão com os joelhos dobrados. | Ficha `0274`. Peso corporal, reto do abdômen e participação dos oblíquos. A narração orienta manter a lombar apoiada, elevar as escápulas e baixar devagar. Os números do cartão ilustram o movimento. [Abdominal no chão — ACE](https://www.acefitness.org/resources/everyone/exercise-library/52/crunch/) |
| [elevacao-pelvica.mp4](https://drive.google.com/file/d/1qInVtRs5YBShtyBzJITJ_QrR1kqJBm_Z/view) · 22:54:37 | **Ajuste.** Ponte de glúteos com ambos os pés no chão. | **00:00–00:05:** trocar “o exercício que mais isola os glúteos” por “trabalha os glúteos com ajuda da parte de trás das coxas”, na fala e na legenda. **00:28–00:31:** reposicionar a seta dos eretores da coluna, que sai do dorso, ou retirar as setas nessa cena. [Ponte de glúteos — ACE](https://www.acefitness.org/resources/everyone/exercise-library/49/glute-bridge/) |
| [afundo.mp4](https://drive.google.com/file/d/1B5Zotr3oO8mk-ur5-keRtYM6OEf3qWBK/view) · 22:42:07 | **Ajuste.** Afundo à frente com peso corporal. | **00:23–00:25:** mostrar o pé dianteiro pousando na posição inicial, sem o corte com o pé suspenso. **00:26–00:28:** mover a seta do glúteo máximo da coxa para a nádega. [Afundo à frente — ACE](https://www.acefitness.org/resources/everyone/exercise-library/94/forward-lunge/) |
| [flexao-de-braco.mp4](https://drive.google.com/file/d/1X2lng6bJ8ix4IBDhyVoBxYyxzBd2HkW1/view) · 22:50:47 | **Ajuste.** Flexão de braços no chão. | **00:17–00:22:** manter a cabeça no quadro e mostrar a descida com cabeça, tronco e quadril alinhados. Diferenciar o trabalho do peitoral e dos tríceps da ajuda do deltoide anterior na ficha. [Flexão — NASM](https://www.nasm.org/resource-center/exercise-library/push-up) |
| [prancha.mp4](https://drive.google.com/file/d/1L26haS83xDNJp5w3DzYT1q-tfqGz0XSN/view) · 22:25:33 | **Ajuste.** Prancha frontal nos antebraços. | **00:16–00:18:** mostrar a posição incorreta e a corrigida ou trocar o rótulo “Erro comum” por “Posição do quadril”. **00:23–00:26:** corrigir as setas do reto abdominal e do transverso, que apontam para o peito e o braço. [Prancha — NASM](https://www.nasm.org/resource-center/exercise-library/plank) |

Na compilação de teste do Android 16, a ficha `0274` abriu em português e reproduziu o MP4 do bundle com imagem e áudio. A cópia empacotada tem a mesma soma SHA-256 do arquivo de reprodução publicado na web. Ao fechar e abrir o tutorial de novo, o vídeo volta ao início.

### Segunda revisão de 12 de dezembro de 2026

| Versão do Drive (UTC) | Exercício e decisão | Correção ou vínculo |
| --- | --- | --- |
| [desenvolvimento-halteres.mp4](https://drive.google.com/file/d/1VzAKIREpkuwsSzPVfM4wOgPSk56iABsX/view) · 23:52:41 | **Aprovado.** Desenvolvimento sentado com halteres. | Ficha `0405`. Dois halteres e banco com encosto. O deltoide anterior é o principal, com participação do deltoide lateral e dos tríceps. A animação mostra subida simultânea e descida controlada, com os pés apoiados. Os ângulos são ilustrativos. [Desenvolvimento sentado — ACE](https://www.acefitness.org/resources/everyone/exercise-library/45/seated-overhead-press/) |
| [elevacao-lateral.mp4](https://drive.google.com/file/d/1Z_-n17sPn1dCY2LyW1NSiOP0YSGWft0Z/view) · 23:54:10 | **Ajuste.** Elevação lateral em pé com halteres. | **00:12–00:15:** abrir o enquadramento para mostrar mãos e halteres no ponto mais alto. **00:25–00:28:** retirar a seta que aponta para o contorno do pescoço ou usar uma vista anatômica posterior do supraespinal. [Elevação lateral — ACE](https://www.acefitness.org/resources/everyone/exercise-library/26/lateral-raise/) · [Anatomia do supraespinal](https://www.ncbi.nlm.nih.gov/books/NBK537202/) |
| [rosca-direta.mp4](https://drive.google.com/file/d/1JThvzeGtDOPBob2Fx0odQoaKDRFVUqBf/view) · 23:51:46 | **Ajuste.** Rosca direta com barra. | **00:00–00:12:** manter a pegada supinada visível e coerente com a narração. **00:23–00:28:** reposicionar as setas do braquial e do braquiorradial e identificar o braquiorradial como participante da flexão do cotovelo. Identificar os ângulos como ilustração. [Rosca direta — ACE](https://www.acefitness.org/resources/everyone/exercise-library/70/bicep-curl/) |
| [supino-reto.mp4](https://drive.google.com/file/d/1tFn90GkKIUm_3IktxUbQjFFpj-Bp5CX2/view) · 23:51:01 | **Ajuste.** Supino reto com barra. | Mostrar os suportes da barra e a retirada e devolução seguras. **00:08–00:12:** mostrar os polegares envolvendo a barra. **00:15–00:19:** alinhar a posição demonstrada dos antebraços com a narração e retirar a indicação contraditória de 13°. **00:26–00:29:** apontar o tríceps na parte posterior do braço. [Técnica de supino — NSCA](https://www.nsca.com/contentassets/116c55d64e1343d2b264e05aaf158a91/basics_of_strength_and_conditioning_manual.pdf#page=54) |
| [agachamento-barra.mp4](https://drive.google.com/file/d/1VyMRd9Rv8K3Alcnj0IJyOu6MUQNxEVgi/view) · 23:50:25 | **Ajuste.** Agachamento com barra alta. | **00:00–00:05 e 00:17–00:28:** manter a barra apoiada sobre os trapézios em todos os ângulos. **00:10–00:17:** orientar a descida controlada com os pés firmes e retirar os indicadores fixos apresentados como medições ao vivo. **00:25–00:32:** corrigir as setas do quadríceps, do glúteo e dos adutores. [Técnica de agachamento — NSCA](https://www.nsca.com/contentassets/116c55d64e1343d2b264e05aaf158a91/basics_of_strength_and_conditioning_manual.pdf#page=51) |

## Animações 3D para avaliar depois

O Doutor Treino vende acesso ao **Treino Certo 3D**, com programas e uma biblioteca de animações, pela Hotmart. A página pública consultada não informa venda avulsa dos clipes, o fornecedor dos arquivos ou licença para incorporar as animações em outro aplicativo. [Treino Certo 3D](https://hotmart.com/pt-br/marketplace/produtos/platafroma-tc3d/S106981614A)

Preços públicos consultados em 5 de dezembro de 2026.

| Fornecedor | Catálogo e preço anunciado | O que avaliar |
| --- | --- | --- |
| Exercise Animatic | Animações 3D em versões horizontal e vertical. Há clipes avulsos por US$ 1 e pacote completo anunciado por US$ 300 em promoção, com preço regular de US$ 599. | A licença prevê uso em apps comerciais de iOS e Android, plataformas por assinatura e vídeos para redes sociais. Os arquivos brutos têm restrições de distribuição. [Amostras](https://www.exerciseanimatic.com/free-fitness-exercise-videos) · [Compra avulsa](https://www.exerciseanimatic.com/product-page/walkout) · [Pacote](https://www.exerciseanimatic.com/product-page/complete-2000-exercise-videos-lifetime-unlimited-license-workout-yoga-animation-exercise-fitness-gym) · [Licença](https://www.exerciseanimatic.com/license) |
| MoveKit | Boneco anatômico e músculos destacados, com MP4, capas e metadados. A página em reais exibiu R$ 19 por clipe, R$ 519 por 175 clipes no Starter e R$ 999 por 697 no Complete. | A licença padrão cobre uso comercial no produto e exige licença própria para cada app vendido com a marca de outro cliente. [Exemplos e pacotes](https://movekit.com/packs?then=hosted) · [Licença](https://movekit.com/license) |
| Gym Visual | Imagens, GIFs e vídeos anatômicos. O catálogo anuncia US$ 6 por vídeo após cinco itens no carrinho. | O BudBoost precisaria de uma licença comercial própria para usar o material que já estava no catálogo de origem. [Catálogo](https://gymvisual.com/13-media-content?p=516) · [Condições](https://gymvisual.com/content/3-terms-and-conditions-of-use) |
| Fit3D (Gymbly) | A página anuncia mais de 850 animações MP4 por US$ 9,99 para um projeto. | Antes de considerar a compra, pedir amostras, o contrato integral e a confirmação da titularidade dos clipes. [Oferta](https://gymbly.site/pt/) |
