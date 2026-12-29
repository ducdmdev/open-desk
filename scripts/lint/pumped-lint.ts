import { relative, resolve } from 'node:path';
import { scanPaths } from '@pumped-fn/lite-lint';

const PATHS = ['src', '__tests__', 'web/__tests__', 'package.json'];

const root = resolve(process.argv[2] ?? '.');
const { diagnostics, filesScanned } = await scanPaths(PATHS, { cwd: root });

for (const { filePath, line, column, ruleId, message } of diagnostics) {
  process.stdout.write(`${relative(root, filePath)}:${line}:${column}: ${ruleId} ${message}\n`);
}
if (diagnostics.length > 0) {
  process.stderr.write(`pumped lint failed: ${diagnostics.length} violations in ${filesScanned} files\n`);
  process.exit(1);
}
process.stdout.write(`pumped lint passed: ${filesScanned} files\n`);
