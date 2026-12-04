const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  loadRuntimeConfig,
  resolveCommand,
  resolveTarget,
  parseBool,
  parseIntParam,
  parseStringArray,
  posixSingleQuote,
  parseJsonResponse,
  buildRemoteSshArgs,
  buildMcpStdioInput,
  resolveLocalCbmBinary,
  defaultRunCommand,
  runRequest
} = require('../CodeGraph');

const BASE_CONFIG = loadRuntimeConfig({
  baseDir: path.resolve(__dirname, '..'),
  env: {
    CODEGRAPH_CBM_BIN: '/usr/local/bin/cbm-test',
    CODEGRAPH_DEFAULT_TARGET: 'backend',
    CODEGRAPH_DEFAULT_INDEX_MODE: 'moderate',
    CODEGRAPH_MAX_OUTPUT_CHARS: '2000'
  },
  hostsDoc: {
    hosts: {
      laptop: {
        host: '192.168.6.105',
        port: 22222,
        username: 'spike',
        privateKeyPath: '/home/spike/.ssh/id_ed25519',
        enabled: true
      }
    }
  }
});

function mcpOkStdout(obj) {
  return [
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify(obj) }] } })
  ].join('\n');
}

function mcpErrStdout(objOrText) {
  const text = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText);
  return [
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: true, content: [{ type: 'text', text }] } })
  ].join('\n');
}

function parseToolCallFromStdin(stdinData) {
  const lines = stdinData.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].method, 'initialize');
  assert.equal(lines[1].method, 'notifications/initialized');
  assert.equal(lines[2].method, 'tools/call');
  return lines[2].params;
}

test('parseBool / parseIntParam / parseStringArray support both text-protocol strings and vcptools natives', () => {
  assert.equal(parseBool('true'), true);
  assert.equal(parseBool('false'), false);
  assert.equal(parseBool(true), true);
  assert.equal(parseBool(''), undefined);

  assert.equal(parseIntParam('15', 'limit', { min: 1 }), 15);
  assert.equal(parseIntParam(0, 'offset', { min: 0 }), 0);
  assert.throws(() => parseIntParam('abc', 'limit', { min: 1 }), /必须是 >= 1 的整数/);

  assert.deepEqual(parseStringArray('send, pubsub, publish', 'semantic_query'), ['send', 'pubsub', 'publish']);
  assert.deepEqual(parseStringArray('["a","b"]', 'semantic_query'), ['a', 'b']);
  assert.deepEqual(parseStringArray(['x', 'y'], 'semantic_query'), ['x', 'y']);
});

test('resolveTarget routes aliases accurately and rejects unknown or disabled targets', () => {
  assert.equal(resolveTarget(undefined, BASE_CONFIG).targetName, 'backend');
  assert.equal(resolveTarget('local', BASE_CONFIG).targetName, 'backend');
  assert.equal(resolveTarget('pi5plus4', BASE_CONFIG).targetName, 'backend');
  assert.equal(resolveTarget('frontend', BASE_CONFIG).targetName, 'frontend');
  assert.equal(resolveTarget('vcp-chat', BASE_CONFIG).targetName, 'frontend');
  assert.throws(() => resolveTarget('unknown-box', BASE_CONFIG), /未知 target/);

  const disabledCfg = loadRuntimeConfig({
    baseDir: path.resolve(__dirname, '..'),
    hostsDoc: { hosts: { laptop: { host: '192.168.6.105', username: 'spike', enabled: false } } }
  });
  assert.throws(() => resolveTarget('frontend', disabledCfg), /已禁用/);
});

test('resolveCommand normalizes aliases, infers omitted commands including pattern+file_pattern, and blocks dangerous commands', () => {
  assert.equal(resolveCommand({ command: 'search_graph' }), 'SearchGraph');
  assert.equal(resolveCommand({ command: 'GetSnippet' }), 'GetSnippet');
  assert.equal(resolveCommand({ qualified_name: 'proj.mod.fn' }), 'GetSnippet');
  assert.equal(resolveCommand({ function_name: 'executePlugin' }), 'TracePath');
  assert.equal(resolveCommand({ query: 'MATCH (n:Function) RETURN n LIMIT 5' }), 'QueryGraph');
  assert.equal(resolveCommand({ query: 'executePlugin' }), 'SearchGraph');
  assert.equal(resolveCommand({ pattern: 'executePlugin', file_pattern: '*.js' }), 'SearchCode');
  assert.equal(resolveCommand({ file_pattern: '*.js' }), 'SearchGraph');
  assert.equal(resolveCommand({ repo_path: '/tmp/repo' }), 'IndexRepository');
  assert.equal(resolveCommand({}), 'ListProjects');

  assert.throws(() => resolveCommand({ command: 'delete_project' }), /已被 CodeGraph 插件安全策略禁用/);
  assert.throws(() => resolveCommand({ command: 'DeleteProject' }), /已被 CodeGraph 插件安全策略禁用/);
  assert.throws(() => resolveCommand({ command: 'manage_adr' }), /已被 CodeGraph 插件安全策略禁用/);
  assert.throws(() => resolveCommand({ command: 'ingest_traces' }), /已被 CodeGraph 插件安全策略禁用/);
});

