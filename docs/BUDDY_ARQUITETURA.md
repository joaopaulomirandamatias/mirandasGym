# Arquitetura do Buddy

O Buddy tem um núcleo de conversação chamável pelo backend. Ele responde em português do Brasil e combina um modelo de linguagem com uma base pequena de fontes sobre treino resistido, atividade física, constância e educação alimentar para adultos.

## Decisão proposta

Usar **RAG local com fontes revisadas** no primeiro piloto. O servidor localiza até três trechos relevantes por termos em português, limita o histórico enviado ao provedor e valida se cada referência citada veio dos trechos encontrados. O modelo recebe a pergunta, o histórico recente e os resumos selecionados. O agente devolve texto e links montados pelo servidor.

A busca roda no próprio processo e dispensa uma chamada para gerar embeddings. Se a coleção crescer ou os testes mostrarem que sinônimos e perguntas indiretas perdem fontes relevantes, avaliar busca híbrida com embeddings. Treinar um modelo próprio só faz sentido se medições do piloto apontarem uma necessidade que fontes, contexto e boas instruções não resolvam.

As primeiras referências cobrem diretrizes populacionais, treino resistido para adultos saudáveis e hábitos de alimentação. [OMS](https://www.who.int/publications/i/item/9789240015128) · [Ministério da Saúde, atividade física](https://ninho.inca.gov.br/jspui/handle/123456789/6567) · [ACSM, treino resistido](https://pubmed.ncbi.nlm.nih.gov/41843416/) · [Ministério da Saúde, alimentação](https://bvsms.saude.gov.br/bvs/publicacoes/guia_alimentar_populacao_brasileira_2ed_atualizada.pdf).

## Modelos e custo do piloto

Com 2.000 tokens de entrada e 350 de saída por resposta, sem descontos, pesquisa externa ou outras cobranças, a estimativa em dólar fica assim.

| Modelo | Entrada e saída por milhão de tokens | 1.000 respostas no cenário |
| --- | --- | --- |
| GPT-6 Luna | US$ 0,10 e US$ 0,50 | US$ 0,38 |
| Gemini 3.1 Flash-Lite | US$ 0,25 e US$ 1,50 | US$ 1,03 |
| GPT-5.4 mini | US$ 0,75 e US$ 4,50 | US$ 3,08 |

Valores de lista e hipótese de contexto curto consultados em dezembro de 2026. A quantidade de tokens realmente faturada, inclusive raciocínio quando houver, pode variar. [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [Gemini API](https://ai.google.dev/gemini-api/docs/pricing) · [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini).

O piloto começa com **GPT-6 Luna**, via adaptador que o Coach já usa. Comparar com os outros dois em perguntas reais anonimizadas e casos preparados, usando as mesmas fontes. Medir cobertura das referências, utilidade em português, respostas que extrapolam o escopo, latência e tokens faturados. A escolha para produção depende desse resultado.

## Comportamento e integração

- O núcleo valida o formato, limita o tempo da chamada e rejeita referências que não estavam disponíveis para a resposta. A primeira versão trabalha com texto e pode ser exercitada com um provedor simulado.
- O Buddy orienta treino e alimentação em termos educacionais. O conjunto de avaliação deve incluir sintomas, lesões, pedidos de dieta clínica e tentativas de escapar do escopo. Revisar o comportamento com profissionais parceiros antes de ampliar o acesso.
- Um futuro endpoint autenticado deve verificar o plano, reservar créditos antes da chamada e registrar um débito único após a resposta. Falhas liberam a reserva. Reenvios usam o mesmo identificador. Registrar custo, duração e resultado operacional sem guardar o corpo das mensagens nos logs de cobrança.
- O histórico da conta e as metas entram apenas com a autorização da pessoa e com campos mínimos. Mudanças no plano passam pelo fluxo existente de proposta, validação e confirmação.

O núcleo está em [api/coach/buddy/index.js](../api/coach/buddy/index.js). Execute `node --test api/test/buddy.test.js` para validar recuperação, orçamento da chamada, formato de resposta e filtragem de fontes. O chat público e a cobrança ainda dependem da integração com contas e créditos.
