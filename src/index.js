/**
 * Google Gemini / Antigravity provider plugin for AgentWFY.
 * Uses Google AI Pro / Ultra subscriptions via Google's official Antigravity CLI (`agy acp`),
 * following the same isolated-profile + `--login` + ACP JSON-RPC flow used by T3 Code.
 *
 * AgentWFY's `execJs` tool is bridged to `agy acp` via a lightweight stdio MCP server
 * backed by a local HTTP bridge in the main process.
 */

const PROVIDER_ID = 'gemini'
const MCP_SERVER_NAME = 'agentwfy'
const PROTOCOL_VERSION = 1
const AUTH_METHOD_PERSONAL = 'oauth-personal'
const ANTIGRAVITY_CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback'
const DEFAULT_CLOUD_CODE_ORIGIN = 'https://daily-cloudcode-pa.googleapis.com'
const RELAY_PING_INTERVAL_MS = 15_000
const RELAY_PING_TIMEOUT_MS = 10_000
const RELAY_IDLE_CLOSE_MS = 30_000
const AGY_LOG_POLL_INTERVAL_MS = 1_500
const AGY_CONTINUATION_PROMPT = 'Continue from where you left off.'
const ABORT_CANCEL_GRACE_MS = 1_500

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'host',
  'http2-settings',
  'expect',
])

const CONFIG_KEYS = {
  binaryPath: 'plugin.gemini-provider.binary-path',
  signedIn: 'plugin.gemini-provider.signed-in',
  modelsCache: 'plugin.gemini-provider.models-cache',
  modelId: 'plugin.gemini-provider.model-id',
  thinkingLevel: 'plugin.gemini-provider.thinking-level',
  hideThinking: 'plugin.gemini-provider.hide-thinking',
  hideIntermediateSteps: 'plugin.gemini-provider.hide-intermediate-steps',
}

// Environment keys scrubbed before spawning `agy` so ambient API keys / GCP env vars
// never override personal Google AI Pro OAuth, matching T3 Code's antigravityAuthSupport.
const REMOVED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
])

// ── Stdio MCP server script (bridged to our in-process HTTP server) ──

const MCP_SERVER_SOURCE = `
'use strict';
const http = require('http');
const readline = require('readline');

const BRIDGE_PORT = parseInt(process.argv[2], 10);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function bridgeRequest(reqPath, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : '';
    const req = http.request({
      hostname: '127.0.0.1',
      port: BRIDGE_PORT,
      path: reqPath,
      method: body !== undefined ? 'POST' : 'GET',
      headers: body !== undefined
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(data);
    req.end();
  });
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: '${MCP_SERVER_NAME}', version: '1.0.0' },
      },
    });
  } else if (method === 'notifications/initialized') {
    // notification — no response
  } else if (method === 'ping') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'tools/list') {
    try {
      const data = await bridgeRequest('/tools');
      send({ jsonrpc: '2.0', id, result: { tools: data.tools || [] } });
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err) } });
    }
  } else if (method === 'tools/call') {
    try {
      const data = await bridgeRequest('/call', params || {});
      send({ jsonrpc: '2.0', id, result: data });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: err && err.message ? err.message : String(err) }], isError: true },
      });
    }
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
});
`

// ── Errors ──

class ProviderError extends Error {
  constructor(message, category, retryAfterMs) {
    super(message)
    this.name = 'ProviderError'
    this.category = category
    this.retryAfterMs = retryAfterMs
  }
}

// ── Formatting & helpers ──

function formatTokens(tokens) {
  if (tokens >= 1000) return (tokens / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(tokens)
}

function formatModelName(modelId, cachedModels) {
  if (!modelId) return 'Antigravity'
  if (Array.isArray(cachedModels)) {
    const found = cachedModels.find(m => m && m.id === modelId)
    if (found && found.name) return found.name
  }
  const cleaned = modelId.replace(/-preview$/i, '')
  const parts = cleaned.split('-')
  if (parts[0].toLowerCase() === 'gemini') {
    return parts.map((p, i) => {
      if (i === 0) return 'Gemini'
      if (/^\d+(\.\d+)*$/.test(p)) return p
      return p.charAt(0).toUpperCase() + p.slice(1)
    }).join(' ')
  }
  return modelId
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

function unmcpToolName(name) {
  if (!name) return 'execJs'
  const prefixes = [`mcp_${MCP_SERVER_NAME}_`, `mcp__${MCP_SERVER_NAME}__`]
  for (const p of prefixes) {
    if (name.startsWith(p)) return name.slice(p.length)
  }
  return name
}

// ── Image downscaling ──

const MAX_IMAGE_EDGE = 2000

let _nativeImage
function getNativeImage() {
  if (_nativeImage === undefined) {
    try { _nativeImage = require('electron').nativeImage } catch { _nativeImage = null }
  }
  return _nativeImage
}

function imageSizeFromHeader(data) {
  let head
  try { head = Buffer.from(data.slice(0, 4096), 'base64') } catch { return null }
  if (head.length >= 24 && head.readUInt32BE(0) === 0x89504e47) {
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    let i = 2
    while (i + 9 < head.length) {
      if (head[i] !== 0xff) { i++; continue }
      const marker = head[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: head.readUInt16BE(i + 5), width: head.readUInt16BE(i + 7) }
      }
      i += 2 + head.readUInt16BE(i + 2)
    }
  }
  return null
}

function downscaleImageFile(file) {
  if (!file || typeof file.data !== 'string' || !file.mimeType?.startsWith('image/')) return file
  const header = imageSizeFromHeader(file.data)
  if (header) {
    if (header.width <= MAX_IMAGE_EDGE && header.height <= MAX_IMAGE_EDGE) return file
  } else if (file.data.length <= 64 * 1024) {
    return file
  }
  const nativeImage = getNativeImage()
  if (!nativeImage) return file
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(file.data, 'base64'))
    if (img.isEmpty()) return file
    const { width, height } = img.getSize()
    const longEdge = Math.max(width, height)
    if (longEdge <= MAX_IMAGE_EDGE) return file
    const scale = MAX_IMAGE_EDGE / longEdge
    const resized = img.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good',
    })
    const asJpeg = file.mimeType === 'image/jpeg'
    const buf = asJpeg ? resized.toJPEG(90) : resized.toPNG()
    if (!buf || buf.length === 0) return file
    return { mimeType: asJpeg ? 'image/jpeg' : 'image/png', data: buf.toString('base64') }
  } catch {
    return file
  }
}

// ── Binary & profile resolution ──

function resolveAgyBinary(configuredPath) {
  const fs = require('fs')
  const path = require('path')
  const os = require('os')

  const candidates = []
  if (typeof configuredPath === 'string' && configuredPath.trim()) {
    const p = configuredPath.trim().replace(/^~(?=$|[/\\])/, os.homedir())
    if (fs.existsSync(p)) return p
    throw new ProviderError(`Antigravity CLI not found at configured path: ${p}`, 'invalid_request')
  }

  const exeNames = process.platform === 'win32'
    ? ['agy.exe', 'antigravity.exe', 'agy.cmd', 'agy']
    : ['agy', 'antigravity']

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const extraDirs = process.platform === 'win32'
    ? [
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), '.antigravity', 'bin'),
      ]
    : [
        path.join(os.homedir(), '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(os.homedir(), '.antigravity', 'bin'),
        path.join(os.homedir(), 'bin'),
      ]

  const seenDirs = new Set()
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seenDirs.has(dir)) continue
    seenDirs.add(dir)
    for (const name of exeNames) {
      candidates.push(path.join(dir, name))
    }
  }

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return candidate
    } catch {}
  }

  return null
}

function getAgyVersion(binaryPath) {
  const { execFileSync } = require('child_process')
  try {
    const out = execFileSync(binaryPath, ['--version'], {
      encoding: 'utf-8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return out.split(/\r?\n/)[0].trim() || null
  } catch {
    return null
  }
}

function getProfilePaths(assetsDir) {
  const path = require('path')
  const profileDir = path.join(assetsDir, 'profile')
  const acpDir = path.join(profileDir, 'antigravity-acp')
  const tempRoot = path.join(assetsDir, 'tmp')
  return {
    profileDir,
    acpDir,
    settingsPath: path.join(acpDir, 'settings.json'),
    tokenPath: path.join(acpDir, 'acp_token.json'),
    tempRoot,
    mcpServerPath: path.join(assetsDir, 'mcp-server.cjs'),
  }
}

function ensureProfilePrepared(assetsDir) {
  const fs = require('fs')
  const paths = getProfilePaths(assetsDir)
  for (const dir of [paths.profileDir, paths.acpDir, paths.tempRoot]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const settingsContent = JSON.stringify({ auth: { type: AUTH_METHOD_PERSONAL } }) + '\n'
  fs.writeFileSync(paths.settingsPath, settingsContent, { mode: 0o600 })
  return paths
}

function buildAgyEnv(profilePaths, runtimeTempDir, opts = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (REMOVED_ENV_KEYS.has(key.toUpperCase())) continue
    if (opts.stripDisplay && (key === 'DISPLAY' || key === 'WAYLAND_DISPLAY')) continue
    env[key] = value
  }
  env.GEMINI_HOME = profilePaths.profileDir
  env.AGY_ACP_FORCE_FILE_STORAGE = 'true'
  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  // Matches T3 Code: forces agy 1.5+ to store Google sign-ins in file storage inside GEMINI_HOME
  // rather than colliding with the global OS keyring entry.
  env.SSH_CONNECTION = process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0'
  if (runtimeTempDir) {
    env.TMPDIR = runtimeTempDir
    env.TEMP = runtimeTempDir
    env.TMP = runtimeTempDir
  }
  return env
}

function makeTempRunDir(tempRoot, prefix = 'run-') {
  const fs = require('fs')
  const path = require('path')
  fs.mkdirSync(tempRoot, { recursive: true })
  return fs.mkdtempSync(path.join(tempRoot, prefix))
}

function removeDirSafe(dir) {
  if (!dir) return
  try { require('fs').rmSync(dir, { recursive: true, force: true }) } catch {}
}

// ── Authorization URL & login code validation (matching T3 Code) ──

function parseAntigravityAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 16_384 || /\s/.test(trimmed)) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.origin !== 'https://accounts.google.com') return null
  const redirectUri = parsed.searchParams.get('redirect_uri')
  const state = parsed.searchParams.get('state')
  if (!state || !redirectUri) return null
  if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) return null
  return { authorizationUrl: trimmed, redirectUri, state }
}