test('posixSingleQuote, buildRemoteSshArgs (MCP stdio transport), and parseJsonResponse behave cleanly', () => {
  const quoted = posixSingleQuote("/opt/bin/it's");
  assert.equal(quoted, "'/opt/bin/it'\\''s'");
  const sshArgs = buildRemoteSshArgs(BASE_CONFIG.targets.frontend);
  assert.equal(sshArgs[0], '-p');
  assert.equal(sshArgs[1], '22222');
  assert.ok(sshArgs.includes('spike@192.168.6.105'));
  assert.match(sshArgs[sshArgs.length - 1], /timeout -k 5 35 '\/home\/spike\/\.local\/bin\/codebase-memory-mcp'/);

  assert.deepEqual(parseJsonResponse('[1, 2, 3]'), [1, 2, 3]);
  assert.deepEqual(parseJsonResponse('noise\n{"ok":true}\n'), { ok: true });
  const mcpLines = buildMcpStdioInput('list_projects', {});
  assert.equal(parseToolCallFromStdin(mcpLines).name, 'list_projects');
});

test('runRequest sends MCP JSON-RPC over local stdio and returns VCP content array envelope', async () => {
  let captured = null;
  const mockRun = async (req) => {
    captured = req;
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stdout: mcpOkStdout({ total: 1, has_more: false, results: [{ name: 'executePlugin' }] }),
      stderr: ''
    };
  };

  const res = await runRequest(
    {
      command: 'SearchGraph',
      query: 'executePlugin',
      limit: '5',
      include_connected: 'true',
      semantic_query: 'plugin,execute'
    },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );

  assert.equal(res.status, 'success');
  assert.equal(captured.cmd, '/usr/local/bin/cbm-test');
  assert.deepEqual(captured.cmdArgs, []);
  const params = parseToolCallFromStdin(captured.stdinData);
  assert.equal(params.name, 'search_graph');
  assert.deepEqual(params.arguments, {
    project: 'home-spike-workspace-Agents-Driven-Projects-vcp',
    query: 'executePlugin',
    semantic_query: ['plugin', 'execute'],
    include_connected: true,
    limit: 5,
    semantic_limit: 5
  });
  assert.equal(res.result.content[0].type, 'text');
  assert.match(res.result.content[0].text, /SearchGraph 命中 1 条/);
});

test('runRequest routes frontend target over SSH MCP stdio and respects project override', async () => {
  let captured = null;
  const mockRun = async (req) => {
    captured = req;
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stdout: mcpOkStdout({ name: 'cleanupMermaidViewers', source: "const a = 'ok';" }),
      stderr: ''
    };
  };

  const res = await runRequest(
    {
      command: 'GetSnippet',
      target: 'frontend',
      project: 'custom-frontend-proj',
      qualified_name: 'a.b.cleanupMermaidViewers',
      include_neighbors: true
    },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );

  assert.equal(res.status, 'success');
  assert.equal(captured.cmd, 'ssh');
  assert.ok(captured.cmdArgs.includes('spike@192.168.6.105'));
  const params = parseToolCallFromStdin(captured.stdinData);
  assert.equal(params.name, 'get_code_snippet');
  assert.deepEqual(params.arguments, {
    project: 'custom-frontend-proj',
    qualified_name: 'a.b.cleanupMermaidViewers',
    include_neighbors: true
  });
});

