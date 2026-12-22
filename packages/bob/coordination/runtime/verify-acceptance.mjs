// Run separately under the authorized verifier's account. A release worker
// never reads this credential or receives the evidence submission.
import { readFileSync } from 'node:fs';
import { kanbangerClient, loadKanbangerConfig } from './kanbanger.mjs';

try {
  const config = loadKanbangerConfig(process.argv[2]);

  if (!config.verifier) throw new Error('Missing verifier scope');
  const result = await kanbangerClient(config).verifyAcceptance(JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify(result));
} catch (error) {
  // GraphQL errors can include the input. Keep evidence and credentials private.
  console.error(JSON.stringify({ error: error.code ?? 'InvalidRequest' }));
  process.exitCode = 1;
}
