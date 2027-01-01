import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Zero-Dependency Static JS/ESM Code-Symbol Indexer & QA Tree Joiner (FEAT-116).
 *
 * - Extracts static JS/ESM imports, re-exports, and exported symbols (functions,
 *   classes, variables, default exports) using a linear-time comment-stripping pass.
 * - Emits `graph_nodes` (`kind: 'code'` with `metadata.nodeType: 'code_file' | 'symbol'`)
 *   and `graph_edges` (`imports`, `exports_symbol`) with provenance `'code_graph'`.
 * - Joins code_file nodes directly with persisted `qa_project_state.tree_snapshot`
 *   (`codePaths`, `routes`) in Postgres to create `qa_covers_code` edges without
 *   re-reading `.handoff/qa.json` from disk.
 */

export const CODE_GRAPH_PROVENANCE = 'code_graph';
export const QA_TREE_JOIN_PROVENANCE = 'qa_tree_join';

const CODE_GRAPH_EDGE_WEIGHTS = Object.freeze({
  imports: 1.1,
  exports_symbol: 1.0,
  qa_covers_code: 1.3,
});

const SUPPORTED_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const RESOLVE_SUFFIXES = Object.freeze([
  '',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
  '/index.ts',
  '/index.tsx',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.handoff-logs',
  '.obsidian',
  '.next',
  '.nuxt',
  '.cache',
  'dist',
  'build',
  'coverage',
  'vendor',
  'tmp',
]);

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function normalizeRepoRelPath(rawPath) {
  const input = String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '');
  if (!input || input.startsWith('/') || input.includes('\0')) return '';
  const parts = input.split('/');
  const clean = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') return '';
    clean.push(part);
  }
  return clean.join('/');
}

export function makeCodeFileNodeId(project, relPath) {
  const cleanRel = normalizeRepoRelPath(relPath);
  if (!cleanRel) return '';
  const cleanProject = String(project || '').trim();
  return cleanProject ? `code:${cleanProject}:${cleanRel}` : `code:${cleanRel}`;
}

export function makeCodeSymbolNodeId(project, relPath, symbolName) {
  const fileId = makeCodeFileNodeId(project, relPath);
  const sym = String(symbolName || '').trim();
  if (!fileId || !sym) return '';
  return `${fileId}#${sym}`;
}

export function makeQaNodeId(project, moduleId, featureId = '') {
  const cleanProject = String(project || '').trim();
  const cleanMod = String(moduleId || '').trim();
  const cleanFeat = String(featureId || '').trim();
  if (!cleanMod) return '';
  const prefix = cleanProject ? `qa:${cleanProject}:` : 'qa:';
  return cleanFeat ? `${prefix}${cleanMod}/${cleanFeat}` : `${prefix}${cleanMod}`;
}

/**
 * Linear-time comment stripper that preserves string literals and newlines
 * so line-oriented static import/export scans ignore commented-out code.
 */
