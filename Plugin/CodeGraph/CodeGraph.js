/**
 * CodeGraph - Unified VCP synchronous plugin for codebase-memory-mcp.
 *
 * Uses MCP JSON-RPC 2.0 over stdio (local spawn for backend, SSH stdio spawn for
 * frontend) so every version of codebase-memory-mcp works identically with zero
 * shell quoting of JSON payloads and zero CLI deprecation warnings.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { spawn, execFileSync } = require('child_process');

const DEFAULT_CBM_BIN = '/home/spike/.local/bin/codebase-memory-mcp';
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const DEFAULT_INDEX_TIMEOUT_MS = 180000;
const MANIFEST_HARD_TIMEOUT_CEILING_MS = 115000;
const DEFAULT_MAX_OUTPUT_CHARS = 40000;
const DEFAULT_INDEX_MODE = 'moderate';
const MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2024-11-05';

const MAX_IN_FLIGHT_PER_SESSION = 6;
const SSH_READY_TIMEOUT_MS = 5000;
const SSH_KEEPALIVE_INTERVAL_MS = 4000;
const SSH_KEEPALIVE_COUNT_MAX = 2;
const SHUTDOWN_FORCE_DESTROY_MS = 300;
const SHUTDOWN_WAIT_TIMEOUT_MS = 800;
const INDEX_ASYNC_WAIT_MS = 45000;
const INDEX_POLL_INTERVAL_MS = 1500;
const INDEX_BUSY_RETRY_DELAY_MS = 2000;
const INDEX_BUSY_MAX_RETRIES = 2;
const FRESHNESS_CACHE_TTL_MS = 30000;
const FRESHNESS_PROBE_TIMEOUT_MS = 800;

const ALLOWED_INDEX_MODES = new Set(['full', 'moderate', 'fast', 'cross-repo-intelligence']);
const ALLOWED_CHANGE_SCOPES = new Set(['files', 'symbols', 'impact', 'tests']);
const READ_ONLY_COMMANDS = new Set([
  'SearchGraph',
  'TracePath',
  'GetSnippet',
  'GetArchitecture',
  'GetGraphSchema',
  'SearchCode',
  'QueryGraph',
  'ListProjects',
  'IndexStatus',
  'DetectChanges'
]);
const FRESHNESS_ELIGIBLE_COMMANDS = new Set([
  'SearchGraph',
  'TracePath',
  'GetSnippet',
  'GetArchitecture',
  'QueryGraph',
  'DetectChanges'
]);

let residentInitialConfig = {};
let cachedSsh2ClientClass = null;
const ALLOWED_TRACE_MODES = new Set(['calls', 'data_flow', 'cross_service']);
const ALLOWED_TRACE_DIRECTIONS = new Set(['both', 'inbound', 'outbound']);
const ALLOWED_SEARCH_CODE_MODES = new Set(['compact', 'full', 'files']);
const ALLOWED_SNIPPET_SOURCE_MODES = new Set(['auto', 'full', 'outline']);

const BLOCKED_COMMANDS = new Set([
  'deleteproject',
  'delete_project',
  'manageadr',
  'manage_adr',
  'ingesttraces',
  'ingest_traces'
]);

const COMMAND_ALIASES = new Map([
  ['searchgraph', 'SearchGraph'],
  ['search_graph', 'SearchGraph'],
  ['search', 'SearchGraph'],
  ['find', 'SearchGraph'],
  ['tracepath', 'TracePath'],
  ['trace_path', 'TracePath'],
  ['trace', 'TracePath'],
  ['calls', 'TracePath'],
  ['getsnippet', 'GetSnippet'],
  ['get_snippet', 'GetSnippet'],
  ['getcodesnippet', 'GetSnippet'],
  ['get_code_snippet', 'GetSnippet'],
  ['snippet', 'GetSnippet'],
  ['readsnippet', 'GetSnippet'],
  ['getarchitecture', 'GetArchitecture'],
  ['get_architecture', 'GetArchitecture'],
  ['architecture', 'GetArchitecture'],
  ['arch', 'GetArchitecture'],
  ['getgraphschema', 'GetGraphSchema'],
  ['get_graph_schema', 'GetGraphSchema'],
  ['graphschema', 'GetGraphSchema'],
  ['schema', 'GetGraphSchema'],
  ['searchcode', 'SearchCode'],
  ['search_code', 'SearchCode'],
  ['grep', 'SearchCode'],
  ['querygraph', 'QueryGraph'],
  ['query_graph', 'QueryGraph'],
  ['cypher', 'QueryGraph'],
  ['listprojects', 'ListProjects'],
  ['list_projects', 'ListProjects'],
  ['projects', 'ListProjects'],
  ['list', 'ListProjects'],
  ['indexrepository', 'IndexRepository'],
  ['index_repository', 'IndexRepository'],
  ['indexrepo', 'IndexRepository'],
  ['index', 'IndexRepository'],
  ['indexstatus', 'IndexStatus'],
  ['index_status', 'IndexStatus'],
  ['status', 'IndexStatus'],
  ['detectchanges', 'DetectChanges'],
  ['detect_changes', 'DetectChanges'],
  ['changes', 'DetectChanges'],
  ['diff', 'DetectChanges']
]);

function stripWrappingQuotes(value) {
  const trimmed = String(value).trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Load key=value pairs from local config.env when invoked outside VCP PluginManager. */
function readEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = stripWrappingQuotes(trimmed.slice(eqIndex + 1));
    if (key) result[key] = val;
  }
  return result;
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function expandHomePath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return filePath;
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

function loadRuntimeConfig(options = {}) {
  const baseDir = options.baseDir || __dirname;
  const fileEnv = readEnvFile(path.join(baseDir, 'config.env'));
  const mergedEnv = { ...residentInitialConfig, ...fileEnv, ...(options.env || process.env) };

  const targetsPath = path.join(baseDir, 'targets.json');
  const fallbackTargetsPath = path.join(baseDir, 'targets.example.json');
  const targetsDoc =
    options.targetsDoc ||
    readJsonIfExists(targetsPath) ||
    readJsonIfExists(fallbackTargetsPath) || { defaultTarget: 'backend', targets: {} };

  const hostsPath = options.hostsPath || path.resolve(baseDir, '..', 'LinuxShellExecutor', 'hosts.json');
  let hostsDoc = options.hostsDoc || null;
  if (!hostsDoc) {
    try {
      hostsDoc = readJsonIfExists(hostsPath);
    } catch (_) {
      hostsDoc = null;
    }
  }

  const parsedTargets = {};
  const rawTargets = targetsDoc.targets || {};
  for (const [key, cfg] of Object.entries(rawTargets)) {
    const entry = { ...cfg };
    if (key === 'backend') {
      if (mergedEnv.CODEGRAPH_CBM_BIN) entry.binPath = mergedEnv.CODEGRAPH_CBM_BIN;
      if (mergedEnv.CODEGRAPH_BACKEND_PROJECT) entry.defaultProject = mergedEnv.CODEGRAPH_BACKEND_PROJECT;
      if (mergedEnv.CODEGRAPH_BACKEND_REPO) entry.defaultRepoPath = mergedEnv.CODEGRAPH_BACKEND_REPO;
      if (mergedEnv.CODEGRAPH_BACKEND_BASE_BRANCH) entry.defaultBaseBranch = mergedEnv.CODEGRAPH_BACKEND_BASE_BRANCH;
    } else if (key === 'frontend') {
      if (mergedEnv.CODEGRAPH_FRONTEND_CBM_BIN) entry.binPath = mergedEnv.CODEGRAPH_FRONTEND_CBM_BIN;
      if (mergedEnv.CODEGRAPH_FRONTEND_PROJECT) entry.defaultProject = mergedEnv.CODEGRAPH_FRONTEND_PROJECT;
      if (mergedEnv.CODEGRAPH_FRONTEND_REPO) entry.defaultRepoPath = mergedEnv.CODEGRAPH_FRONTEND_REPO;
      if (mergedEnv.CODEGRAPH_FRONTEND_BASE_BRANCH) entry.defaultBaseBranch = mergedEnv.CODEGRAPH_FRONTEND_BASE_BRANCH;
      if (mergedEnv.CODEGRAPH_FRONTEND_HOST_ID) entry.hostId = mergedEnv.CODEGRAPH_FRONTEND_HOST_ID;
    }

    if (entry.transport === 'ssh') {
      const hostRecord = entry.hostId && hostsDoc?.hosts ? hostsDoc.hosts[entry.hostId] : null;
      const baseSsh = entry.ssh && typeof entry.ssh === 'object' ? entry.ssh : {};
      entry.hostDisabled = hostRecord ? hostRecord.enabled === false : false;
      // Precedence matches README: config.env > targets.json (baseSsh) > LinuxShellExecutor/hosts.json
      entry.ssh = {
        host:
          (key === 'frontend' && cleanOptionalString(mergedEnv.CODEGRAPH_FRONTEND_SSH_HOST)) ||
          cleanOptionalString(baseSsh.host) ||
          cleanOptionalString(hostRecord?.host),
        port:
          toPositiveInt(
            (key === 'frontend' && cleanOptionalString(mergedEnv.CODEGRAPH_FRONTEND_SSH_PORT)) ||
              baseSsh.port ||
              hostRecord?.port
          ) || 22,
        username:
          (key === 'frontend' && cleanOptionalString(mergedEnv.CODEGRAPH_FRONTEND_SSH_USER)) ||
          cleanOptionalString(baseSsh.username) ||
          cleanOptionalString(hostRecord?.username),
        privateKeyPath:
          (key === 'frontend' && cleanOptionalString(mergedEnv.CODEGRAPH_FRONTEND_SSH_KEY)) ||
          cleanOptionalString(baseSsh.privateKeyPath) ||
          cleanOptionalString(hostRecord?.privateKeyPath),
        passphrase: cleanOptionalString(baseSsh.passphrase) || cleanOptionalString(hostRecord?.passphrase),
        password:
          (key === 'frontend' && cleanOptionalString(mergedEnv.CODEGRAPH_FRONTEND_SSH_PASSWORD)) ||
          cleanOptionalString(baseSsh.password) ||
          cleanOptionalString(hostRecord?.password),
        connectTimeoutSec: toPositiveInt(baseSsh.connectTimeoutSec) || 8
      };
    }

    parsedTargets[key] = entry;
  }

  return {
    defaultTarget: mergedEnv.CODEGRAPH_DEFAULT_TARGET || targetsDoc.defaultTarget || 'backend',
    defaultIndexMode: ALLOWED_INDEX_MODES.has((mergedEnv.CODEGRAPH_DEFAULT_INDEX_MODE || '').toLowerCase())
      ? mergedEnv.CODEGRAPH_DEFAULT_INDEX_MODE.toLowerCase()
      : DEFAULT_INDEX_MODE,
    queryTimeoutMs: toPositiveInt(mergedEnv.CODEGRAPH_QUERY_TIMEOUT_MS) || DEFAULT_QUERY_TIMEOUT_MS,
    indexTimeoutMs: Math.min(
      toPositiveInt(mergedEnv.CODEGRAPH_INDEX_TIMEOUT_MS) || DEFAULT_INDEX_TIMEOUT_MS,
      MANIFEST_HARD_TIMEOUT_CEILING_MS
    ),
    maxOutputChars: toPositiveInt(mergedEnv.CODEGRAPH_MAX_OUTPUT_CHARS) || DEFAULT_MAX_OUTPUT_CHARS,
    debug: parseBool(mergedEnv.CODEGRAPH_DEBUG) === true,
    targets: parsedTargets
  };
}

function toPositiveInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

function parseBool(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return undefined;
}

function parseIntParam(value, fieldName, { min = 0 } = {}) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`参数 ${fieldName} 必须是 >= ${min} 的整数，实际收到: ${value}`);
  }
  return num;
}

function normalizeArrayItems(arr) {
  return arr
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v).trim())
    .filter(Boolean);
}

function hasNonEmptyArrayInput(value) {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return normalizeArrayItems(value).length > 0;
  const s = cleanOptionalString(value);
  if (!s || s === '[]') return false;
  return true;
}

function parseStringArray(value, fieldName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    const items = normalizeArrayItems(value);
    return items.length > 0 ? items : undefined;
  }
  const raw = String(value).trim();
  if (!raw) return undefined;
  if (raw.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (raw.endsWith(']') && !raw.slice(1, -1).includes('[')) {
        const inner = raw.slice(1, -1).trim();
        if (!inner) return undefined;
        const fallbackItems = inner
          .split(',')
          .map((item) => stripWrappingQuotes(item))
          .filter((item) => item && item !== 'null' && item !== 'undefined');
        if (fallbackItems.length > 0) return fallbackItems;
      }
      throw new Error(`参数 ${fieldName} JSON 数组解析失败: ${err.message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`参数 ${fieldName} 必须是字符串数组`);
    }
    const items = normalizeArrayItems(parsed);
    return items.length > 0 ? items : undefined;
  }
  const items = raw.split(',').map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : undefined;
}

const NORMALIZED_ARGS = Symbol('codegraph_normalized_args');

function normalizeRequestArgs(rawReq) {
  if (!rawReq || typeof rawReq !== 'object' || Array.isArray(rawReq)) {
    throw new Error('输入必须为 JSON 对象');
  }
  if (rawReq[NORMALIZED_ARGS]) return rawReq;
  const normalized = {};
  // Support camelCase parameter names (e.g. from native vcptools schemas) alongside snake_case
  for (const [key, val] of Object.entries(rawReq)) {
    const snakeKey = String(key)
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase();
    normalized[snakeKey] = val;
  }
  for (const [key, val] of Object.entries(rawReq)) {
    normalized[String(key).toLowerCase()] = val;
  }
  for (const [key, val] of Object.entries(rawReq)) {
    normalized[key] = val;
  }
  normalized[NORMALIZED_ARGS] = true;
  return normalized;
}

function resolveCommand(rawArgs) {
  const args = normalizeRequestArgs(rawArgs);
  const rawCmd = cleanOptionalString(args.command) || cleanOptionalString(args.action) || cleanOptionalString(args.cmd) || '';
  if (rawCmd) {
    const key = String(rawCmd).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (BLOCKED_COMMANDS.has(key) || BLOCKED_COMMANDS.has(key.replace(/_/g, ''))) {
      throw new Error(`命令 ${rawCmd} 已被 CodeGraph 插件安全策略禁用，无法执行`);
    }
    const canonical = COMMAND_ALIASES.get(key) || COMMAND_ALIASES.get(key.replace(/_/g, ''));
    if (!canonical) {
      throw new Error(
        `未知命令: ${rawCmd}。支持命令: SearchGraph, TracePath, GetSnippet, GetArchitecture, GetGraphSchema, SearchCode, QueryGraph, ListProjects, IndexRepository, IndexStatus, DetectChanges`
      );
    }
    return canonical;
  }

  // Fallback inference when caller omits command (strictly ignore null/whitespace)
  if (cleanOptionalString(args.qualified_name)) return 'GetSnippet';
  if (cleanOptionalString(args.function_name)) return 'TracePath';
  if (cleanOptionalString(args.repo_path) || cleanOptionalString(args.path)) return 'IndexRepository';
  if (cleanOptionalString(args.cypher)) return 'QueryGraph';
  const queryText = cleanOptionalString(args.query) || '';
  if (/^\s*(MATCH|OPTIONAL\s+MATCH|WITH|CALL|UNWIND|RETURN)\b/i.test(queryText)) {
    return 'QueryGraph';
  }
  const hasSemantic = hasNonEmptyArrayInput(args.semantic_query);
  const hasGraphOnlyFilters = Boolean(
    cleanOptionalString(args.relationship) ||
      cleanOptionalString(args.min_degree) !== undefined ||
      cleanOptionalString(args.max_degree) !== undefined ||
      parseBool(args.include_connected) !== undefined ||
      parseBool(args.exclude_entry_points) !== undefined ||
      cleanOptionalString(args.offset) !== undefined
  );
  // Route grep-style { pattern, file_pattern? } to SearchCode before falling into SearchGraph
  if (
    cleanOptionalString(args.pattern) &&
    !cleanOptionalString(args.name_pattern) &&
    !queryText &&
    !hasSemantic &&
    !cleanOptionalString(args.label) &&
    !cleanOptionalString(args.qn_pattern) &&
    !hasGraphOnlyFilters
  ) {
    return 'SearchCode';
  }
  if (
    queryText ||
    cleanOptionalString(args.name_pattern) ||
    cleanOptionalString(args.qn_pattern) ||
    hasSemantic ||
    cleanOptionalString(args.label) ||
    cleanOptionalString(args.file_pattern) ||
    hasGraphOnlyFilters
  ) {
    return 'SearchGraph';
  }
  if (hasNonEmptyArrayInput(args.aspects)) return 'GetArchitecture';
  if (cleanOptionalString(args.base_branch) || cleanOptionalString(args.since) || cleanOptionalString(args.scope)) {
    return 'DetectChanges';
  }
  return 'ListProjects';
}

function resolveTarget(rawTarget, config) {
  const requested = cleanOptionalString(rawTarget) || cleanOptionalString(config.defaultTarget) || 'backend';
  const normalized = requested.toLowerCase();

  let matchedName = null;
  let matchedCfg = null;
  if (config.targets[normalized]) {
    matchedName = normalized;
    matchedCfg = config.targets[normalized];
  } else {
    for (const [name, cfg] of Object.entries(config.targets)) {
      const aliases = Array.isArray(cfg.aliases) ? cfg.aliases : [];
      if (name.toLowerCase() === normalized || aliases.some((a) => String(a).toLowerCase() === normalized)) {
        matchedName = name;
        matchedCfg = cfg;
        break;
      }
    }
  }

  if (!matchedCfg) {
    const available = Object.keys(config.targets).join(', ');
    throw new Error(`未知 target: "${requested}"。可用 target: ${available}`);
  }
  if (matchedCfg.hostDisabled) {
    throw new Error(`target "${matchedName}" 对应的主机在 hosts.json 中已禁用 (enabled: false)`);
  }
  return { targetName: matchedName, targetCfg: matchedCfg };
}

function resolveProject(args, targetCfg) {
  const explicit = cleanOptionalString(args.project) || cleanOptionalString(args.project_name) || cleanOptionalString(args.project_id);
  if (explicit) return explicit;
  if (targetCfg.defaultProject) return targetCfg.defaultProject;
  throw new Error('缺少 project 参数，且当前 target 未配置 defaultProject；请先调用 ListProjects 查看项目名');
}

function cleanOptionalString(value) {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed || undefined;
}

function assignIfDefined(obj, key, value) {
  if (value !== undefined && value !== null && value !== '') {
    obj[key] = value;
  }
}

function requireEnum(value, allowedSet, fieldName) {
  if (value === undefined || value === null || value === '') return undefined;
  const norm = String(value).trim().toLowerCase();
  if (!norm) return undefined;
  if (!allowedSet.has(norm)) {
    throw new Error(`参数 ${fieldName} 无效: "${String(value).trim()}"，可选值: ${Array.from(allowedSet).join(', ')}`);
  }
  return norm;
}

const COMMAND_BUILDERS = {
  SearchGraph: {
    mcpTool: 'search_graph',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const payload = { project };
      assignIfDefined(payload, 'query', cleanOptionalString(args.query));
      assignIfDefined(
        payload,
        'name_pattern',
        cleanOptionalString(args.name_pattern) || cleanOptionalString(args.pattern)
      );
      assignIfDefined(
        payload,
        'qn_pattern',
        cleanOptionalString(args.qn_pattern)
      );
      assignIfDefined(payload, 'semantic_query', parseStringArray(args.semantic_query, 'semantic_query'));
      assignIfDefined(payload, 'label', cleanOptionalString(args.label));
      assignIfDefined(payload, 'file_pattern', cleanOptionalString(args.file_pattern));
      assignIfDefined(payload, 'relationship', cleanOptionalString(args.relationship));
      assignIfDefined(payload, 'include_connected', parseBool(args.include_connected));
      assignIfDefined(payload, 'exclude_entry_points', parseBool(args.exclude_entry_points));
      assignIfDefined(payload, 'min_degree', parseIntParam(args.min_degree, 'min_degree', { min: 0 }));
      assignIfDefined(payload, 'max_degree', parseIntParam(args.max_degree, 'max_degree', { min: 0 }));
      const explicitLimit = parseIntParam(args.limit, 'limit', { min: 1 });
      const explicitSemanticLimit = parseIntParam(args.semantic_limit, 'semantic_limit', { min: 1 });
      const hasSemanticOnly =
        Boolean(payload.semantic_query) &&
        !payload.query &&
        !payload.name_pattern &&
        !payload.qn_pattern &&
        !payload.label &&
        !payload.file_pattern &&
        !payload.relationship;
      payload.limit = explicitLimit !== undefined ? explicitLimit : hasSemanticOnly ? 10 : 30;
      if (payload.semantic_query) {
        // cbm v0.12.1 separates semantic_limit from limit (default 50 unless explicitly set)
        payload.semantic_limit = explicitSemanticLimit ?? payload.limit;
      } else {
        assignIfDefined(payload, 'semantic_limit', explicitSemanticLimit);
      }
      assignIfDefined(payload, 'offset', parseIntParam(args.offset, 'offset', { min: 0 }));
      assignIfDefined(payload, 'semantic_offset', parseIntParam(args.semantic_offset, 'semantic_offset', { min: 0 }));
      return { project, payload, pureSemantic: hasSemanticOnly };
    }
  },

  TracePath: {
    mcpTool: 'trace_path',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const functionName =
        cleanOptionalString(args.function_name) ||
        cleanOptionalString(args.qualified_name) ||
        cleanOptionalString(args.symbol) ||
        cleanOptionalString(args.name);
      if (!functionName || !String(functionName).trim()) {
        throw new Error('TracePath 必须提供 function_name 参数');
      }
      const payload = { project, function_name: String(functionName).trim() };
      assignIfDefined(payload, 'mode', requireEnum(args.mode, ALLOWED_TRACE_MODES, 'mode'));
      assignIfDefined(payload, 'direction', requireEnum(args.direction, ALLOWED_TRACE_DIRECTIONS, 'direction'));
      assignIfDefined(payload, 'depth', parseIntParam(args.depth, 'depth', { min: 1 }));
      assignIfDefined(payload, 'parameter_name', cleanOptionalString(args.parameter_name));
      assignIfDefined(payload, 'edge_types', parseStringArray(args.edge_types, 'edge_types'));
      assignIfDefined(payload, 'include_tests', parseBool(args.include_tests));
      assignIfDefined(payload, 'risk_labels', parseBool(args.risk_labels));
      return { project, payload };
    }
  },

  GetSnippet: {
    mcpTool: 'get_code_snippet',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const qn =
        cleanOptionalString(args.qualified_name) ||
        cleanOptionalString(args.symbol) ||
        cleanOptionalString(args.function_name) ||
        cleanOptionalString(args.name);
      if (!qn || !String(qn).trim()) {
        throw new Error('GetSnippet 必须提供 qualified_name 参数（建议先由 SearchGraph 获取）');
      }
      const payload = { project, qualified_name: String(qn).trim() };
      assignIfDefined(payload, 'include_neighbors', parseBool(args.include_neighbors));
      assignIfDefined(payload, 'source_mode', requireEnum(args.source_mode, ALLOWED_SNIPPET_SOURCE_MODES, 'source_mode'));
      return { project, payload };
    }
  },

  GetArchitecture: {
    mcpTool: 'get_architecture',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const payload = { project };
      assignIfDefined(payload, 'aspects', parseStringArray(args.aspects, 'aspects'));
      assignIfDefined(payload, 'path', cleanOptionalString(args.path));
      return { project, payload };
    }
  },

  GetGraphSchema: {
    mcpTool: 'get_graph_schema',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      return { project, payload: { project } };
    }
  },

  SearchCode: {
    mcpTool: 'search_code',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const rawPattern =
        args.pattern !== undefined && args.pattern !== null && String(args.pattern).trim()
          ? String(args.pattern)
          : args.query !== undefined && args.query !== null && String(args.query).trim()
            ? String(args.query)
            : '';
      if (!rawPattern) {
        throw new Error('SearchCode 必须提供 pattern 参数');
      }
      const payload = { project, pattern: rawPattern };
      assignIfDefined(payload, 'mode', requireEnum(args.mode, ALLOWED_SEARCH_CODE_MODES, 'mode'));
      assignIfDefined(payload, 'file_pattern', cleanOptionalString(args.file_pattern));
      assignIfDefined(payload, 'path_filter', cleanOptionalString(args.path_filter));
      assignIfDefined(payload, 'regex', parseBool(args.regex));
      assignIfDefined(payload, 'context', parseIntParam(args.context, 'context', { min: 0 }));
      assignIfDefined(payload, 'limit', parseIntParam(args.limit, 'limit', { min: 1 }));
      return { project, payload };
    }
  },

  QueryGraph: {
    mcpTool: 'query_graph',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const query = cleanOptionalString(args.query) || cleanOptionalString(args.cypher);
      if (!query) {
        throw new Error('QueryGraph 必须提供 Cypher query 参数');
      }
      const payload = { project, query: String(query).trim() };
      assignIfDefined(payload, 'max_rows', parseIntParam(args.max_rows, 'max_rows', { min: 1 }));
      return { project, payload };
    }
  },

  ListProjects: {
    mcpTool: 'list_projects',
    timeoutKind: 'query',
    buildPayload() {
      return { project: null, payload: {} };
    }
  },

  IndexRepository: {
    mcpTool: 'index_repository',
    timeoutKind: 'index',
    buildPayload(args, targetCfg, config) {
      const status = parseBool(args.status);
      const indexWorktree = parseBool(args.index_worktree);
      const asyncFlag = parseBool(args.async);
      const nameOverride = cleanOptionalString(args.name);
      const mode =
        requireEnum(args.mode, ALLOWED_INDEX_MODES, 'mode') || config.defaultIndexMode || DEFAULT_INDEX_MODE;
      let repoPath = cleanOptionalString(args.repo_path) || cleanOptionalString(args.path);
      if (repoPath && repoPath.toLowerCase() === 'default') {
        repoPath = targetCfg.defaultRepoPath;
      }
      if (!repoPath && (mode === 'cross-repo-intelligence' || status === true)) {
        repoPath = targetCfg.defaultRepoPath;
      }
      if (!repoPath) {
        throw new Error('IndexRepository 必须提供目标机上的绝对路径 repo_path（或传入 "default" 使用当前端默认仓库）');
      }
      if (!path.posix.isAbsolute(repoPath)) {
        throw new Error(`IndexRepository 的 repo_path 必须是绝对路径，实际收到: "${repoPath}"`);
      }
      if (status === true) {
        const payload = { repo_path: repoPath, status: true };
        assignIfDefined(payload, 'name', nameOverride);
        return { project: null, payload };
      }
      const payload = {
        repo_path: repoPath,
        mode
      };
      assignIfDefined(payload, 'name', nameOverride);
      assignIfDefined(payload, 'persistence', parseBool(args.persistence));
      assignIfDefined(payload, 'index_worktree', indexWorktree);
      assignIfDefined(payload, 'async', asyncFlag);
      assignIfDefined(payload, 'target_projects', parseStringArray(args.target_projects, 'target_projects'));
      return { project: null, payload };
    }
  },

  IndexStatus: {
    mcpTool: 'index_status',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      return { project, payload: { project } };
    }
  },

  DetectChanges: {
    mcpTool: 'detect_changes',
    timeoutKind: 'query',
    buildPayload(args, targetCfg) {
      const project = resolveProject(args, targetCfg);
      const payload = { project };
      let baseBranch = cleanOptionalString(args.base_branch);
      const since = cleanOptionalString(args.since);
      const scope = requireEnum(args.scope, ALLOWED_CHANGE_SCOPES, 'scope');
      // Inject defaultBaseBranch (custom-main) even when scope/since are passed:
      // cbm 0.8.1 ignores `since` and defaults `base_branch` to "main" unless explicitly set,
      // while cbm >=0.12.1 overrides `base_branch` with `since` internally when both exist.
      if (!baseBranch && project === targetCfg.defaultProject && targetCfg.defaultBaseBranch) {
        baseBranch = targetCfg.defaultBaseBranch;
      }
      assignIfDefined(payload, 'base_branch', baseBranch);
      assignIfDefined(payload, 'depth', parseIntParam(args.depth, 'depth', { min: 1 }));
      assignIfDefined(payload, 'scope', scope);
      assignIfDefined(payload, 'since', since);
      return { project, payload };
    }
  }
};

const ALLOWED_MCP_TOOLS = new Set(Object.values(COMMAND_BUILDERS).map((spec) => spec.mcpTool));

function posixSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function parseJsonResponse(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    // Fall back to scanning first balanced {...} object if extra log lines exist
  }
  const len = trimmed.length;
  for (let start = trimmed.indexOf('{'); start !== -1; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < len; i++) {
      const ch = trimmed.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === 92) escaped = true;
        else if (ch === 34) inString = false;
        continue;
      }
      if (ch === 34) inString = true;
      else if (ch === 123) depth++;
      else if (ch === 125) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1));
          } catch (_) {
            break;
          }
        }
      }
    }
  }
  return null;
}

function buildRemoteSshArgs(targetCfg, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS) {
  const sshCfg = targetCfg.ssh || {};
  if (!sshCfg.host || !sshCfg.username) {
    throw new Error('frontend/ssh target 缺少 host 或 username 配置（检查 targets.json 或 hosts.json）');
  }
  const args = [
    '-p',
    String(sshCfg.port || 22),
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${Number(sshCfg.connectTimeoutSec || 8)}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3'
  ];
  if (sshCfg.privateKeyPath) {
    args.push('-i', sshCfg.privateKeyPath);
  }
  const binPath = targetCfg.binPath || DEFAULT_CBM_BIN;
  const remoteTimeoutSec = Math.max(5, Math.ceil((timeoutMs || DEFAULT_QUERY_TIMEOUT_MS) / 1000) + 5);
  const quotedBin = posixSingleQuote(binPath);
  // Wrap with timeout when available so dropped SSH sessions never leave orphan remote MCP processes
  const remoteCmd = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 ${remoteTimeoutSec} ${quotedBin}; else exec ${quotedBin}; fi`;
  args.push(`${sshCfg.username}@${sshCfg.host}`, remoteCmd);
  return args;
}

function buildMcpStdioInput(mcpTool, payload) {
  return [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'CodeGraph', version: '1.0.0' }
      }
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: mcpTool,
        arguments: payload
      }
    })
  ].join('\n') + '\n';
}