function normalizeLoginResponse(input, pendingAuth) {
  const value = String(input || '').trim()
  if (!value) return { error: 'Paste the authorization code or redirect URL from the Antigravity page.' }
  if (/[\r\n]/.test(value)) return { error: 'Authorization code must be a single line.' }

  // Direct code from the Antigravity callback page
  if (/^[\w./~-]{1,2048}$/.test(value)) {
    return { value }
  }

  // Or full callback URL (https://antigravity.google/oauth-callback?state=...&code=...)
  let url
  try { url = new URL(value) } catch {
    return { error: 'Invalid code or URL. Copy the code shown on the Antigravity page.' }
  }
  if (pendingAuth && `${url.origin}${url.pathname}` !== pendingAuth.redirectUri) {
    return { error: 'This URL does not match the Antigravity sign-in page.' }
  }
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  if (!code) return { error: 'URL is missing the authorization code.' }
  if (pendingAuth && state && state !== pendingAuth.state) {
    return { error: 'State mismatch — please start sign-in again.' }
  }
  return { value }
}

// ── ACP configOptions extraction (matching T3 Code AntigravityProvider) ──

function flattenSelectOptions(option) {
  if (!option || option.type !== 'select' || !Array.isArray(option.options)) return []
  const out = []
  for (const entry of option.options) {
    if (!entry) continue
    if (typeof entry.value === 'string') {
      out.push({ value: entry.value, name: entry.name || entry.value })
    } else if (Array.isArray(entry.options)) {
      for (const sub of entry.options) {
        if (sub && typeof sub.value === 'string') {
          out.push({ value: sub.value, name: sub.name || sub.value })
        }
      }
    }
  }
  return out
}

function findModelConfigOption(configOptions) {
  if (!Array.isArray(configOptions)) return null
  return configOptions.find(o => o && (o.id === 'model' || o.category === 'model')) || null
}

function findThinkingConfigOption(configOptions) {
  if (!Array.isArray(configOptions)) return null
  return configOptions.find(o => o && (o.category === 'thought_level' || o.id === 'thought_level' || o.id === 'thinking_level')) || null
}

function extractModelsFromSetup(setup, thinkingMap) {
  const configOptions = setup && Array.isArray(setup.configOptions) ? setup.configOptions : []
  const modelOpt = findModelConfigOption(configOptions)
  const currentModel = modelOpt?.currentValue || setup?.models?.currentModelId || null

  let entries = []
  if (modelOpt && modelOpt.type === 'select') {
    entries = flattenSelectOptions(modelOpt)
  } else if (setup?.models && Array.isArray(setup.models.availableModels)) {
    entries = setup.models.availableModels.map(m => ({ value: m.modelId, name: m.name || m.modelId }))
  }

  const seen = new Set()
  const models = []
  for (const e of entries) {
    if (!e.value || seen.has(e.value)) continue
    seen.add(e.value)
    const thinkingOpt = thinkingMap ? thinkingMap.get(e.value) : null
    models.push({
      id: e.value,
      name: e.name || e.value,
      isDefault: e.value === currentModel,
      thinkingConfigId: thinkingOpt ? thinkingOpt.id : null,
      thinkingLevels: thinkingOpt ? flattenSelectOptions(thinkingOpt) : [],
      defaultThinkingLevel: thinkingOpt ? (thinkingOpt.currentValue || '') : '',
    })
  }
  return { models, defaultModel: currentModel }
}

// ── ACP JSON-RPC stdio client ──

class AcpClient {
  constructor({ command, args, cwd, env, onNotification, onRequest, onStderr, onExit }) {
    const { spawn } = require('child_process')
    this._nextId = 1
    this._pending = new Map()
    this._onNotification = onNotification || (() => {})
    this._onRequest = onRequest || null
    this._onStderr = onStderr || (() => {})
    this._onExit = onExit || (() => {})
    this._closed = false
    this._stderrTail = ''
    this._buffer = ''

    this._proc = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this._proc.stdout.setEncoding('utf8')
    this._proc.stdout.on('data', (chunk) => {
      this._buffer += chunk
      let nl
      while ((nl = this._buffer.indexOf('\n')) !== -1) {
        const line = this._buffer.slice(0, nl).replace(/\r$/, '')
        this._buffer = this._buffer.slice(nl + 1)
        if (!line) continue
        this._handleLine(line)
      }
    })

    this._proc.stderr.setEncoding('utf8')
    this._proc.stderr.on('data', (chunk) => {
      this._stderrTail = (this._stderrTail + chunk).slice(-8192)
      this._onStderr(chunk)
    })

    this._proc.on('error', (err) => {
      this._failAll(new Error(`Failed to spawn Antigravity CLI: ${err.message}`))
    })

    this._proc.on('exit', (code, signal) => {
      this._closed = true
      const detail = this._stderrTail.trim()
      const reason = signal ? `signal ${signal}` : `code ${code}`
      const err = new Error(`Antigravity process exited (${reason})${detail ? ': ' + detail.slice(-400) : ''}`)
      err.exitCode = code
      err.signal = signal
      this._failAll(err)
      this._onExit(code, signal, detail)
    })
  }

  get closed() {
    return this._closed
  }

  _failAll(err) {
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this._pending.clear()
  }

  _handleLine(line) {
    let msg
    try { msg = JSON.parse(line) } catch { return }

    // Response to our outgoing request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this._pending.get(msg.id)
      if (!entry) return
      this._pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        const e = new Error(msg.error.message || `ACP error (${msg.error.code})`)
        e.code = msg.error.code
        e.data = msg.error.data
        entry.reject(e)
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Incoming request from agent (e.g. session/request_permission)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleIncomingRequest(msg)
      return
    }

    // Incoming notification from agent (e.g. session/update)
    if (typeof msg.method === 'string') {
      try { this._onNotification(msg.method, msg.params) } catch (err) {
        console.error('[gemini-provider] Notification handler error:', err)
      }
    }
  }

  async _handleIncomingRequest(msg) {
    if (!this._onRequest) {
      this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported' } })
      return
    }
    try {
      const result = await this._onRequest(msg.method, msg.params)
      this._write({ jsonrpc: '2.0', id: msg.id, result: result ?? {} })
    } catch (err) {
      this._write({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err && err.message ? err.message : String(err) },
      })
    }
  }

  _write(obj) {
    if (this._closed || !this._proc || !this._proc.stdin || this._proc.stdin.destroyed) return
    try {
      this._proc.stdin.write(JSON.stringify(obj) + '\n')
    } catch {}
  }

  request(method, params, timeoutMs = 120_000) {
    if (this._closed) {
      return Promise.reject(new Error('Antigravity ACP process is not running'))
    }
    const id = this._nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this._pending.delete(id)
            reject(new Error(`ACP request '${method}' timed out after ${Math.round(timeoutMs / 1000)}s`))
          }, timeoutMs)
        : null
      this._pending.set(id, { resolve, reject, timer })
      this._write({ jsonrpc: '2.0', id, method, params: params ?? {} })
    })
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params: params ?? {} })
  }

  kill() {
    this._closed = true
    this._failAll(new Error('Antigravity ACP process stopped'))
    if (this._proc) {
      try { this._proc.stdin?.destroy() } catch {}
      try { this._proc.stdout?.destroy() } catch {}
      try { this._proc.stderr?.destroy() } catch {}
      if (!this._proc.killed) {
        try { this._proc.kill('SIGTERM') } catch {}
        const proc = this._proc
        const t = setTimeout(() => {
          try { if (!proc.killed) proc.kill('SIGKILL') } catch {}
        }, 2000)
        if (t.unref) t.unref()
      }
    }
  }
}

function classifyAcpError(err) {
  if (err instanceof ProviderError) return err
  const msg = err && err.message ? err.message : String(err)
  const code = err && err.code
  if (
    code === -32000
    || /SUBSCRIPTION_REQUIRED|not authenticated|sign in|No browser is available|UNAUTHENTICATED|unauthorized|401|403/i.test(msg)
  ) {
    return new ProviderError(
      /SUBSCRIPTION_REQUIRED/i.test(msg)
        ? 'Google requires an eligible Google AI Pro / Antigravity subscription for this account.'
        : `Authentication required: ${msg}. Open provider settings to sign in with Google.`,
      'auth',
    )
  }
  if (/rate.?limit|quota|RESOURCE_EXHAUSTED|429|high traffic/i.test(msg)) {
    return new ProviderError(msg, 'rate_limit')
  }
  if (/context|too long|token limit/i.test(msg)) {
    return new ProviderError(msg, 'context_overflow')
  }
  if (/safety|blocked|prohibited/i.test(msg)) {
    return new ProviderError(msg, 'content_policy')
  }
  if (/connection reset|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network issue|i\/o timeout|stream reading error|\bEOF\b/i.test(msg)) {
    return new ProviderError(msg, 'network')
  }
  return new ProviderError(msg, 'server')
}