function stripJsComments(source) {
  const src = String(source ?? '');
  const len = src.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    // Single-quoted or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }

    // Template literal (preserve newlines, avoid stripping // inside backticks)
    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === '`') break;
      }
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len) {
        if (src[i] === '*' && i + 1 < len && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function parseNamedExportList(rawList) {
  const names = [];
  const items = String(rawList || '').split(',');
  for (const item of items) {
    const cleaned = item
      .replace(/^type\s+/, '')
      .trim();
    if (!cleaned) continue;
    const asMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (asMatch) {
      names.push({ name: asMatch[2], local: asMatch[1], kind: 'named' });
    } else if (IDENT_RE.test(cleaned)) {
      names.push({ name: cleaned, local: cleaned, kind: 'named' });
    }
  }
  return names;
}

/**
 * Extract static JS/ESM imports and exported symbols from a single source string.
 */
export function extractJsModuleSymbols(source, { relPath = '' } = {}) {
  const raw = String(source ?? '');
  const stripped = stripJsComments(raw);
  const imports = [];
  const seenImports = new Set();
  const exportsList = [];
  const seenExports = new Set();

  const addImport = (specifier, kind = 'esm') => {
    const spec = String(specifier || '').trim();
    if (!spec || seenImports.has(spec)) return;
    seenImports.add(spec);
    imports.push({ specifier: spec, kind });
  };

  const addExport = (name, kind = 'value') => {
    const clean = String(name || '').trim();
    if (!clean || seenExports.has(clean)) return;
    seenExports.add(clean);
    exportsList.push({ name: clean, kind });
  };

  // 1. Static ESM imports: `import ... from 'x'` and side-effect `import 'x'`
  const importFromRe =
    /(?:^|[;\n])\s*import\s+(?:type\s+)?[\s\S]{0,600}?\bfrom\s*['"]([^'"\r\n]+)['"]/g;
  let m;
  while ((m = importFromRe.exec(stripped)) !== null) {
    addImport(m[1], 'esm');
  }

  const sideEffectImportRe = /(?:^|[;\n])\s*import\s*['"]([^'"\r\n]+)['"]/g;
  while ((m = sideEffectImportRe.exec(stripped)) !== null) {
    addImport(m[1], 'side_effect');
  }

  // 2. Re-exports: `export { a, b as c } from 'x'` / `export * [as ns] from 'x'`
  const reExportNamedRe =
    /(?:^|[;\n])\s*export\s+(?:type\s+)?\{([^}]{0,1200})\}\s*from\s*['"]([^'"\r\n]+)['"]/g;
  while ((m = reExportNamedRe.exec(stripped)) !== null) {
    addImport(m[2], 'reexport');
    for (const sym of parseNamedExportList(m[1])) {
      addExport(sym.name, 'reexport');
    }
  }

  const reExportStarRe =
    /(?:^|[;\n])\s*export\s+\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s*['"]([^'"\r\n]+)['"]/g;
  while ((m = reExportStarRe.exec(stripped)) !== null) {
    addImport(m[2], 'reexport_star');
    if (m[1]) addExport(m[1], 'namespace');
  }

  // 3. Static dynamic imports and CJS require()
  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
  while ((m = dynamicImportRe.exec(stripped)) !== null) {
    addImport(m[1], 'dynamic');
  }

  const requireRe = /\brequire\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
  while ((m = requireRe.exec(stripped)) !== null) {
    addImport(m[1], 'cjs');
  }

  // 4. Direct exported declarations
  const exportFuncRe =
    /(?:^|[;\n])\s*export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  while ((m = exportFuncRe.exec(stripped)) !== null) {
    addExport(m[1], 'function');
  }

  const exportClassRe = /(?:^|[;\n])\s*export\s+(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  while ((m = exportClassRe.exec(stripped)) !== null) {
    addExport(m[1], 'class');
  }

  const exportVarRe =
    /(?:^|[;\n])\s*export\s+(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  while ((m = exportVarRe.exec(stripped)) !== null) {
    addExport(m[2], m[1]);
  }

  // Destructured variable exports: `export const { a, b } = ...`
  const exportDestructRe =
    /(?:^|[;\n])\s*export\s+(?:const|let|var)\s*\{([^}]{0,400})\}\s*=/g;
  while ((m = exportDestructRe.exec(stripped)) !== null) {
    for (const part of m[1].split(',')) {
      const clean = part.trim();
      if (!clean) continue;
      const renamed = clean.match(/^[A-Za-z_$][A-Za-z0-9_$]*\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/);
      const name = renamed ? renamed[1] : clean.split(/\s*=/)[0].trim();
      if (IDENT_RE.test(name)) addExport(name, 'const');
    }
  }

  // Local named exports: `export { a, b as c }` (not followed by `from`)
  const localNamedExportRe =
    /(?:^|[;\n])\s*export\s+(?:type\s+)?\{([^}]{0,1200})\}(?!\s*from\b)/g;
  while ((m = localNamedExportRe.exec(stripped)) !== null) {
    for (const sym of parseNamedExportList(m[1])) {
      addExport(sym.name, 'named');
    }
  }

  // Default exports
  const exportDefaultNamedRe =
    /(?:^|[;\n])\s*export\s+default\s+(?:async\s+)?(function|class)\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  let foundNamedDefault = false;
  while ((m = exportDefaultNamedRe.exec(stripped)) !== null) {
    foundNamedDefault = true;
    addExport(m[2], `default_${m[1]}`);
    addExport('default', `default_${m[1]}`);
  }
  if (!foundNamedDefault && /(?:^|[;\n])\s*export\s+default\b/.test(stripped)) {
    addExport('default', 'default');
  }

  return {
    relPath: normalizeRepoRelPath(relPath),
    contentSha: sha256(raw),
    imports,
    exports: exportsList,
  };
}

/**
 * Resolve a relative JS/ESM import specifier from `fromRelPath` against a set of
 * known repository relative file paths.
 */
function resolveRelativeImport(fromRelPath, specifier, knownRelPathsSet) {
  const spec = String(specifier || '').trim();
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..')) {
    return '';
  }
  const cleanFrom = normalizeRepoRelPath(fromRelPath);
  const baseDir = cleanFrom ? path.posix.dirname(cleanFrom) : '.';
  const joined = path.posix.normalize(path.posix.join(baseDir === '.' ? '' : baseDir, spec));
  if (!joined || joined.startsWith('..') || joined.startsWith('/')) return '';

  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = normalizeRepoRelPath(`${joined}${suffix}`);
    if (candidate && knownRelPathsSet.has(candidate)) {
      return candidate;
    }
  }
  return '';
}

