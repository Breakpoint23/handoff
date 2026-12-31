import fs from 'node:fs';
import path from 'node:path';
import {
  QA_MANIFEST_REL_PATH,
  detectStarterManifest,
  loadQaManifest,
} from './manifest.js';
import {
  QA_TREE_LIMITS,
  compileFunctionalityTree,
  normalizeTreeCodePath,
} from './functionality-tree.js';

/**
 * Multi-stack, strictly read-only, zero-token static functionality seed scanner
 * and behavioral blind-spot completeness auditor (FEAT-094, FEAT-101).
 *
 * Inspects a local repository checkout (Node/JS/TS, Python FastAPI/Uvicorn/Flask/pytest,
 * MCP stdio, static sites, UI views/modals/modules, CLI subcommands, core subsystems)
 * under strict depth/file/byte caps without spawning subprocesses or mutating disk state.
 * Used by `handoff qa-seed [--path <dir>] [--json]`, snapshot-sync, and `handoff doctor --qa`.
 */

export const DEFAULT_DISCOVERY_LIMITS = Object.freeze({
  maxDepth: 7,
  maxFiles: 1200,
  maxFileBytes: 131072,
});

const MAX_BLIND_SPOT_ENTRIES = 40;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '.git',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.handoff-logs',
  '.next',
  '.nuxt',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.turbo',
  'vendor',
  'target',
]);

const JS_TS_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i;
const PYTHON_EXT_RE = /\.py$/i;
const UI_FILE_EXT_RE = /\.(?:html|htm|jsx|tsx|vue|svelte)$/i;
const UI_DIR_RE =
  /^(?:public|ui|web|frontend|client|static|views|pages|components|src\/pages|src\/views|src\/ui|src\/components)\//i;
const TEST_FILE_RE =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.py$/i;
const NON_APP_SOURCE_RE =
  /(?:^|\/)(?:vendor|public\/vendor|scripts|__mocks__|mocks|fixtures|docs)\/|\.min\.[cm]?js$|\.d\.ts$|(?:^|\/)(?:vite|webpack|rollup|babel|jest|vitest|eslint|prettier|tailwind|postcss|next|nuxt|svelte|playwright|cypress)\.config\.[cm]?[jt]s$|(?:^|\/)(?:setup|conftest)\.py$/i;
const OPENAPI_NAME_RE = /(?:^|\/)(?:openapi|swagger)[^/]*\.(?:json|ya?ml)$/i;
const MCP_NAME_RE = /(?:^|\/)[^/]*mcp[^/]*\.(?:js|mjs|cjs|ts|py)$/i;
const MCP_CONTENT_RE =
  /@modelcontextprotocol\/sdk|StdioServerTransport|FastMCP|mcp\.server|stdio_server|jsonrpc.*tools\/list/i;