// ── Antigravity CLI log parsing & transient error banner detection ──

function parseAgyLogLine(line) {
  if (!line || typeof line !== 'string') return null

  const retryMatch = line.match(/Run:\s*attempt\s+(\d+)\s+failed\s+\((.+)\),\s*retrying\s+in\s+([0-9.]+)(ms|s|m)\b/)
  if (retryMatch) {
    const attempt = Number(retryMatch[1])
    const reason = retryMatch[2].trim()
    const rawVal = Number(retryMatch[3])
    const unit = retryMatch[4]
    const delaySec = unit === 'ms' ? rawVal / 1000 : unit === 'm' ? rawVal * 60 : rawVal
    return { type: 'retry', attempt, reason, delaySec }
  }

  const execErrMatch = line.match(/agent executor error:\s*(.+)$/)
  if (execErrMatch) {
    return { type: 'executor_error', message: execErrMatch[1].trim() }
  }

  return null
}

function summarizeExecutorError(executorError) {
  if (!executorError || typeof executorError !== 'string') return ''
  const trimmed = executorError.trim()
  const resetMatch = trimmed.match(/(read: connection reset by peer|i\/o timeout|context deadline exceeded|EOF|connection refused|no such host)/i)
  if (resetMatch) return resetMatch[1]
  return trimmed.slice(-160)
}

function detectAgyTurnError(assistantText, executorError) {
  if (typeof assistantText !== 'string' || !assistantText) return null
  const trimmedEnd = assistantText.trimEnd()
  const patterns = [
    {
      regex: /(?:^|\n)\s*⚠\s*(There was a network issue connecting to the server[^\n]*)$/i,
      category: 'network',
      retryAfterMs: undefined,
    },
    {
      regex: /(?:^|\n)\s*⚠\s*(Our servers are experiencing high traffic right now[^\n]*)$/i,
      category: 'rate_limit',
      retryAfterMs: 30_000,
    },
  ]

  for (const { regex, category, retryAfterMs } of patterns) {
    const match = trimmedEnd.match(regex)
    if (!match) continue
    const sentinel = match[1].trim()
    const cleanedText = trimmedEnd.slice(0, match.index).trimEnd()
    const detail = summarizeExecutorError(executorError)
    const message = detail ? `${sentinel} (${detail})` : sentinel
    return { category, retryAfterMs, sentinel, cleanedText, message }
  }
  return null
}

// ── Local HTTP/1.1 → upstream HTTP/2 keepalive relay for Cloud Code API ──
//
// `agy` uses Go's default http2.Transport (ReadIdleTimeout = 0), which sends no
// HTTP/2 PING frames while waiting for long thinking/prefill turns. Local TUN
// proxies such as v2RayTun (hev-socks5-tunnel default read-write-timeout = 60s)
// reset idle TCP sockets after 60s of zero application bytes, causing 10+ min
// retry loops. Relaying `--cloud_code_endpoint` over loopback to an HTTP/2
// session that sends PING frames every 15s keeps the tunnel alive indefinitely,
// and closing idle sessions after 30s avoids stale sockets between turns.

class CloudCodeRelay {
  constructor(opts = {}) {
    this._upstreamOrigin = opts.upstreamOrigin || DEFAULT_CLOUD_CODE_ORIGIN
    this._upstreamUrl = new URL(this._upstreamOrigin)
    this._pingIntervalMs = typeof opts.pingIntervalMs === 'number' ? opts.pingIntervalMs : RELAY_PING_INTERVAL_MS
    this._pingTimeoutMs = typeof opts.pingTimeoutMs === 'number' ? opts.pingTimeoutMs : RELAY_PING_TIMEOUT_MS
    this._idleCloseMs = typeof opts.idleCloseMs === 'number' ? opts.idleCloseMs : RELAY_IDLE_CLOSE_MS
    this._connectOptions = opts.connectOptions || {}

    this._server = null
    this._port = 0
    this._currentEntry = null
    this._sessions = new Set()
    this._pingCount = 0
  }

