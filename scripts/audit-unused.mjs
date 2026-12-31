#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_ESM_ROOTS = [
  'src/server.js',
  'src/core/qa/sandbox-entry.js',
  'bin/handoff.js',
  'bin/handoff-mcp.js',
  'bin/handoff-qa-mcp.js',
  'public/js/app.js',
  'src/db/migrate.js',
];

export const DEFAULT_ESM_SCAN_DIRS = ['src', 'bin', 'public/js', 'test'];

export const DEFAULT_FACADE_FILES = [
  'src/core/runner.js',
  'src/core/harnesses/index.js',
  'src/core/permission-policy.js',
  'src/core/acp-client.js',
  'src/core/cross-harness-orchestrator.js',
  'public/js/terminal.js',
];

export const DEFAULT_CSS_PATH = 'public/styles.css';

export const DEFAULT_CSS_DYNAMIC_PREFIXES = [
  'is-',
  'has-',
  'cat-',
  'md-',
  'cm-',
  'term-',
  'badge-',
  'sender-',
  'status-',
  'priority-',
  'theme-',
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  'await',
  'yield',
  'else',
  'do',
  'new',
  'export',
  'default',
]);

const SKIP_AT_RULES = new Set([
  'keyframes',
  '-webkit-keyframes',
  '-moz-keyframes',
  'font-face',
  'property',
  'page',
  'counter-style',
  'font-palette-values',
]);

const GROUPING_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'document',
  '-moz-document',
  'starting-style',
]);

function toPosixPath(filePath) {
  return filePath.split(path.sep).join('/');
}

function walkFiles(baseDir, extensions, { excludeDirs = new Set(['node_modules', '.git']) } = {}) {
  const results = [];
  if (!fs.existsSync(baseDir)) return results;
  const stack = [baseDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (excludeDirs.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extensions.has(ext)) {
          results.push(fullPath);
        }
      }
    }
  }
  results.sort();
  return results;
}