test('DetectChanges defaults base_branch to custom-main on default projects and IndexRepository defaults mode to moderate', async () => {
  const seen = [];
  const mockRun = async ({ stdinData }) => {
    const params = parseToolCallFromStdin(stdinData);
    seen.push({ tool: params.name, payload: params.arguments });
    return { code: 0, signal: null, timedOut: false, stdout: mcpOkStdout({ rows: [[1], [2]], changed_files: [] }), stderr: '' };
  };

  await runRequest({ command: 'DetectChanges' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  await runRequest({ command: 'DetectChanges', project: 'other-repo' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  await runRequest({ command: 'IndexRepository', repo_path: '/home/spike/workspace/new-repo' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  await runRequest({ command: 'IndexRepository', repo_path: '/home/spike/workspace/new-repo', mode: 'full', persistence: 'true' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  const qRes = await runRequest({ command: 'QueryGraph', query: 'MATCH (n) RETURN n' }, { config: BASE_CONFIG, runCommandFn: mockRun });

  assert.equal(seen[0].payload.base_branch, 'custom-main');
  assert.equal(seen[1].payload.base_branch, undefined);
  assert.equal(seen[2].payload.mode, 'moderate');
  assert.equal(seen[3].payload.mode, 'full');
  assert.equal(seen[3].payload.persistence, true);
  assert.match(qRes.result.content[0].text, /QueryGraph 返回 2 行/);
});

test('runRequest surfaces MCP isError/timeouts and truncates oversized results cleanly', async () => {
  const errRun = async () => ({
    code: 0,
    signal: null,
    timedOut: false,
    stdout: mcpErrStdout({ error: 'project not found', hint: 'Use list_projects', available_projects: ['p1'] }),
    stderr: ''
  });
  await assert.rejects(
    () => runRequest({ command: 'IndexStatus', project: 'bad' }, { config: BASE_CONFIG, runCommandFn: errRun }),
    /project not found.*Use list_projects.*可用项目: p1/
  );

  const timeoutRun = async () => ({ code: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: '' });
  await assert.rejects(
    () => runRequest({ command: 'IndexStatus', timeout: 500000 }, { config: BASE_CONFIG, runCommandFn: timeoutRun }),
    /执行超时 \(190000ms\)/
  );

  const bigRun = async () => ({
    code: 0,
    signal: null,
    timedOut: false,
    stdout: mcpOkStdout({ total: 999, has_more: true, results: Array.from({ length: 120 }, (_, i) => ({ name: `fn_${i}`, path: 'x'.repeat(20) })) }),
    stderr: ''
  });
  const bigRes = await runRequest({ command: 'SearchGraph', query: 'fn' }, { config: BASE_CONFIG, runCommandFn: bigRun });
  const text = bigRes.result.content[0].text;
  assert.match(text, /分页提示: total=999, has_more=true/);
  assert.match(text, /体积保护:|已按 2000 字符上限截断/);
});

test('plugin-manifest keeps command === commandIdentifier for buildVCPDescription and SSH keepalive is enabled', () => {
  const fs = require('fs');
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'plugin-manifest.json'), 'utf8'));
  for (const entry of manifest.capabilities.invocationCommands) {
    assert.ok(entry.commandIdentifier, 'commandIdentifier required');
    assert.equal(entry.command, entry.commandIdentifier);
  }
  const sshArgs = buildRemoteSshArgs(BASE_CONFIG.targets.frontend);
  assert.ok(sshArgs.includes('ServerAliveInterval=15'));
  assert.ok(sshArgs.includes('ServerAliveCountMax=3'));
});

test('null optional params do not coerce to string "null" and raw compact text passes through unescaped', async () => {
  const seenPayloads = [];
  const mockRun = async ({ stdinData }) => {
    const lines = stdinData.trim().split('\n').map((l) => JSON.parse(l));
    seenPayloads.push(lines[2].params.arguments);
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'tree\n  child_a\n  child_b' }] } })
      ].join('\n'),
      stderr: ''
    };
  };

  const res = await runRequest(
    {
      command: 'SearchGraph',
      query: null,
      name_pattern: 'foo',
      label: null,
      file_pattern: '  ',
      limit: null
    },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  assert.deepEqual(seenPayloads[0], {
    project: 'home-spike-workspace-Agents-Driven-Projects-vcp',
    name_pattern: 'foo',
    limit: 30
  });
  assert.match(res.result.content[0].text, /tree\n  child_a\n  child_b/);

  await runRequest({ command: 'TracePath', function_name: 'fn', mode: null, direction: null }, { config: BASE_CONFIG, runCommandFn: mockRun });
  assert.deepEqual(seenPayloads[1], {
    project: 'home-spike-workspace-Agents-Driven-Projects-vcp',
    function_name: 'fn'
  });
});

