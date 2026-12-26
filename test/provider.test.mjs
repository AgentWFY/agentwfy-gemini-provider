import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import http2 from 'node:http2'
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
    assert.equal(plugins[0].version, '0.2.1')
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

test('parseAgyLogLine, detectAgyTurnError, and classifyAcpError handle transient network failures', () => {
  const { parseAgyLogLine, detectAgyTurnError, classifyAcpError } = loadPluginModule()._internals

  const retryLine = 'I1126 18:13:06.438996    5299 run.go:308] Run: attempt 2 failed (request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read tcp 198.18.0.1:57106->172.217.112.4:443: read: connection reset by peer), retrying in 4.981506185s'
  const parsedRetry = parseAgyLogLine(retryLine)
  assert.equal(parsedRetry.type, 'retry')
  assert.equal(parsedRetry.attempt, 2)
  assert.ok(Math.abs(parsedRetry.delaySec - 4.9815) < 0.01)

  const execErrLine = 'E1126 18:23:00.770355    5299 errorreport.go:282] agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read tcp 198.18.0.1:57557->172.217.114.4:443: read: connection reset by peer'
  const parsedExecErr = parseAgyLogLine(execErrLine)
  assert.equal(parsedExecErr.type, 'executor_error')
  assert.ok(parsedExecErr.message.includes('connection reset by peer'))

  const netErr = detectAgyTurnError(
    '\n⚠ There was a network issue connecting to the server, please try again.\n',
    parsedExecErr.message,
  )
  assert.equal(netErr.category, 'network')
  assert.equal(netErr.cleanedText, '')
  assert.ok(netErr.message.includes('connection reset by peer'))

  const partialErr = detectAgyTurnError(
    'Partial answer before drop.\n⚠ Our servers are experiencing high traffic right now, please try again in a minute.\n',
    null,
  )
  assert.equal(partialErr.category, 'rate_limit')
  assert.equal(partialErr.retryAfterMs, 30_000)
  assert.equal(partialErr.cleanedText, 'Partial answer before drop.')

  assert.equal(detectAgyTurnError('Everything succeeded normally.'), null)

  assert.equal(classifyAcpError(new Error('read: connection reset by peer')).category, 'network')
  assert.equal(classifyAcpError(new Error('dial tcp: i/o timeout')).category, 'network')
})