const JS_ROUTE_METHOD_RE =
  /\b(?:app|router|server|fastify|hono|api)\s*\.\s*(get|post|put|patch|delete|head|options|all)\s*\(\s*['"`](\/[^'"`\s?#]{0,160})['"`]/gi;
const NODE_HTTP_PATH_RE =
  /\b(?:pathname|req\.url|url\.pathname)\s*(?:===|==|\.startsWith\()\s*['"`](\/[^'"`\s?#]{0,160})['"`]/g;
const PY_DECORATOR_ROUTE_RE =
  /@[A-Za-z_][A-Za-z0-9_]*\.(get|post|put|patch|delete|route|api_route|websocket)\s*\(\s*['"](\/[^'"\s?#]{0,160})['"]/gi;
const PY_ADD_ROUTE_RE =
  /\.(?:add_api_route|add_url_rule)\s*\(\s*['"](\/[^'"\s?#]{0,160})['"]/gi;
const JS_TEST_HEADING_RE =
  /(?:^|[\n;])\s*(?:describe|test|it)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`\r\n]{1,140})['"`]/g;
const PY_TEST_FUNC_RE = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]{1,120})\s*\(/gm;
const PY_TEST_CLASS_RE = /^\s*class\s+(Test[A-Za-z0-9_]{1,120})\b/gm;

const HTML_DATA_VIEW_RE = /\bdata-view=["']([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})["']/g;
const HTML_ROLE_TAB_TAG_RE = /<(?:button|a|li|div|span)\b[^>]*\brole=["']tab["'][^>]*>/gi;
const HTML_MODAL_ID_RE = /\bid=["']([A-Za-z][A-Za-z0-9_-]{1,60}Modal)["']/g;
const JS_CLI_CASE_RE = /\bcase\s+['"]([a-z0-9][a-z0-9:_-]{0,40})['"]\s*:/g;
const JS_CLI_COMMAND_RE = /\.command\s*\(\s*['"]([a-z0-9][a-z0-9:_-]{0,40})(?:\s|['"])/g;
const PY_CLI_DECORATOR_RE =
  /@[A-Za-z_][A-Za-z0-9_]*\.command\s*\(([^)]*)\)\s*(?:\r?\n\s*@[^\r\n]+)*\s*\r?\n\s*(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const PY_ARGPARSE_SUBCMD_RE = /\.add_parser\s*\(\s*['"]([a-z0-9][a-z0-9:_-]{0,40})['"]/g;
const JS_MCP_REGISTER_TOOL_RE =
  /(?:\.tool|registerTool)\s*\(\s*['"]([a-z0-9][a-z0-9_.-]{1,63})['"]/g;
const JS_MCP_NAME_FIELD_RE = /\bname\s*:\s*['"]([a-z0-9][a-z0-9_.-]{1,63})['"]/g;
const PY_MCP_TOOL_DECORATOR_RE =
  /@[A-Za-z_][A-Za-z0-9_]*\.tool\s*\(([^)]*)\)\s*(?:\r?\n\s*@[^\r\n]+)*\s*\r?\n\s*(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)/g;
const JS_RELATIVE_IMPORT_RE =
  /(?:from\s+|require\s*\(\s*)['"](\.\.?\/[^'"\r\n]+)['"]/g;
const PY_IMPORT_RE = /^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/gm;

function isInsideDir(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

function toPosixRel(realRoot, fullPath) {
  return path.relative(realRoot, fullPath).split(path.sep).join('/');
}

function safeReadText(filePath, maxBytes, fsImpl, realRoot = null) {
  try {
    let targetPath = filePath;
    if (realRoot) {
      targetPath = fsImpl.realpathSync(filePath);
      if (!isInsideDir(realRoot, targetPath)) return '';
    }
    const stat = fsImpl.statSync(targetPath);
    if (!stat.isFile()) return '';
    if (stat.size > maxBytes) {
      const fd = fsImpl.openSync(targetPath, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const bytesRead = fsImpl.readSync(fd, buf, 0, maxBytes, 0);
        return buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fsImpl.closeSync(fd);
      }
    }
    return fsImpl.readFileSync(targetPath, 'utf8');
  } catch {
    return '';
  }
}

function slugifyModuleId(raw, fallback = 'module') {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '')
    .slice(0, 64);
  return slug && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) ? slug : fallback;
}

function extractJsRoutes(content) {
  const routes = [];
  const seen = new Set();
  const add = (method, routePath) => {
    if (!routePath || !routePath.startsWith('/') || routePath.includes('..')) return;
    const key = `${method}:${routePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push({ method, path: routePath });
  };

  JS_ROUTE_METHOD_RE.lastIndex = 0;
  let m;
  while ((m = JS_ROUTE_METHOD_RE.exec(content)) !== null) {
    add(String(m[1] || 'ANY').toUpperCase(), m[2]);
  }
  NODE_HTTP_PATH_RE.lastIndex = 0;
  while ((m = NODE_HTTP_PATH_RE.exec(content)) !== null) {
    add('ANY', m[1]);
  }
  return routes;
}

function extractPythonRoutes(content) {
  const routes = [];
  const seen = new Set();
  const add = (method, routePath) => {
    if (!routePath || !routePath.startsWith('/') || routePath.includes('..')) return;
    const key = `${method}:${routePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    routes.push({ method, path: routePath });
  };

  PY_DECORATOR_ROUTE_RE.lastIndex = 0;
  let m;
  while ((m = PY_DECORATOR_ROUTE_RE.exec(content)) !== null) {
    const rawMethod = String(m[1] || 'ANY').toUpperCase();
    const method =
      rawMethod === 'ROUTE' || rawMethod === 'API_ROUTE'
        ? 'ANY'
        : rawMethod === 'WEBSOCKET'
          ? 'WS'
          : rawMethod;
    add(method, m[2]);
  }
  PY_ADD_ROUTE_RE.lastIndex = 0;
  while ((m = PY_ADD_ROUTE_RE.exec(content)) !== null) {
    add('ANY', m[1]);
  }
  return routes;
}

function extractTestHeadings(relPath, content) {
  const headings = [];
  const seen = new Set();
  const push = (h) => {
    const clean = String(h || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    headings.push(clean);
  };

  if (PYTHON_EXT_RE.test(relPath)) {
    PY_TEST_CLASS_RE.lastIndex = 0;
    let m;
    while ((m = PY_TEST_CLASS_RE.exec(content)) !== null && headings.length < 40) {
      push(m[1]);
    }
    PY_TEST_FUNC_RE.lastIndex = 0;
    while ((m = PY_TEST_FUNC_RE.exec(content)) !== null && headings.length < 40) {
      push(m[1]);
    }
  } else if (JS_TS_EXT_RE.test(relPath)) {
    JS_TEST_HEADING_RE.lastIndex = 0;
    let m;
    while ((m = JS_TEST_HEADING_RE.exec(content)) !== null && headings.length < 40) {
      push(m[1]);
    }
  }

  return headings;
}

function isAppSourceFile(relPath) {
  if (TEST_FILE_RE.test(relPath) || NON_APP_SOURCE_RE.test(relPath)) return false;
  return JS_TS_EXT_RE.test(relPath) || PYTHON_EXT_RE.test(relPath) || UI_FILE_EXT_RE.test(relPath);
}

function extractHtmlUiSurfaces(relPath, content) {
  const surfaces = [];
  const seenViews = new Set();
  const seenTabs = new Set();
  const seenModals = new Set();

  HTML_DATA_VIEW_RE.lastIndex = 0;
  let m;
  while ((m = HTML_DATA_VIEW_RE.exec(content)) !== null) {
    const raw = String(m[1] || '').trim();
    const key = raw.toLowerCase();
    if (!raw || seenViews.has(key)) continue;
    seenViews.add(key);
    surfaces.push({
      id: slugifyModuleId(`view-${raw}`, 'view'),
      kind: 'view',
      target: raw,
      file: relPath,
      label: `${titleCase(raw)} View`,
    });
  }

  HTML_ROLE_TAB_TAG_RE.lastIndex = 0;
  while ((m = HTML_ROLE_TAB_TAG_RE.exec(content)) !== null) {
    const tag = m[0];
    const dvMatch = /\bdata-view=["']([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})["']/.exec(tag);
    if (dvMatch && seenViews.has(dvMatch[1].toLowerCase())) continue;
    const tabMatch =
      /\bdata-tab=["']([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})["']/.exec(tag) ||
      /\baria-controls=["']([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})["']/.exec(tag) ||
      /\bid=["']([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})["']/.exec(tag);
    if (!tabMatch) continue;
    const raw = String(tabMatch[1] || '').trim();
    const key = raw.toLowerCase();
    if (!raw || seenTabs.has(key) || seenViews.has(key)) continue;
    seenTabs.add(key);
    surfaces.push({
      id: slugifyModuleId(`tab-${raw}`, 'tab'),
      kind: 'tab',
      target: raw,
      file: relPath,
      label: `${titleCase(raw)} Tab`,
    });
  }

  HTML_MODAL_ID_RE.lastIndex = 0;
  while ((m = HTML_MODAL_ID_RE.exec(content)) !== null) {
    const raw = String(m[1] || '').trim();
    if (!raw || /^(?:btn|open|close|trigger)/i.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seenModals.has(key)) continue;
    seenModals.add(key);
    const stem = raw.replace(/Modal$/i, '');
    surfaces.push({
      id: slugifyModuleId(`modal-${stem || raw}`, 'modal'),
      kind: 'modal',
      target: raw,
      file: relPath,
      label: `${titleCase(stem || raw)} Modal`,
    });
  }

  if (surfaces.length === 0) {
    const stem = path.posix.basename(relPath, path.posix.extname(relPath));
    const pageId = stem.toLowerCase() === 'index' ? 'index-page' : `page-${stem}`;
    surfaces.push({
      id: slugifyModuleId(pageId, 'page'),
      kind: 'page',
      target: stem,
      file: relPath,
      label: `${titleCase(stem)} Page`,
    });
  }

  return surfaces;
}

function extractFrontendModuleSurface(relPath) {
  if (NON_APP_SOURCE_RE.test(relPath)) return null;
  const ext = path.posix.extname(relPath).toLowerCase();
  const isComponentExt = /\.(?:jsx|tsx|vue|svelte)$/i.test(ext);
  const isUiJs = UI_DIR_RE.test(relPath) && JS_TS_EXT_RE.test(relPath);
  if (!isComponentExt && !isUiJs) return null;

  const baseStem = path.posix.basename(relPath, ext);
  const dirName = path.posix.dirname(relPath);
  let target = baseStem;
  if (/^(?:index|page|layout)$/i.test(baseStem) && dirName && dirName !== '.') {
    const parentSeg = path.posix.basename(dirName);
    target = `${parentSeg}-${baseStem}`;
  }

  const kind = /(?:^|\/)components\//i.test(relPath)
    ? 'component'
    : /(?:^|\/)(?:pages|views)\//i.test(relPath) || /^page$/i.test(baseStem)
      ? 'page'
      : 'ui-module';

  return {
    id: slugifyModuleId(target, 'ui-module'),
    kind,
    target,
    file: relPath,
    label: titleCase(target),
  };
}

function extractCliSubcommands(relPath, content, isCliFile) {
  const commands = [];
  const seen = new Set();
  const push = (cmd) => {
    const clean = String(cmd || '').trim();
    if (!clean || clean.length > 48 || seen.has(clean)) return;
    seen.add(clean);
    commands.push({ command: clean, file: relPath });
  };

  if (JS_TS_EXT_RE.test(relPath) && isCliFile) {
    JS_CLI_CASE_RE.lastIndex = 0;
    let m;
    while ((m = JS_CLI_CASE_RE.exec(content)) !== null) {
      push(m[1]);
    }
    JS_CLI_COMMAND_RE.lastIndex = 0;
    while ((m = JS_CLI_COMMAND_RE.exec(content)) !== null) {
      push(m[1]);
    }
  } else if (PYTHON_EXT_RE.test(relPath)) {
    PY_CLI_DECORATOR_RE.lastIndex = 0;
    let m;
    while ((m = PY_CLI_DECORATOR_RE.exec(content)) !== null) {
      const argText = m[1] || '';
      const fnName = m[2] || '';
      const explicitName =
        /\bname\s*=\s*['"]([a-z0-9][a-z0-9:_-]{0,40})['"]/i.exec(argText) ||
        /^\s*['"]([a-z0-9][a-z0-9:_-]{0,40})['"]/i.exec(argText);
      push(explicitName ? explicitName[1] : fnName.replace(/_/g, '-'));
    }
    PY_ARGPARSE_SUBCMD_RE.lastIndex = 0;
    while ((m = PY_ARGPARSE_SUBCMD_RE.exec(content)) !== null) {
      push(m[1]);
    }
  }

  return commands;
}

function extractMcpTools(relPath, content) {
  const tools = [];
  const seen = new Set();
  const push = (name) => {
    const clean = String(name || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    tools.push({ name: clean, file: relPath });
  };

  if (JS_TS_EXT_RE.test(relPath)) {
    JS_MCP_REGISTER_TOOL_RE.lastIndex = 0;
    let m;
    while ((m = JS_MCP_REGISTER_TOOL_RE.exec(content)) !== null) {
      push(m[1]);
    }
    JS_MCP_NAME_FIELD_RE.lastIndex = 0;
    while ((m = JS_MCP_NAME_FIELD_RE.exec(content)) !== null) {
      const after = content.slice(m.index + m[0].length, m.index + m[0].length + 520);
      const schemaIdx = after.indexOf('inputSchema');
      if (schemaIdx === -1) continue;
      const nextNameIdx = after.search(/\bname\s*:/);
      if (nextNameIdx === -1 || schemaIdx < nextNameIdx) {
        push(m[1]);
      }
    }
  } else if (PYTHON_EXT_RE.test(relPath)) {
    PY_MCP_TOOL_DECORATOR_RE.lastIndex = 0;
    let m;
    while ((m = PY_MCP_TOOL_DECORATOR_RE.exec(content)) !== null) {
      const argText = m[1] || '';
      const fnName = m[2] || '';
      const explicitName =
        /\bname\s*=\s*['"]([a-z0-9][a-z0-9_.-]{1,63})['"]/i.exec(argText) ||
        /^\s*['"]([a-z0-9][a-z0-9_.-]{1,63})['"]/i.exec(argText);
      push(explicitName ? explicitName[1] : fnName);
    }
  }

  return tools;
}

function extractTestImportTargets(relPath, content) {
  const targets = [];
  const seen = new Set();
  const baseDir = path.posix.dirname(relPath);

  if (JS_TS_EXT_RE.test(relPath)) {
    JS_RELATIVE_IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = JS_RELATIVE_IMPORT_RE.exec(content)) !== null) {
      const spec = String(m[1] || '').split(/[?#]/)[0];
      const joined = path.posix.normalize(path.posix.join(baseDir, spec));
      if (joined && !joined.startsWith('..') && !seen.has(joined)) {
        seen.add(joined);
        targets.push(joined);
      }
    }
  } else if (PYTHON_EXT_RE.test(relPath)) {
    PY_IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = PY_IMPORT_RE.exec(content)) !== null) {
      const mod = String(m[1] || m[2] || '').trim().replace(/^\.+/, '');
      if (!mod) continue;
      const asPath = mod.replace(/\./g, '/');
      if (!seen.has(asPath)) {
        seen.add(asPath);
        targets.push(asPath);
      }
    }
  }

  return targets;
}

function normalizeStem(filePath) {
  return path.posix
    .basename(filePath, path.posix.extname(filePath))
    .toLowerCase()
    .replace(/^(?:v\d+-|test_)/, '')
    .replace(/(?:\.(?:test|spec)|_test)$/, '');
}

function buildTestRefSuggestions(sourceFiles, testSuitesWithImports) {
  const suggestions = {};
  for (const sf of sourceFiles) {
    const sfNoExt = sf.replace(/\.[^/.]+$/, '');
    const sfStem = normalizeStem(sf);
    const hits = [];
    const seen = new Set();

    for (const ts of testSuitesWithImports) {
      let matched = false;
      for (const imp of ts.imports || []) {
        const impNoExt = imp.replace(/\.[^/.]+$/, '');
        if (imp === sf || impNoExt === sfNoExt || `${imp}/index.js` === sf) {
          matched = true;
          break;
        }
      }
      if (!matched && sfStem.length >= 4) {
        const testStem = normalizeStem(ts.file);
        if (
          testStem === sfStem ||
          testStem.includes(sfStem) ||
          (testStem.length >= 4 && sfStem.includes(testStem))
        ) {
          matched = true;
        }
      }
      if (matched && !seen.has(ts.file)) {
        seen.add(ts.file);
        hits.push(ts.file);
        if (hits.length >= 10) break;
      }
    }

    if (hits.length > 0) {
      suggestions[sf] = hits.sort();
    }
  }
  return suggestions;
}

function buildCoreSubsystems({ sourceFiles, routeFileSet, uiFileSet, mcpFileSet, cliFileSet }) {
  const groups = new Map();
  for (const file of sourceFiles) {
    if (
      routeFileSet.has(file) ||
      uiFileSet.has(file) ||
      mcpFileSet.has(file) ||
      cliFileSet.has(file)
    ) {
      continue;
    }

    const parts = file.split('/').filter(Boolean);
    let keyPath;
    let idSeed;
    if (parts[0] === 'src' && parts[1] === 'core' && parts.length >= 4) {
      keyPath = `src/core/${parts[2]}`;
      idSeed = parts[2];
    } else if (parts[0] === 'src' && parts[1] === 'core' && parts.length === 3) {
      keyPath = file;
      idSeed = path.posix.basename(parts[2], path.posix.extname(parts[2]));
    } else if (parts.length >= 3) {
      keyPath = `${parts[0]}/${parts[1]}`;
      idSeed = parts[1];
    } else if (parts.length === 2) {
      keyPath = parts[0];
      idSeed = parts[0];
    } else {
      keyPath = file;
      idSeed = path.posix.basename(file, path.posix.extname(file));
    }

    if (!groups.has(keyPath)) {
      groups.set(keyPath, {
        id: slugifyModuleId(idSeed, 'core'),
        path: keyPath,
        files: [],
      });
    }
    groups.get(keyPath).files.push(file);
  }

  return [...groups.values()]
    .map((g) => ({ ...g, files: g.files.sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function inferGroupKeyFromFile(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 1) {
    return path.basename(parts[0], path.extname(parts[0]));
  }
  if (['src', 'app', 'lib', 'server', 'api', 'routes'].includes(parts[0].toLowerCase()) && parts.length >= 2) {
    const second = parts[1];
    if (parts.length === 2) {
      return path.basename(second, path.extname(second));
    }
    return second;
  }
  return parts[0];
}

function titleCase(slug) {
  return String(slug || '')
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function buildSuggestedModules({
  routeFiles,
  uiViews,
  uiSurfaces = [],
  mcpEntries,
  cliBinaries,
  coreSubsystems = [],
  testRefSuggestions = {},
  adapter,
  starterManifest,
}) {
  const modules = [];
  const usedIds = new Set();

  const collectTestRefs = (files) => {
    const out = [];
    const seen = new Set();
    for (const f of files || []) {
      for (const tr of testRefSuggestions[f] || []) {
        if (!seen.has(tr)) {
          seen.add(tr);
          out.push(tr);
          if (out.length >= 8) return out;
        }
      }
    }
    return out;
  };

  const addModule = ({
    id,
    name,
    domain = '',
    surface = '',
    codePaths = [],
    routes = [],
    lenses = [],
    risk = 'medium',
    testRefs = [],
    source,
  }) => {
    if (modules.length >= QA_TREE_LIMITS.maxModules) return;
    const fallbackId = `module-${modules.length + 1}`;
    const baseId = slugifyModuleId(id, fallbackId);
    let cleanId = baseId;
    let suffix = 2;
    while (usedIds.has(cleanId)) {
      const suffixStr = `-${suffix}`;
      const head =
        baseId.slice(0, Math.max(1, 64 - suffixStr.length)).replace(/[-._]+$/, '') || 'm';
      cleanId = slugifyModuleId(`${head}${suffixStr}`, `${fallbackId}-${suffix}`);
      suffix += 1;
    }
    usedIds.add(cleanId);

    const uniquePaths = [...new Set(codePaths.filter(Boolean))].slice(0, QA_TREE_LIMITS.maxCodePathsPerNode);
    const uniqueRoutes = [...new Set(routes.filter((r) => typeof r === 'string' && r.startsWith('/')))].slice(
      0,
      QA_TREE_LIMITS.maxRoutesPerNode
    );
    const uniqueTestRefs = [...new Set(testRefs.filter(Boolean))].slice(0, QA_TREE_LIMITS.maxTestRefsPerNode);
    modules.push({
      id: cleanId,
      name: name || titleCase(cleanId),
      ...(domain ? { domain } : {}),
      ...(surface ? { surface } : {}),
      risk,
      codePaths: uniquePaths,
      routes: uniqueRoutes,
      lenses,
      ...(uniqueTestRefs.length > 0 ? { testRefs: uniqueTestRefs } : {}),
      source,
    });
  };

  // 1. Group discovered route files by top-level domain/module segment
  const routeGroups = new Map();
  for (const rf of routeFiles) {
    const key = inferGroupKeyFromFile(rf.file);
    if (!routeGroups.has(key)) {
      routeGroups.set(key, { files: [], routes: [] });
    }
    const g = routeGroups.get(key);
    g.files.push(rf.file);
    for (const r of rf.routes) {
      g.routes.push(r.path);
    }
  }

  for (const [groupKey, group] of routeGroups.entries()) {
    addModule({
      id: `api-${groupKey}`,
      name: `${titleCase(groupKey)} API`,
      domain: 'backend-api',
      surface: 'api',
      codePaths: group.files,
      routes: group.routes,
      lenses: ['api-auth-sse-fuzzer', 'fresh-first-run-explorer'],
      risk: 'high',
      testRefs: collectTestRefs(group.files),
      source: 'routes',
    });
  }

  // 2. Granular UI surface modules (avoid collapsing multi-module UI into one catch-all bucket)
  const uiModuleFiles = uiSurfaces.filter((u) => u.kind !== 'modal');
  const htmlViewSurfaces = uiSurfaces.filter((u) => u.kind === 'view' || u.kind === 'tab');
  const distinctUiFiles = [...new Set(uiViews)];

  if (distinctUiFiles.length > 1 || htmlViewSurfaces.length > 1) {
    const uiBuckets = new Map();
    for (const surf of uiModuleFiles) {
      const bucketKey =
        surf.kind === 'view' || surf.kind === 'tab'
          ? `ui-${surf.target}`
          : `ui-${surf.id}`;
      if (!uiBuckets.has(bucketKey)) {
        uiBuckets.set(bucketKey, {
          id: bucketKey,
          name: surf.label || titleCase(surf.target || surf.id),
          files: [],
          routes: [],
        });
      }
      const b = uiBuckets.get(bucketKey);
      b.files.push(surf.file);
      if (/index\.html?$/i.test(surf.file)) {
        b.routes.push('/');
      } else if (/\.html?$/i.test(surf.file)) {
        b.routes.push(`/${path.posix.basename(surf.file)}`);
      }
    }
    const maxUiSuggested = Math.min(12, Math.max(1, QA_TREE_LIMITS.maxModules - modules.length - 4));
    let uiAdded = 0;
    for (const bucket of uiBuckets.values()) {
      if (uiAdded >= maxUiSuggested) break;
      addModule({
        id: bucket.id,
        name: `${bucket.name} UI`,
        domain: 'frontend-ui',
        surface: 'ui',
        codePaths: bucket.files,
        routes: bucket.routes.length > 0 ? bucket.routes : ['/'],
        lenses: ['ui-theme-console-csp', 'fresh-first-run-explorer'],
        risk: 'medium',
        testRefs: collectTestRefs(bucket.files),
        source: 'ui',
      });
      uiAdded += 1;
    }
  } else if (uiViews.length > 0) {
    const uiDirs = new Set();
    const uiRoutes = [];
    for (const view of uiViews) {
      const dir = path.posix.dirname(view);
      uiDirs.add(dir === '.' ? view : dir);
      if (/index\.html?$/i.test(view)) {
        uiRoutes.push('/');
      } else if (/\.html?$/i.test(view)) {
        const base = path.posix.basename(view);
        uiRoutes.push(`/${base}`);
      }
    }
    if (uiRoutes.length === 0) uiRoutes.push('/');
    addModule({
      id: 'web-ui',
      name: 'Web UI',
      domain: 'frontend-ui',
      surface: 'ui',
      codePaths: [...uiDirs],
      routes: uiRoutes,
      lenses: ['ui-theme-console-csp', 'fresh-first-run-explorer'],
      risk: 'medium',
      testRefs: collectTestRefs(uiViews),
      source: 'ui',
    });
  }

  // 3. MCP server contract module
  if (mcpEntries.length > 0) {
    const mcpFiles = mcpEntries.map((e) => e.file);
    addModule({
      id: 'mcp-server',
      name: 'MCP Server Contract',
      domain: 'cli-mcp',
      surface: 'mcp',
      codePaths: mcpFiles,
      routes: [],
      lenses: ['api-auth-sse-fuzzer'],
      risk: 'high',
      testRefs: collectTestRefs(mcpFiles),
      source: 'mcp',
    });
  }

  // 4. CLI entrypoints module
  if (cliBinaries.length > 0) {
    const nonMcpBins = cliBinaries.filter((b) => !/mcp/i.test(b.name || '') && !/mcp/i.test(b.file || ''));
    if (nonMcpBins.length > 0) {
      const cliFiles = nonMcpBins.map((b) => b.file);
      addModule({
        id: 'cli',
        name: 'CLI Entrypoints',
        domain: 'cli-mcp',
        surface: 'cli',
        codePaths: cliFiles,
        routes: [],
        lenses: ['fresh-first-run-explorer'],
        risk: 'medium',
        testRefs: collectTestRefs(cliFiles),
        source: 'cli',
      });
    }
  }

  // 5. Non-HTTP core directory subsystems (e.g. src/core/permissions, src/core/harnesses)
  const dirSubsystems = coreSubsystems.filter((sub) => !sub.files.includes(sub.path));
  for (const sub of dirSubsystems) {
    if (modules.length >= QA_TREE_LIMITS.maxModules) break;
    const isSecurity = /perm|auth|sec|hardening|totp/i.test(sub.id);
    addModule({
      id: `core-${sub.id}`,
      name: `${titleCase(sub.id)} Core`,
      domain: isSecurity ? 'security-ops' : 'agent-engine',
      surface: isSecurity ? 'security' : 'engine',
      codePaths: [sub.path],
      routes: [],
      lenses: [],
      risk: isSecurity ? 'high' : 'medium',
      testRefs: collectTestRefs(sub.files),
      source: 'core',
    });
  }

  // Fallback starter module if static/minimal repo had no routes/UI/MCP/CLI/core hits
  if (modules.length === 0) {
    const fallbackCodePath =
      starterManifest?.runtime?.entry ||
      starterManifest?.runtime?.dir ||
      '.';
    addModule({
      id: adapter === 'static-dir' ? 'static-site' : 'core-app',
      name: adapter === 'static-dir' ? 'Static Site' : 'Core Application',
      domain: adapter === 'static-dir' ? 'frontend-ui' : 'agent-engine',
      surface: adapter === 'mcp-stdio' ? 'mcp' : adapter === 'static-dir' ? 'ui' : 'engine',
      codePaths: [fallbackCodePath],
      routes: adapter === 'mcp-stdio' ? [] : ['/'],
      lenses:
        adapter === 'mcp-stdio'
          ? ['api-auth-sse-fuzzer']
          : ['ui-theme-console-csp', 'fresh-first-run-explorer'],
      risk: 'medium',
      source: 'fallback',
    });
  }

  return modules;
}

/**
 * Strictly read-only, zero-token repository functionality seed scanner.
 */
export function discoverRepoFunctionalitySeed(
  repoRoot,
  {
    fsImpl = fs,
    maxDepth = DEFAULT_DISCOVERY_LIMITS.maxDepth,
    maxFiles = DEFAULT_DISCOVERY_LIMITS.maxFiles,
    maxFileBytes = DEFAULT_DISCOVERY_LIMITS.maxFileBytes,
  } = {}
) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('discoverRepoFunctionalitySeed requires a repository root path.');
  }

  let realRoot;
  try {
    realRoot = fsImpl.realpathSync(path.resolve(repoRoot));
    const st = fsImpl.statSync(realRoot);
    if (!st.isDirectory()) {
      throw new Error(`Not a directory: ${repoRoot}`);
    }
  } catch (err) {
    throw new Error(`Cannot inspect repository root "${repoRoot}": ${err.message}`);
  }

  const effectiveMaxDepth = Math.max(0, Number.isFinite(maxDepth) ? Math.floor(maxDepth) : DEFAULT_DISCOVERY_LIMITS.maxDepth);
  const effectiveMaxFiles = Math.max(1, Number.isFinite(maxFiles) ? Math.floor(maxFiles) : DEFAULT_DISCOVERY_LIMITS.maxFiles);
  const effectiveMaxBytes = Math.max(1024, Number.isFinite(maxFileBytes) ? Math.floor(maxFileBytes) : DEFAULT_DISCOVERY_LIMITS.maxFileBytes);

  // 1. Bounded DFS collecting repo-relative files (strictly confined to realRoot)
  const collectedFiles = [];
  let directoriesVisited = 0;
  let truncated = false;

  const stack = [{ dir: realRoot, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    directoriesVisited += 1;

    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Sort deterministically so results are reproducible across filesystems
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const subdirs = [];
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      let isSym = false;
      try {
        isSym = typeof entry.isSymbolicLink === 'function'
          ? entry.isSymbolicLink()
          : fsImpl.lstatSync(fullPath).isSymbolicLink();
      } catch {
        continue;
      }

      if (isSym) {
        let resolved;
        try {
          resolved = fsImpl.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isInsideDir(realRoot, resolved)) {
          continue;
        }
        let st;
        try {
          st = fsImpl.statSync(resolved);
        } catch {
          continue;
        }
        // Skip symlinked directories to avoid traversal loops
        if (st.isDirectory()) continue;
        if (st.isFile()) {
          if (collectedFiles.length >= effectiveMaxFiles) {
            truncated = true;
            break;
          }
          collectedFiles.push({ relPath: toPosixRel(realRoot, fullPath), fullPath: resolved });
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (depth < effectiveMaxDepth) {
          subdirs.push({ dir: fullPath, depth: depth + 1 });
        }
      } else if (entry.isFile()) {
        if (collectedFiles.length >= effectiveMaxFiles) {
          truncated = true;
          break;
        }
        collectedFiles.push({ relPath: toPosixRel(realRoot, fullPath), fullPath });
      }
    }

    if (truncated) break;
    // Push in reverse so pop() visits alphabetically
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]);
    }
  }

  // 2. Inspect manifests & stack metadata (package.json, pyproject.toml, requirements.txt)
  const languages = new Set();
  const frameworks = new Set();
  const cliBinaries = [];
  const seenCliFiles = new Set();

  const addCliBinary = (name, file, source) => {
    const cleanFile = String(file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanFile || cleanFile.includes('..') || path.isAbsolute(cleanFile)) return;
    if (seenCliFiles.has(cleanFile)) return;
    seenCliFiles.add(cleanFile);
    cliBinaries.push({ name: name || path.posix.basename(cleanFile), file: cleanFile, source });
  };

  let pkgJson = null;
  const pkgPath = path.join(realRoot, 'package.json');
  const rawPkgText = fsImpl.existsSync(pkgPath)
    ? safeReadText(pkgPath, effectiveMaxBytes, fsImpl, realRoot)
    : '';
  if (rawPkgText) {
    languages.add('javascript');
    try {
      pkgJson = JSON.parse(rawPkgText);
    } catch {
      pkgJson = null;
    }
    if (pkgJson && typeof pkgJson === 'object') {
      const deps = {
        ...(pkgJson.dependencies || {}),
        ...(pkgJson.devDependencies || {}),
      };
      const depNames = Object.keys(deps);
      if (depNames.includes('typescript')) languages.add('typescript');
      if (depNames.includes('express')) frameworks.add('express');
      if (depNames.includes('fastify')) frameworks.add('fastify');
      if (depNames.includes('hono')) frameworks.add('hono');
      if (depNames.includes('koa')) frameworks.add('koa');
      if (depNames.includes('next')) frameworks.add('next');
      if (depNames.includes('@modelcontextprotocol/sdk')) frameworks.add('mcp-sdk');

      if (typeof pkgJson.bin === 'string') {
        addCliBinary(pkgJson.name || 'cli', pkgJson.bin, 'package.json');
      } else if (pkgJson.bin && typeof pkgJson.bin === 'object') {
        for (const [binName, binRel] of Object.entries(pkgJson.bin)) {
          if (typeof binRel === 'string') {
            addCliBinary(binName, binRel, 'package.json');
          }
        }
      }
    }
  }

  const pyMetaText = ['pyproject.toml', 'requirements.txt', 'setup.py']
    .map((f) => {
      const full = path.join(realRoot, f);
      return fsImpl.existsSync(full) ? safeReadText(full, effectiveMaxBytes, fsImpl, realRoot) : '';
    })
    .filter(Boolean)
    .join('\n');

  if (pyMetaText) {
    languages.add('python');
    if (/\bfastapi\b/i.test(pyMetaText)) frameworks.add('fastapi');
    if (/\buvicorn\b/i.test(pyMetaText)) frameworks.add('uvicorn');
    if (/\bflask\b/i.test(pyMetaText)) frameworks.add('flask');
    if (/\bpytest\b/i.test(pyMetaText)) frameworks.add('pytest');
    if (/\bmcp\b|\bfastmcp\b/i.test(pyMetaText)) frameworks.add('mcp-sdk');
  }

  // 3. Extract routes, OpenAPI specs, UI surfaces, CLI subcommands, MCP tools, core subsystems, and test headings
  const sourceFiles = [];
  const routeFiles = [];
  const routeFileSet = new Set();
  const httpRoutes = [];
  const seenHttpRoutes = new Set();
  const openApiSpecs = [];
  const uiViews = [];
  const uiFileSet = new Set();
  const uiSurfaces = [];
  const seenUiSurfaceKeys = new Set();
  const cliSubcommands = [];
  const seenCliSubcmdKeys = new Set();
  const mcpEntries = [];
  const seenMcpFiles = new Set();
  const mcpTools = [];
  const seenMcpToolKeys = new Set();
  const testSuites = [];
  const testSuitesWithImports = [];

  const pushUiSurface = (surf) => {
    if (!surf) return;
    const key = `${surf.kind}:${surf.id}:${surf.file}`;
    if (seenUiSurfaceKeys.has(key)) return;
    seenUiSurfaceKeys.add(key);
    uiSurfaces.push(surf);
  };

  for (const { relPath, fullPath } of collectedFiles) {
    if (relPath === QA_MANIFEST_REL_PATH) continue;

    if (JS_TS_EXT_RE.test(relPath)) {
      languages.add(/\.tsx?$/i.test(relPath) ? 'typescript' : 'javascript');
    } else if (PYTHON_EXT_RE.test(relPath)) {
      languages.add('python');
    } else if (/\.html?$/i.test(relPath)) {
      languages.add('html');
    }

    // CLI binaries under bin/
    const isBinDirCli =
      /^bin\/[^/]+$/i.test(relPath) && /\.(?:js|mjs|cjs|ts|py|sh)$/i.test(relPath);
    if (isBinDirCli) {
      addCliBinary(path.posix.basename(relPath, path.posix.extname(relPath)), relPath, 'bin-dir');
    }

    // OpenAPI / Swagger specs
    if (OPENAPI_NAME_RE.test(relPath)) {
      openApiSpecs.push(relPath);
      continue;
    }
    if (/\.(?:json|ya?ml)$/i.test(relPath) && !relPath.endsWith('package.json') && !relPath.endsWith('package-lock.json')) {
      const sample = safeReadText(fullPath, Math.min(effectiveMaxBytes, 4096), fsImpl, realRoot);
      if (/(?:^|\n)\s*["']?(?:openapi|swagger)["']?\s*:/i.test(sample)) {
        openApiSpecs.push(relPath);
        continue;
      }
    }

    // Test suites
    if (TEST_FILE_RE.test(relPath)) {
      const content = safeReadText(fullPath, effectiveMaxBytes, fsImpl, realRoot);
      const headings = extractTestHeadings(relPath, content);
      const imports = extractTestImportTargets(relPath, content);
      testSuites.push({
        file: relPath,
        headings,
      });
      testSuitesWithImports.push({ file: relPath, imports });
      continue;
    }

    if (isAppSourceFile(relPath)) {
      sourceFiles.push(relPath);
    }

    // UI views / modules
    const isHtmlFile = /\.html?$/i.test(relPath);
    const isUiView =
      !NON_APP_SOURCE_RE.test(relPath) &&
      (UI_FILE_EXT_RE.test(relPath) || (UI_DIR_RE.test(relPath) && JS_TS_EXT_RE.test(relPath)));
    if (isUiView) {
      uiViews.push(relPath);
      uiFileSet.add(relPath);
      if (isHtmlFile) {
        const htmlContent = safeReadText(fullPath, effectiveMaxBytes, fsImpl, realRoot);
        for (const surf of extractHtmlUiSurfaces(relPath, htmlContent)) {
          pushUiSurface(surf);
        }
      } else {
        pushUiSurface(extractFrontendModuleSurface(relPath));
      }
    }

    // Source files: inspect for routes, CLI subcommands, and MCP entries/tools
    if (
      !NON_APP_SOURCE_RE.test(relPath) &&
      (JS_TS_EXT_RE.test(relPath) || PYTHON_EXT_RE.test(relPath))
    ) {
      const content = safeReadText(fullPath, effectiveMaxBytes, fsImpl, realRoot);

      const isMcpCandidate = MCP_NAME_RE.test(relPath) || MCP_CONTENT_RE.test(content);
      if (isMcpCandidate && !seenMcpFiles.has(relPath)) {
        seenMcpFiles.add(relPath);
        const runtime = PYTHON_EXT_RE.test(relPath) ? 'python' : 'node';
        mcpEntries.push({ file: relPath, runtime });
        frameworks.add('mcp-sdk');
      }
      if (isMcpCandidate) {
        for (const tool of extractMcpTools(relPath, content)) {
          const key = `${tool.name}:${tool.file}`;
          if (!seenMcpToolKeys.has(key)) {
            seenMcpToolKeys.add(key);
            mcpTools.push(tool);
          }
        }
      }

      const isCliFile = isBinDirCli || seenCliFiles.has(relPath);
      for (const cmd of extractCliSubcommands(relPath, content, isCliFile)) {
        const key = `${cmd.command}:${cmd.file}`;
        if (!seenCliSubcmdKeys.has(key)) {
          seenCliSubcmdKeys.add(key);
          cliSubcommands.push(cmd);
        }
      }

      const fileRoutes = PYTHON_EXT_RE.test(relPath)
        ? extractPythonRoutes(content)
        : extractJsRoutes(content);
      if (fileRoutes.length > 0) {
        routeFiles.push({ file: relPath, routes: fileRoutes });
        routeFileSet.add(relPath);
        for (const r of fileRoutes) {
          const key = `${r.method}:${r.path}`;
          if (!seenHttpRoutes.has(key)) {
            seenHttpRoutes.add(key);
            httpRoutes.push({ method: r.method, path: r.path, file: relPath });
          }
        }
      }
    }
  }

  const coreSubsystems = buildCoreSubsystems({
    sourceFiles,
    routeFileSet,
    uiFileSet,
    mcpFileSet: seenMcpFiles,
    cliFileSet: seenCliFiles,
  });
  const testRefSuggestions = buildTestRefSuggestions(sourceFiles, testSuitesWithImports);

  // 4. Determine starter manifest & stack adapter (reusing detectStarterManifest)
  const starterManifest = detectStarterManifest(realRoot, { fsImpl });
  let detectedAdapter = starterManifest.runtime.adapter;

  // Refine starter detection for MCP-only repos or Python Flask/module repos
  if (
    detectedAdapter === 'static-dir' &&
    routeFiles.length === 0 &&
    uiViews.length === 0 &&
    mcpEntries.length > 0
  ) {
    detectedAdapter = 'mcp-stdio';
    starterManifest.runtime = {
      adapter: 'mcp-stdio',
      entry: mcpEntries[0].file,
    };
    delete starterManifest.readiness;
    starterManifest.plugins = ['mcp-contract'];
  } else if (
    detectedAdapter === 'static-dir' &&
    frameworks.has('flask') &&
    routeFiles.length > 0
  ) {
    detectedAdapter = 'python-module';
    const firstPyRoute = routeFiles.find((r) => PYTHON_EXT_RE.test(r.file));
    if (firstPyRoute) {
      const modName = firstPyRoute.file.replace(/\.py$/i, '').replace(/\//g, '.');
      starterManifest.runtime = {
        adapter: 'python-module',
        entry: modName,
      };
    }
  }

  if (detectedAdapter === 'node-http' && frameworks.size === 0) {
    frameworks.add('node-http');
  } else if (detectedAdapter === 'static-dir' && frameworks.size === 0) {
    frameworks.add('static');
  }

  // 5. Inspect existing .handoff/qa.json (v1 or v2)
  const loadedQa = loadQaManifest(realRoot, { checkFilesExist: false, fsImpl });
  let existingQaManifest;
  if (!loadedQa.exists) {
    existingQaManifest = {
      exists: false,
      valid: false,
      schemaVersion: null,
      path: QA_MANIFEST_REL_PATH,
      adapter: '',
      hasTree: false,
      counts: null,
      errors: [],
    };
  } else if (!loadedQa.ok) {
    existingQaManifest = {
      exists: true,
      valid: false,
      schemaVersion: null,
      path: QA_MANIFEST_REL_PATH,
      adapter: '',
      hasTree: false,
      counts: null,
      errors: loadedQa.errors || [],
    };
  } else {
    const compiled = compileFunctionalityTree(loadedQa.manifest, {
      repoRoot: realRoot,
      verifyCodePaths: true,
      fsImpl,
    });
    existingQaManifest = {
      exists: true,
      valid: true,
      schemaVersion: loadedQa.manifest.schemaVersion,
      path: QA_MANIFEST_REL_PATH,
      adapter: loadedQa.manifest.runtime.adapter,
      hasTree: !compiled.synthesized,
      counts: compiled.counts,
      danglingCodePaths: compiled.danglingCodePaths,
      danglingTestRefs: compiled.danglingTestRefs || [],
      errors: [],
    };
  }

  const suggestedModules = buildSuggestedModules({
    routeFiles,
    uiViews,
    uiSurfaces,
    mcpEntries,
    cliBinaries,
    coreSubsystems,
    testRefSuggestions,
    adapter: detectedAdapter,
    starterManifest,
  });

  return {
    repoRoot: realRoot,
    stack: {
      adapter: detectedAdapter,
      languages: [...languages].sort(),
      frameworks: [...frameworks].sort(),
      starterManifest,
    },
    sourceFiles: sourceFiles.sort(),
    routeFiles,
    httpRoutes,
    openApiSpecs: openApiSpecs.sort(),
    uiViews: uiViews.sort(),
    uiSurfaces,
    cliBinaries,
    cliSubcommands,
    mcpEntries,
    mcpTools,
    coreSubsystems,
    testSuites,
    testRefSuggestions,
    existingQaManifest,
    suggestedModules,
    scanStats: {
      filesScanned: collectedFiles.length,
      directoriesVisited,
      truncated,
      maxDepth: effectiveMaxDepth,
      maxFiles: effectiveMaxFiles,
      maxFileBytes: effectiveMaxBytes,
    },
  };
}

function normalizeRoutePattern(rawRoute) {
  if (typeof rawRoute !== 'string') return '';
  let clean = rawRoute.trim().split(/[?#]/)[0];
  if (!clean.startsWith('/')) return '';
  if (clean.length > 1 && clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }
  return clean
    .replace(/\/:[A-Za-z0-9_]+/g, '/:param')
    .replace(/\/\{[^/]+\}/g, '/:param');
}

function codePathCoversFile(codePath, filePath) {
  return codePath === '.' || filePath === codePath || filePath.startsWith(`${codePath}/`);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTokenVariants(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const camelSplit = s.replace(/([a-z0-9])([A-Z])/g, '$1-$2');
  const lower = s.toLowerCase();
  const kebab = camelSplit.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const spaced = kebab.replace(/-/g, ' ');
  const underscored = kebab.replace(/-/g, '_');
  const out = new Set();
  for (const v of [lower, kebab, spaced, underscored]) {
    if (v && v.length >= 2) out.add(v);
  }
  return [...out];
}

function textMentionsAnyToken(haystackLower, rawTokens) {
  if (!haystackLower) return false;
  for (const raw of rawTokens) {
    for (const variant of buildTokenVariants(raw)) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(variant)}(?:[^a-z0-9]|$)`, 'i');
      if (re.test(haystackLower)) return true;
    }
  }
  return false;
}

function buildBehaviorSearchText(feat, behs) {
  const parts = [
    feat.id || '',
    feat.name || '',
    feat.description || '',
    feat.route || '',
    ...(Array.isArray(feat.routes) ? feat.routes : []),
    ...(Array.isArray(feat.steps) ? feat.steps : []),
    feat.expected || '',
  ];
  for (const b of behs) {
    parts.push(
      b.id || '',
      b.title || '',
      b.description || '',
      b.route || '',
      ...(Array.isArray(b.steps) ? b.steps : []),
      b.expected || ''
    );
  }
  return parts.join(' ').toLowerCase();
}

/**
 * Multi-dimensional behavioral blind-spot completeness auditor (FEAT-101).
 * Explicitly defeats L1 `codePaths[]` catch-all dumping by auditing:
 * 1. `unmappedFiles`: discovered source files not covered by any module/feature codePaths.
 * 2. `uncoveredRoutes`: discovered HTTP routes not referenced by any L2 Feature or L3 Behavior route(s).
 * 3. `uncoveredUiSurfaces`: discovered UI views/tabs/modals/modules with zero `surface: 'ui'` behaviors.
 * 4. `uncoveredCliAndMcp`: discovered CLI subcommands & MCP tools with zero matching `cli`/`mcp` behaviors.
 * 5. `shallowCatchAllModules`: L1 modules sweeping many source files/directories with sparse or missing behaviors.
 */
export function computeTreeCompleteness({
  repoRoot,
  tree,
  seed = null,
  fsImpl = fs,
} = {}) {
  const resolvedSeed =
    seed && typeof seed === 'object'
      ? seed
      : discoverRepoFunctionalitySeed(repoRoot, { fsImpl });

  const modules = Array.isArray(tree?.modules) ? tree.modules : [];
  const sourceFiles = Array.isArray(resolvedSeed.sourceFiles) ? resolvedSeed.sourceFiles : [];
  const uiSurfaces = Array.isArray(resolvedSeed.uiSurfaces) ? resolvedSeed.uiSurfaces : [];
  const cliSubcommands = Array.isArray(resolvedSeed.cliSubcommands) ? resolvedSeed.cliSubcommands : [];
  const mcpTools = Array.isArray(resolvedSeed.mcpTools) ? resolvedSeed.mcpTools : [];

  // Deduplicate discovered HTTP routes by normalized pattern
  const discoveredRoutes = [];
  const seenDiscoveredRoutePatterns = new Set();
  for (const r of Array.isArray(resolvedSeed.httpRoutes) ? resolvedSeed.httpRoutes : []) {
    const norm = normalizeRoutePattern(r?.path || '');
    if (!norm || seenDiscoveredRoutePatterns.has(norm)) continue;
    seenDiscoveredRoutePatterns.add(norm);
    discoveredRoutes.push({
      method: r.method || 'ANY',
      path: r.path,
      normalizedPath: norm,
      file: r.file || '',
    });
  }

  // Gather normalized codePaths, L2/L3 routes, and surface-typed behavioral indexes
  const allTreeCodePaths = [];
  const seenTreeCodePaths = new Set();
  const l2L3RoutePatterns = new Set();

  const uiFeatureEntries = [];
  const cliSearchChunks = [];
  const mcpSearchChunks = [];

  const normalizePaths = (list) => {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      const res = normalizeTreeCodePath(raw, 'codePath');
      if (res.ok && !seen.has(res.value)) {
        seen.add(res.value);
        out.push(res.value);
      }
    }
    return out;
  };

  for (const mod of modules) {
    const modCodePaths = normalizePaths(mod.codePaths);
    for (const cp of modCodePaths) {
      if (!seenTreeCodePaths.has(cp)) {
        seenTreeCodePaths.add(cp);
        allTreeCodePaths.push(cp);
      }
    }
    const modUiSurfaceFiles = new Set(
      uiSurfaces
        .filter((u) => modCodePaths.some((cp) => codePathCoversFile(cp, u.file)))
        .map((u) => u.file)
    );

    for (const feat of Array.isArray(mod.features) ? mod.features : []) {
      const featCodePaths = normalizePaths(feat.codePaths);
      for (const cp of featCodePaths) {
        if (!seenTreeCodePaths.has(cp)) {
          seenTreeCodePaths.add(cp);
          allTreeCodePaths.push(cp);
        }
      }

      if (feat.route) {
        const p = normalizeRoutePattern(feat.route);
        if (p) l2L3RoutePatterns.add(p);
      }
      for (const r of Array.isArray(feat.routes) ? feat.routes : []) {
        const p = normalizeRoutePattern(r);
        if (p) l2L3RoutePatterns.add(p);
      }

      const featBehaviors = Array.isArray(feat.behaviors) ? feat.behaviors : [];
      const uiBehaviors = [];
      const cliBehaviors = [];
      const mcpBehaviors = [];

      for (const beh of featBehaviors) {
        if (beh.route) {
          const p = normalizeRoutePattern(beh.route);
          if (p) l2L3RoutePatterns.add(p);
        }
        const effectiveSurface = beh.surface || feat.surface || mod.surface || '';
        if (effectiveSurface === 'ui') uiBehaviors.push(beh);
        if (effectiveSurface === 'cli') cliBehaviors.push(beh);
        if (effectiveSurface === 'mcp') mcpBehaviors.push(beh);
      }

      if (uiBehaviors.length > 0) {
        const featMatchedUiFiles = new Set(
          uiSurfaces
            .filter((u) => featCodePaths.some((cp) => codePathCoversFile(cp, u.file)))
            .map((u) => u.file)
        );
        const featIsCatchAll =
          featMatchedUiFiles.size >= 6 && uiBehaviors.length / featMatchedUiFiles.size < 0.5;
        const featRoutes = [
          feat.route || '',
          ...(Array.isArray(feat.routes) ? feat.routes : []),
          ...uiBehaviors.map((b) => b.route || ''),
        ].filter(Boolean);

        uiFeatureEntries.push({
          modCodePaths,
          modUiFileCount: modUiSurfaceFiles.size,
          featCodePaths,
          featIsCatchAll,
          routes: featRoutes,
          searchText: buildBehaviorSearchText(feat, uiBehaviors),
        });
      }

      if (cliBehaviors.length > 0) {
        cliSearchChunks.push(buildBehaviorSearchText(feat, cliBehaviors));
      }
      if (mcpBehaviors.length > 0) {
        mcpSearchChunks.push(buildBehaviorSearchText(feat, mcpBehaviors));
      }
    }
  }

  // 1. Unmapped source files
  const unmappedFilesAll = sourceFiles.filter(
    (sf) => !allTreeCodePaths.some((cp) => codePathCoversFile(cp, sf))
  );

  // 2. Uncovered HTTP routes (strictly L2 Feature / L3 Behavior route(s))
  const uncoveredRoutesAll = discoveredRoutes
    .filter((r) => !l2L3RoutePatterns.has(r.normalizedPath))
    .map(({ method, path: routePath, file }) => ({ method, path: routePath, file }));

  // 3. Uncovered UI surfaces (requiring surface: 'ui' behaviors; immune to catch-all dumping)
  const uncoveredUiSurfacesAll = [];
  for (const surf of uiSurfaces) {
    const isHtmlSubSurface =
      surf.kind === 'view' || surf.kind === 'tab' || surf.kind === 'modal';
    const isRootHtmlPage = surf.kind === 'page' && /index\.html?$/i.test(surf.file || '');
    const tokens = isHtmlSubSurface
      ? [surf.target || '', surf.id || '', surf.label || ''].filter(Boolean)
      : [
          surf.target || '',
          surf.id || '',
          surf.file || '',
          path.posix.basename(surf.file || '', path.posix.extname(surf.file || '')),
        ].filter(Boolean);

    const covered = uiFeatureEntries.some((entry) => {
      if (!isHtmlSubSurface) {
        if (!entry.featIsCatchAll && entry.featCodePaths.length > 0) {
          if (entry.featCodePaths.some((cp) => codePathCoversFile(cp, surf.file))) {
            return true;
          }
        }
        if (
          entry.featCodePaths.length === 0 &&
          entry.modUiFileCount <= 2 &&
          entry.modCodePaths.some((cp) => codePathCoversFile(cp, surf.file))
        ) {
          return true;
        }
        if (isRootHtmlPage && entry.routes.includes('/')) {
          return true;
        }
      }
      return textMentionsAnyToken(entry.searchText, tokens);
    });

    if (!covered) {
      uncoveredUiSurfacesAll.push({
        id: surf.id,
        kind: surf.kind,
        file: surf.file,
        label: surf.label,
      });
    }
  }

  // 4. Uncovered CLI subcommands & MCP tools (requiring surface: 'cli' / 'mcp' behaviors)
  const cliCombinedText = cliSearchChunks.join(' ');
  const mcpCombinedText = mcpSearchChunks.join(' ');
  const uncoveredCliAndMcpAll = [];

  for (const cmd of cliSubcommands) {
    if (!textMentionsAnyToken(cliCombinedText, [cmd.command])) {
      uncoveredCliAndMcpAll.push({
        kind: 'cli',
        name: cmd.command,
        file: cmd.file,
      });
    }
  }
  for (const tool of mcpTools) {
    if (!textMentionsAnyToken(mcpCombinedText, [tool.name])) {
      uncoveredCliAndMcpAll.push({
        kind: 'mcp',
        name: tool.name,
        file: tool.file,
      });
    }
  }

  // 5. Shallow / catch-all L1 modules
  const shallowCatchAllModulesAll = [];
  for (const mod of modules) {
    const modCodePaths = normalizePaths(mod.codePaths);
    const allModCodePaths = [...modCodePaths];
    const seenModCp = new Set(modCodePaths);
    const features = Array.isArray(mod.features) ? mod.features : [];
    let behaviorCount = 0;

    const activeFeatures = [];
    for (const feat of features) {
      const fBehs = Array.isArray(feat.behaviors) ? feat.behaviors : [];
      behaviorCount += fBehs.length;
      const fCps = normalizePaths(feat.codePaths);
      for (const cp of fCps) {
        if (!seenModCp.has(cp)) {
          seenModCp.add(cp);
          allModCodePaths.push(cp);
        }
      }
      if (fBehs.length > 0) {
        activeFeatures.push({
          codePaths: fCps,
          behaviorCount: fBehs.length,
          searchText: buildBehaviorSearchText(feat, fBehs),
        });
      }
    }

    const resolvedFiles = sourceFiles.filter((sf) =>
      allModCodePaths.some((cp) => codePathCoversFile(cp, sf))
    );
    const behaviorsPerFile =
      resolvedFiles.length > 0 ? Number((behaviorCount / resolvedFiles.length).toFixed(2)) : 0;

    const reasons = [];
    if (resolvedFiles.length >= 6 && behaviorCount / resolvedFiles.length < 0.5) {
      reasons.push('low_behavior_density');
    }

    const uncoveredDirectories = [];
    for (const cp of modCodePaths) {
      const dirFiles = sourceFiles.filter(
        (sf) => (cp === '.' || sf.startsWith(`${cp}/`)) && sf !== cp
      );
      if (dirFiles.length === 0) continue;
      const shouldAuditDir =
        behaviorCount === 0 || dirFiles.length >= 2 || modCodePaths.length >= 2;
      if (!shouldAuditDir) continue;

      const dirStem = cp === '.' ? '' : path.posix.basename(cp);
      const dirCovered = activeFeatures.some((af) => {
        const directCpMatch = af.codePaths.some(
          (fcp) => fcp === cp || (cp !== '.' && fcp.startsWith(`${cp}/`))
        );
        if (directCpMatch) {
          const featDirFiles = dirFiles.filter((sf) =>
            af.codePaths.some((fcp) => codePathCoversFile(fcp, sf))
          );
          if (!(featDirFiles.length >= 6 && af.behaviorCount / featDirFiles.length < 0.5)) {
            return true;
          }
        }
        return dirStem ? textMentionsAnyToken(af.searchText, [dirStem, cp]) : false;
      });

      if (!dirCovered) {
        uncoveredDirectories.push(cp);
      }
    }

    if (uncoveredDirectories.length > 0) {
      reasons.push('uncovered_directory_codepaths');
    }

    if (reasons.length > 0) {
      shallowCatchAllModulesAll.push({
        moduleId: mod.id,
        name: mod.name || mod.id,
        resolvedFileCount: resolvedFiles.length,
        behaviorCount,
        behaviorsPerFile,
        uncoveredDirectories: uncoveredDirectories.slice(0, 20),
        reasons,
      });
    }
  }

  // Honest composite completenessPct (behavioral surface coverage minus catch-all penalty)
  const dimensionScores = [];
  if (sourceFiles.length > 0) {
    dimensionScores.push({
      weight: 0.15,
      ratio: (sourceFiles.length - unmappedFilesAll.length) / sourceFiles.length,
    });
  }
  if (discoveredRoutes.length > 0) {
    dimensionScores.push({
      weight: 0.30,
      ratio: (discoveredRoutes.length - uncoveredRoutesAll.length) / discoveredRoutes.length,
    });
  }
  if (uiSurfaces.length > 0) {
    dimensionScores.push({
      weight: 0.30,
      ratio: (uiSurfaces.length - uncoveredUiSurfacesAll.length) / uiSurfaces.length,
    });
  }
  const totalCliAndMcp = cliSubcommands.length + mcpTools.length;
  if (totalCliAndMcp > 0) {
    dimensionScores.push({
      weight: 0.25,
      ratio: (totalCliAndMcp - uncoveredCliAndMcpAll.length) / totalCliAndMcp,
    });
  }

  let basePct = 100;
  if (dimensionScores.length > 0) {
    const totalWeight = dimensionScores.reduce((acc, d) => acc + d.weight, 0);
    const weightedSum = dimensionScores.reduce((acc, d) => acc + d.weight * d.ratio, 0);
    basePct = (weightedSum / totalWeight) * 100;
  }

  let catchAllPenalty = 0;
  if (shallowCatchAllModulesAll.length > 0) {
    const ratio =
      modules.length > 0 ? shallowCatchAllModulesAll.length / modules.length : 1;
    catchAllPenalty = Math.max(10, Math.round(ratio * 35));
  }

  const completenessPct = Math.max(0, Math.min(100, Math.round(basePct - catchAllPenalty)));

  return {
    completenessPct,
    blindSpotCount:
      unmappedFilesAll.length +
      uncoveredRoutesAll.length +
      uncoveredUiSurfacesAll.length +
      uncoveredCliAndMcpAll.length +
      shallowCatchAllModulesAll.length,
    totals: {
      discoveredSourceFiles: sourceFiles.length,
      unmappedFiles: unmappedFilesAll.length,
      discoveredRoutes: discoveredRoutes.length,
      uncoveredRoutes: uncoveredRoutesAll.length,
      discoveredUiSurfaces: uiSurfaces.length,
      uncoveredUiSurfaces: uncoveredUiSurfacesAll.length,
      discoveredCliSubcommands: cliSubcommands.length,
      discoveredMcpTools: mcpTools.length,
      discoveredCliAndMcp: totalCliAndMcp,
      uncoveredCliAndMcp: uncoveredCliAndMcpAll.length,
      totalModules: modules.length,
      shallowCatchAllModules: shallowCatchAllModulesAll.length,
    },
    unmappedFiles: unmappedFilesAll.slice(0, MAX_BLIND_SPOT_ENTRIES),
    uncoveredRoutes: uncoveredRoutesAll.slice(0, MAX_BLIND_SPOT_ENTRIES),
    uncoveredUiSurfaces: uncoveredUiSurfacesAll.slice(0, MAX_BLIND_SPOT_ENTRIES),
    uncoveredCliAndMcp: uncoveredCliAndMcpAll.slice(0, MAX_BLIND_SPOT_ENTRIES),
    shallowCatchAllModules: shallowCatchAllModulesAll.slice(0, MAX_BLIND_SPOT_ENTRIES),
  };
}