function createLineLocator(text) {
  const newlines = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines.push(i);
  }
  return function lineAt(index) {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (newlines[mid] < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

/**
 * Mask comments, string literal contents, template text chunks, and regex literal interiors
 * while preserving exact string offsets and newlines.
 *
 * Returns:
 * - masked: same-length string with comments/literals blanked to spaces (quotes & ${...} code preserved)
 * - commentStripped: same-length string with only comments blanked (strings/templates intact)
 * - strings: Map<quoteStartOffset, rawUnquotedText>
 * - literalTexts: Array<string> of all string and template literal text chunks
 */
export function maskJsSource(source) {
  const n = source.length;
  const maskedChars = new Array(n);
  const strippedChars = new Array(n);
  const strings = new Map();
  const literalTexts = [];
  const dynamicClassPrefixes = new Set();

  const recordDynamicPrefixFromChunk = (text) => {
    const m = /(?:^|[\s"'`({[\],])([A-Za-z_][A-Za-z0-9_-]*-)$/.exec(text);
    if (m) dynamicClassPrefixes.add(m[1]);
  };

  // Stack of brace depths for active template literal `${ ... }` interpolations
  const templateBraceStack = [];
  let braceDepth = 0;

  // Track last non-whitespace/comment token to distinguish regex literals from division
  let lastTokenType = 'start'; // 'start' | 'ident' | 'keyword' | 'number' | 'punct' | 'string'
  let lastTokenValue = '';

  const isIdentStart = (ch) =>
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$';
  const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

  const canStartRegex = () => {
    if (lastTokenType === 'start') return true;
    if (lastTokenType === 'keyword') return REGEX_PRECEDING_KEYWORDS.has(lastTokenValue);
    if (lastTokenType === 'punct') {
      return (
        lastTokenValue !== ')' &&
        lastTokenValue !== ']' &&
        lastTokenValue !== '++' &&
        lastTokenValue !== '--'
      );
    }
    return false;
  };

  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    // 1. Line comment
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        maskedChars[i] = ' ';
        strippedChars[i] = ' ';
        i += 1;
      }
      continue;
    }

    // 2. Block comment
    if (ch === '/' && next === '*') {
      maskedChars[i] = ' ';
      strippedChars[i] = ' ';
      maskedChars[i + 1] = ' ';
      strippedChars[i + 1] = ' ';
      i += 2;
      while (i < n) {
        if (source[i] === '*' && i + 1 < n && source[i + 1] === '/') {
          maskedChars[i] = ' ';
          strippedChars[i] = ' ';
          maskedChars[i + 1] = ' ';
          strippedChars[i + 1] = ' ';
          i += 2;
          break;
        }
        const keep = source[i] === '\n' ? '\n' : ' ';
        maskedChars[i] = keep;
        strippedChars[i] = keep;
        i += 1;
      }
      continue;
    }

    // 3. Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      maskedChars[i] = quote;
      strippedChars[i] = quote;
      i += 1;
      let content = '';
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          const esc = source[i + 1];
          content += esc;
          maskedChars[i] = ' ';
          strippedChars[i] = c;
          maskedChars[i + 1] = esc === '\n' ? '\n' : ' ';
          strippedChars[i + 1] = esc;
          i += 2;
          continue;
        }
        if (c === quote) {
          maskedChars[i] = quote;
          strippedChars[i] = quote;
          i += 1;
          break;
        }
        content += c;
        maskedChars[i] = c === '\n' ? '\n' : ' ';
        strippedChars[i] = c;
        i += 1;
      }
      strings.set(start, content);
      literalTexts.push(content);
      // Detect string concatenation dynamic prefix like `'tone-' + x`
      let look = i;
      while (look < n && (source[look] === ' ' || source[look] === '\t')) look += 1;
      if (look < n && source[look] === '+') {
        recordDynamicPrefixFromChunk(content);
      }
      lastTokenType = 'string';
      lastTokenValue = quote;
      continue;
    }

    // 4. Template literal start or continuation after closing `${...}`
    if (ch === '`') {
      const start = i;
      maskedChars[i] = '`';
      strippedChars[i] = '`';
      i += 1;
      let chunk = '';
      let hasExpr = false;
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          const esc = source[i + 1];
          chunk += esc;
          maskedChars[i] = ' ';
          strippedChars[i] = c;
          maskedChars[i + 1] = esc === '\n' ? '\n' : ' ';
          strippedChars[i + 1] = esc;
          i += 2;
          continue;
        }
        if (c === '$' && i + 1 < n && source[i + 1] === '{') {
          hasExpr = true;
          if (chunk) {
            literalTexts.push(chunk);
            recordDynamicPrefixFromChunk(chunk);
          }
          maskedChars[i] = '$';
          strippedChars[i] = '$';
          maskedChars[i + 1] = '{';
          strippedChars[i + 1] = '{';
          braceDepth += 1;
          templateBraceStack.push(braceDepth);
          i += 2;
          lastTokenType = 'punct';
          lastTokenValue = '{';
          break;
        }
        if (c === '`') {
          if (chunk) literalTexts.push(chunk);
          if (!hasExpr) {
            strings.set(start, chunk);
          }
          maskedChars[i] = '`';
          strippedChars[i] = '`';
          i += 1;
          lastTokenType = 'string';
          lastTokenValue = '`';
          break;
        }
        chunk += c;
        maskedChars[i] = c === '\n' ? '\n' : ' ';
        strippedChars[i] = c;
        i += 1;
      }
      continue;
    }

    // 5. Closing brace of template interpolation -> resume template literal scanning
    if (
      ch === '}' &&
      templateBraceStack.length > 0 &&
      templateBraceStack[templateBraceStack.length - 1] === braceDepth
    ) {
      templateBraceStack.pop();
      braceDepth -= 1;
      maskedChars[i] = '}';
      strippedChars[i] = '}';
      i += 1;
      let chunk = '';
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          const esc = source[i + 1];
          chunk += esc;
          maskedChars[i] = ' ';
          strippedChars[i] = c;
          maskedChars[i + 1] = esc === '\n' ? '\n' : ' ';
          strippedChars[i + 1] = esc;
          i += 2;
          continue;
        }
        if (c === '$' && i + 1 < n && source[i + 1] === '{') {
          if (chunk) {
            literalTexts.push(chunk);
            recordDynamicPrefixFromChunk(chunk);
          }
          maskedChars[i] = '$';
          strippedChars[i] = '$';
          maskedChars[i + 1] = '{';
          strippedChars[i + 1] = '{';
          braceDepth += 1;
          templateBraceStack.push(braceDepth);
          i += 2;
          lastTokenType = 'punct';
          lastTokenValue = '{';
          break;
        }
        if (c === '`') {
          if (chunk) literalTexts.push(chunk);
          maskedChars[i] = '`';
          strippedChars[i] = '`';
          i += 1;
          lastTokenType = 'string';
          lastTokenValue = '`';
          break;
        }
        chunk += c;
        maskedChars[i] = c === '\n' ? '\n' : ' ';
        strippedChars[i] = c;
        i += 1;
      }
      continue;
    }

    // 6. Regex literal
    if (ch === '/' && canStartRegex()) {
      // Probe ahead to ensure closing `/` on the same line
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (source[j] === '[') {
          inClass = true;
        } else if (source[j] === ']') {
          inClass = false;
        } else if (source[j] === '/' && !inClass) {
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        maskedChars[i] = '/';
        strippedChars[i] = '/';
        for (let k = i + 1; k < j; k += 1) {
          maskedChars[k] = ' ';
          strippedChars[k] = source[k];
        }
        maskedChars[j] = '/';
        strippedChars[j] = '/';
        i = j + 1;
        while (i < n && /[a-z]/i.test(source[i])) {
          maskedChars[i] = source[i];
          strippedChars[i] = source[i];
          i += 1;
        }
        lastTokenType = 'string';
        lastTokenValue = '/';
        continue;
      }
    }

    // 7. Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      i += 1;
      continue;
    }

    // 8. Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(source[i])) {
        maskedChars[i] = source[i];
        strippedChars[i] = source[i];
        i += 1;
      }
      const word = source.slice(start, i);
      lastTokenType = REGEX_PRECEDING_KEYWORDS.has(word) ? 'keyword' : 'ident';
      lastTokenValue = word;
      continue;
    }

    // 9. Number
    if (ch >= '0' && ch <= '9') {
      const start = i;
      while (i < n && /[0-9a-zA-Z._]/.test(source[i])) {
        maskedChars[i] = source[i];
        strippedChars[i] = source[i];
        i += 1;
      }
      lastTokenType = 'number';
      lastTokenValue = source.slice(start, i);
      continue;
    }

    // 10. Punctuation & braces
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      maskedChars[i] = ch;
      strippedChars[i] = ch;
      maskedChars[i + 1] = next;
      strippedChars[i + 1] = next;
      lastTokenType = 'punct';
      lastTokenValue = ch + next;
      i += 2;
      continue;
    }

    maskedChars[i] = ch;
    strippedChars[i] = ch;
    lastTokenType = 'punct';
    lastTokenValue = ch;
    i += 1;
  }

  return {
    masked: maskedChars.join(''),
    commentStripped: strippedChars.join(''),
    strings,
    literalTexts,
    dynamicClassPrefixes,
  };
}