  static shouldUseRelay(env) {
    const src = env || process.env
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
      if (typeof src[key] === 'string' && src[key].trim()) return false
    }
    return true
  }

  get endpoint() {
    return this._port ? `http://127.0.0.1:${this._port}` : null
  }

  get pingCount() {
    return this._pingCount
  }

  async start() {
    if (this._server && this._port) return this.endpoint
    const http = require('http')
    await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this._handleRequest(req, res))
      server.requestTimeout = 0
      server.timeout = 0
      server.keepAliveTimeout = 60_000
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        this._server = server
        this._port = server.address().port
        resolve()
      })
    })
    return this.endpoint
  }

  _clearEntryTimers(entry) {
    if (entry.pingTimer) {
      clearInterval(entry.pingTimer)
      entry.pingTimer = null
    }
    if (entry.pingTimeoutTimer) {
      clearTimeout(entry.pingTimeoutTimer)
      entry.pingTimeoutTimer = null
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.pingInFlight = false
  }

  _detachEntry(entry) {
    if (this._currentEntry === entry) this._currentEntry = null
  }

  _closeEntry(entry, force = false) {
    this._clearEntryTimers(entry)
    this._detachEntry(entry)
    this._sessions.delete(entry)
    if (entry.session && !entry.session.destroyed) {
      try {
        if (force) entry.session.destroy()
        else entry.session.close()
      } catch {}
    }
  }

  _getEntry() {
    if (this._currentEntry && !this._currentEntry.session.closed && !this._currentEntry.session.destroyed) {
      return this._currentEntry
    }
    const http2 = require('http2')
    const session = http2.connect(this._upstreamOrigin, this._connectOptions)
    const entry = {
      session,
      activeStreams: 0,
      pingTimer: null,
      pingTimeoutTimer: null,
      idleTimer: null,
      pingInFlight: false,
    }

    session.on('connect', () => {
      try {
        if (session.socket) {
          session.socket.setTimeout(0)
          session.socket.setKeepAlive(true, 15_000)
        }
      } catch {}
    })

    session.on('goaway', () => {
      this._detachEntry(entry)
    })

    session.on('error', () => {
      this._clearEntryTimers(entry)
      this._detachEntry(entry)
      this._sessions.delete(entry)
    })

    session.on('close', () => {
      this._clearEntryTimers(entry)
      this._detachEntry(entry)
      this._sessions.delete(entry)
    })

    this._sessions.add(entry)
    this._currentEntry = entry
    return entry
  }

  _onStreamStart(entry) {
    entry.activeStreams += 1
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (!entry.pingTimer && this._pingIntervalMs > 0) {
      entry.pingTimer = setInterval(() => {
        if (entry.session.closed || entry.session.destroyed) {
          this._clearEntryTimers(entry)
          return
        }
        if (entry.pingInFlight) return
        entry.pingInFlight = true
        if (this._pingTimeoutMs > 0) {
          entry.pingTimeoutTimer = setTimeout(() => {
            entry.pingTimeoutTimer = null
            entry.pingInFlight = false
            if (!entry.session.destroyed) {
              try { entry.session.destroy(new Error('HTTP/2 keepalive ping timed out')) } catch {}
            }
          }, this._pingTimeoutMs)
          if (entry.pingTimeoutTimer && typeof entry.pingTimeoutTimer.unref === 'function') {
            entry.pingTimeoutTimer.unref()
          }
        }
        try {
          const sent = entry.session.ping((err) => {
            if (entry.pingTimeoutTimer) {
              clearTimeout(entry.pingTimeoutTimer)
              entry.pingTimeoutTimer = null
            }
            entry.pingInFlight = false
            if (err) {
              if (!entry.session.destroyed) {
                try { entry.session.destroy(err) } catch {}
              }
            } else {
              this._pingCount += 1
            }
          })
          if (!sent) {
            if (entry.pingTimeoutTimer) {
              clearTimeout(entry.pingTimeoutTimer)
              entry.pingTimeoutTimer = null
            }
            entry.pingInFlight = false
          }
        } catch {
          if (entry.pingTimeoutTimer) {
            clearTimeout(entry.pingTimeoutTimer)
            entry.pingTimeoutTimer = null
          }
          entry.pingInFlight = false
        }
      }, this._pingIntervalMs)
      if (entry.pingTimer && typeof entry.pingTimer.unref === 'function') {
        entry.pingTimer.unref()
      }
    }
  }

  _onStreamEnd(entry) {
    entry.activeStreams = Math.max(0, entry.activeStreams - 1)
    if (entry.activeStreams === 0) {
      if (entry.pingTimer) {
        clearInterval(entry.pingTimer)
        entry.pingTimer = null
      }
      if (entry.pingTimeoutTimer) {
        clearTimeout(entry.pingTimeoutTimer)
        entry.pingTimeoutTimer = null
      }
      entry.pingInFlight = false
      if (!entry.idleTimer && this._idleCloseMs > 0 && !entry.session.closed && !entry.session.destroyed) {
        entry.idleTimer = setTimeout(() => {
          entry.idleTimer = null
          if (entry.activeStreams === 0) {
            this._closeEntry(entry, false)
          }
        }, this._idleCloseMs)
        if (entry.idleTimer && typeof entry.idleTimer.unref === 'function') {
          entry.idleTimer.unref()
        }
      }
    }
  }

  _buildUpstreamHeaders(req) {
    const connTokens = new Set()
    const connHeader = req.headers.connection
    if (typeof connHeader === 'string') {
      for (const token of connHeader.split(',')) {
        const t = token.trim().toLowerCase()
        if (t) connTokens.add(t)
      }
    }

    const headers = {
      ':method': req.method || 'GET',
      ':path': req.url || '/',
      ':scheme': this._upstreamUrl.protocol.replace(':', ''),
      ':authority': this._upstreamUrl.host,
    }

    for (const [rawKey, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const key = rawKey.toLowerCase()
      if (key.startsWith(':') || HOP_BY_HOP_HEADERS.has(key) || connTokens.has(key)) continue
      if (key === 'te' && String(value).toLowerCase() !== 'trailers') continue
      headers[key] = value
    }

    return headers
  }

  _handleRequest(req, res) {
    const http2 = require('http2')
    try { req.setTimeout(0) } catch {}
    try { res.setTimeout(0) } catch {}
    try { req.socket?.setNoDelay(true) } catch {}
    res.on('error', () => {})

    const method = (req.method || 'GET').toUpperCase()
    const hasBody = method !== 'GET' && method !== 'HEAD'
    const upstreamHeaders = this._buildUpstreamHeaders(req)

    let entry
    let h2Stream
    for (let attempt = 0; attempt < 2; attempt++) {
      entry = this._getEntry()
      try {
        h2Stream = entry.session.request(upstreamHeaders, { endStream: !hasBody })
        break
      } catch {
        this._closeEntry(entry, true)
        if (attempt === 1) {
          if (!res.destroyed) res.destroy()
          return
        }
      }
    }

    this._onStreamStart(entry)
    let finished = false
    const finishStream = () => {
      if (finished) return
      finished = true
      this._onStreamEnd(entry)
    }

    if (hasBody) {
      req.pipe(h2Stream)
      req.on('error', () => {
        try { h2Stream.close(http2.constants.NGHTTP2_CANCEL) } catch {}
        finishStream()
      })
    }

    res.on('close', () => {
      if (!res.writableEnded && !h2Stream.destroyed) {
        try { h2Stream.close(http2.constants.NGHTTP2_CANCEL) } catch {}
      }
      finishStream()
    })

    h2Stream.on('response', (headers) => {
      if (res.destroyed) return
      const status = Number(headers[':status']) || 200
      const outHeaders = {}
      for (const [key, value] of Object.entries(headers)) {
        if (value === undefined) continue
        const lower = key.toLowerCase()
        if (lower.startsWith(':') || HOP_BY_HOP_HEADERS.has(lower)) continue
        outHeaders[lower] = value
      }
      if (!res.headersSent) {
        res.writeHead(status, outHeaders)
        if (typeof res.flushHeaders === 'function') res.flushHeaders()
      }
    })

    h2Stream.on('data', (chunk) => {
      if (res.destroyed) return
      if (!res.write(chunk)) {
        h2Stream.pause()
        res.once('drain', () => {
          if (!h2Stream.destroyed) h2Stream.resume()
        })
      }
    })

    h2Stream.on('aborted', () => {
      finishStream()
      if (hasBody) try { req.unpipe(h2Stream) } catch {}
      if (!res.destroyed) res.destroy()
    })

    h2Stream.on('end', () => {
      finishStream()
      if (hasBody) try { req.unpipe(h2Stream) } catch {}
      if (!res.destroyed && !res.writableEnded) {
        if (h2Stream.rstCode || h2Stream.aborted) res.destroy()
        else res.end()
      }
    })

    h2Stream.on('close', () => {
      finishStream()
      if (hasBody) try { req.unpipe(h2Stream) } catch {}
      if ((h2Stream.rstCode || h2Stream.aborted) && !res.destroyed && !res.writableEnded) {
        res.destroy()
      }
    })

    h2Stream.on('error', () => {
      finishStream()
      if (hasBody) try { req.unpipe(h2Stream) } catch {}
      if (!res.destroyed) res.destroy()
    })
  }

  abortActive() {
    for (const entry of Array.from(this._sessions)) {
      this._closeEntry(entry, true)
    }
    this._sessions.clear()
    this._currentEntry = null
  }

  close() {
    this.abortActive()
    if (this._server) {
      try { this._server.close() } catch {}
      this._server = null
      this._port = 0
    }
  }
}

// ── Disposable probe (verify auth + discover live models & thinking levels) ──

async function probeAccountAndModels(binaryPath, assetsDir) {
  const paths = ensureProfilePrepared(assetsDir)
  const runTmp = makeTempRunDir(paths.tempRoot, 'probe-')
  const probeCwd = makeTempRunDir(paths.tempRoot, 'cwd-')

  let client
  try {
    client = new AcpClient({
      command: binaryPath,
      args: ['acp', '--gemini-dir', paths.profileDir, '--app-data-dir', 'antigravity-acp'],
      cwd: probeCwd,
      env: buildAgyEnv(paths, runTmp, { stripDisplay: true }),
    })

    const init = await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agentwfy', title: 'AgentWFY', version: '0.2.1' },
    }, 90_000)

    await client.request('authenticate', { methodId: AUTH_METHOD_PERSONAL }, 45_000)

    const session = await client.request('session/new', {
      cwd: probeCwd,
      mcpServers: [],
    }, 60_000)

    const initialConfig = Array.isArray(session.configOptions) ? session.configOptions : []
    const thinkingMap = new Map()
    const modelOpt = findModelConfigOption(initialConfig)
    const currentModel = modelOpt?.currentValue || session?.models?.currentModelId
    const initialThinking = findThinkingConfigOption(initialConfig)
    if (currentModel && initialThinking) {
      thinkingMap.set(currentModel, initialThinking)
    }

    // Probe thinking levels per model (just like T3 Code's publishCatalog)
    if (modelOpt && session.sessionId) {
      const allModels = flattenSelectOptions(modelOpt)
      for (const entry of allModels) {
        if (entry.value === currentModel) continue
        try {
          const updated = await client.request('session/set_config_option', {
            sessionId: session.sessionId,
            configId: modelOpt.id,
            value: entry.value,
          }, 15_000)
          const tOpt = findThinkingConfigOption(updated?.configOptions)
          if (tOpt) thinkingMap.set(entry.value, tOpt)
        } catch {}
      }
    }

    const catalog = extractModelsFromSetup(session, thinkingMap)
    return {
      ok: true,
      agentVersion: init?.agentInfo?.version || null,
      models: catalog.models,
      defaultModel: catalog.defaultModel,
    }
  } finally {
    if (client) client.kill()
    removeDirSafe(runTmp)
    removeDirSafe(probeCwd)
  }
}

async function runAcpLogout(binaryPath, assetsDir) {
  const fs = require('fs')
  const paths = ensureProfilePrepared(assetsDir)
  const runTmp = makeTempRunDir(paths.tempRoot, 'logout-')
  let client
  try {
    client = new AcpClient({
      command: binaryPath,
      args: ['acp', '--gemini-dir', paths.profileDir, '--app-data-dir', 'antigravity-acp'],
      cwd: paths.profileDir,
      env: buildAgyEnv(paths, runTmp, { stripDisplay: true }),
    })
    const init = await client.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agentwfy', title: 'AgentWFY', version: '0.2.1' },
    }, 60_000)

    if (init?.agentCapabilities?.auth?.logout) {
      try {
        await client.request('logout', {}, 30_000)
      } catch {
        await client.request('auth/logout', {}, 30_000).catch(() => {})
      }
    }
  } finally {
    if (client) client.kill()
    try { fs.rmSync(paths.tokenPath, { force: true }) } catch {}
    removeDirSafe(runTmp)
  }
}

// ── Interactive `--login` controller (matches T3 Code's AntigravityDriver.codeLogin) ──

