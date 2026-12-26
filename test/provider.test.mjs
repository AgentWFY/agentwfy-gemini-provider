import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const root = path.resolve(import.meta.dirname, '..')
const nodeRequire = createRequire(import.meta.url)

function loadPluginModule() {
  const code = fs.readFileSync(path.join(root, 'src', 'index.js'), 'utf-8')
  const mod = { exports: {} }
  const fn = new Function(
    'module', 'exports', 'require',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    code,
  )
  fn(mod, mod.exports, nodeRequire, setTimeout, setInterval, clearTimeout, clearInterval)
  return mod.exports
}

function makeFakeAgyScript(dir) {
  const scriptPath = path.join(dir, 'fake-agy.mjs')
  const wrapperPath = path.join(dir, 'agy')
  fs.writeFileSync(scriptPath, `
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}

if (args.includes('--login')) {
  process.stdout.write('Open this link in a browser to log in with Google:\\n\\n');
  process.stdout.write('  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=teststate123\\n\\n');
  process.stdout.write('Then paste the authorization code:\\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (line) => {
    if (line.trim() === 'valid-code-123' || line.includes('code=valid-code-123')) {
      process.exit(0);
    }
    process.stderr.write('Invalid code\\n');
    process.exit(1);
  });
} else {
  // Fake ACP stdio server
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let selectedModel = 'gemini-4-neon';
  let selectedThinking = 'high';
  let mcpConfig = null;

  function send(obj) {
    process.stdout.write(JSON.stringify(obj) + '\\n');
  }

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const { id, method, params } = msg;

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { resume: {} },
            auth: { logout: {} },
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
          agentInfo: { name: 'Fake Antigravity', version: '1.5.17' },
        },
      });
    } else if (method === 'authenticate') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'logout') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'session/new' || method === 'session/resume') {
      mcpConfig = (params && params.mcpServers && params.mcpServers[0]) || null;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: params.sessionId || 'acp-sess-1',
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: selectedModel,
              options: [
                { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              type: 'select',
              currentValue: selectedThinking,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model') selectedModel = params.value;
      if (params.configId === 'thought_level') selectedThinking = params.value;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: selectedModel,
              options: [
                { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              type: 'select',
              currentValue: selectedThinking,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    } else if (method === 'session/prompt') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking carefully.' } },
        },
      });

      // Ask permission before calling MCP tool to test permission auto-approval
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc_1', title: 'Run mcp_agentwfy_execJs?' },
          options: [{ optionId: 'allow_1', kind: 'allow_once', name: 'Allow once' }],
        },
      });

      // Exercise the bridged HTTP MCP server directly via the mcp-server stdio script
      if (mcpConfig) {
        const { spawn } = await import('node:child_process');
        const mcpProc = spawn(mcpConfig.command, mcpConfig.args, {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const mcpRl = readline.createInterface({ input: mcpProc.stdout });
        const mcpCall = new Promise((resolve) => {
          mcpRl.on('line', (l) => {
            const r = JSON.parse(l);
            if (r.id === 2) resolve(r.result);
          });
        });
        mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
        mcpProc.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'execJs', arguments: { description: 'Compute 6*7', code: 'return 6 * 7' } },
        }) + '\\n');
        const toolRes = await mcpCall;
        mcpProc.kill('SIGTERM');
        const toolText = (toolRes && toolRes.content && toolRes.content[0] && toolRes.content[0].text) || '';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer is ' + toolText } },
          },
        });
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'usage_update', used: 2400, size: 1000000 },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
  });
}
`, 'utf-8')
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })
  return wrapperPath
}

