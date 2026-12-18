# BudBoost • Referência profissional do exercício 0405

Esta ferramenta registra a leitura de um profissional de educação física para o piloto de desenvolvimento sentado com halteres. Abra [index.html](./index.html) diretamente no navegador com a pasta do projeto no computador. Não precisa iniciar o aplicativo nem instalar dependências. A ferramenta funciona sem internet.

## Marcar um caso

1. Separe as gravações de avaliação das usadas nos ajustes do contador. Avalie o vídeo antes de consultar a medição do Buddy.
2. Clique em **Abrir vídeo** e selecione uma gravação frontal de até 128 MiB que o navegador consiga reproduzir e cuja duração consiga identificar. Aguarde a verificação local do arquivo. A reprodução começa sem áudio.
3. Informe o **Número do caso** definido para essa gravação. Use um inteiro positivo exclusivo, sem zeros à esquerda. Não use CPF, telefone, data de nascimento, matrícula ou outro identificador pessoal.
4. Reproduza a série em velocidade normal ou reduzida. Arraste a barra para navegar ou informe o tempo em segundos e escolha **Ir**. Para avançar ou voltar um quadro, informe a taxa do vídeo em **Quadros por segundo**. O valor inicial de 30 é ajustável. Cada toque move o cursor em `1 / taxa` segundo. Em vídeos com taxa variável ou com precisão de busca limitada pelo navegador, o quadro exibido pode ser aproximado.
5. Marque **Início**, **Pico** e **Fim** de um ciclo completo. Use o instante inicial do movimento, o ponto mais alto e o instante final do retorno. Selecione **Adicionar repetição** e repita o processo. O início de um ciclo pode coincidir com o fim do anterior. Intervalos sobrepostos e tempos fora do vídeo bloqueiam a inclusão.
6. Selecione um tempo da lista para rever o ponto. Para corrigir um registro, escolha **Editar**, marque de novo apenas os pontos desejados e selecione **Salvar correção**. É possível inserir uma repetição esquecida. A ferramenta reorganiza os intervalos em ordem cronológica.
7. Se não for possível avaliar, escolha **Recusar caso** e indique o motivo. As marcações ficam disponíveis se voltar a **Repetições** antes de fechar o vídeo. A referência recusada contém apenas a decisão e o motivo.
8. Confira os dados e marque **Conferi esta referência no vídeo**. Escolha **Exportar referência JSON** e confira o download antes de trocar de vídeo.

O navegador lê o arquivo localmente. A ferramenta não envia o vídeo nem salva cópias, imagens, pontos corporais ou anotações no armazenamento do navegador. Ao fechar ou trocar de vídeo, ela descarta a sessão anterior. O original e os arquivos JSON baixados continuam no computador.

## Como a referência identifica o vídeo

Antes de liberar as marcações, o navegador calcula o SHA-256 de todos os bytes do arquivo com Web Crypto. O identificador vai no JSON para que o avaliador detecte uma troca de vídeos, mesmo que tenham a mesma duração. O cálculo não extrai dados biométricos. A ferramenta não exibe o código na tela nem o envia pela rede.

Quem tiver outra cópia do vídeo poderá reconhecer o mesmo arquivo pelo código. Restrinja o acesso aos JSONs à equipe de avaliação. Renomear o arquivo para o número do caso preserva o identificador. Editar, recomprimir ou mudar os metadados internos pode alterá-lo. Use o arquivo original na comparação.

Se o navegador não oferecer Web Crypto, a leitura falhar ou o vídeo ultrapassar 128 MiB, a ferramenta bloqueia a exportação. Use um navegador atualizado e confira o arquivo antes de tentar novamente. O limite de tamanho se aplica também às recusas por duração.

## Motivos de recusa

| Opção | Código |
| --- | --- |
| Corte na gravação | `cut` |
| Parte do movimento encoberta | `occlusion` |
| Ângulo inadequado | `angle` |
| Movimento incompleto | `incomplete` |
| Mais de uma pessoa | `multiple` |
| Duração acima do limite | `duration` |

O avaliador admite 60 segundos com tolerância de 0,1 s. Acima de 60,1 s, a ferramenta exige que o profissional confirme a recusa por duração. Nos demais casos, essa opção fica indisponível.

## Arquivo para comparação

Cada download contém `exerciseId` com o valor `"0405"` e uma lista `samples` com um caso. O caso inclui `caseNumber`, `durationSeconds`, `videoSha256` e `reference`. O campo `videoSha256` é obrigatório nas novas referências e contém 64 caracteres hexadecimais minúsculos. As marcações em segundos ficam em `reference.reps` com `start`, `peak` e `end` quando `status` é `"ok"`. Uma recusa usa `status` igual a `"reject"` e o código em `reason`.

Para calcular as métricas, execute `node scripts/serve-buddy-video-evaluation.mjs` em `frontend` com o modelo já preparado. Selecione as referências e os vídeos numerados. O avaliador local calcula o campo `buddy` de cada caso e gera o JSON para o [relatório por linha de comando](../check-buddy-video-benchmark.mjs). Veja o [protocolo de comparação](../../../docs/BUDDY_ACOMPANHAMENTO.md#como-comparar-com-a-marcação-profissional).

## Verificação local

Na pasta `frontend`, rode os testes de interface e de compatibilidade com o avaliador.

```sh
node node_modules/vitest/vitest.mjs run --maxWorkers=2 scripts/buddy-video-labeler scripts/check-buddy-video-benchmark.test.mjs
```

Para verificar a interface sem dados pessoais, crie um vídeo sintético com FFmpeg em uma pasta temporária.

```sh
ffmpeg -f lavfi -i testsrc2=size=360x640:rate=25:duration=4 -an -c:v libvpx teste-0405.webm
```

Abra o arquivo no navegador sem rede, informe 25 quadros por segundo e avance um quadro a partir do início. O tempo deve passar a 0,040 s. Teste a edição de tempos fictícios, a recusa e a limpeza das marcações ao trocar o vídeo. Descarte esses arquivos de teste. Eles servem apenas para verificar a ferramenta e ficam fora da avaliação profissional.