function extractMcpToolResponse(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  let initError = null;
  let callReply = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (msg && msg.id === 1 && msg.error) {
      initError = msg.error;
    }
    if (msg && msg.id === 2) {
      callReply = msg;
      break;
    }
  }
  if (!callReply) {
    if (initError) {
      throw new Error(`MCP initialize 失败: ${initError.message || JSON.stringify(initError)}`);
    }
    return null;
  }

  return parseMcpCallReply(callReply);
}

function parseMcpCallReply(callReply) {
  if (!callReply || typeof callReply !== 'object') {
    throw new Error('MCP tools/call 返回格式无效');
  }
  if (callReply.error) {
    throw new Error(callReply.error.message || JSON.stringify(callReply.error));
  }

  const res = callReply.result;
  if (!res || typeof res !== 'object') {
    throw new Error('MCP tools/call 返回缺少 result 字段');
  }

  const textParts = Array.isArray(res.content)
    ? res.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text)
    : [];
  const joinedText = textParts.join('\n').trim();

  if (res.isError) {
    const parsedErr = parseJsonResponse(joinedText);
    if (parsedErr && typeof parsedErr === 'object' && parsedErr.error) {
      throw new Error(formatCbmError(parsedErr));
    }
    throw new Error(joinedText || 'MCP 工具返回错误 (isError=true)');
  }

  if (joinedText) {
    let parsed = null;
    try {
      parsed = JSON.parse(joinedText);
    } catch (_) {
      parsed = null;
    }
    if (parsed !== null) {
      if (parsed && typeof parsed === 'object' && (parsed.error || parsed.status === 'error')) {
        throw new Error(formatCbmError(parsed));
      }
      return parsed;
    }
    return { __rawText: joinedText };
  }

  if (res.structuredContent !== undefined) {
    return res.structuredContent;
  }
  return res;
}