function createLoginController(assetsDir, getConfig, setConfig) {
  let activeLogin = null

  function cancelActiveLogin() {
    if (!activeLogin) return
    const cur = activeLogin
    activeLogin = null
    try { cur.proc.kill('SIGTERM') } catch {}
    removeDirSafe(cur.runTmp)
    removeDirSafe(cur.cwd)
  }

  async function startLogin() {
    cancelActiveLogin()

    const binaryPath = resolveAgyBinary(getConfig(CONFIG_KEYS.binaryPath, ''))
    if (!binaryPath) {
      throw new Error('Antigravity CLI (`agy`) not found. Install it from https://antigravity.google/docs/getting-started or set Binary Path below.')
    }

    const { spawn } = require('child_process')
    const paths = ensureProfilePrepared(assetsDir)
    const runTmp = makeTempRunDir(paths.tempRoot, 'login-')
    const cwd = makeTempRunDir(paths.tempRoot, 'login-cwd-')
    const env = buildAgyEnv(paths, runTmp, { stripDisplay: true })

    const proc = spawn(
      binaryPath,
      ['acp', '--gemini-dir', paths.profileDir, '--app-data-dir', 'antigravity-acp', '--login'],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
    )

    let stdoutBuf = ''
    let stderrTail = ''
    let settled = false

    const exitPromise = new Promise((resolveExit) => {
      proc.on('exit', (code, signal) => resolveExit({ code, signal, stderr: stderrTail }))
      proc.on('error', (err) => resolveExit({ code: -1, error: err, stderr: stderrTail }))
    })

    const authPromise = new Promise((resolveUrl, rejectUrl) => {
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true
          rejectUrl(new Error('Timed out waiting for Antigravity sign-in URL.'))
        }
      }, 60_000)

      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => {
        stdoutBuf += chunk
        const lines = stdoutBuf.split(/\r?\n/)
        stdoutBuf = lines.pop() ?? ''
        for (const rawLine of lines) {
          const line = rawLine.trim()
          if (line.startsWith('https://accounts.google.com/')) {
            const parsed = parseAntigravityAuthUrl(line)
            if (!settled) {
              settled = true
              clearTimeout(timeout)
              if (parsed) resolveUrl(parsed)
              else rejectUrl(new Error('Antigravity returned an unexpected Google sign-in URL.'))
            }
          }
        }
      })

      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk).slice(-4096)
      })

      proc.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          rejectUrl(new Error(`Failed to start Antigravity CLI: ${err.message}`))
        }
      })

      proc.on('exit', (code) => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          rejectUrl(new Error(`Antigravity sign-in exited early (code ${code})${stderrTail ? ': ' + stderrTail.trim() : ''}`))
        }
      })
    })

    let parsedAuth
    try {
      parsedAuth = await authPromise
    } catch (err) {
      try { proc.kill('SIGTERM') } catch {}
      removeDirSafe(runTmp)
      removeDirSafe(cwd)
      throw err
    }

    activeLogin = {
      proc,
      binaryPath,
      runTmp,
      cwd,
      parsedAuth,
      exitPromise,
    }

    return {
      ok: true,
      authUrl: parsedAuth.authorizationUrl,
      redirectUri: parsedAuth.redirectUri,
    }
  }

  async function submitCode(rawCode) {
    if (!activeLogin) {
      throw new Error('No sign-in is in progress. Click "Log in with Google" first.')
    }

    const cur = activeLogin
    const normalized = normalizeLoginResponse(rawCode, cur.parsedAuth)
    if (normalized.error) {
      throw new Error(normalized.error)
    }

    // Feed code to `agy acp --login` stdin
    try {
      cur.proc.stdin.write(normalized.value + '\n')
      cur.proc.stdin.end()
    } catch (err) {
      cancelActiveLogin()
      throw new Error(`Could not deliver code to Antigravity: ${err.message}`)
    }

    let loginTimer
    const result = await Promise.race([
      cur.exitPromise,
      new Promise((_, reject) => {
        loginTimer = setTimeout(() => reject(new Error('Antigravity sign-in timed out.')), 60_000)
      }),
    ]).finally(() => {
      if (loginTimer !== undefined) clearTimeout(loginTimer)
    }).catch((err) => {
      cancelActiveLogin()
      throw err
    })

    activeLogin = null
    removeDirSafe(cur.runTmp)
    removeDirSafe(cur.cwd)

    if (result.code !== 0) {
      const detail = result.stderr ? `: ${result.stderr.trim()}` : ''
      throw new Error(`Antigravity sign-in failed (exit ${result.code})${detail}`)
    }

    // Confirm access and fetch available models + thinking levels for this Google AI Pro account
    const catalog = await probeAccountAndModels(cur.binaryPath, assetsDir)
    setConfig(CONFIG_KEYS.signedIn, 'true')
    setConfig(CONFIG_KEYS.modelsCache, JSON.stringify({
      models: catalog.models,
      defaultModel: catalog.defaultModel,
      agentVersion: catalog.agentVersion,
      updatedAt: Date.now(),
    }))

    // If user hasn't picked a model yet, initialize to account default
    const existingModel = getConfig(CONFIG_KEYS.modelId, '')
    if (!existingModel && catalog.defaultModel) {
      setConfig(CONFIG_KEYS.modelId, catalog.defaultModel)
    }

    return {
      ok: true,
      models: catalog.models,
      defaultModel: catalog.defaultModel,
      agentVersion: catalog.agentVersion,
    }
  }

  async function logout() {
    cancelActiveLogin()
    const binaryPath = resolveAgyBinary(getConfig(CONFIG_KEYS.binaryPath, ''))
    if (binaryPath) {
      try {
        await runAcpLogout(binaryPath, assetsDir)
      } catch (err) {
        console.error('[gemini-provider] Logout warning:', err)
      }
    }
    setConfig(CONFIG_KEYS.signedIn, 'false')
    setConfig(CONFIG_KEYS.modelsCache, '')
    return { ok: true }
  }

  async function refreshModels() {
    const binaryPath = resolveAgyBinary(getConfig(CONFIG_KEYS.binaryPath, ''))
    if (!binaryPath) {
      throw new Error('Antigravity CLI (`agy`) not found.')
    }
    const catalog = await probeAccountAndModels(binaryPath, assetsDir)
    setConfig(CONFIG_KEYS.signedIn, 'true')
    setConfig(CONFIG_KEYS.modelsCache, JSON.stringify({
      models: catalog.models,
      defaultModel: catalog.defaultModel,
      agentVersion: catalog.agentVersion,
      updatedAt: Date.now(),
    }))
    return catalog
  }

  async function getStatus() {
    let binaryPath = null
    let binaryError = null
    try {
      binaryPath = resolveAgyBinary(getConfig(CONFIG_KEYS.binaryPath, ''))
    } catch (err) {
      binaryError = err.message
    }
    const version = binaryPath ? getAgyVersion(binaryPath) : null
    const signedIn = getConfig(CONFIG_KEYS.signedIn, 'false') === 'true'
    const cache = parseJsonSafe(getConfig(CONFIG_KEYS.modelsCache, ''), null)
    return {
      binaryPath,
      binaryError,
      version,
      signedIn,
      loginInProgress: activeLogin !== null,
      models: cache?.models || [],
      defaultModel: cache?.defaultModel || null,
    }
  }

  return {
    startLogin,
    submitCode,
    cancelActiveLogin,
    logout,
    refreshModels,
    getStatus,
  }
}

// ── Async event queue for bridging ACP notifications + MCP tool calls to generator ──

class AsyncEventQueue {
  constructor() {
    this._items = []
    this._waiters = []
    this._ended = false
    this._error = null
  }

  push(item) {
    if (this._ended) return
    if (this._waiters.length > 0) {
      const w = this._waiters.shift()
      w.resolve({ value: item, done: false })
    } else {
      this._items.push(item)
    }
  }

  end() {
    if (this._ended) return
    this._ended = true
    while (this._waiters.length > 0) {
      const w = this._waiters.shift()
      w.resolve({ value: undefined, done: true })
    }
  }

  fail(err) {
    if (this._ended) return
    this._ended = true
    this._error = err
    while (this._waiters.length > 0) {
      const w = this._waiters.shift()
      w.reject(err)
    }
  }

  next() {
    if (this._items.length > 0) {
      return Promise.resolve({ value: this._items.shift(), done: false })
    }
    if (this._error) {
      const err = this._error
      this._error = null
      return Promise.reject(err)
    }
    if (this._ended) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject })
    })
  }
}

// ── Session class ──

class AntigravitySession {
  constructor(config, providerConfig, runtimeRoot, assetsDir, initialState) {
    this._config = config
    this._providerConfig = providerConfig
    this._runtimeRoot = runtimeRoot
    this._assetsDir = assetsDir

    const s = initialState || {}
    this._displayMessages = Array.isArray(s.displayMessages) ? s.displayMessages.slice() : []
    this._title = typeof s.title === 'string' ? s.title : null
    this._acpSessionId = typeof s.acpSessionId === 'string' ? s.acpSessionId : null
    this._turnPromptDelivered = typeof s.turnPromptDelivered === 'boolean'
      ? s.turnPromptDelivered
      : Boolean(this._acpSessionId && this._displayMessages.length > 0)

    this._client = null
    this._runTmpDir = null
    this._attachDir = null
    this._bridgeServer = null
    this._bridgePort = 0
    this._relay = null
    this._logFilePath = null
    this._logOffset = 0
    this._logPartial = ''

    this._configOptions = []
    this._currentModel = providerConfig.modelId || ''
    this._currentThinking = providerConfig.thinkingLevel || ''
    this._usedTokens = 0
    this._maxContextTokens = 0

    // Active turn state
    this._activeQueue = null
    this._activeExecuteTool = null
    this._activeDisplayMsg = null
    this._activeThinkingText = ''
    this._activeAssistantText = ''
    this._activeRetryStatus = null
    this._activeExecutorError = null
    this._activeSentinelError = null
    this._aborted = false
    this._starting = false
    this._abortCancelGraceMs = typeof providerConfig.abortCancelGraceMs === 'number'
      ? providerConfig.abortCancelGraceMs
      : ABORT_CANCEL_GRACE_MS
    this._lastKeepaliveAt = 0
    this._toolCounter = 0
  }

  async *stream(input, executeTool) {
    this._aborted = false
    const blocks = [{ type: 'text', text: input.text }]
    if (input.files) {
      for (const f of input.files) {
        blocks.push({ type: 'file', mimeType: f.mimeType, data: f.data })
      }
    }
    this._displayMessages.push({ role: 'user', blocks, timestamp: Date.now() })
    this._turnPromptDelivered = false
    yield { type: 'state_changed' }

    if (this._displayMessages.filter(m => m.role === 'user').length === 1 && !this._title) {
      const raw = input.text.slice(0, 60).replace(/\n+/g, ' ').trim()
      if (raw) this._title = raw.length < input.text.length ? raw + '…' : raw
    }

    yield* this._runTurn(input, executeTool, { isRetry: false })
  }

