import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createAsaasSandbox } from './asaas.js';
import { personalSplitId, personalSplitRule } from './personal-split-reconciliation.js';
import { createPersonalSplitStore } from './personal-split-store.js';

const usage = 'Uso: node api/billing/personal-split-reconcile.js <contrato.json> <id-da-cobranca>';

// A manual read of one known Sandbox charge. The command owns a separate local ledger
// directory and does not send requests that change the provider.
export async function reconcileKnownPersonalCharge(args, { env = process.env, fetchImpl } = {}) {
  const [contractFile, paymentId] = args;
  if (args.length !== 2 || !contractFile || !personalSplitId(paymentId)) throw new TypeError(usage);
  const directory = env.BUDBOOST_PERSONAL_SPLIT_DIR;
  const apiKey = env.ASAAS_SANDBOX_API_KEY;
  if (!directory || !apiKey || /\s/.test(apiKey)) throw new Error('Configure o diretório do piloto e a chave do Asaas Sandbox.');
  const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  personalSplitRule(contract);
  if (!personalSplitId(contract?.reference) || !personalSplitId(contract.subscriptionId)) throw new TypeError('Contrato do Sandbox inválido.');
  const { lookupPersonalSplitPayment } = createAsaasSandbox({ apiKey, fetchImpl });

  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const ledgerFile = path.join(directory, 'personal-split-sandbox.json');
  // The CLI can run in more than one process. An exclusive lock prevents a second process
  // from replacing the journal during the read and write made by the first.
  const lockFile = ledgerFile + '.lock';
  const lock = fs.openSync(lockFile, 'wx', 0o600);
  try {
    fs.writeFileSync(lock, String(process.pid));
    const { charge } = await createPersonalSplitStore(ledgerFile).reconcile({
      contract, paymentId, eventId: 'manual_' + randomUUID(), loadPayment: lookupPersonalSplitPayment,
    });
    const { status, splitStatus, grossCents, feesCents, netCents, expectedTrainerCents, expectedIssuerCents,
      reportedSplitCents, customerRefundedCents, trainerRefundedCents, trainerNetCents, issuerNetCents, issues } = charge;
    return { paymentId, status, splitStatus, grossCents, feesCents, netCents, expectedTrainerCents, expectedIssuerCents,
      reportedSplitCents, customerRefundedCents, trainerRefundedCents, trainerNetCents, issuerNetCents, issues };
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockFile);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    try { console.log(JSON.stringify(await reconcileKnownPersonalCharge(args))); }
    catch (error) {
      console.error(error instanceof SyntaxError ? 'Arquivo JSON inválido.' : error.message);
      process.exitCode = 1;
    }
  }
}