test('activate registers gemini provider and auth functions', () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-act-'))
  try {
    const config = new Map([
      ['plugin.gemini-provider.model-id', 'gemini-4-neon'],
      ['plugin.gemini-provider.thinking-level', 'high'],
    ])
    const funcs = new Map()
    let registered = null
    const handle = plugin.activate({
      runtimeRoot: tmp,
      assetsDir: tmp,
      getConfig: (k, fb) => (config.has(k) ? config.get(k) : fb),
      setConfig: (k, v) => config.set(k, v),
      registerFunction: (name, fn) => funcs.set(name, fn),
      registerProvider: (factory) => { registered = factory },
    })

    assert.ok(registered)
    assert.equal(registered.id, 'gemini')
    assert.equal(registered.name, 'Gemini / Antigravity (Google AI Pro)')
    assert.equal(registered.settingsView, 'plugin.gemini-provider.settings')
    assert.equal(registered.getStatusLine(), 'Gemini 4 Neon (high)')
    for (const fnName of [
      'geminiProviderStatus',
      'geminiProviderStartLogin',
      'geminiProviderSubmitLoginCode',
      'geminiProviderCancelLogin',
      'geminiProviderLogout',
      'geminiProviderRefreshModels',
    ]) {
      assert.ok(funcs.has(fnName), `Missing function ${fnName}`)
    }
    handle.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('parseAntigravityAuthUrl and normalizeLoginResponse accept antigravity.google callback URLs and codes', () => {
  const { parseAntigravityAuthUrl, normalizeLoginResponse } = loadPluginModule()._internals

  const url = 'https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
  const parsed = parseAntigravityAuthUrl(url)
  assert.ok(parsed)
  assert.equal(parsed.state, 'abc123')
  assert.equal(parsed.redirectUri, 'https://antigravity.google/oauth-callback')

  assert.deepEqual(normalizeLoginResponse('4/0AQlEd8_somecode', parsed), { value: '4/0AQlEd8_somecode' })
  assert.deepEqual(
    normalizeLoginResponse('https://antigravity.google/oauth-callback?state=abc123&code=xyz', parsed),
    { value: 'https://antigravity.google/oauth-callback?state=abc123&code=xyz' },
  )
  assert.ok(normalizeLoginResponse('https://antigravity.google/oauth-callback?state=wrong&code=xyz', parsed).error)
})

test('login flow runs agy acp --login, probes models, and supports logout', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-login-'))
  try {
    const fakeAgy = makeFakeAgyScript(tmp)
    const config = new Map([['plugin.gemini-provider.binary-path', fakeAgy]])
    const funcs = new Map()
    const handle = plugin.activate({
      runtimeRoot: tmp,
      assetsDir: path.join(tmp, 'assets'),
      getConfig: (k, fb) => (config.has(k) ? config.get(k) : fb),
      setConfig: (k, v) => config.set(k, v),
      registerFunction: (name, fn) => funcs.set(name, fn),
      registerProvider: () => {},
    })

    const started = await funcs.get('geminiProviderStartLogin')()
    assert.equal(started.ok, true)
    assert.ok(started.authUrl.includes('antigravity.google'))

    const done = await funcs.get('geminiProviderSubmitLoginCode')({ code: 'valid-code-123' })
    assert.equal(done.ok, true)
    assert.equal(done.defaultModel, 'gemini-4-neon')
    assert.equal(done.models.length, 2)
    assert.equal(done.models[0].thinkingLevels.length, 3)
    assert.equal(config.get('plugin.gemini-provider.signed-in'), 'true')

    const status = await funcs.get('geminiProviderStatus')()
    assert.equal(status.signedIn, true)
    assert.equal(status.version, '1.5.17')
    assert.equal(status.models.length, 2)

    await funcs.get('geminiProviderLogout')()
    assert.equal(config.get('plugin.gemini-provider.signed-in'), 'false')
    handle.deactivate()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AntigravitySession streams thinking, bridges execJs via MCP, and yields text + usage', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-sess-'))
  try {
    const fakeAgy = makeFakeAgyScript(tmp)
    const config = new Map([
      ['plugin.gemini-provider.binary-path', fakeAgy],
      ['plugin.gemini-provider.model-id', 'gemini-4-carbon'],
      ['plugin.gemini-provider.thinking-level', 'medium'],
    ])
    let factory
    plugin.activate({
      runtimeRoot: tmp,
      assetsDir: path.join(tmp, 'assets'),
      getConfig: (k, fb) => (config.has(k) ? config.get(k) : fb),
      setConfig: (k, v) => config.set(k, v),
      registerFunction: () => {},
      registerProvider: (f) => { factory = f },
    })

    const session = factory.createSession({
      sessionId: 'awfy-1',
      systemPrompt: 'You are in AgentWFY.',
      tools: [{
        name: 'execJs',
        description: 'Execute JS',
        parameters: { type: 'object', properties: { description: { type: 'string' }, code: { type: 'string' } }, required: ['description', 'code'] },
      }],
    })

    const events = []
    const toolCalls = []
    try {
      for await (const ev of session.stream({ text: 'What is 6 * 7?' }, async (call) => {
        toolCalls.push(call)
        return { isError: false, content: [{ type: 'text', text: '42' }] }
      })) {
        events.push(ev)
      }
    } finally {
      session.dispose()
    }

    assert.equal(toolCalls.length, 1)
    assert.equal(toolCalls[0].code, 'return 6 * 7')
    assert.ok(events.some(e => e.type === 'thinking_delta' && e.delta === 'Thinking carefully.'))
    assert.ok(events.some(e => e.type === 'exec_js' && e.code === 'return 6 * 7'))
    assert.ok(events.some(e => e.type === 'text_delta' && e.delta === 'Answer is 42'))
    assert.ok(events.some(e => e.type === 'status_line' && e.text.includes('ctx: 2.4k')))

    const state = session.getState()
    assert.equal(state.acpSessionId, 'acp-sess-1')
    assert.equal(state.displayMessages.length, 2)
    assert.ok(state.displayMessages[1].blocks.some(b => b.type === 'exec_js_result'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('built .plugins.awfy package matches AgentWFY schema and settings script parses cleanly', () => {
  const pkgPath = path.join(root, 'dist', 'gemini-provider.plugins.awfy')
  assert.ok(fs.existsSync(pkgPath), 'Run node build.mjs before running tests')

  const db = new DatabaseSync(pkgPath, { readOnly: true })
  try {
    const plugins = db.prepare('SELECT name, title, description, version, author, repository, license, length(code) AS codeLen FROM plugins').all()
    assert.equal(plugins.length, 1)
    assert.equal(plugins[0].name, 'gemini-provider')
    assert.equal(plugins[0].version, '0.2.0')
    assert.equal(plugins[0].license, 'MIT')
    assert.ok(plugins[0].codeLen > 1000)

    const docs = db.prepare('SELECT name FROM docs').all()
    assert.deepEqual(docs.map(d => d.name), ['plugin.gemini-provider.usage'])

    const views = db.prepare('SELECT name, title, content FROM views').all()
    assert.deepEqual(
      views.map(v => ({ name: v.name, title: v.title })),
      [{ name: 'plugin.gemini-provider.settings', title: 'Gemini / Antigravity Provider Settings' }],
    )
    const scriptMatch = views[0].content.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(scriptMatch, 'Settings view should contain an inline script')
    new Function(scriptMatch[1])

    const configs = db.prepare('SELECT name FROM config').all()
    assert.ok(configs.length >= 6)
    for (const row of configs) {
      assert.ok(row.name.startsWith('plugin.gemini-provider.'), `Unexpected config key: ${row.name}`)
    }
  } finally {
    db.close()
  }
})