function walkRepoJsFiles(repoRoot, { fsImpl = fs, maxFiles = DEFAULT_MAX_FILES } = {}) {
  const results = [];
  const rootAbs = path.resolve(repoRoot);
  if (!fsImpl.existsSync(rootAbs)) return results;

  const stack = [''];
  while (stack.length > 0 && results.length < maxFiles) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootAbs, relDir) : rootAbs;
    let entries;
    try {
      entries = fsImpl.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry?.name) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        stack.push(childRel);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
        results.push(childRel);
        if (results.length >= maxFiles) break;
      }
    }
  }
  results.sort();
  return results;
}

/**
 * Index a local repository's JS/ESM files into `code_file` + `symbol` graph nodes
 * and `imports` + `exports_symbol` graph edges.
 */
export function buildRepoCodeGraph({
  repoRoot,
  project = '',
  files = null,
  fsImpl = fs,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
} = {}) {
  const cleanProject = String(project || '').trim();
  const rootAbs = repoRoot ? path.resolve(repoRoot) : '';

  // Support either live filesystem scanning or pre-supplied `{ [relPath]: source }` map (for fast unit tests)
  const fileContents = new Map();
  if (files && typeof files === 'object' && !Array.isArray(files)) {
    for (const [rawRel, content] of Object.entries(files)) {
      const rel = normalizeRepoRelPath(rawRel);
      if (!rel) continue;
      fileContents.set(rel, String(content ?? ''));
    }
  } else if (rootAbs) {
    const relPaths = walkRepoJsFiles(rootAbs, { fsImpl, maxFiles });
    for (const rel of relPaths) {
      const abs = path.join(rootAbs, rel);
      try {
        const stat = fsImpl.statSync(abs);
        if (!stat.isFile() || stat.size > maxFileBytes) continue;
        fileContents.set(rel, fsImpl.readFileSync(abs, 'utf8'));
      } catch {
        // Skip unreadable files
      }
    }
  }

  const knownPaths = new Set(fileContents.keys());
  const parsedByPath = new Map();
  for (const [rel, source] of fileContents.entries()) {
    parsedByPath.set(rel, extractJsModuleSymbols(source, { relPath: rel }));
  }

  const nodes = [];
  const edges = [];
  const seenEdgeKeys = new Set();

  const pushEdge = (srcId, dstId, relType, weight) => {
    if (!srcId || !dstId || srcId === dstId) return;
    const key = `${srcId}::${dstId}::${relType}`;
    if (seenEdgeKeys.has(key)) return;
    seenEdgeKeys.add(key);
    edges.push({
      src_id: srcId,
      dst_id: dstId,
      rel_type: relType,
      weight,
      provenance: CODE_GRAPH_PROVENANCE,
    });
  };

  let codeFileCount = 0;
  let symbolCount = 0;
  let importEdgeCount = 0;
  let exportEdgeCount = 0;

  for (const [rel, parsed] of parsedByPath.entries()) {
    const fileNodeId = makeCodeFileNodeId(cleanProject, rel);
    const resolvedImports = [];
    const externalImports = [];

    for (const imp of parsed.imports) {
      const targetRel = resolveRelativeImport(rel, imp.specifier, knownPaths);
      if (targetRel) {
        resolvedImports.push(targetRel);
      } else {
        externalImports.push(imp.specifier);
      }
    }

    const exportNames = parsed.exports.map((e) => e.name);
    const excerptParts = [rel];
    if (exportNames.length > 0) {
      excerptParts.push(`exports: ${exportNames.slice(0, 30).join(', ')}`);
    }
    if (resolvedImports.length > 0) {
      excerptParts.push(`imports: ${resolvedImports.slice(0, 20).join(', ')}`);
    }

    nodes.push({
      id: fileNodeId,
      kind: 'code',
      project: cleanProject,
      title: rel,
      path: rel,
      content_sha: parsed.contentSha,
      body_excerpt: excerptParts.join(' | ').slice(0, 600),
      metadata: {
        nodeType: 'code_file',
        exports: exportNames.slice(0, 100),
        imports: resolvedImports.slice(0, 100),
        externalImports: externalImports.slice(0, 50),
      },
    });
    codeFileCount += 1;

    for (const targetRel of resolvedImports) {
      const targetNodeId = makeCodeFileNodeId(cleanProject, targetRel);
      const before = edges.length;
      pushEdge(fileNodeId, targetNodeId, 'imports', CODE_GRAPH_EDGE_WEIGHTS.imports);
      if (edges.length > before) importEdgeCount += 1;
    }

    for (const sym of parsed.exports) {
      const symNodeId = makeCodeSymbolNodeId(cleanProject, rel, sym.name);
      nodes.push({
        id: symNodeId,
        kind: 'code',
        project: cleanProject,
        title: sym.name,
        path: rel,
        content_sha: parsed.contentSha,
        body_excerpt: `${sym.kind} ${sym.name} exported from ${rel}`,
        metadata: {
          nodeType: 'symbol',
          symbolKind: sym.kind,
          filePath: rel,
          fileNodeId,
        },
      });
      symbolCount += 1;

      const before = edges.length;
      pushEdge(fileNodeId, symNodeId, 'exports_symbol', CODE_GRAPH_EDGE_WEIGHTS.exports_symbol);
      if (edges.length > before) exportEdgeCount += 1;
    }
  }

  return {
    project: cleanProject,
    codeFilePaths: Array.from(knownPaths).sort(),
    nodes,
    edges,
    stats: {
      codeFileCount,
      symbolCount,
      importEdgeCount,
      exportEdgeCount,
    },
  };
}