test('DetectChanges keeps defaultBaseBranch even when scope or since is provided unless explicit base_branch overrides', async () => {
  const seen = [];
  const mockRun = async ({ stdinData }) => {
    const lines = stdinData.trim().split('\n').map((l) => JSON.parse(l));
    seen.push(lines[2].params.arguments);
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ changed_files: [] }) }] } })
      ].join('\n'),
      stderr: ''
    };
  };
  await runRequest({ command: 'DetectChanges', scope: 'files' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  await runRequest({ command: 'DetectChanges', since: 'HEAD~3' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  await runRequest({ command: 'DetectChanges', base_branch: 'release', scope: 'files' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  assert.equal(seen[0].base_branch, 'custom-main');
  assert.equal(seen[0].scope, 'files');
  assert.equal(seen[1].base_branch, 'custom-main');
  assert.equal(seen[1].since, 'HEAD~3');
  assert.equal(seen[2].base_branch, 'release');
});

test('non-JSON compact text containing braces stays intact and omitted-command aliases route cleanly', async () => {
  assert.equal(resolveCommand({ cypher: 'MATCH (n) RETURN n' }), 'QueryGraph');
  assert.equal(resolveCommand({ path: '/tmp/repo' }), 'IndexRepository');
  assert.equal(resolveCommand({ aspects: 'clusters' }), 'GetArchitecture');
  assert.equal(resolveCommand({ scope: 'staged' }), 'DetectChanges');

  const treeWithBraces = 'results:\n  fn executePlugin() { return { ok: true }; }\n  total: 1';
  const mockRun = async () => ({
    code: 0,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: treeWithBraces }] } })
    ].join('\n'),
    stderr: ''
  });
  const res = await runRequest({ command: 'SearchGraph', query: 'executePlugin' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  assert.ok(res.result.content[0].text.includes('results:\n  fn executePlugin() { return { ok: true }; }\n  total: 1'));

  let scSeen = null;
  await runRequest(
    { command: 'SearchCode', pattern: '', query: 'fallbackPat' },
    {
      config: BASE_CONFIG,
      runCommandFn: async ({ stdinData }) => {
        scSeen = JSON.parse(stdinData.trim().split('\n')[2]).params.arguments;
        return {
          code: 0, signal: null, timedOut: false, stderr: '',
          stdout: [
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '{"results":[]}' }] } })
          ].join('\n')
        };
      }
    }
  );
  assert.equal(scSeen.pattern, 'fallbackPat');
});

test('edge-case coercion: whitespace ints/targets/projects, invalid SSH port fallback, and SearchCode pattern whitespace preservation', async () => {
  assert.equal(parseIntParam('   ', 'limit', { min: 1 }), undefined);
  assert.equal(parseIntParam('   ', 'offset', { min: 0 }), undefined);
  assert.equal(resolveTarget('   ', BASE_CONFIG).targetName, 'backend');

  const badPortCfg = loadRuntimeConfig({
    baseDir: path.resolve(__dirname, '..'),
    env: { CODEGRAPH_FRONTEND_SSH_PORT: 'not-a-number' },
    hostsDoc: { hosts: { laptop: { host: '192.168.6.105', username: 'spike', enabled: true } } }
  });
  assert.equal(badPortCfg.targets.frontend.ssh.port, 22);

  let seen = null;
  await runRequest(
    { command: 'SearchCode', project: '   ', pattern: 'foo  ', limit: '   ' },
    {
      config: BASE_CONFIG,
      runCommandFn: async ({ stdinData }) => {
        seen = JSON.parse(stdinData.trim().split('\n')[2]).params.arguments;
        return {
          code: 0, signal: null, timedOut: false, stderr: '',
          stdout: [
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '{"results":[]}' }] } })
          ].join('\n')
        };
      }
    }
  );
  assert.equal(seen.project, 'home-spike-workspace-Agents-Driven-Projects-vcp');
  assert.equal(seen.pattern, 'foo  ');
  assert.equal(seen.limit, undefined);
});