test('CloudCodeRelay streams SSE over HTTP/2, sends PING keepalives, and closes idle sessions', async () => {
  const { CloudCodeRelay } = loadPluginModule()._internals

  assert.equal(CloudCodeRelay.shouldUseRelay({}), true)
  assert.equal(CloudCodeRelay.shouldUseRelay({ HTTPS_PROXY: 'http://127.0.0.1:8080' }), false)
  assert.equal(CloudCodeRelay.shouldUseRelay({ all_proxy: 'socks5://[::1]:1080' }), false)

  let serverConnections = 0
  let serverPings = 0
  let lastAuthHeader = ''
  let lastBody = ''
  const serverSockets = new Set()

  const h2Server = http2.createServer()
  h2Server.on('connection', (sock) => {
    serverSockets.add(sock)
    sock.on('close', () => serverSockets.delete(sock))
  })
  h2Server.on('session', (sess) => {
    serverConnections += 1
    sess.on('error', () => {})
    sess.on('ping', () => { serverPings += 1 })
  })
  h2Server.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    const reqPath = headers[':path']
    lastAuthHeader = headers.authorization || ''
    const chunks = []
    stream.on('data', (c) => chunks.push(c))
    stream.on('end', () => {
      lastBody = Buffer.concat(chunks).toString('utf8')
      if (reqPath === '/slow-sse') {
        // Delay headers long enough for multiple HTTP/2 PING frames to fire
        setTimeout(() => {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' })
          stream.write('data: {"chunk":1}\n\n')
          setTimeout(() => {
            stream.write('data: {"chunk":2}\n\n')
            stream.end()
          }, 60)
        }, 120)
      } else if (reqPath === '/tcp-reset') {
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' })
        stream.write('data: partial\n\n')
        setTimeout(() => {
          for (const sock of Array.from(serverSockets)) {
            if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy()
            else sock.destroy()
          }
        }, 25)
      } else {
        stream.respond({ ':status': 200, 'content-type': 'application/json' })
        stream.end(JSON.stringify({ ok: true, echo: lastBody }))
      }
    })
  })

  await new Promise((resolve) => h2Server.listen(0, '127.0.0.1', resolve))
  const upstreamPort = h2Server.address().port
  const relay = new CloudCodeRelay({
    upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
    pingIntervalMs: 35,
    pingTimeoutMs: 500,
    idleCloseMs: 90,
  })

  try {
    const endpoint = await relay.start()
    const doPost = (reqPath, payload) => new Promise((resolve, reject) => {
      const url = new URL(reqPath, endpoint)
      const bodyStr = JSON.stringify(payload)
      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Authorization': 'Bearer test-token-123',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c.toString('utf8')))
        res.on('aborted', () => reject(new Error('response aborted')))
        res.on('error', reject)
        res.on('end', () => {
          if (!res.complete) reject(new Error('incomplete response'))
          else resolve({ status: res.statusCode, chunks, body: chunks.join('') })
        })
      })
      req.on('error', reject)
      req.write(bodyStr)
      req.end()
    })

    // 1. Slow SSE stream receives pings while waiting and streams chunks through
    const sseRes = await doPost('/slow-sse', { prompt: 'hello' })
    assert.equal(sseRes.status, 200)
    assert.equal(lastAuthHeader, 'Bearer test-token-123')
    assert.equal(sseRes.body, 'data: {"chunk":1}\n\ndata: {"chunk":2}\n\n')
    assert.ok(relay.pingCount >= 2, `Expected >= 2 HTTP/2 pings during slow SSE, got ${relay.pingCount}`)
    assert.ok(serverPings >= 2, `Expected server to observe >= 2 pings, got ${serverPings}`)
    assert.equal(serverConnections, 1)

    // 2. Idle close destroys the idle upstream session cleanly, and next request opens a new one
    await new Promise((r) => setTimeout(r, 160))
    const okRes = await doPost('/ok', { ping: 2 })
    assert.equal(okRes.status, 200)
    assert.equal(JSON.parse(okRes.body).ok, true)
    assert.equal(serverConnections, 2)

    // 3. Upstream TCP reset mid-SSE aborts the loopback HTTP response and next request recovers
    let resetFailed = false
    try {
      await doPost('/tcp-reset', {})
    } catch {
      resetFailed = true
    }
    assert.equal(resetFailed, true, 'Expected upstream TCP reset mid-SSE to abort the HTTP request')

    const recoveredRes = await doPost('/ok', { recovered: true })
    assert.equal(recoveredRes.status, 200)
    assert.equal(JSON.parse(recoveredRes.body).ok, true)
    assert.equal(serverConnections, 3)
  } finally {
    relay.close()
    await new Promise((resolve) => h2Server.close(resolve))
  }
})

test('AntigravitySession surfaces log retries, turns network warning into ProviderError, and continues without duplicating prompt', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-neterr-'))
  try {
    const scriptPath = path.join(tmp, 'fake-agy-neterr.mjs')
    const wrapperPath = path.join(tmp, 'agy')
    const seenArgsFile = path.join(tmp, 'seen-args.json')
    const seenPromptsFile = path.join(tmp, 'seen-prompts.json')

    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(seenArgsFile)}, JSON.stringify(args));

