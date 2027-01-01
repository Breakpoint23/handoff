#!/usr/bin/env node
/**
 * Pure-Node JavaScript syntax checker (`node --check`) across project source/test trees.
 * Avoids piped shell `find | xargs` chains so verification runs deterministically everywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_CHECK_DIRS = Object.freeze(['src', 'bin', 'public/js', 'test']);
const EXCLUDED_DIRS = new Set(['node_modules', '.git']);

/**
 * Recursively collect `.js` files under the target directories, sorted deterministically.
 */
export function collectJsFiles(rootDir = DEFAULT_REPO_ROOT, dirs = DEFAULT_CHECK_DIRS) {
  const files = [];
  for (const relDir of dirs) {
    const startDir = path.resolve(rootDir, relDir);
    if (!fs.existsSync(startDir)) continue;
    const stack = [startDir];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
          files.push(fullPath);
        }
      }
    }
  }
  files.sort();
  return files;
}

function defaultExecNodeCheck(filePath) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--check', filePath],
      { shell: false, encoding: 'utf8', maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, file: filePath, stderr: '' });
          return;
        }
        resolve({
          ok: false,
          file: filePath,
          stderr: String(stderr || stdout || err.message || 'Syntax check failed').trim(),
        });
      }
    );
  });
}

/**
 * Run `node --check` over all collected `.js` files with bounded concurrency.
 */
export async function runSyntaxCheck({
  rootDir = DEFAULT_REPO_ROOT,
  dirs = DEFAULT_CHECK_DIRS,
  concurrency = 8,
  execCheckFn = defaultExecNodeCheck,
} = {}) {
  const files = collectJsFiles(rootDir, dirs);
  const limit = Math.max(1, Math.min(32, Math.floor(Number(concurrency) || 8)));
  const failures = [];
  let index = 0;

  async function worker() {
    while (index < files.length) {
      const currentIdx = index;
      index += 1;
      const filePath = files[currentIdx];
      const result = await execCheckFn(filePath);
      if (!result || !result.ok) {
        failures.push({
          file: path.relative(rootDir, filePath).split(path.sep).join('/'),
          stderr: String(result?.stderr || 'Syntax check failed').trim(),
        });
      }
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(limit, files.length); i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  failures.sort((a, b) => a.file.localeCompare(b.file));
  return {
    ok: failures.length === 0,
    checkedCount: files.length,
    failures,
  };
}

const isDirectExecution =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  const res = await runSyntaxCheck();
  if (!res.ok) {
    for (const fail of res.failures) {
      process.stderr.write(`Syntax error in ${fail.file}:\n${fail.stderr}\n`);
    }
    process.stderr.write(
      `Syntax check failed: ${res.failures.length} of ${res.checkedCount} file(s) failed.\n`
    );
    process.exit(1);
  }
  process.stdout.write(`Syntax check passed (${res.checkedCount} files).\n`);
}