test('Reviewer 1/3 fixes: semantic_query budget preserves semantic_results, GetGraphSchema, SearchCode files truncation, TracePath qualified_name/enums, single-quoted array & error fallback', async () => {
  assert.equal(resolveCommand({ pattern: 'executePlugin', relationship: 'CALLS' }), 'SearchGraph');
  assert.equal(resolveCommand({ command: 'get_graph_schema' }), 'GetGraphSchema');
  assert.deepEqual(parseStringArray("['send', 'publish']", 'semantic_query'), ['send', 'publish']);

  const captured = [];
  const mockRun = async ({ stdinData }) => {
    const params = parseToolCallFromStdin(stdinData);
    captured.push(params);
    if (params.name === 'search_graph') {
      return {
        code: 0, signal: null, timedOut: false, stderr: '',
        stdout: mcpOkStdout({
          total: 400,
          has_more: true,
          results: Array.from({ length: 60 }, (_, i) => ({ name: `noise_${i}`, pad: 'a'.repeat(30) })),
          semantic_results: Array.from({ length: 10 }, (_, i) => ({ name: `sem_${i}`, score: 0.9 })),
        })
      };
    }
    if (params.name === 'search_code') {
      return {
        code: 0, signal: null, timedOut: false, stderr: '',
        stdout: mcpOkStdout({ total_results: 11, total_grep_matches: 38, files: ['a.js', 'b.js'] })
      };
    }
    return {
      code: 0, signal: null, timedOut: false, stderr: '',
      stdout: mcpOkStdout({ node_labels: [], edge_types: [] })
    };
  };

  // 1. semantic_query without limit defaults limit=10 & preserves semantic_results under maxOutputChars=2000
  const semRes = await runRequest(
    { command: 'SearchGraph', semantic_query: "['plugin','execute']" },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  assert.equal(captured[0].arguments.limit, 10);
  assert.equal(captured[0].arguments.semantic_limit, 10);
  const semText = semRes.result.content[0].text;
  assert.ok(semText.includes('"semantic_results"'), 'semantic_results must survive budget trim');
  assert.ok(semText.includes('"sem_0"'));

  // 2. SearchCode mode='files' (uppercase -> lowercase) emits truncation hint
  const scRes = await runRequest(
    { command: 'SearchCode', pattern: 'executePlugin', mode: 'Files', limit: 2 },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  assert.equal(captured[1].arguments.mode, 'files');
  assert.match(scRes.result.content[0].text, /截断提示: total_results=11（去重函数数）, 返回文件数=2/);

  // 3. TracePath accepts qualified_name and case-insensitive mode/direction
  await runRequest(
    { command: 'TracePath', qualified_name: 'a.b.fn', mode: 'DATA_FLOW', direction: 'Inbound' },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  assert.equal(captured[2].arguments.function_name, 'a.b.fn');
  assert.equal(captured[2].arguments.mode, 'data_flow');
  assert.equal(captured[2].arguments.direction, 'inbound');

  // 4. GetGraphSchema routes cleanly
  await runRequest({ command: 'GetGraphSchema', target: 'frontend' }, { config: BASE_CONFIG, runCommandFn: mockRun });
  assert.equal(captured[3].name, 'get_graph_schema');
  assert.equal(captured[3].arguments.project, 'home-spike-workspace-Agents-Driven-Projects-vcp-chat');

  // 5. formatCbmError handles { status: 'error', message: '...' } without .error
  await assert.rejects(
    () => runRequest(
      { command: 'IndexStatus' },
      {
        config: BASE_CONFIG,
        runCommandFn: async () => ({
          code: 0, signal: null, timedOut: false, stderr: '',
          stdout: [
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: false, content: [{ type: 'text', text: JSON.stringify({ status: 'error', message: 'custom failure' }) }] } })
          ].join('\n')
        })
      }
    ),
    /custom failure/
  );
});