  async *retry(executeTool) {
    this._aborted = false
    let lastUser = null
    for (let i = this._displayMessages.length - 1; i >= 0; i--) {
      if (this._displayMessages[i].role === 'user') {
        lastUser = this._displayMessages[i]
        break
      }
    }
    if (!lastUser) return

    // Only drop trailing assistant messages that had no completed tool calls when the
    // prompt was never delivered to ACP; preserve completed tool work from mid-turn retries.
    if (!this._turnPromptDelivered) {
      while (this._displayMessages.length > 0 && this._displayMessages[this._displayMessages.length - 1].role === 'assistant') {
        const tail = this._displayMessages[this._displayMessages.length - 1]
        if (tail.blocks.some(b => b.type === 'exec_js' || b.type === 'exec_js_result')) break
        this._displayMessages.pop()
      }
    }

    const text = lastUser.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const files = lastUser.blocks
      .filter(b => b.type === 'file')
      .map(b => ({ mimeType: b.mimeType, data: b.data }))
    yield* this._runTurn(
      { text, files: files.length > 0 ? files : undefined },
      executeTool,
      { isRetry: true },
    )
  }

  abort() {
    this._aborted = true
    if (this._activeQueue) {
      if (this._client && !this._client.closed && this._acpSessionId) {
        this._client.notify('session/cancel', { sessionId: this._acpSessionId })
      }
      this._activeQueue.end()
    } else if (this._starting) {
      // Aborted during agy startup or pre-turn config: tear down the pending
      // RPC/subprocess immediately instead of waiting on 15–90s RPC timeouts.
      this._stopClient()
      if (this._relay) this._relay.abortActive()
    }
  }

  dispose() {
    this.abort()
    this._stopClient()
    this._stopBridge()
    this._stopRelay()
    removeDirSafe(this._attachDir)
    this._attachDir = null
  }

  getDisplayMessages() {
    const msgs = this._displayMessages
    if (!this._providerConfig.hideIntermediateSteps && !this._providerConfig.hideThinking) {
      return msgs.slice()
    }
    const result = []
    for (let i = 0; i < msgs.length; i++) {
      const msg = msgs[i]
      if (msg.role === 'user') {
        result.push(msg)
        continue
      }
      if (this._providerConfig.hideIntermediateSteps) {
        const next = msgs[i + 1]
        if (next && next.role !== 'user') continue
      }
      if (this._providerConfig.hideThinking && msg.blocks.some(b => b.type === 'thinking')) {
        result.push({ ...msg, blocks: msg.blocks.filter(b => b.type !== 'thinking') })
      } else {
        result.push(msg)
      }
    }
    return result
  }

  getState() {
    return {
      displayMessages: this._displayMessages.slice(),
      title: this._title,
      acpSessionId: this._acpSessionId,
      turnPromptDelivered: this._turnPromptDelivered,
    }
  }

  getTitle() {
    return this._title
  }

  // ── Status line ──

  _buildStatusLine(extra) {
    const modelId = this._currentModel || this._providerConfig.modelId
    let label = formatModelName(modelId, this._providerConfig.cachedModels)
    const thinking = this._currentThinking || this._providerConfig.thinkingLevel
    if (thinking) label += ` (${thinking})`
    const parts = [label]
    if (this._usedTokens > 0) {
      parts.push('ctx: ' + formatTokens(this._usedTokens))
    }
    if (extra) parts.push(extra)
    return parts.join(' · ')
  }

  // ── HTTP bridge for stdio MCP server (`execJs`) ──