/** Run `spawn(cmd, args)` writing MCP JSON-RPC requests to stdin. */
function defaultRunCommand({ cmd, cmdArgs, stdinData, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, cmdArgs, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutDecoder = new StringDecoder('utf8');
    let stdoutLineBuf = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let stdinClosed = false;
    let killTimer = null;
    let postReplyTimer = null;

    const closeStdin = () => {
      if (stdinClosed) return;
      stdinClosed = true;
      try {
        child.stdin.end();
      } catch (_) {}
    };

    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (postReplyTimer) {
        clearTimeout(postReplyTimer);
        postReplyTimer = null;
      }
    };

    const schedulePostReplyExit = () => {
      if (postReplyTimer || settled) return;
      postReplyTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch (_) {}
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (_) {}
        }, 1000);
        killTimer.unref();
      }, 5000);
      postReplyTimer.unref();
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      closeStdin();
      clearTimers();
      reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      closeStdin();
      try {
        child.kill('SIGTERM');
      } catch (_) {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {}
      }, 1000);
      killTimer.unref();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_EXEC_OUTPUT_BYTES) {
        closeStdin();
        try {
          child.kill('SIGKILL');
        } catch (_) {}
        return finishError(new Error(`stdout 超过上限 (${MAX_EXEC_OUTPUT_BYTES} bytes)`));
      }
      stdoutChunks.push(chunk);

      if (!stdinClosed) {
        stdoutLineBuf += stdoutDecoder.write(chunk);
        let nlIdx;
        while ((nlIdx = stdoutLineBuf.indexOf('\n')) !== -1) {
          const line = stdoutLineBuf.slice(0, nlIdx).trim();
          stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
          if (!line.startsWith('{')) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (_) {
            continue;
          }
          if (msg && (msg.id === 2 || (msg.id === 1 && msg.error))) {
            closeStdin();
            schedulePostReplyExit();
            break;
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 256 * 1024) {
        stderrChunks.push(chunk);
      }
    });

    child.on('error', (err) => finishError(err));

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      stdinClosed = true;
      clearTimers();
      resolve({
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      });
    });

    child.stdin.on('error', () => {
      // Close handler reports actual exit status/stderr if child exits early
    });
    // Keep stdin open until the MCP tools/call (id=2) reply arrives so long-running
    // commands (e.g. IndexRepository) do not hit server-side stdin-EOF shutdown timers.
    child.stdin.write(stdinData, 'utf8');
  });
}

/**
 * Resolve local codebase-memory-mcp binary:
 * 1) Use configured path when present on disk;
 * 2) Otherwise look for pre-extracted or bundled .tar.gz inside plugin bin/ matching Linux arch.
 */