test('Reviewer 2/3 fixes: GetArchitecture trims file_tree validly, null/whitespace routing, array null filtering, absolute repo_path & GetGraphSchema in error msg', async () => {
  assert.equal(resolveCommand({ qualified_name: '   ', query: 'executePlugin' }), 'SearchGraph');
  assert.equal(resolveCommand({ pattern: 'CodeGraph', offset: null, min_degree: '  ', include_connected: null }), 'SearchCode');
  assert.equal(resolveCommand({ aspects: [null, '  '] }), 'ListProjects');
  assert.deepEqual(parseStringArray([null, undefined, ' ', 'execute'], 'semantic_query'), ['execute']);
  assert.throws(() => resolveCommand({ command: 'InvalidCmd' }), /GetGraphSchema/);

  // IndexRepository rejects relative repo_path
  await assert.rejects(
    () => runRequest({ command: 'IndexRepository', repo_path: 'relative/path' }, { config: BASE_CONFIG, runCommandFn: async () => ({}) }),
    /必须是绝对路径/
  );

  // GetSnippet falls back to symbol when qualified_name is whitespace
  let gsSeen = null;
  await runRequest(
    { command: 'GetSnippet', qualified_name: '   ', symbol: 'executePlugin' },
    {
      config: BASE_CONFIG,
      runCommandFn: async ({ stdinData }) => {
        gsSeen = parseToolCallFromStdin(stdinData);
        return { code: 0, signal: null, timedOut: false, stderr: '', stdout: mcpOkStdout({ name: 'executePlugin', source: 'fn' }) };
      }
    }
  );
  assert.equal(gsSeen.arguments.qualified_name, 'executePlugin');

  // GetArchitecture shrinks bulky file_tree cleanly into valid JSON preserving clusters & packages
  const archRes = await runRequest(
    { command: 'GetArchitecture' },
    {
      config: BASE_CONFIG,
      runCommandFn: async () => ({
        code: 0, signal: null, timedOut: false, stderr: '',
        stdout: mcpOkStdout({
          project: 'vcp',
          total_nodes: 44831,
          clusters: [{ id: 1, label: 'modules' }],
          packages: [{ name: 'modules' }],
          file_tree: Array.from({ length: 120 }, (_, i) => ({ path: `dir_${i}/file_${i}.js`, type: 'file' }))
        })
      })
    }
  );
  const archTxt = archRes.result.content[0].text;
  assert.match(archTxt, /体积保护:.*aspects/);
  const jsonStart = archTxt.indexOf('{');
  const parsedArch = JSON.parse(archTxt.slice(jsonStart));
  assert.equal(parsedArch.clusters[0].label, 'modules');
  assert.equal(parsedArch.packages[0].name, 'modules');
  assert.equal(parsedArch._codegraph_trimmed, true);

  // Pure semantic_query avoids misleading offset pagination hint
  const semRes = await runRequest(
    { command: 'SearchGraph', semantic_query: [null, 'execute'] },
    {
      config: BASE_CONFIG,
      runCommandFn: async ({ stdinData }) => {
        const p = parseToolCallFromStdin(stdinData);
        assert.deepEqual(p.arguments.semantic_query, ['execute']);
        return {
          code: 0, signal: null, timedOut: false, stderr: '',
          stdout: mcpOkStdout({ total: 44831, has_more: true, results: [{ name: 'r1' }], semantic_results: [{ name: 's1' }] })
        };
      }
    }
  );
  const semTxt = semRes.result.content[0].text;
  assert.match(semTxt, /语义说明:/);
  assert.ok(!semTxt.includes('分页提示:'));
});

test('Reviewer 3/3 fixes: targets.json SSH overrides hosts.json, BASE_BRANCH env, camelCase normalization, whitespace target fallback & GetSnippet large-source line trim', async () => {
  const cfg = loadRuntimeConfig({
    baseDir: path.resolve(__dirname, '..'),
    env: {
      CODEGRAPH_BACKEND_BASE_BRANCH: 'env-backend-branch',
      CODEGRAPH_FRONTEND_BASE_BRANCH: 'env-frontend-branch'
    },
    targetsDoc: {
      defaultTarget: 'backend',
      targets: {
        backend: { transport: 'local', binPath: '/cbm', defaultProject: 'p-b', defaultRepoPath: '/b', defaultBaseBranch: 'custom-main' },
        frontend: {
          transport: 'ssh',
          hostId: 'laptop',
          binPath: '/cbm',
          defaultProject: 'p-f',
          defaultRepoPath: '/f',
          defaultBaseBranch: 'custom-main',
          ssh: { host: '10.0.0.88', port: 22022 }
        }
      }
    },
    hostsDoc: {
      hosts: {
        laptop: { host: '192.168.6.105', port: 22222, username: 'spike', privateKeyPath: '/home/spike/.ssh/id_ed25519', enabled: true }
      }
    }
  });
  assert.equal(cfg.targets.backend.defaultBaseBranch, 'env-backend-branch');
  assert.equal(cfg.targets.frontend.defaultBaseBranch, 'env-frontend-branch');
  assert.equal(cfg.targets.frontend.ssh.host, '10.0.0.88');
  assert.equal(cfg.targets.frontend.ssh.port, 22022);
  assert.equal(cfg.targets.frontend.ssh.username, 'spike');

  assert.equal(resolveCommand({ qualifiedName: 'a.b.fn' }), 'GetSnippet');
  assert.equal(resolveCommand({ functionName: 'executePlugin' }), 'TracePath');
  assert.equal(resolveCommand({ repoPath: '/tmp/repo' }), 'IndexRepository');

  // Whitespace target does not shadow host alias; camelCase args map to snake_case
  let seen = null;
  const mockRun = async (req) => {
    seen = { targetCmd: req.cmd, tool: parseToolCallFromStdin(req.stdinData) };
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stderr: '',
      stdout: mcpOkStdout({
        name: 'bigFn',
        qualified_name: 'a.b.bigFn',
        file_path: 'modules/big.js',
        start_line: 10,
        end_line: 900,
        source: Array.from({ length: 120 }, (_, i) => `const line_${i} = '${'x'.repeat(30)}';`).join('\n')
      })
    };
  };
  const gsRes = await runRequest(
    { target: '   ', host: 'laptop', qualifiedName: 'a.b.bigFn', includeNeighbors: false },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  assert.equal(seen.targetCmd, 'ssh');
  assert.equal(seen.tool.name, 'get_code_snippet');
  assert.equal(seen.tool.arguments.qualified_name, 'a.b.bigFn');
  assert.equal(seen.tool.arguments.include_neighbors, false);

  const gsTxt = gsRes.result.content[0].text;
  assert.ok(gsTxt.length <= BASE_CONFIG.maxOutputChars, `expected <= ${BASE_CONFIG.maxOutputChars}, got ${gsTxt.length}`);
  assert.match(gsTxt, /体积保护:.*FileOperator/);
  const gsParsed = JSON.parse(gsTxt.slice(gsTxt.indexOf('{')));
  assert.equal(gsParsed.file_path, 'modules/big.js');
  assert.equal(gsParsed.start_line, 10);
  assert.equal(gsParsed._codegraph_trimmed, true);
  assert.ok(gsParsed._trimmed_fields.source.kept_chars < gsParsed._trimmed_fields.source.total_chars);
});