  async _startBridge() {
    if (this._bridgeServer) return
    const http = require('http')
    await new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk

        if (req.url === '/tools') {
          const tools = (this._config.tools || []).map(t => ({
            name: t.name,
            description: t.description || '',
            inputSchema: t.parameters || { type: 'object', properties: {} },
          }))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ tools }))
          return
        }

        if (req.url === '/call') {
          try {
            const params = JSON.parse(body || '{}')
            const toolName = unmcpToolName(params.name || '')
            const args = params.arguments || {}
            const toolId = `${toolName}_${Date.now()}_${++this._toolCounter}`
            const description = typeof args.description === 'string' ? args.description : 'Executing code'
            const code = typeof args.code === 'string' ? args.code : ''
            const toolCall = {
              id: toolId,
              name: toolName,
              description,
              code,
              ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
            }

            // Surface the execJs call in AgentWFY chat UI immediately
            if (this._activeRetryStatus) {
              this._activeRetryStatus = null
              if (this._activeQueue) {
                this._activeQueue.push({ type: 'status_line', text: this._buildStatusLine() })
              }
            }
            if (this._activeDisplayMsg) {
              this._activeDisplayMsg.blocks.push({ type: 'exec_js', id: toolId, description, code })
            }
            if (this._activeQueue) {
              this._activeQueue.push({ type: 'exec_js', id: toolId, description, code })
            }

            const exec = this._activeExecuteTool
            const result = exec
              ? await exec(toolCall)
              : { content: [{ type: 'text', text: 'No active tool executor' }], isError: true }

            if (this._activeDisplayMsg) {
              this._activeDisplayMsg.blocks.push({
                type: 'exec_js_result',
                id: toolId,
                content: result.content || [],
                isError: !!result.isError,
              })
            }

            const mcpContent = (result.content || []).map(c => {
              if (c.type === 'text') return { type: 'text', text: c.text }
              if (c.type === 'file' && c.mimeType?.startsWith('image/')) {
                const scaled = downscaleImageFile(c)
                return { type: 'image', data: scaled.data, mimeType: scaled.mimeType }
              }
              if (c.type === 'file') return { type: 'text', text: `[file: ${c.mimeType}]` }
              return { type: 'text', text: '' }
            })

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ content: mcpContent, isError: !!result.isError }))
          } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              content: [{ type: 'text', text: err && err.message ? err.message : String(err) }],
              isError: true,
            }))
          }
          return
        }

        res.writeHead(404)
        res.end()
      })

      server.requestTimeout = 0
      server.timeout = 0
      server.on('error', reject)
      server.listen(0, '127.0.0.1', () => {
        this._bridgeServer = server
        this._bridgePort = server.address().port
        resolve()
      })
    })
  }

  _stopBridge() {
    if (this._bridgeServer) {
      try { this._bridgeServer.close() } catch {}
      this._bridgeServer = null
      this._bridgePort = 0
    }
  }

  async _startRelay() {
    if (!this._relay) {
      this._relay = new CloudCodeRelay()
    }
    return this._relay.start()
  }

  _stopRelay() {
    if (this._relay) {
      this._relay.close()
      this._relay = null
    }
  }

  _stopClient() {
    if (this._client) {
      this._client.kill()
      this._client = null
    }
    removeDirSafe(this._runTmpDir)
    this._runTmpDir = null
    this._logFilePath = null
    this._logOffset = 0
    this._logPartial = ''
  }

  _pollAgyLog() {
    if (!this._logFilePath) return
    const fs = require('fs')
    let size
    try {
      size = fs.statSync(this._logFilePath).size
    } catch {
      return
    }
    if (size <= this._logOffset) return

    const toRead = Math.min(size - this._logOffset, 64 * 1024)
    const buf = Buffer.alloc(toRead)
    let fd
    try {
      fd = fs.openSync(this._logFilePath, 'r')
      const bytesRead = fs.readSync(fd, buf, 0, toRead, this._logOffset)
      this._logOffset += bytesRead
      const text = this._logPartial + buf.toString('utf8', 0, bytesRead)
      const lines = text.split(/\r?\n/)
      this._logPartial = lines.pop() ?? ''
      for (const line of lines) {
        const parsed = parseAgyLogLine(line)
        if (!parsed) continue
        if (parsed.type === 'retry') {
          const secs = Math.max(1, Math.round(parsed.delaySec))
          this._activeRetryStatus = `retrying (attempt ${parsed.attempt}) in ${secs}s`
          if (this._activeQueue && !this._aborted) {
            this._activeQueue.push({
              type: 'status_line',
              text: this._buildStatusLine(this._activeRetryStatus),
            })
          }
        } else if (parsed.type === 'executor_error') {
          this._activeExecutorError = parsed.message
        }
      }
    } catch {
      // Ignore transient read issues
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch {}
      }
    }
  }

  // ── ACP lifecycle ──

  async _ensureStarted() {
    if (this._client && !this._client.closed && this._acpSessionId) return
    if (this._aborted) return

    const fs = require('fs')
    const path = require('path')
    const binaryPath = resolveAgyBinary(this._providerConfig.binaryPath)
    if (!binaryPath) {
      throw new ProviderError(
        'Antigravity CLI (`agy`) not found. Install it from https://antigravity.google/docs/getting-started and sign in via provider settings.',
        'auth',
      )
    }

    this._starting = true
    try {
      await this._startBridge()
      if (this._aborted) return

      const paths = ensureProfilePrepared(this._assetsDir)
      fs.writeFileSync(paths.mcpServerPath, MCP_SERVER_SOURCE, 'utf-8')
      this._runTmpDir = makeTempRunDir(paths.tempRoot, 'session-')
      this._logFilePath = path.join(this._runTmpDir, 'acp.log')
      this._logOffset = 0
      this._logPartial = ''

      const sessionCwd = this._runtimeRoot || process.cwd()
      const agyEnv = buildAgyEnv(paths, this._runTmpDir, { stripDisplay: true })
      const agyArgs = [
        'acp',
        '--gemini-dir', paths.profileDir,
        '--app-data-dir', 'antigravity-acp',
        '--cli_log_file', this._logFilePath,
      ]

      if (CloudCodeRelay.shouldUseRelay(agyEnv)) {
        try {
          const relayEndpoint = await this._startRelay()
          if (relayEndpoint) {
            agyArgs.push('--cloud_code_endpoint', relayEndpoint)
          }
        } catch (err) {
          console.warn('[gemini-provider] Could not start HTTP/2 keepalive relay, connecting directly:', err.message)
        }
      }

      if (this._aborted) {
        this._stopClient()
        return
      }

      const client = new AcpClient({
        command: binaryPath,
        args: agyArgs,
        cwd: sessionCwd,
        env: agyEnv,
        onNotification: (method, params) => this._handleNotification(method, params),
        onRequest: (method, params) => this._handleRequest(method, params),
        onExit: (code, signal, detail) => {
          if (this._client === client) this._client = null
          if (this._activeQueue && !this._aborted) {
            this._activeQueue.fail(
              new ProviderError(
                `Antigravity exited unexpectedly (${signal || `code ${code}`})${detail ? ': ' + detail.slice(-300) : ''}`,
                'server',
              ),
            )
          }
        },
      })
      this._client = client

      try {
        const init = await client.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'agentwfy', title: 'AgentWFY', version: '0.2.1' },
        }, 90_000)
        if (this._aborted) { this._stopClient(); return }

        await client.request('authenticate', { methodId: AUTH_METHOD_PERSONAL }, 45_000)
        if (this._aborted) { this._stopClient(); return }

        const mcpServers = [{
          name: MCP_SERVER_NAME,
          command: process.execPath,
          args: [paths.mcpServerPath, String(this._bridgePort)],
          env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
        }]

        const supportsAppend = init?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true
        const systemPromptAppend = this._config.systemPrompt
          ? [
              'You are running inside AgentWFY. Use the `execJs` MCP tool from the `agentwfy` MCP server for all AgentWFY runtime, view, database, and workspace operations described below.',
              this._config.systemPrompt,
            ].join('\n\n')
          : undefined
        const meta = supportsAppend && systemPromptAppend
          ? { antigravity: { systemPrompt: { append: systemPromptAppend } } }
          : undefined

        let sessionResult = null
        if (this._acpSessionId && init?.agentCapabilities?.sessionCapabilities?.resume) {
          try {
            sessionResult = await client.request('session/resume', {
              sessionId: this._acpSessionId,
              cwd: sessionCwd,
              mcpServers,
              ...(meta ? { _meta: meta } : {}),
            }, 60_000)
          } catch {
            if (this._aborted) { this._stopClient(); return }
            this._acpSessionId = null
            this._turnPromptDelivered = false
          }
        }
        if (this._aborted) { this._stopClient(); return }

        if (!sessionResult) {
          sessionResult = await client.request('session/new', {
            cwd: sessionCwd,
            mcpServers,
            ...(meta ? { _meta: meta } : {}),
          }, 60_000)
          if (this._aborted) { this._stopClient(); return }
          this._acpSessionId = sessionResult.sessionId
          this._turnPromptDelivered = false
        }

        this._applyConfigSnapshot(sessionResult.configOptions)
        await this._applyDesiredModelAndThinking(client)
      } catch (err) {
        this._stopClient()
        if (this._aborted) return
        throw classifyAcpError(err)
      }
    } finally {
      this._starting = false
    }
  }

  _applyConfigSnapshot(configOptions) {
    if (!Array.isArray(configOptions)) return
    this._configOptions = configOptions
    const modelOpt = findModelConfigOption(configOptions)
    if (modelOpt && typeof modelOpt.currentValue === 'string') {
      this._currentModel = modelOpt.currentValue
    }
    const thinkingOpt = findThinkingConfigOption(configOptions)
    if (thinkingOpt && typeof thinkingOpt.currentValue === 'string') {
      this._currentThinking = thinkingOpt.currentValue
    }
  }

  async _applyDesiredModelAndThinking(client) {
    if (this._aborted || !client || client.closed) return
    const desiredModel = (this._providerConfig.modelId || '').trim()
    const modelOpt = findModelConfigOption(this._configOptions)
    if (desiredModel && modelOpt && desiredModel !== modelOpt.currentValue) {
      try {
        const res = await client.request('session/set_config_option', {
          sessionId: this._acpSessionId,
          configId: modelOpt.id,
          value: desiredModel,
        }, 15_000)
        if (this._aborted) return
        if (res?.configOptions) this._applyConfigSnapshot(res.configOptions)
        else this._currentModel = desiredModel
      } catch (err) {
        if (!this._aborted) {
          console.warn('[gemini-provider] Could not select model:', desiredModel, err.message)
        }
      }
    }

    if (this._aborted || !client || client.closed) return
    const desiredThinking = (this._providerConfig.thinkingLevel || '').trim()
    const thinkingOpt = findThinkingConfigOption(this._configOptions)
    if (desiredThinking && thinkingOpt && desiredThinking !== thinkingOpt.currentValue) {
      const allowed = flattenSelectOptions(thinkingOpt).map(o => o.value)
      if (allowed.length === 0 || allowed.includes(desiredThinking)) {
        try {
          const res = await client.request('session/set_config_option', {
            sessionId: this._acpSessionId,
            configId: thinkingOpt.id,
            value: desiredThinking,
          }, 15_000)
          if (this._aborted) return
          if (res?.configOptions) this._applyConfigSnapshot(res.configOptions)
          else this._currentThinking = desiredThinking
        } catch (err) {
          if (!this._aborted) {
            console.warn('[gemini-provider] Could not select thinking level:', desiredThinking, err.message)
          }
        }
      }
    }
  }

  async _handleRequest(method, params) {
    if (method === 'session/request_permission') {
      const options = Array.isArray(params?.options) ? params.options : []
      // Auto-approve tool execution (our agentwfy MCP tools and agent actions)
      const pick = options.find(o => o && o.kind === 'allow_once')
        || options.find(o => o && o.kind === 'allow_always')
        || options[0]
      if (pick && pick.optionId) {
        return { outcome: { outcome: 'selected', optionId: pick.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    }
    throw new Error(`Unsupported client method: ${method}`)
  }

  _handleNotification(method, params) {
    if (method !== 'session/update' || !params || !params.update) return
    const upd = params.update

    switch (upd.sessionUpdate) {
      case 'agent_thought_chunk': {
        const text = upd.content && upd.content.type === 'text' ? upd.content.text : ''
        if (!text) break
        if (this._activeRetryStatus) {
          this._activeRetryStatus = null
          if (this._activeQueue) {
            this._activeQueue.push({ type: 'status_line', text: this._buildStatusLine() })
          }
        }
        this._activeThinkingText += text
        if (this._activeQueue) {
          if (!this._providerConfig.hideThinking) {
            this._activeQueue.push({ type: 'thinking_delta', delta: text })
          } else if (Date.now() - this._lastKeepaliveAt > 30_000) {
            this._lastKeepaliveAt = Date.now()
            const est = Math.round(this._activeThinkingText.length / 4)
            this._activeQueue.push({
              type: 'status_line',
              text: this._buildStatusLine(`+~${formatTokens(est)} thinking`),
            })
          }
        }
        break
      }

      case 'agent_message_chunk': {
        const text = upd.content && upd.content.type === 'text' ? upd.content.text : ''
        if (!text) break
        // Antigravity emits transient network/capacity failures as a normal warning
        // text chunk right before resolving session/prompt. Intercept standalone
        // sentinel chunks so they don't flash as assistant replies; _runTurn()
        // converts them into a retryable ProviderError.
        const standaloneErr = detectAgyTurnError(text)
        if (standaloneErr && !standaloneErr.cleanedText) {
          this._activeSentinelError = standaloneErr
          break
        }
        if (this._activeRetryStatus) {
          this._activeRetryStatus = null
          if (this._activeQueue) {
            this._activeQueue.push({ type: 'status_line', text: this._buildStatusLine() })
          }
        }
        this._activeAssistantText += text
        if (this._activeQueue) {
          this._activeQueue.push({ type: 'text_delta', delta: text })
        }
        break
      }

      case 'usage_update': {
        if (typeof upd.used === 'number' && upd.used > 0) {
          this._usedTokens = upd.used
          if (typeof upd.size === 'number' && upd.size > 0) {
            this._maxContextTokens = upd.size
          }
          if (this._activeQueue) {
            this._activeQueue.push({ type: 'status_line', text: this._buildStatusLine() })
          }
        }
        break
      }

      case 'config_option_update': {
        this._applyConfigSnapshot(upd.configOptions)
        if (this._activeQueue) {
          this._activeQueue.push({ type: 'status_line', text: this._buildStatusLine() })
        }
        break
      }

      case 'session_info_update': {
        if (typeof upd.title === 'string' && upd.title.trim()) {
          this._title = upd.title.trim()
        }
        break
      }
    }
  }

  _buildPromptBlocks(input) {
    const fs = require('fs')
    const path = require('path')
    const { pathToFileURL } = require('url')

    const blocks = []
    if (input.text) {
      blocks.push({ type: 'text', text: input.text })
    }

    if (Array.isArray(input.files)) {
      for (let i = 0; i < input.files.length; i++) {
        const f = input.files[i]
        if (!f || !f.mimeType || !f.data) continue
        if (f.mimeType.startsWith('image/')) {
          const scaled = downscaleImageFile(f)
          blocks.push({ type: 'image', data: scaled.data, mimeType: scaled.mimeType })
        } else {
          if (!this._attachDir) {
            this._attachDir = makeTempRunDir(getProfilePaths(this._assetsDir).tempRoot, 'attach-')
          }
          const ext = f.mimeType === 'application/pdf' ? '.pdf' : '.bin'
          const fileName = `attachment-${Date.now()}-${i}${ext}`
          const filePath = path.join(this._attachDir, fileName)
          const buf = Buffer.from(f.data, 'base64')
          fs.writeFileSync(filePath, buf)
          blocks.push({
            type: 'resource_link',
            uri: pathToFileURL(filePath).href,
            name: fileName,
            mimeType: f.mimeType,
            size: buf.length,
          })
        }
      }
    }

    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '' })
    }
    return blocks
  }

  _commitTurnBlocks(displayMsg, assistantText) {
    const finalBlocks = []
    if (this._activeThinkingText) {
      finalBlocks.push({ type: 'thinking', text: this._activeThinkingText })
    }
    for (const b of displayMsg.blocks) {
      finalBlocks.push(b)
    }
    if (assistantText) {
      finalBlocks.push({ type: 'text', text: assistantText })
    }
    if (finalBlocks.length > 0) {
      this._displayMessages.push({
        role: 'assistant',
        blocks: finalBlocks,
        timestamp: Date.now(),
      })
      return true
    }
    return false
  }

  async *_runTurn(input, executeTool, opts = {}) {
    if (this._aborted) return
    this._activeExecuteTool = executeTool

    if (!this._client || this._client.closed || !this._acpSessionId) {
      yield { type: 'status_line', text: this._buildStatusLine('starting...') }
      await this._ensureStarted()
    } else {
      this._starting = true
      try {
        await this._applyDesiredModelAndThinking(this._client)
      } finally {
        this._starting = false
      }
    }

    if (this._aborted) return

    yield { type: 'status_line', text: this._buildStatusLine() }

    const queue = new AsyncEventQueue()
    const displayMsg = { role: 'assistant', blocks: [], timestamp: Date.now() }
    this._activeQueue = queue
    this._activeDisplayMsg = displayMsg
    this._activeThinkingText = ''
    this._activeAssistantText = ''
    this._activeRetryStatus = null
    this._activeExecutorError = null
    this._activeSentinelError = null
    this._lastKeepaliveAt = Date.now()

    // Flush any pre-turn log lines so only this turn's retries/errors are observed
    this._pollAgyLog()
    this._activeRetryStatus = null
    this._activeExecutorError = null

    const effectiveInput = (opts.isRetry && this._turnPromptDelivered)
      ? { text: AGY_CONTINUATION_PROMPT }
      : input
    const promptBlocks = this._buildPromptBlocks(effectiveInput)

    // Keepalive timer so long thinking/tool steps never trip AgentWFY's 90s idle timeout
    const keepaliveTimer = setInterval(() => {
      if (this._activeQueue && !this._aborted) {
        this._activeQueue.push({
          type: 'status_line',
          text: this._buildStatusLine(this._activeRetryStatus || undefined),
        })
      }
    }, 45_000)

    // Tail agy's CLI log so internal retries surface live in AgentWFY's status line
    const logPollTimer = setInterval(() => {
      if (this._activeQueue && !this._aborted) {
        this._pollAgyLog()
      }
    }, AGY_LOG_POLL_INTERVAL_MS)

    this._turnPromptDelivered = true
    const promptPromise = this._client.request(
      'session/prompt',
      { sessionId: this._acpSessionId, prompt: promptBlocks },
      0, // no fixed RPC timeout — agent turns can run for minutes; idle handled by keepalive + abort
    ).then(
      () => queue.end(),
      (err) => {
        if (this._aborted) queue.end()
        else queue.fail(classifyAcpError(err))
      },
    )

    try {
      while (true) {
        const step = await queue.next()
        if (step.done) break
        yield step.value
      }
      if (this._aborted) {
        let cancelTimer
        const settled = await Promise.race([
          promptPromise.then(() => true, () => true),
          new Promise((resolve) => {
            cancelTimer = setTimeout(() => resolve(false), this._abortCancelGraceMs)
            if (cancelTimer && typeof cancelTimer.unref === 'function') cancelTimer.unref()
          }),
        ]).finally(() => {
          if (cancelTimer !== undefined) clearTimeout(cancelTimer)
        })
        if (!settled) {
          // agy did not settle session/prompt within the grace window (e.g. blocked
          // on offline network I/O). Tear down the stuck process so abort completes
          // cleanly while keeping _acpSessionId so the next turn resumes automatically.
          this._stopClient()
          if (this._relay) this._relay.abortActive()
          promptPromise.catch(() => {})
        }
      } else {
        await promptPromise.catch(() => {})
      }
    } catch (err) {
      // Preserve any completed tool calls from this turn before propagating error
      if (!this._aborted && displayMsg.blocks.length > 0) {
        this._commitTurnBlocks(displayMsg, this._activeAssistantText)
        yield { type: 'state_changed' }
      }
      this._activeDisplayMsg = null
      throw err
    } finally {
      clearInterval(keepaliveTimer)
      clearInterval(logPollTimer)
      this._pollAgyLog()
      this._activeQueue = null
      this._activeExecuteTool = null
    }

    if (this._aborted) {
      if (displayMsg.blocks.length > 0 || this._activeAssistantText) {
        this._commitTurnBlocks(displayMsg, this._activeAssistantText)
        yield { type: 'state_changed' }
      }
      this._activeDisplayMsg = null
      return
    }

    // Check whether Antigravity ended the turn by emitting a transient network/traffic
    // warning banner instead of a JSON-RPC error.
    let turnError = this._activeSentinelError
    let finalAssistantText = this._activeAssistantText
    if (turnError) {
      const detail = summarizeExecutorError(this._activeExecutorError)
      if (detail && !turnError.message.includes(detail)) {
        turnError = { ...turnError, message: `${turnError.sentinel} (${detail})` }
      }
    } else {
      const detected = detectAgyTurnError(this._activeAssistantText, this._activeExecutorError)
      if (detected) {
        turnError = detected
        finalAssistantText = detected.cleanedText
      }
    }

    if (turnError) {
      if (displayMsg.blocks.length > 0 || finalAssistantText) {
        this._commitTurnBlocks(displayMsg, finalAssistantText)
        yield { type: 'state_changed' }
      }
      this._activeDisplayMsg = null
      throw new ProviderError(turnError.message, turnError.category, turnError.retryAfterMs)
    }

    this._commitTurnBlocks(displayMsg, finalAssistantText)
    this._activeDisplayMsg = null

    yield { type: 'status_line', text: this._buildStatusLine() }
    yield { type: 'state_changed' }
  }
}

