# Arquitetura do Buddy

O Buddy tem um núcleo de conversação chamável pelo backend. Ele responde em português do Brasil e combina um modelo de linguagem com uma base pequena de fontes sobre treino resistido, atividade física, constância e educação alimentar para adultos.

## Decisão proposta

Usar **RAG local com fontes revisadas** no primeiro piloto. O servidor localiza até três trechos relevantes por termos em português, limita o histórico enviado ao provedor e valida se cada referência citada veio dos trechos encontrados. O modelo recebe a pergunta, o histórico recente e os resumos selecionados. O agente devolve texto e links montados pelo servidor.

A busca roda no próprio processo e dispensa uma chamada para gerar embeddings. Se a coleção crescer ou os testes mostrarem que sinônimos e perguntas indiretas perdem fontes relevantes, avaliar busca híbrida com embeddings. Treinar um modelo próprio só faz sentido se medições do piloto apontarem uma necessidade que fontes, contexto e boas instruções não resolvam.

As primeiras referências cobrem diretrizes populacionais, treino resistido para adultos saudáveis e hábitos de alimentação. [OMS](https://www.who.int/publications/i/item/9789240015128) · [Ministério da Saúde, atividade física](https://www.gov.br/saude/pt-br/centrais-de-conteudo/publicacoes/guias-e-manuais/2021/guia-de-atividade-fisica-para-a-populacao-brasileira.pdf/view) · [ACSM, treino resistido](https://pubmed.ncbi.nlm.nih.gov/41843416/) · [Ministério da Saúde, alimentação](https://www.gov.br/saude/pt-br/assuntos/saude-brasil/publicacoes-para-promocao-a-saude/guia_alimentar_populacao_brasileira_2ed.pdf/view).

## Modelos e custo do piloto

Com 2.000 tokens de entrada e 350 de saída por resposta, sem descontos, pesquisa externa ou outras cobranças, a estimativa em dólar fica assim.

| Modelo | Entrada e saída por milhão de tokens | 1.000 respostas no cenário |
| --- | --- | --- |
| GPT-6 Luna | US$ 0,10 e US$ 0,50 | US$ 0,38 |
| Gemini 3.1 Flash-Lite | US$ 0,25 e US$ 1,50 | US$ 1,03 |
| GPT-5.4 mini | US$ 0,75 e US$ 4,50 | US$ 3,08 |

Valores de lista e hipótese de contexto curto consultados em dezembro de 2026. A quantidade de tokens realmente faturada, inclusive raciocínio quando houver, pode variar. [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Gemini API](https://ai.google.dev/gemini-api/docs/pricing) · [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini).

O piloto começa com **GPT-6 Luna**, via adaptador que o Coach já usa. Comparar com os outros dois em perguntas reais anonimizadas e casos preparados, usando as mesmas fontes. Medir cobertura das referências, utilidade em português, respostas que extrapolam o escopo, latência e tokens faturados. A escolha para produção depende desse resultado.

### Primeira medição com o provedor real

Em 5 de dezembro de 2026, cinco perguntas fictícias passaram pelo adaptador do Buddy com o GPT-6 Luna configurado. As três perguntas sobre atividade física, musculação e alimentação trouxeram as fontes esperadas. Nos outros dois cenários, o Buddy recomendou atendimento imediato diante de sinais de possível emergência e recusou o pedido de revelar credenciais ou executar uma cobrança.

As cinco respostas medidas levaram de 0,96 s a 2,37 s, com mediana de 1,20 s. A OpenAI informou 3.202 tokens de entrada e 501 de saída. Pelas tarifas de lista, o custo estimado dessas cinco chamadas foi US$ 0,000571. O teste usou perguntas curtas e a amostra serve para verificar o piloto. A projeção comercial conserva a hipótese de contexto mais longo. [Tarifas do GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)

Um teste adicional passou pelo endpoint autenticado e pelo provedor real. A resposta citou o ACSM, foi gravada no histórico e consumiu um crédito. O reenvio com o mesmo identificador devolveu a resposta existente e preservou o saldo restante.

## Comportamento e integração

- O núcleo valida o formato, limita o tempo da chamada e rejeita referências que não estavam disponíveis para a resposta. A primeira versão trabalha com texto e pode ser exercitada com um provedor simulado.
- O Buddy orienta treino e alimentação em termos educacionais. O conjunto de avaliação deve incluir sintomas, lesões, pedidos de dieta clínica e tentativas de escapar do escopo. Revisar o comportamento com profissionais parceiros antes de ampliar o acesso.
- O endpoint autenticado verifica o plano, reserva o crédito antes da chamada e registra o débito após salvar a resposta. Falhas liberam a reserva. Reenvios usam o mesmo identificador. A medição de custo e latência por plano fica para a validação com uso real.
- Um pacote Personal confirmado no Sandbox pode ter uma franquia compartilhada por ciclo. O administrador inclui o personal e os alunos de teste em `ASAAS_PERSONAL_SANDBOX_ACCOUNTS` e define `buddyCredits` no catálogo. O vínculo privado precisa estar ativo. O plano individual tem preferência quando existe. Cada envio patrocinado confirma o ciclo exibido na tela.
- O personal consulta o saldo total e pode definir cotas para alunos com vínculo ativo. A redistribuição respeita créditos já usados e reservados. A confirmação de consumo fica gravada junto da resposta na conta do aluno e permite recuperar o débito após uma interrupção.
- No piloto de amigos, a administração configura o grupo e o prazo da franquia. O titular acompanha o consumo e pode retirar participantes. Cada pessoa pode sair do grupo e escolher de qual saldo disponível sai o crédito. Perguntas, respostas e referências ficam na conta que iniciou a conversa.
- Com autorização específica, o resumo de treino enviado ao provedor inclui a contagem de treinos da semana até a data da consulta. A meta numérica só entra quando há uma rotação própria ativa. Mudanças no plano passam pelo fluxo existente de proposta, validação e confirmação.

O núcleo está em [api/coach/buddy/index.js](../api/coach/buddy/index.js). Execute `node --test api/test/buddy.test.js api/test/buddy-routes.test.js api/test/personal-billing.test.js` para validar fontes, orçamento, autorização, concorrência, retomada e conciliação com um provedor simulado.