test('cbm v0.12.1 compatibility: compact tree text summaries, semantic_limit/offset, and line-boundary raw trim', async () => {
  const seen = [];
  const runCompact = (text) => async ({ stdinData }) => {
    seen.push(parseToolCallFromStdin(stdinData));
    return {
      code: 0,
      signal: null,
      timedOut: false,
      stderr: '',
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text }] } })
      ].join('\n')
    };
  };

  const lpRes = await runRequest(
    { command: 'ListProjects' },
    { config: BASE_CONFIG, runCommandFn: runCompact('projects: 5  (cols: name root_path branch)\n  vcp /vcp custom-main\ntotal: 5\nreturned: 5\nhas_more: false') }
  );
  assert.match(lpRes.result.content[0].text, /已索引项目共 5 个/);

  const sgSem = await runRequest(
    { command: 'SearchGraph', semantic_query: ['plugin', 'execute'], semantic_offset: 10 },
    { config: BASE_CONFIG, runCommandFn: runCompact('semantic_total: 25\nsemantic_returned: 10\nsemantic_has_more: true\nsemantic: 10  (cols: qn)\n  a.b') }
  );
  assert.equal(seen[1].arguments.semantic_limit, 10);
  assert.equal(seen[1].arguments.semantic_offset, 10);
  assert.match(sgSem.result.content[0].text, /语义匹配返回 10 条（可提高 limit 或传 semantic_offset 翻页）/);

  const scRes = await runRequest(
    { command: 'SearchCode', pattern: 'executePlugin' },
    { config: BASE_CONFIG, runCommandFn: runCompact('results: 3  (cols: qn)\n  a.b') }
  );
  assert.match(scRes.result.content[0].text, /SearchCode 返回 3 条结果/);
  assert.ok(!scRes.result.content[0].text.includes('?'));

  const qgRes = await runRequest(
    { command: 'QueryGraph', query: 'MATCH (n:Function) RETURN n.name LIMIT 3' },
    { config: BASE_CONFIG, runCommandFn: runCompact('rows: 3  (cols: n.name)\n  a\nreturned: 3\ntotal: 3') }
  );
  assert.match(qgRes.result.content[0].text, /QueryGraph 返回 3 行/);

  const rawLong = Array.from({ length: 120 }, (_, i) => `line_${i}_${'x'.repeat(25)}`).join('\n');
  const gsLong = await runRequest(
    { command: 'GetSnippet', qualified_name: 'a.b.long' },
    { config: BASE_CONFIG, runCommandFn: runCompact(rawLong) }
  );
  const gsTxt = gsLong.result.content[0].text;
  assert.match(gsTxt, /已按 2000 字符上限截断.*FileOperator/);
});

