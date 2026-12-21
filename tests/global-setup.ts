import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** HTTP tests run against the real build output; build it once per test run. Temp databases live under one root. */
export default function setup() {
  if (process.env.SKIP_TEST_BUILD !== '1') execFileSync('pnpm', ['run', 'build'], { stdio: 'ignore' });
  const root = mkdtempSync(join(tmpdir(), 'oshi-tests-'));
  process.env.OSHI_TEST_TMP = root;
  return () => rmSync(root, { recursive: true, force: true });
}