function normalizeCodePathMatcher(rawPath) {
  const clean = normalizeRepoRelPath(rawPath);
  if (!clean) return '';
  return clean.replace(/\/\*+$/, '');
}

function matchesCodePathPattern(filePath, pattern) {
  if (!filePath || !pattern) return false;
  if (filePath === pattern) return true;
  if (filePath.startsWith(`${pattern}/`)) return true;
  return false;
}

/**
 * Join persisted `qa_project_state.tree_snapshot` (`codePaths`, `routes`) with a project's
 * indexed `code_file` paths in Postgres to build QA nodes and `qa_covers_code` edges.
 * Never reads `.handoff/qa.json` from disk.
 */
export function buildQaCodeCoverageGraph({
  project = '',
  treeSnapshot = null,
  codeFilePaths = [],
} = {}) {
  const cleanProject = String(project || '').trim();
  const modules = Array.isArray(treeSnapshot?.modules) ? treeSnapshot.modules : [];
  if (!cleanProject || modules.length === 0) {
    return {
      project: cleanProject,
      qaNodes: [],
      qaEdges: [],
      matchedCodePaths: [],
    };
  }

  const normalizedFiles = Array.from(
    new Set((codeFilePaths || []).map((p) => normalizeRepoRelPath(p)).filter(Boolean))
  ).sort();

  const qaNodes = [];
  const qaEdges = [];
  const seenEdges = new Set();
  const matchedCodePathSet = new Set();

  const linkQaToCodePaths = (qaNodeId, rawCodePaths = []) => {
    const patterns = Array.from(
      new Set((Array.isArray(rawCodePaths) ? rawCodePaths : []).map(normalizeCodePathMatcher).filter(Boolean))
    );
    if (patterns.length === 0) return [];

    const covered = [];
    for (const pattern of patterns) {
      let matchedAnyIndexed = false;
      for (const filePath of normalizedFiles) {
        if (matchesCodePathPattern(filePath, pattern)) {
          matchedAnyIndexed = true;
          const dstId = makeCodeFileNodeId(cleanProject, filePath);
          const key = `${qaNodeId}::${dstId}::qa_covers_code`;
          if (!seenEdges.has(key)) {
            seenEdges.add(key);
            qaEdges.push({
              src_id: qaNodeId,
              dst_id: dstId,
              rel_type: 'qa_covers_code',
              weight: CODE_GRAPH_EDGE_WEIGHTS.qa_covers_code,
              provenance: QA_TREE_JOIN_PROVENANCE,
            });
          }
          matchedCodePathSet.add(filePath);
          covered.push(filePath);
        }
      }
      // If tree_snapshot references a concrete code file path not yet in normalizedFiles (e.g. non-JS HTML/CSS),
      // still match if it matches an indexed path; do not fabricate phantom edges for unmatched directories.
      if (!matchedAnyIndexed && /\.[a-z0-9]+$/i.test(pattern) && normalizedFiles.includes(pattern)) {
        const dstId = makeCodeFileNodeId(cleanProject, pattern);
        const key = `${qaNodeId}::${dstId}::qa_covers_code`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          qaEdges.push({
            src_id: qaNodeId,
            dst_id: dstId,
            rel_type: 'qa_covers_code',
            weight: CODE_GRAPH_EDGE_WEIGHTS.qa_covers_code,
            provenance: QA_TREE_JOIN_PROVENANCE,
          });
        }
        matchedCodePathSet.add(pattern);
        covered.push(pattern);
      }
    }
    return covered;
  };

  for (const mod of modules) {
    if (!mod || typeof mod !== 'object' || !mod.id) continue;
    const modId = String(mod.id).trim();
    const modNodeId = makeQaNodeId(cleanProject, modId);
    const modRoutes = Array.isArray(mod.routes) ? mod.routes.map(String).filter(Boolean) : [];
    const modCodePaths = Array.isArray(mod.codePaths) ? mod.codePaths.map(String).filter(Boolean) : [];

    const modCovered = linkQaToCodePaths(modNodeId, modCodePaths);
    qaNodes.push({
      id: modNodeId,
      kind: 'code',
      project: cleanProject,
      title: String(mod.name || modId).trim(),
      path: modId,
      content_sha: sha256(JSON.stringify({ id: modId, codePaths: modCodePaths, routes: modRoutes })),
      body_excerpt: [
        String(mod.description || '').trim(),
        modRoutes.length > 0 ? `routes: ${modRoutes.join(', ')}` : '',
        modCodePaths.length > 0 ? `codePaths: ${modCodePaths.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' | ')
        .slice(0, 600),
      metadata: {
        nodeType: 'qa_module',
        moduleId: modId,
        domain: String(mod.domain || '').trim(),
        surface: String(mod.surface || '').trim(),
        risk: String(mod.risk || '').trim(),
        routes: modRoutes,
        codePaths: modCodePaths,
        coveredCodeCount: modCovered.length,
      },
    });

    const features = Array.isArray(mod.features) ? mod.features : [];
    for (const feat of features) {
      if (!feat || typeof feat !== 'object' || !feat.id) continue;
      const featId = String(feat.id).trim();
      const featNodeId = makeQaNodeId(cleanProject, modId, featId);
      const featRoutes = Array.from(
        new Set(
          [
            ...(feat.route ? [String(feat.route)] : []),
            ...(Array.isArray(feat.routes) ? feat.routes.map(String) : []),
          ].filter(Boolean)
        )
      );
      const featCodePaths = Array.isArray(feat.codePaths)
        ? feat.codePaths.map(String).filter(Boolean)
        : [];
      const effectiveCodePaths = featCodePaths.length > 0 ? featCodePaths : modCodePaths;
      const featCovered = linkQaToCodePaths(featNodeId, effectiveCodePaths);

      qaNodes.push({
        id: featNodeId,
        kind: 'code',
        project: cleanProject,
        title: String(feat.name || `${modId}/${featId}`).trim(),
        path: `${modId}/${featId}`,
        content_sha: sha256(
          JSON.stringify({ id: `${modId}/${featId}`, codePaths: effectiveCodePaths, routes: featRoutes })
        ),
        body_excerpt: [
          String(feat.description || '').trim(),
          featRoutes.length > 0 ? `routes: ${featRoutes.join(', ')}` : '',
          effectiveCodePaths.length > 0 ? `codePaths: ${effectiveCodePaths.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' | ')
          .slice(0, 600),
        metadata: {
          nodeType: 'qa_feature',
          moduleId: modId,
          featureId: featId,
          surface: String(feat.surface || mod.surface || '').trim(),
          risk: String(feat.risk || mod.risk || '').trim(),
          routes: featRoutes,
          codePaths: effectiveCodePaths,
          coveredCodeCount: featCovered.length,
        },
      });
    }
  }

  return {
    project: cleanProject,
    qaNodes,
    qaEdges,
    matchedCodePaths: Array.from(matchedCodePathSet).sort(),
  };
}
