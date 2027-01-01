/**
 * Strict schema validator for `.handoff/verify.json` (FEAT-114).
 *
 * Kept strictly separate from `.handoff/qa.json` and `src/core/qa/manifest.js`:
 * verification commands are read exclusively from the target branch via `git show`
 * and executed with `execFile(..., { shell: false })` using argv arrays only.
 */

export const VERIFY_MANIFEST_REL_PATH = '.handoff/verify.json';

export const VERIFY_MANIFEST_LIMITS = Object.freeze({
  maxCommands: 5,
  maxArgvLength: 32,
  maxArgLength: 512,
  minTimeoutSec: 5,
  maxTimeoutSec: 600,
  defaultTimeoutSec: 120,
  maxManifestBytes: 64 * 1024,
});

const TOP_LEVEL_ALLOWED_KEYS = new Set(['schemaVersion', 'commands']);
const COMMAND_ALLOWED_KEYS = new Set(['id', 'argv', 'cmd', 'timeoutSec']);
const COMMAND_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Validate a parsed `.handoff/verify.json` object.
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, manifest: { schemaVersion: 1, commands: Array<{ id: string, argv: string[], timeoutSec: number }> } | null, errors: string[] }}
 */
export function validateVerifyManifest(raw) {
  const errors = [];

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      manifest: null,
      errors: [`${VERIFY_MANIFEST_REL_PATH} must be a JSON object.`],
    };
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_ALLOWED_KEYS.has(key)) {
      errors.push(`Unknown top-level key "${key}" in ${VERIFY_MANIFEST_REL_PATH}.`);
    }
  }

  if (raw.schemaVersion !== 1) {
    errors.push(
      `schemaVersion must be 1 in ${VERIFY_MANIFEST_REL_PATH} (got ${JSON.stringify(raw.schemaVersion)}).`
    );
  }

  if (!Array.isArray(raw.commands)) {
    errors.push(`commands must be an array in ${VERIFY_MANIFEST_REL_PATH}.`);
    return { ok: false, manifest: null, errors };
  }

  if (raw.commands.length > VERIFY_MANIFEST_LIMITS.maxCommands) {
    errors.push(
      `commands exceeds maximum of ${VERIFY_MANIFEST_LIMITS.maxCommands} entries (got ${raw.commands.length}).`
    );
  }

  const seenIds = new Set();
  const normalizedCommands = [];
  const inspectCount = Math.min(raw.commands.length, VERIFY_MANIFEST_LIMITS.maxCommands + 5);

  for (let i = 0; i < inspectCount; i += 1) {
    const entry = raw.commands[i];
    const label = `commands[${i}]`;
    const errCountBefore = errors.length;

    if (!isPlainObject(entry)) {
      errors.push(`${label} must be an object.`);
      continue;
    }

    for (const key of Object.keys(entry)) {
      if (!COMMAND_ALLOWED_KEYS.has(key)) {
        errors.push(`Unknown key "${label}.${key}" in ${VERIFY_MANIFEST_REL_PATH}.`);
      }
    }

    let id = '';
    if (typeof entry.id !== 'string' || !COMMAND_ID_RE.test(entry.id)) {
      errors.push(
        `${label}.id must be a lowercase slug matching ${COMMAND_ID_RE.source}.`
      );
    } else if (seenIds.has(entry.id)) {
      errors.push(`${label}.id "${entry.id}" is duplicated.`);
    } else {
      seenIds.add(entry.id);
      id = entry.id;
    }

    const hasArgv =
      Object.prototype.hasOwnProperty.call(entry, 'argv') && entry.argv !== undefined;
    const hasCmd =
      Object.prototype.hasOwnProperty.call(entry, 'cmd') && entry.cmd !== undefined;

    let rawArgv = null;
    let argvField = 'argv';
    if (hasArgv && hasCmd) {
      errors.push(`${label} must not define both "argv" and "cmd".`);
    } else if (!hasArgv && !hasCmd) {
      errors.push(`${label} must define "argv" (or "cmd") as a non-empty array of strings.`);
    } else {
      argvField = hasArgv ? 'argv' : 'cmd';
      rawArgv = hasArgv ? entry.argv : entry.cmd;
    }

    const argv = [];
    if (rawArgv !== null) {
      if (typeof rawArgv === 'string') {
        errors.push(
          `${label}.${argvField} must be an argv string array, not a shell command string.`
        );
      } else if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
        errors.push(`${label}.${argvField} must be a non-empty array of strings.`);
      } else {
        if (rawArgv.length > VERIFY_MANIFEST_LIMITS.maxArgvLength) {
          errors.push(
            `${label}.${argvField} exceeds maximum of ${VERIFY_MANIFEST_LIMITS.maxArgvLength} arguments (got ${rawArgv.length}).`
          );
        }
        const argLimit = Math.min(rawArgv.length, VERIFY_MANIFEST_LIMITS.maxArgvLength);
        for (let j = 0; j < argLimit; j += 1) {
          const arg = rawArgv[j];
          if (typeof arg !== 'string') {
            errors.push(`${label}.${argvField}[${j}] must be a string.`);
            continue;
          }
          if (arg.includes('\0') || /[\r\n]/.test(arg)) {
            errors.push(
              `${label}.${argvField}[${j}] must not contain NUL or newline control characters.`
            );
            continue;
          }
          if (arg.length > VERIFY_MANIFEST_LIMITS.maxArgLength) {
            errors.push(
              `${label}.${argvField}[${j}] exceeds maximum length of ${VERIFY_MANIFEST_LIMITS.maxArgLength} characters.`
            );
            continue;
          }
          if (j === 0) {
            if (!arg.trim() || /\s/.test(arg)) {
              errors.push(
                `${label}.${argvField}[0] must be a single executable token without whitespace (do not pass a shell string).`
              );
              continue;
            }
          }
          argv.push(arg);
        }
      }
    }

    let timeoutSec = VERIFY_MANIFEST_LIMITS.defaultTimeoutSec;
    if (entry.timeoutSec !== undefined) {
      if (
        !Number.isInteger(entry.timeoutSec) ||
        entry.timeoutSec < VERIFY_MANIFEST_LIMITS.minTimeoutSec ||
        entry.timeoutSec > VERIFY_MANIFEST_LIMITS.maxTimeoutSec
      ) {
        errors.push(
          `${label}.timeoutSec must be an integer between ${VERIFY_MANIFEST_LIMITS.minTimeoutSec} and ${VERIFY_MANIFEST_LIMITS.maxTimeoutSec}.`
        );
      } else {
        timeoutSec = entry.timeoutSec;
      }
    }

    if (errors.length === errCountBefore) {
      normalizedCommands.push({ id, argv, timeoutSec });
    }
  }

  if (errors.length > 0) {
    return { ok: false, manifest: null, errors };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      commands: normalizedCommands,
    },
    errors: [],
  };
}

/**
 * Parse and validate raw JSON text from `.handoff/verify.json`.
 *
 * @param {string} rawText
 * @returns {{ ok: boolean, manifest: { schemaVersion: 1, commands: Array<{ id: string, argv: string[], timeoutSec: number }> } | null, errors: string[] }}
 */
export function parseVerifyManifest(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      ok: false,
      manifest: null,
      errors: [`${VERIFY_MANIFEST_REL_PATH} is empty.`],
    };
  }
  if (Buffer.byteLength(rawText, 'utf8') > VERIFY_MANIFEST_LIMITS.maxManifestBytes) {
    return {
      ok: false,
      manifest: null,
      errors: [
        `${VERIFY_MANIFEST_REL_PATH} exceeds maximum size of ${VERIFY_MANIFEST_LIMITS.maxManifestBytes} bytes.`,
      ],
    };
  }
  if (rawText.includes('\0')) {
    return {
      ok: false,
      manifest: null,
      errors: [`${VERIFY_MANIFEST_REL_PATH} must not contain NUL bytes.`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      manifest: null,
      errors: [`Invalid JSON in ${VERIFY_MANIFEST_REL_PATH}: ${err.message}`],
    };
  }

  return validateVerifyManifest(parsed);
}