test('resolveLocalCbmBinary auto-extracts bundled arch .tar.gz on first local call when configured binary is absent', () => {
  const fs = require('fs');
  const os = require('os');
  const { execFileSync } = require('child_process');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bin-test-'));
  try {
    const binDir = path.join(tmpRoot, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const stageDir = path.join(tmpRoot, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });
    const fakeBin = path.join(stageDir, 'codebase-memory-mcp');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');
    fs.chmodSync(fakeBin, 0o755);

    const mappedArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const archivePath = path.join(binDir, `codebase-memory-mcp-linux-${mappedArch}-portable.tar.gz`);
    execFileSync('tar', ['-czf', archivePath, '-C', stageDir, 'codebase-memory-mcp']);

    if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) {
      // Explicit custom nonexistent path is not silently overridden
      assert.equal(resolveLocalCbmBinary('/nonexistent/custom/cbm', { baseDir: tmpRoot }), '/nonexistent/custom/cbm');
      // Default / unset bin path triggers bundled archive extraction when default binary is absent
      const opts = { baseDir: tmpRoot, defaultBinPath: '/nonexistent/default/cbm' };
      const resolved = resolveLocalCbmBinary(undefined, opts);
      const expectedBin = path.join(binDir, `codebase-memory-mcp-linux-${mappedArch}`);
      assert.equal(resolved, expectedBin);
      assert.ok(fs.existsSync(expectedBin));
      // Second call hits already-extracted binary directly
      assert.equal(resolveLocalCbmBinary(undefined, opts), expectedBin);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.12.1 passthrough: GetSnippet source_mode enum and GetArchitecture path prefix', async () => {
  const seen = [];
  const mockRun = async ({ stdinData }) => {
    seen.push(parseToolCallFromStdin(stdinData));
    return { code: 0, signal: null, timedOut: false, stderr: '', stdout: mcpOkStdout({ ok: true }) };
  };

  await runRequest(
    { command: 'GetSnippet', qualified_name: 'a.b.BigClass', source_mode: 'Outline' },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );
  await runRequest(
    { command: 'GetArchitecture', aspects: 'clusters', path: 'modules/' },
    { config: BASE_CONFIG, runCommandFn: mockRun }
  );

  assert.equal(seen[0].arguments.source_mode, 'outline');
  assert.equal(seen[1].arguments.path, 'modules/');
  await assert.rejects(
    () => runRequest({ command: 'GetSnippet', qualified_name: 'a.b.fn', source_mode: 'invalid' }, { config: BASE_CONFIG, runCommandFn: mockRun }),
    /参数 source_mode 无效/
  );
});

test('defaultRunCommand keeps stdin open until id=2 (or id=1 error) arrives, then closes stdin cleanly', async () => {
  const script = `
    let buf = '';
    let stdinEndedBeforeReply = false;
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }) + '\\n');
        } else if (msg.id === 2) {
          setTimeout(() => {
            if (stdinEndedBeforeReply) {
              process.exit(0);
            }
            const payload = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '{"ok":"中文分片"}' }] } }) + '\\n';
            const raw = Buffer.from(payload, 'utf8');
            const mid = raw.indexOf(Buffer.from('中文', 'utf8')) + 2;
            process.stdout.write(raw.subarray(0, mid));
            setTimeout(() => process.stdout.write(raw.subarray(mid)), 20);
          }, 80);
        }
      }
    });
    process.stdin.on('end', () => {
      stdinEndedBeforeReply = true;
      process.exit(0);
    });
  `;
  const stdinData = buildMcpStdioInput('index_repository', { repo_path: '/tmp/repo' });
  const res = await defaultRunCommand({
    cmd: process.execPath,
    cmdArgs: ['-e', script],
    stdinData,
    timeoutMs: 5000
  });
  assert.equal(res.timedOut, false);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /"id":2/);
  assert.match(res.stdout, /中文分片/);

  const initErrScript = `
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (chunk.includes('"id":1')) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'bad init' } }) + '\\n');
      }
    });
    process.stdin.on('end', () => process.exit(0));
  `;
  const errRes = await defaultRunCommand({
    cmd: process.execPath,
    cmdArgs: ['-e', initErrScript],
    stdinData,
    timeoutMs: 5000
  });
  assert.equal(errRes.timedOut, false);
  assert.equal(errRes.code, 0);
  assert.match(errRes.stdout, /bad init/);
});
