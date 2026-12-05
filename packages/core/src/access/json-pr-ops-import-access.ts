// Resource Access: Harbormaster ledger of PR Ops import batches (idempotency + undo).

import { join } from "node:path";
import type {
  PrOpsImportBatch,
  PrOpsImportLedger,
  PrOpsImportLedgerAccess,
} from "../contracts/pr-ops-import.js";
import { readJson, writeJsonAtomic } from "../utilities/atomic-json.js";

const EMPTY_LEDGER = (): PrOpsImportLedger => ({
  batches: {},
  importedTaskIds: {},
  importedEscalationIds: {},
});

export class JsonPrOpsImportAccess implements PrOpsImportLedgerAccess {
  constructor(private readonly file: string) {}

  static forStateDir(stateDir: string): JsonPrOpsImportAccess {
    return new JsonPrOpsImportAccess(join(stateDir, "pr-ops-import.json"));
  }

  async read(): Promise<PrOpsImportLedger> {
    const ledger = await readJson<PrOpsImportLedger>(this.file, EMPTY_LEDGER);
    if (!ledger || typeof ledger !== "object") return EMPTY_LEDGER();
    return {
      batches:
        ledger.batches && typeof ledger.batches === "object"
          ? ledger.batches
          : {},
      importedTaskIds:
        ledger.importedTaskIds && typeof ledger.importedTaskIds === "object"
          ? ledger.importedTaskIds
          : {},
      importedEscalationIds:
        ledger.importedEscalationIds &&
        typeof ledger.importedEscalationIds === "object"
          ? ledger.importedEscalationIds
          : {},
    };
  }

  async write(ledger: PrOpsImportLedger): Promise<void> {
    await writeJsonAtomic(this.file, ledger);
  }

  async recordBatch(batch: PrOpsImportBatch): Promise<void> {
    const ledger = await this.read();
    ledger.batches[batch.batchId] = batch;
    for (const id of batch.prOpsTaskIds) {
      ledger.importedTaskIds[id] = batch.batchId;
    }
    for (const id of batch.prOpsEscalationIds) {
      ledger.importedEscalationIds[id] = batch.batchId;
    }
    await this.write(ledger);
  }

  async batch(batchId: string): Promise<PrOpsImportBatch | undefined> {
    const ledger = await this.read();
    return ledger.batches[batchId];
  }
}