export function stripJsComments(source) {
  return maskJsSource(source).commentStripped;
}

function buildTopLevelDepthMap(masked) {
  const depths = new Int32Array(masked.length);
  let depth = 0;
  for (let i = 0; i < masked.length; i += 1) {
    depths[i] = depth;
    const ch = masked[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  return depths;
}

function parseNamedList(listText) {
  const entries = [];
  for (const rawPart of listText.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    if (asMatch) {
      entries.push({ imported: asMatch[1], local: asMatch[2] });
    } else if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      entries.push({ imported: part, local: part });
    }
  }
  return entries;
}

function parseDestructuredKeys(body) {
  const names = new Set();
  for (const rawPart of body.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.startsWith('...')) return '*';
    const keyMatch = /^([A-Za-z_$][\w$]*)\s*(?::|=|$)/.exec(part);
    if (keyMatch) {
      names.add(keyMatch[1]);
    } else {
      return '*';
    }
  }
  return names.size > 0 ? names : '*';
}

function parseDestructuredExportNames(pattern) {
  const names = [];
  const trimmed = pattern.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1);
    for (const rawPart of inner.split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      const clean = part.replace(/^\.\.\./, '').split('=')[0].trim();
      const colonIdx = clean.indexOf(':');
      const binding = (colonIdx >= 0 ? clean.slice(colonIdx + 1) : clean).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(binding)) {
        names.push(binding);
      }
    }
  } else if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    for (const rawPart of inner.split(',')) {
      const part = rawPart.trim().replace(/^\.\.\./, '').split('=')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(part)) {
        names.push(part);
      }
    }
  }
  return names;
}

/**
 * Parse static imports, dynamic import() calls, exports, and re-exports from a JS ESM module.
 */
