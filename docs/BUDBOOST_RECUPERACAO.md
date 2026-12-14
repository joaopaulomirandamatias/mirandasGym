# Recuperação do volume do BudBoost

No Railway, restaurar um backup monta uma nova cópia do volume e deixa o volume anterior desanexado no projeto. A variável `BUDBOOST_EXPECTED_RAILWAY_VOLUME` fixa o nome aprovado para a API. Com ela configurada, a API recusa um nome diferente antes de abrir acesso ou gravar dados. `REQUIRE_RAILWAY_VOLUME=1` também exige que o volume esteja montado em `DATA_DIR`. [Restauração de backup no Railway](https://docs.railway.com/volumes/backups#how-to-restore-a-backup) · [Variáveis do volume](https://docs.railway.com/volumes#provided-variables)

## Conferir duas cópias com o serviço isolado

Selecione o backup no Railway e registre seu identificador e horário UTC. Preserve o último volume em uso. Suspenda as gravações e o acesso público antes de capturar a relação de contas. Use a mesma versão de `account-restore.js` em todas as etapas, em um processo privado de manutenção com acesso somente aos volumes selecionados. Os comandos abaixo partem da raiz do repositório. Na imagem da API, use `node /app/account-restore.js`.

No último volume em uso, capture a relação de contas enquanto ele estiver sem gravações. Use um arquivo novo fora de `DATA_DIR`, em um diretório privado que fique acessível durante a troca do volume. O comando grava um arquivo autenticado com os identificadores protegidos por chave e exclui da relação as contas com exclusões pendentes. As duas cópias da base atual precisam concordar sobre as contas que permanecem ativas.

```bash
node api/account-restore.js capture --data-dir "$CURRENT_DATA_DIR" \
  --volume-name "$CURRENT_VOLUME" --backup-id "$BACKUP_ID" --backup-at "$BACKUP_AT" \
  --output "$CHECKPOINT_FILE"
```

Na cópia restaurada, valide a relação de contas. O banco e o histórico do treino permanecem intactos nessa etapa. Se o relatório encontrar uma conta atual ausente na base principal restaurada, preserve o volume anterior e selecione uma cópia adequada antes de continuar. Se a origem voltou a aceitar gravações, gere uma relação nova com o volume suspenso antes de começar outra tentativa.

```bash
node api/account-restore.js inspect --data-dir "$RESTORED_DATA_DIR" \
  --volume-name "$RESTORED_VOLUME" --backup-id "$BACKUP_ID" --backup-at "$BACKUP_AT" \
  --checkpoint "$CHECKPOINT_FILE"
```

Com a conferência aprovada, aplique as exclusões à fila local do volume restaurado. O comando atualiza a fila em uma única gravação e preserva as pendências já registradas.

```bash
node api/account-restore.js prepare --data-dir "$RESTORED_DATA_DIR" \
  --volume-name "$RESTORED_VOLUME" --backup-id "$BACKUP_ID" --backup-at "$BACKUP_AT" \
  --checkpoint "$CHECKPOINT_FILE"
```

Ainda em manutenção, use o nome restaurado em `BUDBOOST_EXPECTED_RAILWAY_VOLUME` e inicie a API. A inicialização reaplica as exclusões antes de abrir sessões. Confirme `/api/health` com `ok` e `writable`, confira que a fila de exclusões ficou vazia e valide os fluxos de entrada e sincronização com contas de teste. Compare o estado restaurado com os registros necessários, incluindo treinos, permissões e credenciais, pois o backup representa o momento em que foi criado. Libere o acesso público depois dessas verificações.

O procedimento depende de uma relação autenticada capturada da base em uso depois da data do backup. Se essa base estiver indisponível e a relação correspondente não existir, mantenha a cópia isolada. A proteção cobre a recuperação de contas reconhecidas pelas duas bases. O ensaio automatizado usa dois diretórios locais e preserva os volumes do Railway.