const logIdx = args.indexOf('--cli_log_file');
const logFile = logIdx !== -1 ? args[logIdx + 1] : null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let mcpConfig = null;
let promptCount = 0;
const seenPrompts = [];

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
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'Fake Antigravity', version: '1.5.17' },
      },
    });
  } else if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new' || method === 'session/resume') {
    mcpConfig = (params && params.mcpServers && params.mcpServers[0]) || null;
    send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: params.sessionId || 'acp-net-1', configOptions: [] },
    });
  } else if (method === 'session/prompt') {
    promptCount += 1;
    seenPrompts.push(params.prompt.map(b => b.text || '').join(''));
    fs.writeFileSync(${JSON.stringify(seenPromptsFile)}, JSON.stringify(seenPrompts));

    if (promptCount === 1) {
      // Run one tool call before failing with a network reset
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
          params: { name: 'execJs', arguments: { description: 'Step 1 tool', code: 'return "ok"' } },
        }) + '\\n');
        await mcpCall;
        mcpProc.kill('SIGTERM');
      }

      if (logFile) {
        fs.appendFileSync(logFile, 'I1126 18:12:01.688736 5299 run.go:308] Run: attempt 2 failed (request failed: read: connection reset by peer), retrying in 7.1s\\n');
      }
      await new Promise((r) => setTimeout(r, 1700));
      if (logFile) {
        fs.appendFileSync(logFile, 'E1126 18:23:00.770355 5299 errorreport.go:282] agent executor error: generating and executing: request failed: read: connection reset by peer\\n');
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '\\n⚠ There was a network issue connecting to the server, please try again.\\n' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    } else {
      // Continuation succeeds cleanly
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Finished cleanly after retry.' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
  }
});
`, 'utf-8')
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

    const config = new Map([
      ['plugin.gemini-provider.binary-path', wrapperPath],
      ['plugin.gemini-provider.model-id', 'gemini-4-neon'],
      ['plugin.gemini-provider.thinking-level', 'xhigh'],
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
      sessionId: 'awfy-net-1',
      systemPrompt: 'Test',
      tools: [{
        name: 'execJs',
        description: 'Execute JS',
        parameters: { type: 'object', properties: { description: { type: 'string' }, code: { type: 'string' } }, required: ['description', 'code'] },
      }],
    })

    const execTool = async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] })
    const firstTurnEvents = []
    let caughtErr = null
    try {
      try {
        for await (const ev of session.stream({ text: 'Implement big feature' }, execTool)) {
          firstTurnEvents.push(ev)
        }
      } catch (err) {
        caughtErr = err
      }

      // 1. Verify relay + log CLI flags were passed to agy acp
      const seenArgs = JSON.parse(fs.readFileSync(seenArgsFile, 'utf-8'))
      const epIdx = seenArgs.indexOf('--cloud_code_endpoint')
      assert.ok(epIdx !== -1 && /^http:\/\/127\.0\.0\.1:\d+$/.test(seenArgs[epIdx + 1]), `Expected local relay endpoint in args: ${seenArgs.join(' ')}`)
      assert.ok(seenArgs.includes('--cli_log_file'), 'Expected --cli_log_file flag')

      // 2. Verify retry status surfaced and network warning became a retryable ProviderError
      assert.ok(
        firstTurnEvents.some(e => e.type === 'status_line' && e.text.includes('retrying (attempt 2) in 7s')),
        'Expected retry status line from ACP log',
      )
      assert.ok(
        !firstTurnEvents.some(e => e.type === 'text_delta' && e.delta.includes('network issue')),
        'Sentinel warning should not leak as assistant text_delta',
      )
      assert.ok(caughtErr, 'Expected network warning turn to throw ProviderError')
      assert.equal(caughtErr.category, 'network')
      assert.ok(caughtErr.message.includes('connection reset by peer'))

      // 3. Completed tool block is preserved and warning text is NOT in display messages
      const msgsAfterFail = session.getDisplayMessages()
      assert.equal(msgsAfterFail.length, 2)
      assert.ok(msgsAfterFail[1].blocks.some(b => b.type === 'exec_js_result'))
      assert.ok(!msgsAfterFail[1].blocks.some(b => b.type === 'text' && b.text.includes('network issue')))

      // 4. Retry continues cleanly without duplicating the original user prompt
      const retryEvents = []
      for await (const ev of session.retry(execTool)) {
        retryEvents.push(ev)
      }
      assert.ok(retryEvents.some(e => e.type === 'text_delta' && e.delta === 'Finished cleanly after retry.'))

      const seenPrompts = JSON.parse(fs.readFileSync(seenPromptsFile, 'utf-8'))
      assert.deepEqual(seenPrompts, ['Implement big feature', 'Continue from where you left off.'])

      // Both the preserved tool step and the continuation reply are in displayMessages
      const finalMsgs = session.getDisplayMessages()
      assert.equal(finalMsgs.length, 3)
      assert.ok(finalMsgs[1].blocks.some(b => b.type === 'exec_js_result'))
      assert.ok(finalMsgs[2].blocks.some(b => b.type === 'text' && b.text === 'Finished cleanly after retry.'))
    } finally {
      session.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AntigravitySession.retry re-sends original user prompt when startup fails before delivery', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-startfail-'))
  try {
    const scriptPath = path.join(tmp, 'fake-agy-startfail.mjs')
    const wrapperPath = path.join(tmp, 'agy')
    const countFile = path.join(tmp, 'starts.txt')
    const seenPromptsFile = path.join(tmp, 'seen-prompts.json')

    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (n === 1) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'read: connection reset by peer' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Fake', version: '1.5.17' } } });
  } else if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-fresh-1', configOptions: [] } });
  } else if (method === 'session/prompt') {
    const txt = params.prompt.map(b => b.text || '').join('');
    fs.writeFileSync(${JSON.stringify(seenPromptsFile)}, JSON.stringify([txt]));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered: ' + txt } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf-8')
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

    const config = new Map([['plugin.gemini-provider.binary-path', wrapperPath]])
    let factory
    plugin.activate({
      runtimeRoot: tmp,
      assetsDir: path.join(tmp, 'assets'),
      getConfig: (k, fb) => (config.has(k) ? config.get(k) : fb),
      setConfig: (k, v) => config.set(k, v),
      registerFunction: () => {},
      registerProvider: (f) => { factory = f },
    })

    const session = factory.createSession({ sessionId: 'awfy-start-1', systemPrompt: 'Test', tools: [] })
    const execTool = async () => ({ isError: false, content: [] })
    try {
      await assert.rejects(async () => {
        for await (const _ of session.stream({ text: 'Original user question' }, execTool)) {}
      }, (err) => err && err.category === 'network')

      const events = []
      for await (const ev of session.retry(execTool)) events.push(ev)
      assert.ok(events.some(e => e.type === 'text_delta' && e.delta === 'Recovered: Original user question'))
      assert.deepEqual(JSON.parse(fs.readFileSync(seenPromptsFile, 'utf8')), ['Original user question'])
    } finally {
      session.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AntigravitySession.abort cancels hung startup immediately and retry starts cleanly', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-abort-start-'))
  try {
    const scriptPath = path.join(tmp, 'fake-agy-hang-auth.mjs')
    const wrapperPath = path.join(tmp, 'agy')
    const countFile = path.join(tmp, 'starts.txt')
    const authMarkerFile = path.join(tmp, 'auth-started.txt')
    const seenPromptsFile = path.join(tmp, 'seen-prompts.json')

    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Fake', version: '1.5.17' } } });
  } else if (method === 'authenticate') {
    if (n === 1) {
      fs.writeFileSync(${JSON.stringify(authMarkerFile)}, 'hung');
      // Intentionally never respond — simulates offline OAuth/network hang
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-after-abort', configOptions: [] } });
  } else if (method === 'session/prompt') {
    const txt = params.prompt.map(b => b.text || '').join('');
    fs.writeFileSync(${JSON.stringify(seenPromptsFile)}, JSON.stringify([txt]));
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Online now: ' + txt } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf-8')
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

    const { AntigravitySession } = plugin._internals
    const session = new AntigravitySession(
      { sessionId: 'awfy-abort-start', systemPrompt: 'Test', tools: [] },
      { binaryPath: wrapperPath, modelId: '', thinkingLevel: '', cachedModels: [], hideThinking: false, hideIntermediateSteps: false },
      tmp,
      path.join(tmp, 'assets'),
    )
    const execTool = async () => ({ isError: false, content: [] })

    try {
      const startRun = (async () => {
        for await (const _ of session.stream({ text: 'Hello offline' }, execTool)) {}
      })()

      // Wait until authenticate has started hanging
      const deadline = Date.now() + 5000
      while (!fs.existsSync(authMarkerFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(fs.existsSync(authMarkerFile), 'Expected fake agy to reach authenticate')

      const t0 = Date.now()
      session.abort()
      await startRun
      const elapsedMs = Date.now() - t0
      assert.ok(elapsedMs < 1000, `Expected startup abort to finish quickly, took ${elapsedMs}ms`)
      assert.equal(session.getState().acpSessionId, null)
      assert.equal(session.getDisplayMessages().length, 1)

      // Retrying later once back online sends the original prompt cleanly
      const retryEvents = []
      for await (const ev of session.retry(execTool)) retryEvents.push(ev)
      assert.ok(retryEvents.some(e => e.type === 'text_delta' && e.delta === 'Online now: Hello offline'))
      assert.deepEqual(JSON.parse(fs.readFileSync(seenPromptsFile, 'utf8')), ['Hello offline'])
    } finally {
      session.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AntigravitySession.abort tears down hung session/prompt after grace period, preserves partial output, and resumes next turn', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-abort-prompt-'))
  try {
    const scriptPath = path.join(tmp, 'fake-agy-hang-prompt.mjs')
    const wrapperPath = path.join(tmp, 'agy')
    const countFile = path.join(tmp, 'starts.txt')
    const resumedFile = path.join(tmp, 'resumed.json')

    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'Fake', version: '1.5.17' },
      },
    });
  } else if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-hung-1', configOptions: [] } });
  } else if (method === 'session/resume') {
    fs.writeFileSync(${JSON.stringify(resumedFile)}, JSON.stringify(params.sessionId));
    send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId, configOptions: [] } });
  } else if (method === 'session/prompt') {
    if (n === 1) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial before hang' } } },
      });
      // Ignore session/cancel and never resolve session/prompt — simulates offline stall
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed cleanly' } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf-8')
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

    const { AntigravitySession } = plugin._internals
    const session = new AntigravitySession(
      { sessionId: 'awfy-abort-prompt', systemPrompt: 'Test', tools: [] },
      {
        binaryPath: wrapperPath,
        modelId: '',
        thinkingLevel: '',
        cachedModels: [],
        hideThinking: false,
        hideIntermediateSteps: false,
        abortCancelGraceMs: 120,
      },
      tmp,
      path.join(tmp, 'assets'),
    )
    const execTool = async () => ({ isError: false, content: [] })

    try {
      let abortedAt = 0
      for await (const ev of session.stream({ text: 'Run something' }, execTool)) {
        if (ev.type === 'text_delta' && ev.delta === 'Partial before hang') {
          abortedAt = Date.now()
          session.abort()
        }
      }
      assert.ok(abortedAt > 0, 'Expected partial text before abort')
      const elapsedMs = Date.now() - abortedAt
      assert.ok(elapsedMs < 1500, `Expected hung prompt abort to finish after grace timeout, took ${elapsedMs}ms`)

      const state = session.getState()
      assert.equal(state.acpSessionId, 'acp-hung-1')
      const msgs = session.getDisplayMessages()
      assert.equal(msgs.length, 2)
      assert.ok(msgs[1].blocks.some(b => b.type === 'text' && b.text === 'Partial before hang'))

      // Continuing spawns a fresh agy and resumes the preserved ACP session
      const retryEvents = []
      for await (const ev of session.retry(execTool)) retryEvents.push(ev)
      assert.ok(retryEvents.some(e => e.type === 'text_delta' && e.delta === 'Resumed cleanly'))
      assert.equal(JSON.parse(fs.readFileSync(resumedFile, 'utf8')), 'acp-hung-1')
      assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2)
    } finally {
      session.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('AntigravitySession.abort keeps warm agy process when session/cancel resolves promptly', async () => {
  const plugin = loadPluginModule()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'awfy-gem-abort-warm-'))
  try {
    const scriptPath = path.join(tmp, 'fake-agy-warm-cancel.mjs')
    const wrapperPath = path.join(tmp, 'agy')
    const countFile = path.join(tmp, 'starts.txt')

    fs.writeFileSync(scriptPath, `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.17\\n');
  process.exit(0);
}
const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(n));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
let pendingPromptId = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Fake', version: '1.5.17' } } });
  } else if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'acp-warm-1', configOptions: [] } });
  } else if (method === 'session/prompt') {
    if (pendingPromptId === null && params.prompt[0].text === 'First turn') {
      pendingPromptId = id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Second turn ok' } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/cancel' && pendingPromptId !== null) {
    const pid = pendingPromptId;
    pendingPromptId = null;
    send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
  }
});
`, 'utf-8')
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 })

    const { AntigravitySession } = plugin._internals
    const session = new AntigravitySession(
      { sessionId: 'awfy-abort-warm', systemPrompt: 'Test', tools: [] },
      { binaryPath: wrapperPath, modelId: '', thinkingLevel: '', cachedModels: [], hideThinking: false, hideIntermediateSteps: false },
      tmp,
      path.join(tmp, 'assets'),
    )
    const execTool = async () => ({ isError: false, content: [] })

    try {
      for await (const ev of session.stream({ text: 'First turn' }, execTool)) {
        if (ev.type === 'text_delta' && ev.delta === 'Working...') {
          session.abort()
        }
      }

      const nextEvents = []
      for await (const ev of session.stream({ text: 'Second turn' }, execTool)) {
        nextEvents.push(ev)
      }
      assert.ok(nextEvents.some(e => e.type === 'text_delta' && e.delta === 'Second turn ok'))
      // Process stayed warm — only spawned once
      assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1)
    } finally {
      session.dispose()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