export function parseEsmModule(source) {
  const { masked, strings } = maskJsSource(source);
  const depths = buildTopLevelDepthMap(masked);
  const lineAt = createLineLocator(masked);
  const imports = [];
  const exportsList = [];
  const importedLocalBindings = new Map(); // localName -> { specifier, importedName }

  const readSpecifier = (quoteOffset) => strings.get(quoteOffset) ?? null;

  // 1. Static imports (top-level only)
  // 1a. Side-effect import: import './foo.js';
  const sideEffectImportRe = /(?<![.\w$])import\s+(['"])/g;
  for (const m of masked.matchAll(sideEffectImportRe)) {
    if (depths[m.index] !== 0) continue;
    const quoteOffset = m.index + m[0].length - 1;
    const specifier = readSpecifier(quoteOffset);
    if (specifier !== null) {
      imports.push({ specifier, names: new Set(), isDynamic: false, isReExport: false });
    }
  }

  // 1b. Standard import with `from` clause: import ... from '...'
  const fromImportRe = /(?<![.\w$])import\s+([^;]+?)\s+from\s+(['"])/g;
  for (const m of masked.matchAll(fromImportRe)) {
    if (depths[m.index] !== 0) continue;
    const clause = m[1].trim();
    const quoteOffset = m.index + m[0].length - 1;
    const specifier = readSpecifier(quoteOffset);
    if (specifier === null) continue;

    let names = new Set();
    let isStar = false;

    const nsMatch = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (nsMatch) {
      isStar = true;
      importedLocalBindings.set(nsMatch[1], { specifier, importedName: '*' });
    }

    const braceMatch = /\{([\s\S]*?)\}/.exec(clause);
    if (braceMatch) {
      for (const entry of parseNamedList(braceMatch[1])) {
        names.add(entry.imported);
        importedLocalBindings.set(entry.local, { specifier, importedName: entry.imported });
      }
    }

    // Default import (leading identifier before comma or alone)
    const beforeSpec = clause.replace(/\{[\s\S]*?\}/g, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, '');
    const defaultMatch = /^\s*([A-Za-z_$][\w$]*)\s*,?\s*$/.exec(beforeSpec);
    if (defaultMatch) {
      names.add('default');
      importedLocalBindings.set(defaultMatch[1], { specifier, importedName: 'default' });
    }

    imports.push({
      specifier,
      names: isStar ? '*' : names,
      isDynamic: false,
      isReExport: false,
    });
  }

  // 2. Dynamic import(...) at any brace depth
  const dynamicImportRe = /(?<![.\w$])import\s*\(\s*(['"`])/g;
  for (const m of masked.matchAll(dynamicImportRe)) {
    const quoteOffset = m.index + m[0].length - 1;
    const specifier = readSpecifier(quoteOffset);
    if (specifier === null) continue;

    // Check immediately preceding destructuring: `const { a, b } = await import(...)`
    const lookbehindStart = Math.max(0, m.index - 240);
    const before = masked.slice(lookbehindStart, m.index);
    const destructMatch = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*await\s*$/.exec(before);
    const names = destructMatch ? parseDestructuredKeys(destructMatch[1]) : '*';

    imports.push({
      specifier,
      names,
      isDynamic: true,
      isReExport: false,
    });
  }

  // 3. Re-exports with `from`: export { ... } from '...' and export * [as ns] from '...'
  const reExportNamedRe = /(?<![.\w$])export\s*\{([^}]*)\}\s*from\s*(['"])/g;
  for (const m of masked.matchAll(reExportNamedRe)) {
    if (depths[m.index] !== 0) continue;
    const quoteOffset = m.index + m[0].length - 1;
    const specifier = readSpecifier(quoteOffset);
    if (specifier === null) continue;

    const line = lineAt(m.index);
    const importedNames = new Set();
    for (const entry of parseNamedList(m[1])) {
      importedNames.add(entry.imported);
      exportsList.push({
        name: entry.local,
        kind: 'reexport',
        localName: entry.imported,
        source: specifier,
        isReExport: true,
        line,
      });
    }
    imports.push({
      specifier,
      names: importedNames,
      isDynamic: false,
      isReExport: true,
    });
  }

  const reExportStarRe = /(?<![.\w$])export\s*\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s*(['"])/g;
  for (const m of masked.matchAll(reExportStarRe)) {
    if (depths[m.index] !== 0) continue;
    const quoteOffset = m.index + m[0].length - 1;
    const specifier = readSpecifier(quoteOffset);
    if (specifier === null) continue;

    const line = lineAt(m.index);
    imports.push({
      specifier,
      names: '*',
      isDynamic: false,
      isReExport: true,
    });
    if (m[1]) {
      exportsList.push({
        name: m[1],
        kind: 'reexport-ns',
        source: specifier,
        isReExport: true,
        line,
      });
    }
  }

  // 4. Local export list: export { a, b as c } (NOT followed by `from`)
  const localExportListRe = /(?<![.\w$])export\s*\{([^}]*)\}(?!\s*from\b)/g;
  for (const m of masked.matchAll(localExportListRe)) {
    if (depths[m.index] !== 0) continue;
    const line = lineAt(m.index);
    for (const entry of parseNamedList(m[1])) {
      const origin = importedLocalBindings.get(entry.imported);
      exportsList.push({
        name: entry.local,
        kind: origin ? 'reexport' : 'list',
        localName: entry.imported,
        source: origin ? origin.specifier : undefined,
        isReExport: Boolean(origin),
        line,
      });
    }
  }

  // 5. Export default
  const exportDefaultRe = /(?<![.\w$])export\s+default\b/g;
  for (const m of masked.matchAll(exportDefaultRe)) {
    if (depths[m.index] !== 0) continue;
    exportsList.push({
      name: 'default',
      kind: 'default',
      isReExport: false,
      line: lineAt(m.index),
    });
  }

  // 6. Export declarations: function, async function, function*, class, const/let/var
  const exportFuncClassRe =
    /(?<![.\w$])export\s+(?:(?:async\s+)?function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of masked.matchAll(exportFuncClassRe)) {
    if (depths[m.index] !== 0) continue;
    exportsList.push({
      name: m[1],
      kind: 'declaration',
      isReExport: false,
      line: lineAt(m.index),
    });
  }

  const exportVarRe =
    /(?<![.\w$])export\s+(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)/g;
  for (const m of masked.matchAll(exportVarRe)) {
    if (depths[m.index] !== 0) continue;
    const line = lineAt(m.index);
    const target = m[1].trim();
    if (target.startsWith('{') || target.startsWith('[')) {
      for (const name of parseDestructuredExportNames(target)) {
        exportsList.push({ name, kind: 'declaration', isReExport: false, line });
      }
    } else {
      exportsList.push({ name: target, kind: 'declaration', isReExport: false, line });
    }
  }

  return { imports, exports: exportsList };
}

function resolveRelativeModule(rootDir, fromRelPath, specifier) {
  if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
    return null;
  }
  // Strip query string / hash if present
  const cleanSpec = specifier.split(/[?#]/)[0];
  const fromAbs = path.join(rootDir, fromRelPath);
  const candidate = path.resolve(path.dirname(fromAbs), cleanSpec);
  const rel = toPosixPath(path.relative(rootDir, candidate));
  if (rel.startsWith('..')) return null;

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return rel;
  }
  for (const ext of ['.js', '.mjs']) {
    if (fs.existsSync(candidate + ext) && fs.statSync(candidate + ext).isFile()) {
      return rel + ext;
    }
  }
  for (const idx of ['index.js', 'index.mjs']) {
    const idxPath = path.join(candidate, idx);
    if (fs.existsSync(idxPath) && fs.statSync(idxPath).isFile()) {
      return toPosixPath(path.relative(rootDir, idxPath));
    }
  }
  return null;
}

/**
 * Analyze the ESM import/export graph starting from declared roots.
 */
export function analyzeEsmGraph({
  rootDir,
  roots = DEFAULT_ESM_ROOTS,
  scanDirs = DEFAULT_ESM_SCAN_DIRS,
  facadeFiles = DEFAULT_FACADE_FILES,
  includeTestRoots = true,
} = {}) {
  const absRoot = path.resolve(rootDir);
  const scannedSet = new Set();
  for (const dir of scanDirs) {
    const absDir = path.join(absRoot, dir);
    for (const file of walkFiles(absDir, new Set(['.js', '.mjs']))) {
      scannedSet.add(toPosixPath(path.relative(absRoot, file)));
    }
  }

  const rootSet = new Set();
  for (const r of roots) {
    const norm = toPosixPath(r);
    if (fs.existsSync(path.join(absRoot, norm))) {
      rootSet.add(norm);
      scannedSet.add(norm);
    }
  }

  if (includeTestRoots) {
    const testDir = path.join(absRoot, 'test');
    if (fs.existsSync(testDir)) {
      for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.test.js')) {
          const rel = `test/${entry.name}`;
          rootSet.add(rel);
          scannedSet.add(rel);
        }
      }
    }
  }

  const facadeSet = new Set(facadeFiles.map(toPosixPath));
  const scannedFiles = Array.from(scannedSet).sort();
  const parsedByFile = new Map();

  for (const rel of scannedFiles) {
    const src = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    parsedByFile.set(rel, parseEsmModule(src));
  }

  // BFS reachability from roots
  const reachableSet = new Set();
  const queue = Array.from(rootSet);
  for (const r of queue) reachableSet.add(r);

  while (queue.length > 0) {
    const current = queue.shift();
    const parsed = parsedByFile.get(current);
    if (!parsed) continue;
    for (const imp of parsed.imports) {
      const target = resolveRelativeModule(absRoot, current, imp.specifier);
      if (!target) continue;
      if (!reachableSet.has(target)) {
        reachableSet.add(target);
        if (!parsedByFile.has(target) && fs.existsSync(path.join(absRoot, target))) {
          parsedByFile.set(target, parseEsmModule(fs.readFileSync(path.join(absRoot, target), 'utf8')));
        }
        queue.push(target);
      }
    }
  }

  const orphanFiles = scannedFiles.filter((f) => !reachableSet.has(f));

  // Collect imported symbols across all reachable modules
  const usedExportsByFile = new Map(); // rel -> Set<string> | '*'
  const markUsed = (target, names) => {
    const existing = usedExportsByFile.get(target);
    if (existing === '*') return;
    if (names === '*') {
      usedExportsByFile.set(target, '*');
      return;
    }
    const set = existing || new Set();
    for (const name of names) set.add(name);
    usedExportsByFile.set(target, set);
  };

  for (const rel of reachableSet) {
    const parsed = parsedByFile.get(rel);
    if (!parsed) continue;
    for (const imp of parsed.imports) {
      const target = resolveRelativeModule(absRoot, rel, imp.specifier);
      if (!target) continue;
      markUsed(target, imp.names);
    }
  }

  // Check unused exports on reachable scanned files
  const unusedExports = [];
  for (const rel of scannedFiles) {
    if (!reachableSet.has(rel)) continue;
    if (rootSet.has(rel)) continue;
    const parsed = parsedByFile.get(rel);
    if (!parsed || parsed.exports.length === 0) continue;

    const used = usedExportsByFile.get(rel);
    if (used === '*') continue;

    const isFacade = facadeSet.has(rel);
    const seenExportNames = new Set();
    for (const exp of parsed.exports) {
      if (seenExportNames.has(exp.name)) continue;
      seenExportNames.add(exp.name);

      // Intentional backward-compatible facade re-exports are exempt
      if (isFacade && exp.isReExport) continue;

      if (!used || !used.has(exp.name)) {
        unusedExports.push({
          file: rel,
          name: exp.name,
          kind: exp.kind,
          line: exp.line,
        });
      }
    }
  }

  return {
    scannedFiles,
    roots: Array.from(rootSet).sort(),
    reachableFiles: Array.from(reachableSet).sort(),
    orphanFiles,
    unusedExports,
    moduleCount: scannedFiles.length,
  };
}

/**
 * Strip CSS block comments while preserving line breaks for accurate line numbers.
 */
function stripCssComments(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function skipBalancedBlock(text, openBraceIdx) {
  const n = text.length;
  let i = openBraceIdx + 1;
  let depth = 1;
  while (i < n && depth > 0) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  return i;
}

function sanitizeSelectorPrelude(prelude) {
  // Remove quoted strings and attribute selectors [...] so `#` or `.` inside them are ignored
  let out = '';
  let i = 0;
  const n = prelude.length;
  let bracketDepth = 0;
  while (i < n) {
    const ch = prelude[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n) {
        if (prelude[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (prelude[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      out += ' ';
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      out += ' ';
      i += 1;
      continue;
    }
    if (bracketDepth > 0) {
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Strip non-selector pseudo-function arguments (:nth-child(...), :lang(...), etc.)
  return out.replace(
    /:(?:nth-[a-z-]+|lang|dir|state)\([^)]*\)/gi,
    (m) => m.replace(/[^\n]/g, ' ')
  );
}

/**
 * Extract all `.class` and `#id` tokens strictly from CSS rule selector preludes.
 * Ignores `@keyframes`, `@font-face`, `@property`, hex colors, and declaration bodies,
 * while descending into `@media`, `@supports`, `@container`, `@layer`, and `@scope`.
 */
export function extractCssSelectors(cssText) {
  const clean = stripCssComments(cssText);
  const lineAt = createLineLocator(clean);
  const n = clean.length;
  const selectorsMap = new Map(); // token -> { token, kind, name, lines: Set<number> }
  const atNameRe = /@([A-Za-z_-][A-Za-z0-9_-]*)/y;

  const recordPrelude = (prelude, startOffset) => {
    const sanitized = sanitizeSelectorPrelude(prelude);
    const tokenRe = /([.#])([A-Za-z_-][A-Za-z0-9_-]*)/g;
    for (const m of sanitized.matchAll(tokenRe)) {
      const prefix = m[1];
      const name = m[2];
      // Ignore numeric-only or invalid tokens (e.g. accidental decimal fragments)
      if (!name || /^-?\d/.test(name)) continue;
      const token = `${prefix}${name}`;
      const line = lineAt(startOffset + m.index);
      let entry = selectorsMap.get(token);
      if (!entry) {
        entry = {
          token,
          kind: prefix === '.' ? 'class' : 'id',
          name,
          lines: new Set(),
        };
        selectorsMap.set(token, entry);
      }
      entry.lines.add(line);
    }
  };

  let i = 0;
  let preludeStart = 0;
  while (i < n) {
    // Skip leading whitespace / stray closing braces from grouping at-rules
    while (i < n && (clean[i] === ' ' || clean[i] === '\t' || clean[i] === '\r' || clean[i] === '\n' || clean[i] === '}')) {
      i += 1;
    }
    if (i >= n) break;

    preludeStart = i;

    // At-rule handling
    if (clean[i] === '@') {
      atNameRe.lastIndex = i;
      const atMatch = atNameRe.exec(clean);
      const atName = atMatch ? atMatch[1].toLowerCase() : '';
      // Find first `;` or `{`
      let j = i;
      while (j < n && clean[j] !== '{' && clean[j] !== ';') {
        if (clean[j] === '"' || clean[j] === "'") {
          const q = clean[j];
          j += 1;
          while (j < n) {
            if (clean[j] === '\\' && j + 1 < n) {
              j += 2;
              continue;
            }
            if (clean[j] === q) {
              j += 1;
              break;
            }
            j += 1;
          }
          continue;
        }
        j += 1;
      }
      if (j >= n) break;
      if (clean[j] === ';') {
        i = j + 1;
        continue;
      }
      // clean[j] === '{'
      if (SKIP_AT_RULES.has(atName)) {
        i = skipBalancedBlock(clean, j);
        continue;
      }
      if (GROUPING_AT_RULES.has(atName)) {
        // Descend into grouping block
        i = j + 1;
        continue;
      }
      // Unknown at-rule with block: skip safely
      i = skipBalancedBlock(clean, j);
      continue;
    }

    // Normal style rule prelude: scan until `{` (or `;` recovery)
    let j = i;
    while (j < n && clean[j] !== '{' && clean[j] !== ';' && clean[j] !== '}') {
      if (clean[j] === '"' || clean[j] === "'") {
        const q = clean[j];
        j += 1;
        while (j < n) {
          if (clean[j] === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (clean[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        continue;
      }
      j += 1;
    }
    if (j >= n) break;
    if (clean[j] === '{') {
      const prelude = clean.slice(preludeStart, j);
      recordPrelude(prelude, preludeStart);
      i = skipBalancedBlock(clean, j);
    } else {
      i = j + 1;
    }
  }

  return Array.from(selectorsMap.values())
    .map((entry) => ({
      token: entry.token,
      kind: entry.kind,
      name: entry.name,
      lines: Array.from(entry.lines).sort((a, b) => a - b),
    }))
    .sort((a, b) => a.token.localeCompare(b.token));
}

function collectCorpusTokens(rootDir, corpusPaths) {
  const tokenSet = new Set();
  const detectedPrefixes = new Set();
  const identRe = /[A-Za-z_-][A-Za-z0-9_-]*/g;

  const addTokensFromText = (text) => {
    const matches = text.match(identRe);
    if (!matches) return;
    for (let i = 0; i < matches.length; i += 1) {
      tokenSet.add(matches[i]);
    }
  };

  for (const rel of corpusPaths) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const raw = fs.readFileSync(abs, 'utf8');
    const ext = path.extname(abs).toLowerCase();

    if (ext === '.html') {
      // Strip HTML comments before tokenizing
      const noComments = raw.replace(/<!--[\s\S]*?-->/g, ' ');
      addTokensFromText(noComments);
    } else if ((ext === '.js' || ext === '.mjs') && rel.startsWith('test/')) {
      // In test files, also capture regex assertions like /\\.btn-success\\s*\\{/
      const { commentStripped, dynamicClassPrefixes } = maskJsSource(raw);
      addTokensFromText(commentStripped);
      for (const prefix of dynamicClassPrefixes) detectedPrefixes.add(prefix);
    } else if ((ext === '.js' || ext === '.mjs') && !rel.startsWith('public/vendor/')) {
      // Tokenize JS string and template literal contents (excluding comments)
      const { literalTexts, dynamicClassPrefixes } = maskJsSource(raw);
      for (const chunk of literalTexts) {
        addTokensFromText(chunk);
      }
      for (const prefix of dynamicClassPrefixes) detectedPrefixes.add(prefix);
    } else {
      // Vendor CSS/JS files (e.g. xterm.css, xterm.mjs)
      addTokensFromText(raw);
    }
  }

  return { tokenSet, detectedPrefixes };
}

export function discoverDefaultCssCorpus(rootDir) {
  const absRoot = path.resolve(rootDir);
  const paths = [];

  if (fs.existsSync(path.join(absRoot, 'public/index.html'))) {
    paths.push('public/index.html');
  }
  for (const file of walkFiles(path.join(absRoot, 'public/js'), new Set(['.js', '.mjs']))) {
    paths.push(toPosixPath(path.relative(absRoot, file)));
  }
  for (const file of walkFiles(
    path.join(absRoot, 'public/vendor'),
    new Set(['.css', '.js', '.mjs'])
  )) {
    paths.push(toPosixPath(path.relative(absRoot, file)));
  }
  const testDir = path.join(absRoot, 'test');
  if (fs.existsSync(testDir)) {
    for (const entry of fs.readdirSync(testDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.test.js')) {
        paths.push(`test/${entry.name}`);
      }
    }
  }

  return paths.sort();
}

/**
 * Cross-reference CSS class and ID selectors against HTML, Vanilla JS, vendor, and test files
 * with explicit dynamic-prefix safelisting.
 */
export function analyzeCssSelectors({
  rootDir,
  cssPath = DEFAULT_CSS_PATH,
  corpusPaths = null,
  dynamicPrefixes = DEFAULT_CSS_DYNAMIC_PREFIXES,
} = {}) {
  const absRoot = path.resolve(rootDir);
  const absCss = path.join(absRoot, cssPath);
  if (!fs.existsSync(absCss)) {
    return {
      cssPath: toPosixPath(cssPath),
      totalSelectors: 0,
      safelistedCount: 0,
      referencedCount: 0,
      orphanSelectors: [],
    };
  }

  const cssText = fs.readFileSync(absCss, 'utf8');
  const selectors = extractCssSelectors(cssText);
  const resolvedCorpus = corpusPaths ? corpusPaths.map(toPosixPath) : discoverDefaultCssCorpus(absRoot);
  const { tokenSet, detectedPrefixes } = collectCorpusTokens(absRoot, resolvedCorpus);
  const allDynamicPrefixes = Array.from(new Set([...dynamicPrefixes, ...detectedPrefixes]));

  let safelistedCount = 0;
  let referencedCount = 0;
  const orphanSelectors = [];

  for (const sel of selectors) {
    if (
      sel.kind === 'class' &&
      allDynamicPrefixes.some((prefix) => sel.name.startsWith(prefix))
    ) {
      safelistedCount += 1;
      continue;
    }
    if (tokenSet.has(sel.name)) {
      referencedCount += 1;
      continue;
    }
    orphanSelectors.push(sel);
  }

  return {
    cssPath: toPosixPath(cssPath),
    totalSelectors: selectors.length,
    safelistedCount,
    referencedCount,
    orphanSelectors,
  };
}

export function runAudit({
  rootDir = process.cwd(),
  esm = {},
  css = {},
} = {}) {
  const absRoot = path.resolve(rootDir);
  const esmResult = analyzeEsmGraph({ rootDir: absRoot, ...esm });
  const cssResult = analyzeCssSelectors({ rootDir: absRoot, ...css });
  const ok =
    esmResult.orphanFiles.length === 0 &&
    esmResult.unusedExports.length === 0 &&
    cssResult.orphanSelectors.length === 0;

  return {
    ok,
    esm: esmResult,
    css: cssResult,
  };
}

function formatTextReport(report) {
  const lines = [];
  lines.push(
    `ESM Audit: ${report.esm.moduleCount} files scanned, ${report.esm.roots.length} roots, ` +
      `${report.esm.orphanFiles.length} orphan file(s), ${report.esm.unusedExports.length} unused export(s)`
  );
  if (report.esm.orphanFiles.length > 0) {
    lines.push('  Orphan ESM files:');
    for (const file of report.esm.orphanFiles) {
      lines.push(`    - ${file}`);
    }
  }
  if (report.esm.unusedExports.length > 0) {
    lines.push('  Unused ESM exports:');
    for (const exp of report.esm.unusedExports) {
      lines.push(`    - ${exp.file}:${exp.line} export ${exp.name} (${exp.kind})`);
    }
  }

  lines.push(
    `CSS Audit (${report.css.cssPath}): ${report.css.totalSelectors} selectors ` +
      `(${report.css.referencedCount} referenced, ${report.css.safelistedCount} safelisted, ` +
      `${report.css.orphanSelectors.length} orphan)`
  );
  if (report.css.orphanSelectors.length > 0) {
    lines.push('  Orphan CSS selectors:');
    for (const sel of report.css.orphanSelectors) {
      const lineList = sel.lines.slice(0, 5).join(', ') + (sel.lines.length > 5 ? ', ...' : '');
      lines.push(`    - ${sel.token} (lines ${lineList})`);
    }
  }

  lines.push(report.ok ? 'Audit passed: zero unused files, exports, or CSS selectors.' : 'Audit found unused symbols.');
  return lines.join('\n');
}

function main() {
  const args = new Set(process.argv.slice(2));
  const jsonOutput = args.has('--json');
  const report = runAudit({ rootDir: process.cwd() });

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatTextReport(report)}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
