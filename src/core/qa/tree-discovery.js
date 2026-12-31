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
} from './functionality-tree.js';

/**
 * Multi-stack, strictly read-only, zero-token static functionality seed scanner (FEAT-094).
 *
 * Inspects a local repository checkout (Node/JS/TS, Python FastAPI/Uvicorn/Flask/pytest,
 * MCP stdio, static sites) under strict depth/file/byte caps without spawning subprocesses
 * or mutating disk state. Used by `handoff qa-seed [--path <dir>] [--json]`.
 */

export const DEFAULT_DISCOVERY_LIMITS = Object.freeze({
  maxDepth: 5,
  maxFiles: 400,
  maxFileBytes: 131072,
});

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
  mcpEntries,
  cliBinaries,
  adapter,
  starterManifest,
}) {
  const modules = [];
  const usedIds = new Set();

  const addModule = ({ id, name, codePaths = [], routes = [], lenses = [], risk = 'medium', source }) => {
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
    modules.push({
      id: cleanId,
      name: name || titleCase(cleanId),
      risk,
      codePaths: uniquePaths,
      routes: uniqueRoutes,
      lenses,
      source,
    });
  };

  // Group discovered route files by top-level domain/module segment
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
      codePaths: group.files,
      routes: group.routes,
      lenses: ['api-auth-sse-fuzzer', 'fresh-first-run-explorer'],
      risk: 'high',
      source: 'routes',
    });
  }

  if (uiViews.length > 0) {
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
      codePaths: [...uiDirs],
      routes: uiRoutes,
      lenses: ['ui-theme-console-csp', 'fresh-first-run-explorer'],
      risk: 'medium',
      source: 'ui',
    });
  }

  if (mcpEntries.length > 0) {
    addModule({
      id: 'mcp-server',
      name: 'MCP Server Contract',
      codePaths: mcpEntries.map((e) => e.file),
      routes: [],
      lenses: ['api-auth-sse-fuzzer'],
      risk: 'high',
      source: 'mcp',
    });
  }

  if (cliBinaries.length > 0) {
    const nonMcpBins = cliBinaries.filter((b) => !/mcp/i.test(b.name || '') && !/mcp/i.test(b.file || ''));
    if (nonMcpBins.length > 0) {
      addModule({
        id: 'cli',
        name: 'CLI Entrypoints',
        codePaths: nonMcpBins.map((b) => b.file),
        routes: [],
        lenses: ['fresh-first-run-explorer'],
        risk: 'medium',
        source: 'cli',
      });
    }
  }

  // Fallback starter module if static/minimal repo had no routes/UI/MCP/CLI hits
  if (modules.length === 0) {
    const fallbackCodePath =
      starterManifest?.runtime?.entry ||
      starterManifest?.runtime?.dir ||
      '.';
    addModule({
      id: adapter === 'static-dir' ? 'static-site' : 'core-app',
      name: adapter === 'static-dir' ? 'Static Site' : 'Core Application',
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

  // 3. Extract routes, OpenAPI specs, UI views, CLI binaries, MCP entries, and test headings
  const routeFiles = [];
  const httpRoutes = [];
  const seenHttpRoutes = new Set();
  const openApiSpecs = [];
  const uiViews = [];
  const mcpEntries = [];
  const seenMcpFiles = new Set();
  const testSuites = [];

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
    if (/^bin\/[^/]+$/i.test(relPath) && /\.(?:js|mjs|cjs|ts|py|sh)$/i.test(relPath)) {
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
      testSuites.push({
        file: relPath,
        headings,
      });
      continue;
    }

    // UI views / modules
    if (UI_FILE_EXT_RE.test(relPath) || (UI_DIR_RE.test(relPath) && JS_TS_EXT_RE.test(relPath))) {
      uiViews.push(relPath);
    }

    // Source files: inspect for routes and MCP entries
    if (JS_TS_EXT_RE.test(relPath) || PYTHON_EXT_RE.test(relPath)) {
      const content = safeReadText(fullPath, effectiveMaxBytes, fsImpl, realRoot);

      const isMcpCandidate = MCP_NAME_RE.test(relPath) || MCP_CONTENT_RE.test(content);
      if (isMcpCandidate && !seenMcpFiles.has(relPath)) {
        seenMcpFiles.add(relPath);
        const runtime = PYTHON_EXT_RE.test(relPath) ? 'python' : 'node';
        mcpEntries.push({ file: relPath, runtime });
        frameworks.add('mcp-sdk');
      }

      const fileRoutes = PYTHON_EXT_RE.test(relPath)
        ? extractPythonRoutes(content)
        : extractJsRoutes(content);
      if (fileRoutes.length > 0) {
        routeFiles.push({ file: relPath, routes: fileRoutes });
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
      errors: [],
    };
  }

  const suggestedModules = buildSuggestedModules({
    routeFiles,
    uiViews,
    mcpEntries,
    cliBinaries,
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
    routeFiles,
    httpRoutes,
    openApiSpecs: openApiSpecs.sort(),
    uiViews: uiViews.sort(),
    cliBinaries,
    mcpEntries,
    testSuites,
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