// ── Factory ──

function createFactory(api) {
  const getConfig = (key, fallback) => api.getConfig(key, fallback)

  function readProviderConfig() {
    const cache = parseJsonSafe(getConfig(CONFIG_KEYS.modelsCache, ''), null)
    const modelId = getConfig(CONFIG_KEYS.modelId, '') || cache?.defaultModel || ''
    return {
      binaryPath: getConfig(CONFIG_KEYS.binaryPath, '') || '',
      modelId,
      thinkingLevel: getConfig(CONFIG_KEYS.thinkingLevel, '') || '',
      cachedModels: Array.isArray(cache?.models) ? cache.models : [],
      hideThinking: getConfig(CONFIG_KEYS.hideThinking, 'false') === 'true',
      hideIntermediateSteps: getConfig(CONFIG_KEYS.hideIntermediateSteps, 'false') === 'true',
    }
  }

  return {
    id: PROVIDER_ID,
    name: 'Gemini / Antigravity (Google AI Pro)',
    settingsView: 'plugin.gemini-provider.settings',

    getStatusLine() {
      const cfg = readProviderConfig()
      let label = formatModelName(cfg.modelId, cfg.cachedModels)
      if (cfg.thinkingLevel) label += ` (${cfg.thinkingLevel})`
      return label
    },

    createSession(config) {
      return new AntigravitySession(config, readProviderConfig(), api.runtimeRoot, api.assetsDir)
    },

    restoreSession(config, state) {
      return new AntigravitySession(config, readProviderConfig(), api.runtimeRoot, api.assetsDir, state)
    },
  }
}

// ── Plugin entry point ──

module.exports = {
  activate(api) {
    const getConfig = (key, fallback) => api.getConfig(key, fallback)
    const setConfig = (key, value) => api.setConfig(key, value)

    const loginCtrl = createLoginController(api.assetsDir, getConfig, setConfig)

    api.registerFunction('geminiProviderStatus', async () => loginCtrl.getStatus())
    api.registerFunction('geminiProviderStartLogin', async () => loginCtrl.startLogin())
    api.registerFunction('geminiProviderSubmitLoginCode', async (params) => {
      const code = typeof params === 'string' ? params : (params && params.code)
      return loginCtrl.submitCode(code)
    })
    api.registerFunction('geminiProviderCancelLogin', async () => {
      loginCtrl.cancelActiveLogin()
      return { ok: true }
    })
    api.registerFunction('geminiProviderLogout', async () => loginCtrl.logout())
    api.registerFunction('geminiProviderRefreshModels', async () => loginCtrl.refreshModels())

    api.registerProvider(createFactory(api))

    return {
      deactivate() {
        loginCtrl.cancelActiveLogin()
      },
    }
  },

  _internals: {
    CONFIG_KEYS,
    AGY_CONTINUATION_PROMPT,
    ProviderError,
    AcpClient,
    CloudCodeRelay,
    AntigravitySession,
    AsyncEventQueue,
    createFactory,
    createLoginController,
    resolveAgyBinary,
    buildAgyEnv,
    parseAntigravityAuthUrl,
    normalizeLoginResponse,
    extractModelsFromSetup,
    formatModelName,
    unmcpToolName,
    classifyAcpError,
    parseAgyLogLine,
    detectAgyTurnError,
    probeAccountAndModels,
  },
}