function resolveLocalCbmBinary(configuredBinPath, options = {}) {
  const defaultBin = options.defaultBinPath || DEFAULT_CBM_BIN;
  const candidate = configuredBinPath || defaultBin;
  if (candidate && fs.existsSync(candidate)) {
    return candidate;
  }
  const allowBundledFallback =
    options.allowBundledFallback === true ||
    !configuredBinPath ||
    configuredBinPath === defaultBin;
  if (!allowBundledFallback) {
    return candidate;
  }
  const baseDir = options.baseDir || __dirname;
  const platform = options.platform || process.platform;
  const nodeArch = options.arch || process.arch;
  if (platform !== 'linux') {
    return candidate;
  }
  const archMap = { x64: 'amd64', arm64: 'arm64' };
  const mappedArch = archMap[nodeArch];
  if (!mappedArch) {
    return candidate;
  }

  const binDir = path.join(baseDir, 'bin');
  const directBin = path.join(binDir, `codebase-memory-mcp-linux-${mappedArch}`);
  if (fs.existsSync(directBin)) {
    return directBin;
  }
  const fallbackFlatBin = path.join(binDir, 'codebase-memory-mcp');
  if (fs.existsSync(fallbackFlatBin)) {
    return fallbackFlatBin;
  }

  const archivePath = path.join(binDir, `codebase-memory-mcp-linux-${mappedArch}-portable.tar.gz`);
  if (!fs.existsSync(archivePath)) {
    return candidate;
  }

  const tmpDir = path.join(binDir, `.extract-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    execFileSync('tar', ['-xzf', archivePath, '-C', tmpDir], { stdio: 'pipe', timeout: 60000 });
    const extracted = path.join(tmpDir, 'codebase-memory-mcp');
    if (!fs.existsSync(extracted)) {
      return candidate;
    }
    try {
      fs.chmodSync(extracted, 0o755);
    } catch (_) {}
    if (!fs.existsSync(directBin)) {
      fs.renameSync(extracted, directBin);
    }
    return fs.existsSync(directBin) ? directBin : candidate;
  } catch (err) {
    if (fs.existsSync(directBin)) return directBin;
    throw new Error(`自动解压随包内置二进制失败 (${archivePath}): ${err.message}`);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

async function executeCbmMcp({ targetCfg, mcpTool, payload, timeoutMs, runCommandFn = defaultRunCommand, baseDir = __dirname }) {
  if (!ALLOWED_MCP_TOOLS.has(mcpTool)) {
    throw new Error(`非白名单 MCP 工具: ${mcpTool}`);
  }
  const stdinData = buildMcpStdioInput(mcpTool, payload);
  const configuredBin = targetCfg.binPath || DEFAULT_CBM_BIN;
  const transport = targetCfg.transport || 'local';

  let cmd;
  let cmdArgs;
  if (transport === 'local') {
    cmd = resolveLocalCbmBinary(configuredBin, { baseDir });
    cmdArgs = [];
  } else if (transport === 'ssh') {
    cmd = 'ssh';
    cmdArgs = buildRemoteSshArgs(targetCfg, timeoutMs);
  } else {
    throw new Error(`不支持的传输类型: ${transport}`);
  }

  const res = await runCommandFn({ cmd, cmdArgs, stdinData, timeoutMs });
  const outStr = (res.stdout || '').trim();
  const errStr = (res.stderr || '').trim();

  if (res.timedOut) {
    const tailErr = errStr ? ` | stderr: ${errStr.slice(-300)}` : '';
    throw new Error(`执行超时 (${timeoutMs}ms)${tailErr}`);
  }

  const extracted = extractMcpToolResponse(outStr);
  if (extracted !== null) {
    return extracted;
  }

  const errJson = parseJsonResponse(errStr);
  if (errJson && errJson.error) {
    throw new Error(formatCbmError(errJson));
  }

  if (res.code !== 0) {
    const tailErr = errStr ? ` | stderr: ${errStr.slice(-300)}` : '';
    throw new Error(`命令退出码 ${res.code}${res.signal ? ` (${res.signal})` : ''}${tailErr}`);
  }

  throw new Error(`未收到 MCP tools/call (id=2) 响应 (stdout: ${outStr.slice(0, 200)})`);
}

function formatCbmError(errObj) {
  const primary =
    errObj.error ||
    errObj.message ||
    (typeof errObj.status === 'string' && errObj.status !== 'ok' ? errObj.status : null) ||
    JSON.stringify(errObj);
  const parts = [String(primary)];
  if (errObj.hint) parts.push(`提示: ${errObj.hint}`);
  if (Array.isArray(errObj.available_projects) && errObj.available_projects.length > 0) {
    parts.push(`可用项目: ${errObj.available_projects.join(', ')}`);
  }
  return parts.join(' | ');
}

function parseRawCount(rawText, key) {
  if (typeof rawText !== 'string') return undefined;
  const re = new RegExp(`^${key}:\\s*(\\d+)`, 'm');
  const m = rawText.match(re);
  return m ? Number(m[1]) : undefined;
}

function summarizeResult(command, targetName, project, data, meta = {}) {
  const raw = data && typeof data === 'object' && typeof data.__rawText === 'string' ? data.__rawText : null;
  if (raw !== null) {
    if (command === 'ListProjects') {
      const count = parseRawCount(raw, 'projects');
      if (count !== undefined) return `CodeGraph[${targetName}] 已索引项目共 ${count} 个。`;
    }
    if (command === 'SearchGraph') {
      const semCount = parseRawCount(raw, 'semantic_returned') ?? parseRawCount(raw, 'semantic') ?? 0;
      const semHasMore = /^semantic_has_more:\s*true/m.test(raw);
      if (meta.pureSemantic) {
        return `CodeGraph[${targetName}/${project}] SearchGraph 语义匹配返回 ${semCount} 条${semHasMore ? '（可提高 limit 或传 semantic_offset 翻页）' : ''}。`;
      }
      const count = parseRawCount(raw, 'returned') ?? parseRawCount(raw, 'results') ?? 0;
      const total = parseRawCount(raw, 'total') ?? count;
      const hasMore = /^has_more:\s*true/m.test(raw);
      const more = hasMore ? '（已截断，可用 offset 翻页或加过滤条件）' : '';
      return `CodeGraph[${targetName}/${project}] SearchGraph 命中 ${total} 条，返回 ${count} 条${semCount ? ` + 语义 ${semCount} 条` : ''}${more}。`;
    }
    if (command === 'SearchCode') {
      const count = parseRawCount(raw, 'results') ?? parseRawCount(raw, 'files');
      if (count !== undefined) {
        return `CodeGraph[${targetName}/${project}] SearchCode 返回 ${count} 条结果。`;
      }
      return `CodeGraph[${targetName}/${project}] SearchCode 执行完成。`;
    }
    if (command === 'QueryGraph') {
      const rowCount = parseRawCount(raw, 'returned') ?? parseRawCount(raw, 'rows') ?? parseRawCount(raw, 'total') ?? 0;
      return `CodeGraph[${targetName}/${project}] QueryGraph 返回 ${rowCount} 行。`;
    }
    return `CodeGraph[${targetName}${project ? `/${project}` : ''}] ${command} 执行完成。`;
  }

  if (command === 'ListProjects' && Array.isArray(data.projects)) {
    return `CodeGraph[${targetName}] 已索引项目共 ${data.projects.length} 个。`;
  }
  if (command === 'SearchGraph') {
    const count = Array.isArray(data.results) ? data.results.length : 0;
    const total = data.total ?? count;
    const semCount = Array.isArray(data.semantic_results) ? data.semantic_results.length : 0;
    if (meta.pureSemantic) {
      return `CodeGraph[${targetName}/${project}] SearchGraph 语义匹配返回 ${semCount} 条（附带常规采样 ${count} 条）。`;
    }
    const more = data.has_more ? '（已截断，可用 offset 翻页或加过滤条件）' : '';
    return `CodeGraph[${targetName}/${project}] SearchGraph 命中 ${total} 条，返回 ${count} 条${semCount ? ` + 语义 ${semCount} 条` : ''}${more}。`;
  }
  if (command === 'SearchCode') {
    return `CodeGraph[${targetName}/${project}] SearchCode 原始命中 ${data.total_grep_matches ?? '?'} 处，去重函数 ${data.total_results ?? '?'} 个。`;
  }
  if (command === 'QueryGraph') {
    const rowCount = data.total ?? (Array.isArray(data.rows) ? data.rows.length : Array.isArray(data.results) ? data.results.length : 0);
    return `CodeGraph[${targetName}/${project}] QueryGraph 返回 ${rowCount} 行。`;
  }
  return `CodeGraph[${targetName}${project ? `/${project}` : ''}] ${command} 执行完成。`;
}

function getNarrowingHint(command) {
  switch (command) {
    case 'GetArchitecture':
      return '请传入 aspects（如 ["overview"] 或 ["clusters","packages","hotspots","dependencies"]）缩小范围';
    case 'GetSnippet':
      return '请关闭 include_neighbors，或根据返回的 file_path / start_line / end_line 改用 FileOperator / ServerFileOperator 分段读取';
    case 'SearchGraph':
      return '请使用 limit / offset / file_pattern / label 缩小范围';
    case 'SearchCode':
      return '请减小 limit / context，或传 path_filter / file_pattern / mode="files" 缩小范围';
    case 'QueryGraph':
      return '请在 Cypher 中加 LIMIT 或降低 max_rows';
    case 'TracePath':
      return '请减小 depth 或限定 direction / edge_types';
    case 'DetectChanges':
      return '请减小 depth 或传 scope="files"（仅列出变更文件）缩小范围';
    default:
      return '请缩小查询范围或指定目标项目';
  }
}

/**
 * Shrink bulky array fields structurally so valid JSON is preserved and higher-priority
 * summary sections (e.g. GetArchitecture clusters, SearchGraph semantic_results) survive.
 */
function shrinkObjectArraysToBudget(data, maxChars) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  // Ordered from lowest-priority bulky fields to higher-value summary fields
  const PRIORITY_ORDER = [
    'file_tree',
    'raw_matches',
    'results',
    'rows',
    'callees',
    'callers',
    'paths',
    'impacted_symbols',
    'changed_files',
    'projects',
    'node_labels',
    'edge_types',
    'packages',
    'boundaries',
    'layers',
    'hotspots',
    'entry_points',
    'routes',
    'clusters',
    'semantic_results'
  ];

  const arrayKeys = [
    ...PRIORITY_ORDER.filter((k) => Array.isArray(data[k]) && data[k].length > 0),
    ...Object.keys(data).filter((k) => !PRIORITY_ORDER.includes(k) && Array.isArray(data[k]) && data[k].length > 0)
  ];
  if (arrayKeys.length === 0) return null;

  const lengths = Object.fromEntries(arrayKeys.map((k) => [k, data[k].length]));
  const originalTotal = Object.values(lengths).reduce((a, b) => a + b, 0);
  if (originalTotal === 0) return null;

  const serializeCandidate = () => {
    const candidate = { ...data, _codegraph_trimmed: true };
    const trimmedFields = {};
    for (const key of arrayKeys) {
      candidate[key] = data[key].slice(0, lengths[key]);
      if (lengths[key] < data[key].length) {
        trimmedFields[key] = { kept: lengths[key], total: data[key].length };
      }
    }
    if (Object.keys(trimmedFields).length > 0) {
      candidate._trimmed_fields = trimmedFields;
    }
    return JSON.stringify(candidate);
  };

  for (let step = 0; step < 64; step++) {
    const serialized = serializeCandidate();
    if (serialized.length <= maxChars) {
      // Do not falsely return all-zero arrays when caller actually had >=1 item (except bulky auxiliary file_tree)
      const nonEmptyRemaining = arrayKeys.some((k) => lengths[k] > 0);
      const searchWasWiped =
        (Array.isArray(data.results) && data.results.length > 0 && lengths.results === 0 && !data.semantic_results?.length) ||
        (Array.isArray(data.rows) && data.rows.length > 0 && lengths.rows === 0);
      if (!nonEmptyRemaining || searchWasWiped) return null;
      return serialized;
    }

    // Pick lowest-priority array that can still be reduced (allow dropping auxiliary file_tree/raw_matches to 0, keep >=1 on primary if possible)
    let picked = null;
    for (const key of arrayKeys) {
      const floor = key === 'file_tree' || key === 'raw_matches' || (key === 'results' && lengths.semantic_results > 0) ? 0 : 1;
      if (lengths[key] > floor) {
        picked = key;
        break;
      }
    }
    if (!picked) {
      // Last resort: drop remaining arrays cleanly down to 0 except skip if it leaves all empty
      picked = arrayKeys.find((k) => lengths[k] > 0);
      if (!picked) break;
    }
    lengths[picked] = Math.floor(lengths[picked] / 2);
  }
  return null;
}

/**
 * Fallback structural shrinker for responses dominated by giant string fields (such as GetSnippet.source).
 * Cuts the longest string fields along line boundaries so JSON and metadata (file_path, start_line, etc.) stay valid.
 */
function shrinkLargeStringsToBudget(data, maxChars) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const LONG_STR_THRESHOLD = 400;
  const stringKeys = Object.keys(data)
    .filter((k) => typeof data[k] === 'string' && data[k].length > LONG_STR_THRESHOLD)
    .sort((a, b) => data[b].length - data[a].length);
  if (stringKeys.length === 0) return null;

  const lengths = Object.fromEntries(stringKeys.map((k) => [k, data[k].length]));
  const cutAtLineBoundary = (str, limit) => {
    if (limit >= str.length) return str;
    const slice = str.slice(0, limit);
    const lastNl = slice.lastIndexOf('\n');
    return lastNl >= Math.min(200, Math.floor(limit * 0.4)) ? slice.slice(0, lastNl + 1) : slice;
  };

  for (let step = 0; step < 32; step++) {
    const candidate = { ...data, _codegraph_trimmed: true };
    const trimmedFields = {};
    for (const k of stringKeys) {
      if (lengths[k] < data[k].length) {
        const sliced = cutAtLineBoundary(data[k], lengths[k]);
        candidate[k] = sliced;
        trimmedFields[k] = { kept_chars: sliced.length, total_chars: data[k].length };
      }
    }
    if (Object.keys(trimmedFields).length > 0) {
      candidate._trimmed_fields = trimmedFields;
    }
    const serialized = JSON.stringify(candidate);
    if (serialized.length <= maxChars) {
      return Object.keys(trimmedFields).length > 0 ? serialized : null;
    }
    const longestKey = stringKeys.reduce((best, k) => (lengths[k] > lengths[best] ? k : best), stringKeys[0]);
    if (lengths[longestKey] <= 128) break;
    lengths[longestKey] = Math.max(128, Math.floor(lengths[longestKey] * 0.6));
  }
  return null;
}

function formatResultText({ command, targetName, project, data, maxOutputChars, meta = {} }) {
  const summary = summarizeResult(command, targetName, project, data, meta);
  const header = `[CodeGraph] command=${command} target=${targetName}${project ? ` project=${project}` : ''}`;
  const hints = [];

  if (command === 'SearchGraph') {
    if (meta.pureSemantic) {
      hints.push('语义说明: semantic 结果已按语义相似度排序；如需扩大匹配可提高 limit 或传 semantic_offset 翻页。');
    } else if (data.has_more) {
      hints.push(`分页提示: total=${data.total}, has_more=true，可提高 limit/传 offset 或加 file_pattern/label 缩小范围。`);
    }
  }
  const scReturned = Array.isArray(data?.results)
    ? data.results.length
    : Array.isArray(data?.files)
      ? data.files.length
      : null;
  if (command === 'SearchCode' && typeof data.total_results === 'number' && scReturned !== null && data.total_results > scReturned) {
    const unitHint = Array.isArray(data?.files) && !Array.isArray(data?.results)
      ? `total_results=${data.total_results}（去重函数数）, 返回文件数=${scReturned}`
      : `total_results=${data.total_results}, 返回=${scReturned}`;
    hints.push(`截断提示: ${unitHint}，可提高 limit 或加 path_filter/file_pattern。`);
  }

  const narrowHint = getNarrowingHint(command);
  const trimArrayNote = `体积保护: 已按 ${maxOutputChars} 字符上限精简超大数组字段（保留合法 JSON 与核心摘要）；${narrowHint}。`;
  const trimTextNote = `体积保护: 已按 ${maxOutputChars} 字符上限按行精简超长文本字段（保留合法 JSON 与路径/行号元信息）；${narrowHint}。`;
  const baseOverhead = [header, summary, ...hints].join('\n').length + 2;
  const maxBodyChars = Math.max(400, maxOutputChars - baseOverhead);

  let body;
  if (data && typeof data === 'object' && typeof data.__rawText === 'string') {
    if (data.__rawText.length <= maxBodyChars) {
      body = data.__rawText;
    } else {
      const slice = data.__rawText.slice(0, maxBodyChars);
      const lastNl = slice.lastIndexOf('\n');
      const snapped = lastNl >= Math.min(200, Math.floor(maxBodyChars * 0.4)) ? slice.slice(0, lastNl + 1) : slice;
      body = `${snapped}\n... [已按 ${maxOutputChars} 字符上限截断，${narrowHint}]`;
    }
  } else {
    body = JSON.stringify(data, null, 2);
    if (body.length > maxBodyChars) {
      const compact = JSON.stringify(data);
      if (compact.length <= maxBodyChars) {
        body = compact;
      } else {
        const arrayBudget = Math.max(300, maxBodyChars - trimArrayNote.length - 2);
        const balancedArrays = shrinkObjectArraysToBudget(data, arrayBudget);
        if (balancedArrays) {
          hints.push(trimArrayNote);
          body = balancedArrays;
        } else {
          const textBudget = Math.max(300, maxBodyChars - trimTextNote.length - 2);
          const balancedStrings = shrinkLargeStringsToBudget(data, textBudget);
          if (balancedStrings) {
            hints.push(trimTextNote);
            body = balancedStrings;
          } else {
            body = `${compact.slice(0, maxBodyChars)}\n... [已按 ${maxOutputChars} 字符上限截断，${narrowHint}]`;
          }
        }
      }
    }
  }

  return [header, summary, ...hints, '', body].join('\n');
}

async function runRequest(rawReq, deps = {}) {
  const config = deps.config || loadRuntimeConfig(deps);
  const args = normalizeRequestArgs(rawReq);
  const command = resolveCommand(args);
  const builder = COMMAND_BUILDERS[command];
  const requestedTarget =
    cleanOptionalString(args.target) || cleanOptionalString(args.host) || cleanOptionalString(args.machine);
  const { targetName, targetCfg } = resolveTarget(requestedTarget, config);
  const { project, payload, ...meta } = builder.buildPayload(args, targetCfg, config);
  const requestedTimeout = toPositiveInt(args.timeout);
  const defaultTimeout = builder.timeoutKind === 'index' ? config.indexTimeoutMs : config.queryTimeoutMs;
  const timeoutMs = Math.min(requestedTimeout || defaultTimeout, MANIFEST_HARD_TIMEOUT_CEILING_MS);

  if (config.debug) {
    console.error(`[CodeGraph] target=${targetName} cmd=${command} tool=${builder.mcpTool} payload=${JSON.stringify(payload)}`);
  }

  const data = await executeCbmMcp({
    targetCfg,
    mcpTool: builder.mcpTool,
    payload,
    timeoutMs,
    runCommandFn: deps.runCommandFn || defaultRunCommand,
    baseDir: deps.baseDir || __dirname
  });

  const formattedText = formatResultText({
    command,
    targetName,
    project,
    data,
    maxOutputChars: config.maxOutputChars,
    meta
  });

  return {
    status: 'success',
    result: {
      content: [{ type: 'text', text: formattedText }]
    }
  };
}

function sendJsonAndExit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => {
    process.exit(0);
  });
}

function getSsh2ClientClass(deps = {}) {
  if (deps.Ssh2Client) return deps.Ssh2Client;
  if (!cachedSsh2ClientClass) {
    cachedSsh2ClientClass = require('ssh2').Client;
  }
  return cachedSsh2ClientClass;
}

function computeTargetConfigFingerprint(targetCfg) {
  if (!targetCfg || typeof targetCfg !== 'object') return '';
  return JSON.stringify({
    transport: targetCfg.transport || 'local',
    binPath: targetCfg.binPath || '',
    hostDisabled: Boolean(targetCfg.hostDisabled),
    ssh: targetCfg.ssh
      ? {
          host: targetCfg.ssh.host || '',
          port: targetCfg.ssh.port || 22,
          username: targetCfg.ssh.username || '',
          privateKeyPath: targetCfg.ssh.privateKeyPath || '',
          passphrase: targetCfg.ssh.passphrase || '',
          password: targetCfg.ssh.password || '',
          connectTimeoutSec: targetCfg.ssh.connectTimeoutSec || 8
        }
      : null
  });
}

function createAbortError(message = 'CodeGraph 请求已被取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function createSessionDropError(message, { retryable = true } = {}) {
  const err = new Error(message);
  err.isSessionDrop = true;
  err.retryable = retryable;
  return err;
}

function enrichCbmError(err, targetName) {
  const msg = err?.message || String(err);
  if (/fingerprint_mismatch/i.test(msg)) {
    return new Error(
      `${msg}（检测到目标端 ${targetName} 后台运行着不同指纹的旧版 codebase-memory-mcp 守护进程；请在该机器结束旧会话后执行 codebase-memory-mcp daemon stop）`
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

function delayWithSignal(ms, signal, { unref = false } = {}) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (unref && typeof timer.unref === 'function') timer.unref();
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function buildSsh2ConnectConfig(targetCfg, fsMod = fs) {
  const sshCfg = targetCfg.ssh || {};
  if (!sshCfg.host || !sshCfg.username) {
    throw new Error('远端 SSH 配置不完整（缺少 host 或 username），请检查 Plugin/LinuxShellExecutor/hosts.json 或 targets.json');
  }
  const connectCfg = {
    host: sshCfg.host,
    port: sshCfg.port || 22,
    username: sshCfg.username,
    readyTimeout: Math.min((sshCfg.connectTimeoutSec || 8) * 1000, SSH_READY_TIMEOUT_MS),
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX
  };
  if (sshCfg.privateKeyPath) {
    const keyPath = expandHomePath(sshCfg.privateKeyPath);
    if (fsMod.existsSync(keyPath)) {
      connectCfg.privateKey = fsMod.readFileSync(keyPath);
      if (sshCfg.passphrase) connectCfg.passphrase = sshCfg.passphrase;
    } else if (!sshCfg.password && !process.env.SSH_AUTH_SOCK) {
      throw new Error(`远端 SSH 私钥文件不存在: ${keyPath}`);
    }
  }
  if (sshCfg.password) {
    connectCfg.password = sshCfg.password;
  }
  if (process.env.SSH_AUTH_SOCK) {
    connectCfg.agent = process.env.SSH_AUTH_SOCK;
  }
  return connectCfg;
}

class PersistentMcpSession {
  constructor({ targetName, targetCfg, fingerprint, transport, debug = false }) {
    this.targetName = targetName;
    this.targetCfg = targetCfg;
    this.fingerprint = fingerprint;
    this.transport = transport;
    this.debug = Boolean(debug);
    this.nextRequestId = 2;
    this.inFlightCount = 0;
    this.waitQueue = [];
    this.pendingMap = new Map();
    this.stdoutDecoder = new StringDecoder('utf8');
    this.stdoutLineBuf = '';
    this.stderrTail = '';
    this.exitCode = null;
    this.destroyed = false;
    this.ready = false;
    this.closeListeners = [];
    this._bindTransport();
  }

  _bindTransport() {
    this.transport.onStdout((chunk) => this._onStdoutChunk(chunk));
    this.transport.onStderr((chunk) => this._onStderrChunk(chunk));
    this.transport.onClose((info = {}) => {
      if (info.exitCode !== undefined && info.exitCode !== null) {
        this.exitCode = info.exitCode;
      }
      const detail = this._buildExitErrorMessage(info.error, info.exitCode, info.signal);
      const retryable = !/fingerprint_mismatch/i.test(detail);
      this.destroy(createSessionDropError(detail, { retryable }));
    });
  }

  _buildExitErrorMessage(err, exitCode, signal) {
    const tail = this.stderrTail.trim();
    if (exitCode === 127 || /not found|No such file/i.test(tail)) {
      return `目标端 ${this.targetName} 未找到可执行文件 ${this.targetCfg.binPath || DEFAULT_CBM_BIN}${tail ? `: ${tail}` : ''}`;
    }
    if (err) {
      return `目标端 ${this.targetName} MCP 长连接异常断开: ${err.message || err}${tail ? ` | stderr: ${tail}` : ''}`;
    }
    return `目标端 ${this.targetName} MCP 长连接已关闭 (code=${exitCode ?? 'null'}, signal=${signal ?? 'null'})${tail ? ` | stderr: ${tail}` : ''}`;
  }

  _onStderrChunk(chunk) {
    if (!chunk) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    this.stderrTail = (this.stderrTail + text).slice(-8192);
  }

  _onStdoutChunk(chunk) {
    if (this.destroyed || !chunk) return;
    const text = Buffer.isBuffer(chunk) ? this.stdoutDecoder.write(chunk) : String(chunk);
    this.stdoutLineBuf += text;
    if (this.stdoutLineBuf.length > MAX_EXEC_OUTPUT_BYTES) {
      this.destroy(
        createSessionDropError(
          `目标端 ${this.targetName} 单行 MCP JSON 响应超过 ${MAX_EXEC_OUTPUT_BYTES} 字符安全上限，已熔断重连`,
          { retryable: false }
        )
      );
      return;
    }

    const lines = this.stdoutLineBuf.split(/\r?\n/);
    this.stdoutLineBuf = lines.pop();
    if (this.stdoutLineBuf.length > MAX_EXEC_OUTPUT_BYTES) {
      this.destroy(
        createSessionDropError(
          `目标端 ${this.targetName} 单行 MCP JSON 响应超过 ${MAX_EXEC_OUTPUT_BYTES} 字符安全上限，已熔断重连`,
          { retryable: false }
        )
      );
      return;
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith('{')) {
        if (this.debug) {
          console.error(`[CodeGraph:${this.targetName}] ignore non-JSON line: ${trimmed.slice(0, 200)}`);
        }
        continue;
      }
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (parseErr) {
        if (this.debug) {
          console.error(`[CodeGraph:${this.targetName}] ignore malformed JSON line: ${parseErr.message}`);
        }
        continue;
      }
      if (!msg || msg.id === undefined || msg.id === null) continue;
      const pending = this.pendingMap.get(msg.id);
      if (!pending) continue;
      this.pendingMap.delete(msg.id);
      pending.settleResolve(msg);
    }
  }

  _drainWaitQueue() {
    while (!this.destroyed && this.inFlightCount < MAX_IN_FLIGHT_PER_SESSION && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next.grant();
    }
  }

  _acquireSlot(signal) {
    if (this.destroyed) {
      return Promise.reject(createSessionDropError(`目标端 ${this.targetName} 长连接已关闭`, { retryable: true }));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }
    if (this.inFlightCount < MAX_IN_FLIGHT_PER_SESSION) {
      this.inFlightCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          cleanupAbort();
          if (this.destroyed) {
            reject(createSessionDropError(`目标端 ${this.targetName} 长连接已关闭`, { retryable: true }));
            return;
          }
          this.inFlightCount += 1;
          resolve();
        },
        abort: () => {
          const idx = this.waitQueue.indexOf(entry);
          if (idx !== -1) this.waitQueue.splice(idx, 1);
          cleanupAbort();
          reject(createAbortError());
        },
        rejectDrop: (dropErr) => {
          cleanupAbort();
          reject(dropErr);
        }
      };
      const cleanupAbort = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', entry.abort);
        }
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', entry.abort, { once: true });
      }
      this.waitQueue.push(entry);
    });
  }

  _releaseSlot() {
    this.inFlightCount = Math.max(0, this.inFlightCount - 1);
    this._drainWaitQueue();
  }

  _sendRpc({ id, method, params, timeoutMs, signal, destroyOnTimeout = true }) {
    return new Promise((resolve, reject) => {
      if (this.destroyed) {
        reject(createSessionDropError(`目标端 ${this.targetName} 长连接已关闭`, { retryable: true }));
        return;
      }
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }

      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const settleResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const handleInterrupt = (err, { sendCancel = true } = {}) => {
        this.pendingMap.delete(id);
        if (sendCancel && !this.destroyed) {
          try {
            this.transport.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: id, reason: err.message }
              })}\n`
            );
          } catch (_) {}
        }
        settleReject(err);
        if (destroyOnTimeout && !this.destroyed) {
          this.destroy(createSessionDropError(err.message, { retryable: false }));
        }
      };

      const onAbort = () => {
        handleInterrupt(createAbortError());
      };

      timer = setTimeout(() => {
        handleInterrupt(new Error(`CodeGraph (${this.targetName}) 执行超时 (${timeoutMs}ms)`));
      }, timeoutMs);

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pendingMap.set(id, { settleResolve, settleReject });

      try {
        this.transport.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params
          })}\n`
        );
      } catch (writeErr) {
        this.pendingMap.delete(id);
        const dropErr = createSessionDropError(
          `向目标端 ${this.targetName} 写入 MCP 请求失败: ${writeErr.message}`,
          { retryable: true }
        );
        settleReject(dropErr);
        this.destroy(dropErr);
      }
    });
  }

  async initializeSession({ timeoutMs = 15000, signal } = {}) {
    await this._acquireSlot(signal);
    try {
      const initReply = await this._sendRpc({
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'CodeGraph', version: '1.1.0' }
        },
        timeoutMs,
        signal,
        destroyOnTimeout: true
      });
      if (initReply?.error) {
        throw enrichCbmError(
          new Error(`MCP initialize 失败: ${initReply.error.message || JSON.stringify(initReply.error)}`),
          this.targetName
        );
      }
      this.transport.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      this.ready = true;
    } finally {
      this._releaseSlot();
    }
  }

  async callTool(mcpTool, payload, { timeoutMs, signal, destroyOnTimeout = true } = {}) {
    await this._acquireSlot(signal);
    try {
      const id = this.nextRequestId++;
      const reply = await this._sendRpc({
        id,
        method: 'tools/call',
        params: { name: mcpTool, arguments: payload },
        timeoutMs,
        signal,
        destroyOnTimeout
      });
      return parseMcpCallReply(reply);
    } finally {
      this._releaseSlot();
    }
  }

  onDestroyed(fn) {
    if (this.destroyed) {
      fn();
      return;
    }
    this.closeListeners.push(fn);
  }

  destroy(reasonError) {
    if (this.destroyed) return Promise.resolve();
    this.destroyed = true;
    this.ready = false;
    try {
      this.stdoutDecoder.end();
    } catch (_) {}
    this.stdoutLineBuf = '';

    const dropErr =
      reasonError || createSessionDropError(`目标端 ${this.targetName} MCP 会话已关闭`, { retryable: true });

    while (this.waitQueue.length > 0) {
      const entry = this.waitQueue.shift();
      try {
        entry.rejectDrop(dropErr);
      } catch (_) {}
    }

    for (const [id, pending] of this.pendingMap.entries()) {
      this.pendingMap.delete(id);
      pending.settleReject(dropErr);
    }

    const listeners = this.closeListeners.splice(0, this.closeListeners.length);
    for (const fn of listeners) {
      try {
        fn(dropErr);
      } catch (_) {}
    }

    return this.transport.close();
  }
}

function createLocalProcessTransport({ binPath }) {
  const child = spawn(binPath, [], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  let closed = false;
  let closeCb = null;
  let killTimer = null;
  let closeResolve = null;
  const closePromise = new Promise((r) => {
    closeResolve = r;
  });

  const emitClose = (info) => {
    if (closed) return;
    closed = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (closeResolve) {
      const r = closeResolve;
      closeResolve = null;
      r();
    }
    if (closeCb) closeCb(info);
  };

  child.on('error', (err) => emitClose({ error: err }));
  child.stdin.on('error', (err) => emitClose({ error: err }));
  child.stdout.on('error', (err) => emitClose({ error: err }));
  child.stderr.on('error', () => {});
  child.on('close', (code, signal) => emitClose({ exitCode: code, signal }));

  return {
    write(data) {
      if (closed || !child.stdin.writable) {
        throw new Error('本地 MCP stdin 不可写');
      }
      child.stdin.write(data);
    },
    onStdout(fn) {
      child.stdout.on('data', fn);
    },
    onStderr(fn) {
      child.stderr.on('data', fn);
    },
    onClose(fn) {
      closeCb = fn;
      if (closed) fn({});
    },
    close() {
      if (closed) return Promise.resolve();
      try {
        child.stdin.end();
      } catch (_) {}
      try {
        child.kill('SIGTERM');
      } catch (_) {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (_) {}
        emitClose({ signal: 'SIGKILL' });
      }, SHUTDOWN_FORCE_DESTROY_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      return Promise.race([
        closePromise,
        new Promise((r) => {
          const t = setTimeout(r, SHUTDOWN_FORCE_DESTROY_MS + 50);
          if (typeof t.unref === 'function') t.unref();
        })
      ]);
    }
  };
}

function createSsh2ExecTransport({ targetName, targetCfg, deps = {} }) {
  const Ssh2Client = getSsh2ClientClass(deps);
  const connectCfg = buildSsh2ConnectConfig(targetCfg, deps.fs || fs);
  const binPath = targetCfg.binPath || DEFAULT_CBM_BIN;
  const remoteCmd = posixSingleQuote(binPath);

  return new Promise((resolve, reject) => {
    const client = new Ssh2Client();
    let settled = false;
    let streamRef = null;
    let closed = false;
    let closeCb = null;
    let exitCode = null;
    let forceDestroyTimer = null;
    let closeResolve = null;
    const closePromise = new Promise((r) => {
      closeResolve = r;
    });

    const emitClose = (info = {}) => {
      if (closed) return;
      closed = true;
      if (forceDestroyTimer) {
        clearTimeout(forceDestroyTimer);
        forceDestroyTimer = null;
      }
      if (closeResolve) {
        const r = closeResolve;
        closeResolve = null;
        r();
      }
      if (!settled) {
        settled = true;
        reject(info.error || new Error(`SSH 连接 ${targetName} 在握手完成前已关闭`));
        return;
      }
      if (closeCb) closeCb({ exitCode, ...info });
    };

    const failConnect = (err) => {
      if (!settled) {
        settled = true;
        try {
          client.destroy();
        } catch (_) {}
        reject(new Error(`SSH 连接目标端 ${targetName} (${connectCfg.host}:${connectCfg.port}) 失败: ${err.message}`));
        return;
      }
      emitClose({ error: err });
    };

    client.on('error', failConnect);
    client.on('close', () => emitClose({}));
    client.on('end', () => emitClose({}));

    client.on('ready', () => {
      client.exec(remoteCmd, (execErr, stream) => {
        if (execErr) {
          failConnect(execErr);
          return;
        }
        streamRef = stream;
        stream.on('error', (err) => emitClose({ error: err }));
        stream.stderr.on('error', () => {});
        stream.on('exit', (code, signal) => {
          exitCode = code;
          if (code === 127) {
            emitClose({ exitCode: code, signal });
          }
        });
        stream.on('close', (code, signal) => {
          if (code !== undefined && code !== null) exitCode = code;
          emitClose({ exitCode, signal });
        });

        settled = true;
        resolve({
          write(data) {
            if (closed || !streamRef || !streamRef.writable) {
              throw new Error('远端 SSH exec 流不可写');
            }
            streamRef.write(data);
          },
          onStdout(fn) {
            streamRef.on('data', fn);
          },
          onStderr(fn) {
            streamRef.stderr.on('data', fn);
          },
          onClose(fn) {
            closeCb = fn;
            if (closed) fn({ exitCode });
          },
          close() {
            if (closed) return Promise.resolve();
            try {
              if (streamRef) {
                streamRef.end();
                streamRef.destroy();
              }
            } catch (_) {}
            try {
              client.end();
            } catch (_) {}
            forceDestroyTimer = setTimeout(() => {
              try {
                client.destroy();
              } catch (_) {}
              emitClose({ signal: 'SIGKILL' });
            }, SHUTDOWN_FORCE_DESTROY_MS);
            if (typeof forceDestroyTimer.unref === 'function') forceDestroyTimer.unref();
            return Promise.race([
              closePromise,
              new Promise((r) => {
                const t = setTimeout(r, SHUTDOWN_FORCE_DESTROY_MS + 50);
                if (typeof t.unref === 'function') t.unref();
              })
            ]);
          }
        });
      });
    });

    try {
      client.connect(connectCfg);
    } catch (err) {
      failConnect(err);
    }
  });
}

class McpSessionManager {
  constructor(deps = {}) {
    this.deps = deps;
    this.sessions = new Map();
    this.connectingPromises = new Map();
    this.freshnessCache = new Map();
    this.shuttingDown = false;
  }

  reconcileTargets(config) {
    const validNames = new Set(Object.keys(config?.targets || {}));
    for (const [targetName, session] of Array.from(this.sessions.entries())) {
      const targetCfg = config?.targets?.[targetName];
      if (!validNames.has(targetName) || targetCfg?.hostDisabled) {
        this.sessions.delete(targetName);
        this.invalidateFreshnessForTarget(targetName);
        void session.destroy(createSessionDropError(`目标端 ${targetName} 配置已禁用或移除`, { retryable: false }));
      }
    }
  }

  invalidateFreshnessForTarget(targetName) {
    const prefix = `${targetName}::`;
    for (const key of Array.from(this.freshnessCache.keys())) {
      if (key.startsWith(prefix)) this.freshnessCache.delete(key);
    }
  }

  invalidateFreshness(targetName, project) {
    if (!project) return;
    this.freshnessCache.delete(`${targetName}::${project}`);
  }

  async ensureSession(targetName, targetCfg, config, { signal } = {}) {
    if (this.shuttingDown) {
      throw new Error('CodeGraph 插件正在关闭，拒绝建立新连接');
    }
    this.reconcileTargets(config);

    if (targetCfg.hostDisabled) {
      throw new Error(`目标端 ${targetName} 对应的主机 ${targetCfg.hostId || ''} 已在 hosts.json 中禁用 (enabled: false)`);
    }

    const fingerprint = computeTargetConfigFingerprint(targetCfg);
    const existing = this.sessions.get(targetName);
    if (existing && !existing.destroyed && existing.ready && existing.fingerprint === fingerprint) {
      return existing;
    }
    if (existing) {
      this.sessions.delete(targetName);
      this.invalidateFreshnessForTarget(targetName);
      await existing.destroy(createSessionDropError(`目标端 ${targetName} 配置变更，重建连接`, { retryable: false }));
    }

    const inFlightConnect = this.connectingPromises.get(targetName);
    if (inFlightConnect && inFlightConnect.fingerprint === fingerprint) {
      return inFlightConnect.promise;
    }

    const connectPromise = (async () => {
      const transportKind = targetCfg.transport === 'ssh' ? 'ssh' : 'local';
      let transport;
      if (transportKind === 'ssh') {
        transport = await createSsh2ExecTransport({ targetName, targetCfg, deps: this.deps });
      } else {
        const binPath = resolveLocalCbmBinary(targetCfg.binPath, { baseDir: this.deps.baseDir || __dirname });
        if (!fs.existsSync(binPath)) {
          throw new Error(`本地 codebase-memory-mcp 二进制不存在: ${binPath}`);
        }
        transport = createLocalProcessTransport({ binPath });
      }

      const session = new PersistentMcpSession({
        targetName,
        targetCfg,
        fingerprint,
        transport,
        debug: config.debug
      });
      session.onDestroyed(() => {
        if (this.sessions.get(targetName) === session) {
          this.sessions.delete(targetName);
        }
      });

      try {
        await session.initializeSession({
          timeoutMs: Math.min(config.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS, 20000),
          signal
        });
      } catch (err) {
        await session.destroy(err);
        throw err;
      }

      if (this.shuttingDown) {
        await session.destroy(new Error('CodeGraph 插件正在关闭'));
        throw new Error('CodeGraph 插件正在关闭');
      }

      this.sessions.set(targetName, session);
      return session;
    })();

    const record = { fingerprint, promise: connectPromise };
    this.connectingPromises.set(targetName, record);
    try {
      return await connectPromise;
    } finally {
      if (this.connectingPromises.get(targetName) === record) {
        this.connectingPromises.delete(targetName);
      }
    }
  }

  async callWithResilience({ targetName, targetCfg, config, command, mcpTool, payload, timeoutMs, signal }) {
    const canRetryOnce = READ_ONLY_COMMANDS.has(command);
    let attempts = 0;
    while (true) {
      attempts += 1;
      let session;
      try {
        session = await this.ensureSession(targetName, targetCfg, config, { signal });
        return await session.callTool(mcpTool, payload, { timeoutMs, signal, destroyOnTimeout: true });
      } catch (err) {
        const enriched = enrichCbmError(err, targetName);
        if (
          canRetryOnce &&
          attempts === 1 &&
          err?.isSessionDrop &&
          err?.retryable !== false &&
          !signal?.aborted &&
          !this.shuttingDown
        ) {
          if (config.debug) {
            console.error(`[CodeGraph:${targetName}] read-only call retrying once after session drop: ${enriched.message}`);
          }
          continue;
        }
        throw enriched;
      }
    }
  }

  async checkFreshnessNote({ targetName, targetCfg, config, command, project, signal }) {
    if (!FRESHNESS_ELIGIBLE_COMMANDS.has(command)) return '';
    const effectiveProject = cleanOptionalString(project) || cleanOptionalString(targetCfg?.defaultProject);
    if (!effectiveProject || signal?.aborted || this.shuttingDown) return '';

    const cacheKey = `${targetName}::${effectiveProject}`;
    const now = Date.now();
    const cached = this.freshnessCache.get(cacheKey);
    if (cached && now - cached.checkedAt < FRESHNESS_CACHE_TTL_MS) {
      return cached.isCommitMismatch ? cached.note : '';
    }

    const session = this.sessions.get(targetName);
    if (!session || session.destroyed || !session.ready) return '';

    try {
      const probe = await session.callTool(
        'index_status',
        { project: effectiveProject, verbose: true, format: 'json' },
        { timeoutMs: FRESHNESS_PROBE_TIMEOUT_MS, signal, destroyOnTimeout: false }
      );
      const reasons = Array.isArray(probe?.freshness?.reasons) ? probe.freshness.reasons : [];
      const isCommitMismatch = reasons.includes('indexed_checkout_mismatch');
      const note = isCommitMismatch
        ? `[图谱新鲜度提示: 检测到项目 ${effectiveProject} 存在新的 Git 提交或分支切换（indexed_checkout_mismatch），当前行号/符号可能滞后；若需同步最新结构可调用 IndexRepository。]`
        : '';
      if (this.freshnessCache.size > 200) this.freshnessCache.clear();
      this.freshnessCache.set(cacheKey, { checkedAt: Date.now(), isCommitMismatch, note });
      return note;
    } catch (_) {
      this.freshnessCache.set(cacheKey, { checkedAt: Date.now(), isCommitMismatch: false, note: '' });
      return '';
    }
  }

  async closeAll() {
    this.shuttingDown = true;
    this.freshnessCache.clear();
    const allSessions = Array.from(this.sessions.values());
    this.sessions.clear();
    let shutdownTimer = null;
    try {
      await Promise.race([
        Promise.allSettled(allSessions.map((s) => s.destroy(new Error('CodeGraph 插件关闭')))),
        new Promise((resolve) => {
          shutdownTimer = setTimeout(resolve, SHUTDOWN_WAIT_TIMEOUT_MS);
        })
      ]);
    } catch (_) {
      // Ignore shutdown close errors
    } finally {
      if (shutdownTimer) clearTimeout(shutdownTimer);
    }
  }
}

let residentSessionManager = new McpSessionManager({ baseDir: __dirname });

function parseAsyncJobState(res) {
  if (!res || typeof res !== 'object') return null;
  if (typeof res.state === 'string') return res.state.toLowerCase();
  if (typeof res.__rawText === 'string') {
    const m = res.__rawText.match(/\bstate\s*:\s*(queued|running|succeeded|failed|cancelled)\b/i);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function inferProjectNameFromRepo(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') return null;
  const trimmed = repoPath.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return null;
  return trimmed.replace(/\//g, '-');
}

async function runAsyncIndexRepository({ sessionManager, targetName, targetCfg, config, payload, timeoutMs, signal, pollIntervalMs = INDEX_POLL_INTERVAL_MS }) {
  const asyncPayload = { ...payload, async: true };
  let startRes = null;

  for (let attempt = 0; attempt <= INDEX_BUSY_MAX_RETRIES; attempt++) {
    try {
      startRes = await sessionManager.callWithResilience({
        targetName,
        targetCfg,
        config,
        command: 'IndexRepository',
        mcpTool: 'index_repository',
        payload: asyncPayload,
        timeoutMs: Math.min(config.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS, timeoutMs),
        signal
      });
      break;
    } catch (err) {
      const msg = err?.message || '';
      const isRetryableBusy = /job limit reached|still being cancelled/i.test(msg);
      if (isRetryableBusy && attempt < INDEX_BUSY_MAX_RETRIES && !signal?.aborted) {
        await delayWithSignal(INDEX_BUSY_RETRY_DELAY_MS, signal);
        continue;
      }
      throw err;
    }
  }

  const projectKey =
    cleanOptionalString(startRes?.project) ||
    cleanOptionalString(payload.name) ||
    inferProjectNameFromRepo(payload.repo_path) ||
    cleanOptionalString(targetCfg?.defaultProject);
  const statusPayload = {
    repo_path: payload.repo_path,
    status: true
  };
  if (payload.name) statusPayload.name = payload.name;

  const waitBudgetMs = Math.min(INDEX_ASYNC_WAIT_MS, timeoutMs);
  const deadline = Date.now() + waitBudgetMs;
  let lastStatus = startRes;
  let state = parseAsyncJobState(startRes) || 'queued';

  while (state === 'queued' || state === 'running') {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        status: 'running_in_background',
        project: projectKey,
        repo_path: payload.repo_path,
        mode: payload.mode,
        state,
        async: true,
        message: `建图已由目标端 (${targetName}) 后台异步接管运行，等待超过 ${Math.round(waitBudgetMs / 1000)} 秒后优雅脱钩（不阻塞日常查图）；请稍后调用 IndexStatus 或 IndexRepository(status:true) 查看完成状态。`
      };
    }

    await delayWithSignal(Math.min(pollIntervalMs, remaining), signal);

    lastStatus = await sessionManager.callWithResilience({
      targetName,
      targetCfg,
      config,
      command: 'IndexRepository',
      mcpTool: 'index_repository',
      payload: statusPayload,
      timeoutMs: Math.min(config.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS, Math.max(5000, deadline - Date.now() + 2000)),
      signal
    });
    state = parseAsyncJobState(lastStatus) || state;
  }

  if (state === 'failed' || state === 'cancelled') {
    const detail = lastStatus?.error || lastStatus?.message || lastStatus?.__rawText || `state=${state}`;
    throw new Error(`异步建图任务未完成 (${state}): ${detail}`);
  }

  if (projectKey) {
    sessionManager.invalidateFreshness(targetName, projectKey);
    try {
      const stats = await sessionManager.callWithResilience({
        targetName,
        targetCfg,
        config,
        command: 'IndexStatus',
        mcpTool: 'index_status',
        payload: { project: projectKey, format: 'json' },
        timeoutMs: Math.min(config.queryTimeoutMs || DEFAULT_QUERY_TIMEOUT_MS, 15000),
        signal
      });
      if (stats && typeof stats === 'object' && !stats.__rawText) {
        return {
          ...stats,
          async: true,
          state: 'succeeded',
          started_at: lastStatus?.started_at,
          finished_at: lastStatus?.finished_at
        };
      }
    } catch (_) {
      // Fall back to job completion payload if supplemental index_status fails
    }
  }

  return lastStatus;
}

async function executeResidentRequest(rawReq, { signal, sessionManager = residentSessionManager, baseDir = __dirname, config: overrideConfig, pollIntervalMs = INDEX_POLL_INTERVAL_MS } = {}) {
  const config = overrideConfig || loadRuntimeConfig({ baseDir });
  const args = normalizeRequestArgs(rawReq);
  const command = resolveCommand(args);
  const builder = COMMAND_BUILDERS[command];
  const requestedTarget =
    cleanOptionalString(args.target) || cleanOptionalString(args.host) || cleanOptionalString(args.machine);
  const { targetName, targetCfg } = resolveTarget(requestedTarget, config);
  const { project, payload, ...meta } = builder.buildPayload(args, targetCfg, config);
  const requestedTimeout = toPositiveInt(args.timeout);
  const defaultTimeout = builder.timeoutKind === 'index' ? config.indexTimeoutMs : config.queryTimeoutMs;
  const timeoutMs = Math.min(requestedTimeout || defaultTimeout, MANIFEST_HARD_TIMEOUT_CEILING_MS);

  if (config.debug) {
    console.error(`[CodeGraph] resident target=${targetName} cmd=${command} tool=${builder.mcpTool} payload=${JSON.stringify(payload)}`);
  }

  let data;
  if (command === 'IndexRepository' && payload.status !== true && payload.mode !== 'cross-repo-intelligence') {
    data = await runAsyncIndexRepository({
      sessionManager,
      targetName,
      targetCfg,
      config,
      payload,
      timeoutMs,
      signal,
      pollIntervalMs
    });
  } else {
    data = await sessionManager.callWithResilience({
      targetName,
      targetCfg,
      config,
      command,
      mcpTool: builder.mcpTool,
      payload,
      timeoutMs,
      signal
    });
  }

  const formattedText = formatResultText({
    command,
    targetName,
    project: project || data?.project || null,
    data,
    maxOutputChars: config.maxOutputChars,
    meta
  });

  const freshnessNote = await sessionManager.checkFreshnessNote({
    targetName,
    targetCfg,
    config,
    command,
    project,
    signal
  });

  const finalText = freshnessNote ? `${freshnessNote}\n${formattedText}` : formattedText;
  return {
    status: 'success',
    result: {
      content: [{ type: 'text', text: finalText }]
    }
  };
}

async function warmUpBackend(deps = {}) {
  let debug = process.env.CODEGRAPH_DEBUG === 'true';
  try {
    const config = deps.config || loadRuntimeConfig({ baseDir: deps.baseDir || __dirname });
    debug = Boolean(config.debug);
    if (!config.targets?.backend) return;
    await (deps.sessionManager || residentSessionManager).ensureSession('backend', config.targets.backend, config);
  } catch (err) {
    if (debug) {
      console.error(`[CodeGraph] background backend warmup skipped: ${err.message}`);
    }
  }
}

function initialize(initialConfig = {}, _dependencies = {}) {
  residentInitialConfig = initialConfig && typeof initialConfig === 'object' ? { ...initialConfig } : {};
  if (residentSessionManager) {
    residentSessionManager.shuttingDown = false;
  } else {
    residentSessionManager = new McpSessionManager({ baseDir: __dirname });
  }
  void warmUpBackend();
  return true;
}

async function processToolCall(args, directContext = {}) {
  try {
    return await executeResidentRequest(args, {
      signal: directContext?.signal,
      sessionManager: residentSessionManager,
      baseDir: __dirname
    });
  } catch (err) {
    return {
      status: 'error',
      error: `CodeGraph Error: ${err?.message || String(err)}`
    };
  }
}

async function shutdown() {
  if (residentSessionManager) {
    await residentSessionManager.closeAll();
  }
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
  });
  process.stdin.on('end', async () => {
    try {
      const trimmed = input.trim();
      const req = trimmed ? JSON.parse(trimmed) : {};
      const response = await runRequest(req);
      return sendJsonAndExit(response);
    } catch (err) {
      return sendJsonAndExit({ status: 'error', error: `CodeGraph Error: ${err.message}` });
    }
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  loadRuntimeConfig,
  normalizeRequestArgs,
  resolveCommand,
  resolveTarget,
  parseBool,
  parseIntParam,
  parseStringArray,
  posixSingleQuote,
  parseJsonResponse,
  buildRemoteSshArgs,
  buildMcpStdioInput,
  extractMcpToolResponse,
  parseMcpCallReply,
  resolveLocalCbmBinary,
  defaultRunCommand,
  executeCbmMcp,
  runRequest,
  COMMAND_BUILDERS,
  MANIFEST_HARD_TIMEOUT_CEILING_MS,
  initialize,
  processToolCall,
  shutdown,
  PersistentMcpSession,
  McpSessionManager,
  executeResidentRequest,
  computeTargetConfigFingerprint,
  expandHomePath,
  buildSsh2ConnectConfig
};
