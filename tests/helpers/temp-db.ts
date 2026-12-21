import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A fresh SQLite file URL under the run's temp root, which the global setup removes after the run. */
export function tempDbUrl(): string {
  return `file:${join(mkdtempSync(join(process.env.OSHI_TEST_TMP ?? tmpdir(), 'db-')), 'db.sqlite')}`;
}
