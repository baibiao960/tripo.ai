// local-tripo3d：dsh-go 本地插件，在输入框上方加「生成3D」按钮和状态条。
// 可以让 AI 生成 3D 模型：付费走 Tripo API，免费走 Hugging Face Shap-E（不用 Key）。
// 插件跑在 DSH 引擎（Node）里；App 只画 package.json 声明的界面并回调这些处理函数。
import {
  readFileSync, existsSync, mkdirSync, writeFileSync, openSync, writeSync,
  closeSync, renameSync, chmodSync, unlinkSync, readdirSync, statSync, readSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'local-tripo3d'

const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
    return String(pkg.version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()

const MODELS = {
  'v3.1-20260211': { label: 'v3.1' },
  'v3.0-20250812': { label: 'v3.0' },
  'v3.5-20261108': { label: 'v3.5' },
}
const DEFAULT_MODEL = 'v3.1-20260211'
const OUT_DIR = '/sdcard/Download/DSH-Go/tripo'
const FREE_API = 'https://hysts-shap-e.hf.space/gradio_api/call/text-to-3d'

const QUALITIES = {
  standard: { label: '标准', geometry_quality: 'standard', texture_quality: 'standard' },
  detailed: { label: '精细', geometry_quality: 'detailed', texture_quality: 'detailed' },
  extreme: { label: '极致', geometry_quality: 'detailed', texture_quality: 'extreme' },
}

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')
const keyFile = () => join(dshHome(), 'dsh-go', 'tripo-key.txt')
const configFile = () => join(dshHome(), 'dsh-go', 'tripo-config.json')

function loadConfig() {
  const def = {
    quality: 'standard',
    region: process.env.TRIPO_REGION === 'cn' ? 'cn' : 'global',
    faceLimit: 0,
    model: DEFAULT_MODEL,
    texture: true,
    pbr: true,
    provider: 'free',
  }
  try {
    if (existsSync(configFile())) {
      const raw = JSON.parse(readFileSync(configFile(), 'utf8'))
      return {
        quality: Object.prototype.hasOwnProperty.call(QUALITIES, raw.quality) ? raw.quality : def.quality,
        region: raw.region === 'cn' ? 'cn' : 'global',
        faceLimit: Number.isFinite(Number(raw.faceLimit)) && Number(raw.faceLimit) > 0
          ? Math.min(2000000, Math.round(Number(raw.faceLimit)))
          : 0,
        model: typeof raw.model === 'string' && Object.prototype.hasOwnProperty.call(MODELS, raw.model)
          ? raw.model
          : def.model,
        texture: raw.texture === false ? false : true,
        pbr: raw.pbr === false ? false : true,
        provider: raw.provider === 'free' || raw.provider === 'threews' ? 'free' : 'tripo',
      }
    }
  } catch {}
  return def
}

function saveConfig(cfg) {
  try {
    atomicWrite(configFile(), JSON.stringify(cfg, null, 2), 0o600)
  } catch {}
}

function baseUrl(region) {
  return region === 'cn' ? 'https://openapi.tripo3d.com/v3' : 'https://openapi.tripo3d.ai/v3'
}

function readKey() {
  const env = (process.env.TRIPO_API_KEY || '').trim()
  if (env) return env
  try {
    if (existsSync(keyFile())) {
      const line = readFileSync(keyFile(), 'utf8').split('\n').map((s) => s.trim()).find(Boolean) || ''
      if (line) return line
    }
  } catch {}
  return ''
}

function writeKey(key) {
  atomicWrite(keyFile(), key.trim() + '\n', 0o600)
}

const hfTokenFile = () => join(dshHome(), 'dsh-go', 'hf-token.txt')

function readHfToken() {
  try {
    if (existsSync(hfTokenFile())) {
      return readFileSync(hfTokenFile(), 'utf8').split('\n').map((x) => x.trim()).find(Boolean) || ''
    }
  } catch {}
  return ''
}

function writeHfToken(token) {
  atomicWrite(hfTokenFile(), token.trim() + '\n', 0o600)
}

function freeHeaders(extra) {
  const headers = { ...(extra || {}) }
  const token = readHfToken()
  if (token) headers['X-HF-Authorization'] = 'Bearer ' + token
  return headers
}

const state = {
  prompt: '',
  taskId: '',
  status: 'idle', // idle | submitting | running | success | failed
  progress: 0,
  modelUrl: '',
  previewUrl: '',
  error: '',
  saved: '',
  downloading: false,
  downloadPct: 0,
  downloadError: '',
  taskRegion: '',
  errorLog: [],
  provider: '',
  pollUrl: '',
  pollFail: 0,
  freeAbort: null,
  updateLatest: '',
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function withDeadline(signal, ms) {
  try {
    const timeout = AbortSignal.timeout(ms)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  } catch {
    return signal
  }
}

const MAX_MODEL_BYTES = 1024 * 1024 * 1024
const MAX_PREVIEW_BYTES = 30 * 1024 * 1024
const MAX_ENHANCE_BYTES = 400 * 1024 * 1024

function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(tsk_|tcli_|hf_|github_pat_|ghp_|npm_)[A-Za-z0-9_-]{4,}/g, '$1***')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
}

function atomicWrite(file, text, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  try {
    writeFileSync(tmp, text, { mode })
    try { chmodSync(tmp, mode) } catch {}
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch {}
    throw e
  }
}

function safeDownloadUrl(raw) {
  let u
  try { u = new URL(String(raw || '')) } catch { return null }
  if (u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  const host = u.hostname.toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null
  if (host.includes(':') || host.includes('[')) return null
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (m) {
    const a = Number(m[1]), b = Number(m[2])
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return null
  }
  return u.toString()
}

function assertInsideDir(base, file) {
  const root = resolve(base)
  const target = resolve(file)
  if (target !== root && !target.startsWith(root + sep)) throw new Error('非法文件路径')
  return target
}
function compareVersions(a, b) {
  const pa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number)
  const pb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

async function latestNpmVersion() {
  const res = await fetch('https://registry.npmjs.org/local-tripo3d/latest', { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const d = await res.json().catch(() => ({}))
  return typeof d.version === 'string' ? d.version : ''
}

function recordError(message, detail) {
  const msg = redactSecrets(message).replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!msg) return
  const d = detail ? redactSecrets(detail).replace(/\s+/g, ' ').trim().slice(0, 400) : ''
  const t = new Date().toTimeString().slice(0, 8)
  state.errorLog = [...state.errorLog, d ? { t, m: msg, d } : { t, m: msg }].slice(-20)
}

function errorStack(e) {
  try { return String((e && (e.stack || e.message)) || e || '') } catch { return '' }
}

function recordInternalError(where, e) {
  recordError('底层错误(' + where + '): ' + String((e && e.message) || e || '未知错误'), errorStack(e))
}

function wrapAction(name, fn) {
  return function (...args) {
    try {
      const r = fn.apply(this, args)
      if (r && typeof r.then === 'function') {
        return r.catch((e) => { recordInternalError(name, e); throw e })
      }
      return r
    } catch (e) {
      recordInternalError(name, e)
      return { toast: '内部错误：' + String((e && e.message) || e) }
    }
  }
}

function wrapActions(actions) {
  const out = {}
  for (const [k, fn] of Object.entries(actions || {})) out[k] = typeof fn === 'function' ? wrapAction(k, fn) : fn
  return out
}

function reportText() {
  const cfg = loadConfig()
  const lines = [
    '【Tripo 3D 插件错误报告】',
    '时间：' + new Date().toLocaleString(),
    '版本：local-tripo3d ' + VERSION,
    '状态：' + state.status,
    '服务：' + (cfg.provider === 'free' ? '免费 Shap-E（无需 Key）' : '付费 Tripo'),
    '任务：' + (state.taskId || '-'),
    '精度：' + cfg.quality + '  区域：' + cfg.region + '  面数：' + (cfg.faceLimit || '自适应'),
    'Key：' + (cfg.provider === 'free' ? '免费模式无需 Key' : (readKey() ? '已配置' : '未配置')),
    '错误：' + (state.error || state.downloadError || '无'),
  ]
  if (state.errorLog.length > 0) {
    lines.push('最近记录：')
    for (const e of state.errorLog.slice(-10)) {
      lines.push('- ' + e.t + ' ' + e.m)
      if (e.d) lines.push('  详情：' + e.d)
    }
  }
  return lines.join('\n').slice(0, 1500)
}

function issueUrl() {
  const base = 'https://github.com/baibiao960/tripo.ai/issues/new?title=' +
    encodeURIComponent('插件错误报告') + '&body='
  // 桥对 link 效果限制 2048 字符，超了会被丢弃、点了没反应：按编码后的长度动态截断
  const limit = 2048 - base.length - 8
  let chars = Array.from(reportText()).slice(0, 1200)
  let encoded = encodeURIComponent(chars.join(''))
  while (encoded.length > limit && chars.length > 30) {
    chars = chars.slice(0, Math.floor(chars.length * 0.8))
    encoded = encodeURIComponent(chars.join(''))
  }
  return base + encoded
}

function abortFree() {
  if (state.freeAbort) {
    try { state.freeAbort.abort() } catch {}
    state.freeAbort = null
  }
}

function repairState(zh) {
  if (state.status === 'running' || state.status === 'submitting') {
    return { toast: zh ? '正在生成中，等完成再修复' : 'A task is running' }
  }
  if (state.downloading) {
    return { toast: zh ? '正在下载模型，等完成再修复' : 'A download is running' }
  }
  try {
    if (existsSync(OUT_DIR)) {
      for (const f of readdirSync(OUT_DIR)) {
        if (f.endsWith('.part')) {
          try { unlinkSync(join(OUT_DIR, f)) } catch {}
        }
      }
    }
  } catch {}
  saveConfig(loadConfig())
  state.status = 'idle'
  state.taskId = ''
  state.taskRegion = ''
  state.provider = ''
  state.pollUrl = ''
  state.progress = 0
  state.modelUrl = ''
  state.previewUrl = ''
  state.error = ''
  state.errorLog = []
  state.pollFail = 0
  state.downloading = false
  state.downloadPct = 0
  state.downloadError = ''
  state.saved = ''
  state.prompt = ''
  const cfgNow = loadConfig()
  const hasKey = cfgNow.provider === 'free' ? true : Boolean(readKey())
  if (!hasKey) {
    return { toast: zh ? '已重置，还需要填 API Key' : 'Reset; API key still missing' }
  }
  return { toast: zh ? '已修复：状态已重置' : 'Repaired: state reset' }
}

function resetState(prompt) {
  abortFree()
  state.prompt = prompt
  state.taskId = ''
  state.status = 'submitting'
  state.progress = 0
  state.modelUrl = ''
  state.previewUrl = ''
  state.error = ''
  state.saved = ''
  state.downloading = false
  state.downloadPct = 0
  state.downloadError = ''
  state.taskRegion = ''
  state.pollFail = 0
  state.provider = ''
  state.pollUrl = ''
}

// ── 免费模式：Hugging Face Shap-E Space（公开的 Gradio API，不用 Key） ──────

function findFileUrl(data) {
  const stack = [data]
  let guard = 0
  while (stack.length > 0 && guard++ < 500) {
    const v = stack.pop()
    if (!v) continue
    if (typeof v === 'string') {
      if (/^https?:\/\//.test(v) && /\.(glb|gltf)(\?|$)/i.test(v)) return v
    } else if (typeof v === 'object') {
      for (const k of Object.keys(v)) stack.push(v[k])
    }
  }
  return ''
}

async function followFreeJob(url, taskId) {
  const ctrl = new AbortController()
  state.freeAbort = ctrl
  const timer = setTimeout(() => ctrl.abort(), 15 * 60 * 1000)
  try {
    const res = await fetch(url, { headers: freeHeaders(), signal: ctrl.signal })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (state.taskId !== taskId) return
      buf += decoder.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === 'null') continue
        let data
        try { data = JSON.parse(payload) } catch { continue }
        if (data && data.error) throw new Error(String(data.error))
        const file = findFileUrl(data)
        if (file) {
          if (state.taskId !== taskId) return
          state.status = 'success'
          state.progress = 100
          state.modelUrl = file
          state.previewUrl = ''
          return
        }
      }
    }
    if (state.taskId === taskId && state.status === 'running') {
      state.status = 'failed'
      state.error = '免费服务没有返回模型文件'
      recordError('免费服务未返回模型')
    }
  } catch (e) {
    if (state.taskId !== taskId) return
    if (state.status === 'running') {
      const aborted = e && (e.name === 'AbortError' || ctrl.signal.aborted)
      const raw = String((e && e.message) || e)
      const quota = /quota/i.test(raw)
      const msg = aborted ? '已取消' : (quota ? '免费额度已用完：换个 VPN 节点，或在设置里填 Hugging Face Token 后重试' : raw)
      state.status = 'failed'
      state.error = msg
      if (!aborted) recordError('免费服务失败: ' + raw)
    }
  } finally {
    clearTimeout(timer)
    if (state.freeAbort === ctrl) state.freeAbort = null
  }
}

async function submitFree(prompt, signal) {
  const res = await fetch(FREE_API, {
    method: 'POST',
    headers: freeHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ data: [prompt, 0, 15, 32] }),
    signal: withDeadline(signal, 30000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body.event_id) {
    const message = String(body.message || body.error || ('HTTP ' + res.status))
    recordError('免费服务提交失败: ' + message)
    return { ok: false, message }
  }
  state.provider = 'free'
  state.taskId = 'hf-' + String(body.event_id).slice(0, 8)
  state.pollUrl = FREE_API + '/' + encodeURIComponent(body.event_id)
  state.status = 'running'
  state.progress = 0
  followFreeJob(state.pollUrl, state.taskId)
  return { ok: true }
}

// ── 付费模式：Tripo API ─────────────────────────────────────────────────────

async function pollOnce(taskId = state.taskId) {
  if (!taskId) return
  if (state.provider === 'free') return
  const key = readKey()
  if (!key) return
  const region = state.taskRegion || loadConfig().region
  try {
    const res = await fetch(baseUrl(region) + '/tasks/' + encodeURIComponent(taskId), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    })
    const body = await res.json().catch(() => ({}))
    if (body.code !== 0 || !body.data) return
    state.pollFail = 0
    const d = body.data
    if (state.taskId !== taskId) return
    state.progress = Number(d.progress) || 0
    if (d.status === 'success') {
      state.status = 'success'
      state.progress = 100
      state.modelUrl = (d.output && (d.output.model_url || d.output.pbr_model_url)) || ''
      state.previewUrl = (d.output && d.output.rendered_image_url) || ''
    } else if (d.status === 'failed' || d.status === 'cancelled' || d.status === 'banned') {
      if (state.status !== 'failed') recordError('任务失败: ' + String(d.message || d.status))
      state.status = 'failed'
      state.error = String(d.message || d.status)
    }
  } catch (e) {
    state.pollFail = (state.pollFail || 0) + 1
    if (state.pollFail === 3) recordError('查询任务失败: ' + String((e && e.message) || e))
  }
}

let polling = false
async function pollLoop(taskId) {
  if (polling) return
  polling = true
  const startedAt = Date.now()
  try {
    while (state.taskId === taskId && (state.status === 'running' || state.status === 'submitting')) {
      if (Date.now() - startedAt > 30 * 60 * 1000) {
        if (state.taskId === taskId && state.status === 'running') {
          state.status = 'failed'
          state.error = '等待超时'
          recordError('任务超时: ' + taskId)
        }
        break
      }
      await pollOnce(taskId)
      if (state.status !== 'running' && state.status !== 'submitting') break
      await sleep(1500)
    }
  } finally {
    polling = false
  }
}

async function submitTask(prompt, signal) {
  const cfg = loadConfig()
  if (cfg.provider === 'free') return submitFree(prompt, signal)
  const key = readKey()
  if (!key) return { ok: false, message: '没有 Tripo Key' }
  const q = QUALITIES[cfg.quality] || QUALITIES.standard
  const payload = {
    prompt,
    model: cfg.model,
    geometry_quality: q.geometry_quality,
    texture_quality: q.texture_quality,
    texture: cfg.texture,
    pbr: cfg.texture ? cfg.pbr : false,
  }
  if (cfg.faceLimit > 0) payload.face_limit = cfg.faceLimit

  const res = await fetch(baseUrl(cfg.region) + '/generation/text-to-model', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: withDeadline(signal, 30000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body.code !== 0) {
    const message = String(body.message || ('HTTP ' + res.status))
    recordError('提交失败: ' + message)
    return { ok: false, message }
  }
  state.taskId = body.data.task_id
  state.taskRegion = cfg.region
  state.provider = 'tripo'
  state.status = 'running'
  state.progress = 0
  pollLoop(state.taskId)
  return { ok: true, taskId: state.taskId }
}

async function submitInBackground(text, zh) {
  try {
    const r = await submitTask(text)
    if (!r.ok) {
      state.status = 'failed'
      state.error = r.message
      recordError('提交失败: ' + r.message)
    }
  } catch (e) {
    state.status = 'failed'
    state.error = e && e.name === 'AbortError' ? (zh ? '已取消' : 'Cancelled') : String((e && e.message) || e)
    if (!(e && e.name === 'AbortError')) recordError('提交出错: ' + state.error)
  }
}

function enhanceGlbFile(file) {
  try {
    const st = statSync(file)
    if (!st.isFile() || st.size > MAX_ENHANCE_BYTES) return
    const buf = readFileSync(file)
    if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF') return
    let off = 12
    let json = null
    let bin = null
    while (off + 8 <= buf.length) {
      const clen = buf.readUInt32LE(off)
      const ctype = buf.readUInt32LE(off + 4)
      const start = off + 8
      if (ctype === 0x4E4F534A) json = JSON.parse(buf.toString('utf8', start, start + clen))
      else if (ctype === 0x004E4942) bin = Buffer.from(buf.subarray(start, start + clen))
      off += 8 + clen
    }
    if (!json) return
    if (!bin) bin = Buffer.alloc(0)

    if (!Array.isArray(json.materials) || json.materials.length === 0) {
      json.materials = [{
        name: 'default',
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 },
        doubleSided: true,
      }]
    }
    for (const mesh of json.meshes || []) {
      for (const prim of mesh.primitives || []) {
        if (prim.material === undefined) prim.material = 0
      }
    }
    for (const mesh of json.meshes || []) {
      for (const prim of mesh.primitives || []) {
        const attrs = prim.attributes || {}
        for (const key of Object.keys(attrs)) {
          const acc = json.accessors && json.accessors[attrs[key]]
          const bv = acc && acc.bufferView !== undefined ? json.bufferViews && json.bufferViews[acc.bufferView] : null
          if (bv && bv.target === undefined) bv.target = 34962
        }
        if (prim.indices !== undefined) {
          const ia = json.accessors && json.accessors[prim.indices]
          const bv = ia && ia.bufferView !== undefined ? json.bufferViews && json.bufferViews[ia.bufferView] : null
          if (bv && bv.target === undefined) bv.target = 34963
        }
      }
    }

    const needNormals = []
    for (const mesh of json.meshes || []) {
      for (const prim of mesh.primitives || []) {
        if (prim.attributes && prim.attributes.POSITION !== undefined && prim.attributes.NORMAL === undefined) {
          needNormals.push(prim)
        }
      }
    }
    if (needNormals.length > 0 && json.buffers && json.buffers[0]) {
      json.bufferViews = json.bufferViews || []
      json.accessors = json.accessors || []
      for (const prim of needNormals) {
        const posAcc = json.accessors[prim.attributes.POSITION]
        const posBv = json.bufferViews[posAcc.bufferView]
        if (!posBv) continue
        const n = posAcc.count
        const posStride = posBv.byteStride || 12
        const posBase = (posBv.byteOffset || 0) + (posAcc.byteOffset || 0)
        const P = new Float32Array(n * 3)
        for (let i = 0; i < n; i++) {
          P[i * 3] = bin.readFloatLE(posBase + i * posStride)
          P[i * 3 + 1] = bin.readFloatLE(posBase + i * posStride + 4)
          P[i * 3 + 2] = bin.readFloatLE(posBase + i * posStride + 8)
        }
        const N = new Float32Array(n * 3)
        const idx = prim.indices !== undefined ? json.accessors[prim.indices] : null
        const idxBv = idx ? json.bufferViews[idx.bufferView] : null
        const hasIdx = Boolean(idx && idxBv)
        const count = hasIdx ? idx.count : n
        const idxSize = idx ? (idx.componentType === 5125 ? 4 : idx.componentType === 5123 ? 2 : 1) : 0
        const idxBase = hasIdx ? (idxBv.byteOffset || 0) + (idx.byteOffset || 0) : 0
        const readIdx = (i) => {
          if (!hasIdx) return i
          const o = idxBase + i * idxSize
          return idxSize === 4 ? bin.readUInt32LE(o) : idxSize === 2 ? bin.readUInt16LE(o) : bin.readUInt8(o)
        }
        for (let t = 0; t + 2 < count; t += 3) {
          const a = readIdx(t), b = readIdx(t + 1), c = readIdx(t + 2)
          if (a >= n || b >= n || c >= n) continue
          const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2]
          const bx = P[b * 3], by = P[b * 3 + 1], bz = P[b * 3 + 2]
          const cx = P[c * 3], cy = P[c * 3 + 1], cz = P[c * 3 + 2]
          const e1x = bx - ax, e1y = by - ay, e1z = bz - az
          const e2x = cx - ax, e2y = cy - ay, e2z = cz - az
          const nx = e1y * e2z - e1z * e2y
          const ny = e1z * e2x - e1x * e2z
          const nz = e1x * e2y - e1y * e2x
          for (const v of [a, b, c]) { N[v * 3] += nx; N[v * 3 + 1] += ny; N[v * 3 + 2] += nz }
        }
        for (let i = 0; i < n; i++) {
          const x = N[i * 3], y = N[i * 3 + 1], z = N[i * 3 + 2]
          const len = Math.hypot(x, y, z) || 1
          N[i * 3] = x / len; N[i * 3 + 1] = y / len; N[i * 3 + 2] = z / len
        }
        while (bin.length % 4 !== 0) bin = Buffer.concat([bin, Buffer.alloc(1)])
        const byteOffset = bin.length
        const nb = Buffer.from(N.buffer, N.byteOffset, N.byteLength)
        bin = Buffer.concat([bin, nb])
        json.bufferViews.push({ buffer: 0, byteOffset, byteLength: nb.length, target: 34962 })
        const newAcc = { bufferView: json.bufferViews.length - 1, componentType: 5126, count: n, type: 'VEC3' }
        json.accessors.push(newAcc)
        prim.attributes.NORMAL = json.accessors.length - 1
      }
      while (bin.length % 4 !== 0) bin = Buffer.concat([bin, Buffer.alloc(1)])
      json.buffers[0].byteLength = bin.length
    }

    const jsonChunk = Buffer.from(JSON.stringify(json), 'utf8')
    const pad = (4 - (jsonChunk.length % 4)) % 4
    const jsonPadded = Buffer.concat([jsonChunk, Buffer.alloc(pad, 0x20)])
    const binPad = (4 - (bin.length % 4)) % 4
    const binPadded = Buffer.concat([bin, Buffer.alloc(binPad)])
    const out = Buffer.alloc(12 + 8 + jsonPadded.length + 8 + binPadded.length)
    out.write('glTF', 0, 'ascii')
    out.writeUInt32LE(2, 4)
    out.writeUInt32LE(out.length, 8)
    out.writeUInt32LE(jsonPadded.length, 12)
    out.writeUInt32LE(0x4E4F534A, 16)
    jsonPadded.copy(out, 20)
    const off2 = 20 + jsonPadded.length
    out.writeUInt32LE(binPadded.length, off2)
    out.writeUInt32LE(0x004E4942, off2 + 4)
    binPadded.copy(out, off2 + 8)
    writeFileSync(file, out)
  } catch {}
}

export { enhanceGlbFile }

async function fetchToFile(url, dest, maxBytes = MAX_MODEL_BYTES) {
  const safe = safeDownloadUrl(url)
  if (!safe) throw new Error('不安全的下载地址')
  const res = await fetch(safe, { signal: AbortSignal.timeout(10 * 60 * 1000) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const ctype = String(res.headers.get('content-type') || '').toLowerCase()
  if (ctype.includes('text/html') || ctype.includes('application/json') || ctype.includes('text/plain')) {
    throw new Error('下载内容不是模型文件')
  }
  const total = Number(res.headers.get('content-length') || 0)
  if (Number.isFinite(total) && total > maxBytes) {
    throw new Error('文件过大（超过 ' + Math.round(maxBytes / 1048576) + ' MB）')
  }
  const tmp = dest + '.part'
  const reader = res.body.getReader()
  const fd = openSync(tmp, 'w')
  let received = 0
  let closed = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.length
      if (received > maxBytes) throw new Error('文件过大（超过 ' + Math.round(maxBytes / 1048576) + ' MB）')
      writeSync(fd, value)
      if (total > 0) state.downloadPct = Math.min(99, Math.round((received * 100) / total))
    }
    if (total > 0 && received !== total) throw new Error('下载不完整')
    closeSync(fd)
    closed = true
    if (dest.toLowerCase().endsWith('.glb')) {
      const rfd = openSync(tmp, 'r')
      try {
        const head = Buffer.alloc(4)
        const n = readSync(rfd, head, 0, 4, 0)
        if (n < 4 || head.toString('ascii', 0, 4) !== 'glTF') throw new Error('下载内容不是有效的 GLB 模型')
      } finally {
        try { closeSync(rfd) } catch {}
      }
    }
    renameSync(tmp, dest)
  } catch (e) {
    if (!closed) { try { closeSync(fd) } catch {} }
    try { unlinkSync(tmp) } catch {}
    throw e
  }
}

async function saveModel() {
  if (!state.modelUrl || state.downloading) return
  state.downloading = true
  state.downloadPct = 0
  state.downloadError = ''
  try {
    mkdirSync(OUT_DIR, { recursive: true })
    const base = String(state.taskId || 'model').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'model'
    const glb = assertInsideDir(OUT_DIR, join(OUT_DIR, base + '.glb'))
    await fetchToFile(state.modelUrl, glb, MAX_MODEL_BYTES)
    if (state.provider === 'free') enhanceGlbFile(glb)
    state.saved = glb
    if (state.previewUrl) {
      try {
        await fetchToFile(state.previewUrl, assertInsideDir(OUT_DIR, join(OUT_DIR, base + '.webp')), MAX_PREVIEW_BYTES)
      } catch {}
    }
    state.downloadPct = 100
  } catch (e) {
    state.downloadError = String((e && e.message) || e)
    recordError('下载失败: ' + state.downloadError)
  } finally {
    state.downloading = false
  }
}

function stripText(zh) {
  if (state.downloading) return zh ? `下载模型 ${state.downloadPct}%` : `Saving ${state.downloadPct}%`
  if (state.status === 'submitting') return zh ? '3D 提交中…' : '3D submitting…'
  if (state.status === 'running') {
    if (state.provider === 'free') return zh ? '3D 生成中…' : '3D generating…'
    return zh ? `3D 生成中 ${state.progress}%` : `3D ${state.progress}%`
  }
  if (state.downloadError) return zh ? '3D 下载失败 · 点开看' : '3D download failed · open'
  if (state.status === 'success') return state.saved ? (zh ? '3D 已保存' : '3D saved') : (zh ? '3D 完成 · 点开保存' : '3D ready · open')
  if (state.status === 'failed') return zh ? '3D 失败 · 点开看' : '3D failed · open'
  return zh ? '3D 生成' : '3D Gen'
}

function snapshot(zh) {
  let statusText = zh ? '空闲' : 'Idle'
  if (state.status === 'submitting') statusText = zh ? '提交中' : 'Submitting'
  else if (state.status === 'running') statusText = state.provider === 'free' ? (zh ? '生成中' : 'Running') : (zh ? `生成中 ${state.progress}%` : `Running ${state.progress}%`)
  else if (state.status === 'success') statusText = zh ? '完成' : 'Done'
  else if (state.status === 'failed') statusText = zh ? '失败' : 'Failed'

  let hintText
  let hintTone = 'info'
  if (state.downloading) {
    hintText = zh ? `正在下载模型 ${state.downloadPct}%` : `Saving model ${state.downloadPct}%`
  } else if (state.downloadError) {
    hintText = (zh ? '下载失败：' : 'Download failed: ') + state.downloadError
    hintTone = 'bad'
  } else if (state.saved) {
    hintText = (zh ? '已保存到 ' : 'Saved to ') + state.saved
    hintTone = 'good'
  } else if (state.status === 'success') {
    hintText = state.modelUrl
      ? (zh ? '模型已生成，点下面按钮下载' : 'Model is ready — tap Download')
      : (zh ? '成功但没有模型地址，点刷新' : 'No model URL — tap Refresh')
  } else if (state.status === 'failed') {
    hintText = (zh ? '失败：' : 'Failed: ') + (state.error || '未知原因')
    hintTone = 'bad'
  } else if (state.status === 'running' || state.status === 'submitting') {
    hintText = zh ? '正在生成，可以离开这页，上方状态条会更新' : 'Running — the strip above keeps you posted'
  } else {
    hintText = zh ? '在输入框写描述，再点输入框上方的「生成3D」' : 'Type a prompt, then tap "3D model" above the input'
  }

  const promptShort = state.prompt.length > 60 ? state.prompt.slice(0, 60) + '…' : state.prompt
  const providerText = loadConfig().provider === 'free'
    ? (zh ? '免费 Shap-E' : 'Free Shap-E')
    : (zh ? '付费 Tripo' : 'Paid Tripo')

  return {
    statusText,
    providerText,
    promptText: promptShort || '—',
    taskText: state.taskId ? state.taskId.slice(0, 8) + '…' : '—',
    progress: state.progress,
    progressLabel: state.status === 'running'
      ? (state.provider === 'free' ? (zh ? '生成中' : 'Running') : (zh ? '生成进度' : 'Progress'))
      : '',
    hintText,
    hintTone,
  }
}

const FORM_FIELDS = ['provider', 'apiKey', 'hfToken', 'model', 'quality', 'region', 'faceLimit', 'texture', 'pbr']

function pickFormValues(event) {
  let v = event && event.value
  if (typeof v === 'string') {
    try { v = JSON.parse(v) } catch { return {} }
  }
  if (!v || typeof v !== 'object') return {}
  let src = v
  for (const k of ['data', 'values', 'fields', 'inputs', 'input', 'form']) {
    if (v[k] && typeof v[k] === 'object' && !Array.isArray(v[k])) { src = v[k]; break }
  }
  const out = {}
  if (Array.isArray(src)) {
    for (let i = 0; i < src.length; i++) {
      const it = src[i]
      if (it && typeof it === 'object' && typeof (it.key || it.name) === 'string') out[it.key || it.name] = it.value
      else if (!it || typeof it !== 'object') out[FORM_FIELDS[i]] = it
    }
    return out
  }
  for (const [k, val] of Object.entries(src)) {
    out[k.replace(/^data\./, '')] = (val && typeof val === 'object' && !Array.isArray(val) && 'value' in val) ? val.value : val
  }
  return out
}

function changedValue(event, field) {
  const ev = event || {}
  const v = ev.value
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (v && typeof v === 'object') {
    for (const k of [field, 'data.' + field]) {
      if (Object.prototype.hasOwnProperty.call(v, k)) return v[k]
    }
    if (Object.prototype.hasOwnProperty.call(v, 'value') && (typeof v.value !== 'object' || v.value === null)) return v.value
    if (v.values && typeof v.values === 'object') {
      for (const k of [field, 'data.' + field]) {
        if (Object.prototype.hasOwnProperty.call(v.values, k)) return v.values[k]
      }
    }
    if (v.data && typeof v.data === 'object') {
      for (const k of [field, 'data.' + field]) {
        if (Object.prototype.hasOwnProperty.call(v.data, k)) return v.data[k]
      }
    }
  }
  const all = pickFormValues(event)
  if (Object.prototype.hasOwnProperty.call(all, field)) return all[field]
  return undefined
}

function asSwitch(raw) {
  if (typeof raw === 'boolean') return raw
  if (raw === 'true' || raw === 1 || raw === '1') return true
  if (raw === 'false' || raw === 0 || raw === '0') return false
  return undefined
}

function applyQuickChange(field, event, zh) {
  const cfg = loadConfig()
  const raw = changedValue(event, field)
  if (raw === undefined || raw === null) return { toast: zh ? '没有收到新值' : 'No value received' }
  let next = null
  let toast = ''
  if (field === 'provider') {
    const p = raw === 'free' || raw === 'threews' ? 'free' : raw === 'tripo' ? 'tripo' : null
    if (!p) return { toast: zh ? '未识别的服务，未修改' : 'Unknown provider, unchanged' }
    next = { ...cfg, provider: p }
    toast = zh ? (p === 'free' ? '已切换：免费 Shap-E（已生效）' : '已切换：付费 Tripo（已生效）') : (p === 'free' ? 'Switched to free Shap-E (saved)' : 'Switched to paid Tripo (saved)')
  } else if (field === 'model') {
    if (!Object.prototype.hasOwnProperty.call(MODELS, raw)) return { toast: zh ? '未识别的模型，未修改' : 'Unknown model, unchanged' }
    next = { ...cfg, model: raw }
    toast = zh ? `已切换模型：${MODELS[raw].label}（已生效）` : `Model: ${MODELS[raw].label} (saved)`
  } else if (field === 'quality') {
    if (!Object.prototype.hasOwnProperty.call(QUALITIES, raw)) return { toast: zh ? '未识别的精度，未修改' : 'Unknown quality, unchanged' }
    next = { ...cfg, quality: raw }
    toast = zh ? `已切换精度：${QUALITIES[raw].label}（已生效）` : `Quality: ${QUALITIES[raw].label} (saved)`
  } else if (field === 'region') {
    const rg = raw === 'cn' ? 'cn' : raw === 'global' ? 'global' : null
    if (!rg) return { toast: zh ? '未识别的接口，未修改' : 'Unknown endpoint, unchanged' }
    next = { ...cfg, region: rg }
    toast = zh ? `已切换接口：${rg === 'cn' ? '国内' : '海外'}（已生效）` : `Endpoint: ${rg} (saved)`
  } else if (field === 'texture' || field === 'pbr') {
    const b = asSwitch(raw)
    if (b === undefined) return { toast: zh ? '未识别的开关值，未修改' : 'Unknown toggle value, unchanged' }
    next = { ...cfg, [field]: b }
    const label = field === 'texture' ? (zh ? '贴图' : 'Texture') : 'PBR'
    toast = zh ? `${label}：${b ? '已开启' : '已关闭'}（已生效）` : `${label}: ${b ? 'on' : 'off'} (saved)`
  } else if (field === 'faceLimit') {
    const t = String(raw).trim()
    let f = 0
    if (t !== '') {
      const n = Number(t)
      if (!Number.isFinite(n) || n < 0) return { toast: zh ? '面数上限无效，未修改' : 'Invalid face limit, unchanged' }
      f = Math.min(2000000, Math.round(n))
    }
    next = { ...cfg, faceLimit: f }
    toast = zh ? `面数上限：${f ? f : '自适应'}（已生效）` : `Face limit: ${f || 'auto'} (saved)`
  } else {
    return { toast: zh ? '未知设置项' : 'Unknown setting' }
  }
  saveConfig(next)
  const isFree = next.provider === 'free'
  const patch = {
    provider: next.provider, quality: next.quality, region: next.region, model: next.model,
    texture: next.texture, pbr: next.pbr, faceLimit: String(next.faceLimit || 0),
  }
  if (field === 'provider') {
    patch.providerText = isFree
      ? (zh ? '当前服务：免费 Shap-E（无需 Key）' : 'Current: Free Shap-E (no key)')
      : (zh ? '当前服务：付费 Tripo' : 'Current: Paid Tripo')
    const hasKey = readKey().length > 0
    const hasHf = Boolean(readHfToken())
    patch.keyStatus = isFree
      ? (zh ? `免费模式：HF Token ${hasHf ? '已配置（额度更多）' : '未填（用匿名额度）'}` : `Free mode: HF token ${hasHf ? 'set' : 'not set'}`)
      : (zh ? `Tripo Key：${hasKey ? '已配置' : '未配置'}` : `Tripo key: ${hasKey ? 'set' : 'not set'}`)
    patch.testText = isFree
      ? (zh ? '免费 Shap-E：点「检测已保存服务」看空间是否在线' : 'Free Shap-E: tap "Test saved service" to check if it is online')
      : (zh ? '付费 Tripo：点「检测已保存服务」查看连接和余额' : 'Paid Tripo: tap "Test saved service" to check connection and balance')
    patch.testTone = 'info'
  }
  return { toast, patch }
}

function freeNote(zh) {
  return zh
    ? '免费模式用 Hugging Face 公开的 Shap-E 演示，不用 Key，但可能要排队、限流，画质是草稿级'
    : 'Free mode uses the public Hugging Face Shap-E demo: no key, but queue/limits apply and quality is draft'
}

async function testProvider(zh, budgetMs = 24000) {
  const cfg = loadConfig()
  if (cfg.provider === 'free') {
    try {
      const res = await fetch('https://hysts-shap-e.hf.space/gradio_api/info', {
        headers: freeHeaders(),
        signal: AbortSignal.timeout(Math.min(8000, budgetMs)),
      })
      if (res.ok) {
        const hasToken = Boolean(readHfToken())
        return { ok: true, tone: 'good', text: zh
          ? `免费 Shap-E 空间在线${hasToken ? '（已带 HF Token，额度更多）' : '（匿名额度可能受限，可用 HF Token）'}`
          : `Free Shap-E is online${hasToken ? ' (HF token set)' : ' (anonymous quota may be limited)'}` }
      }
      return { ok: false, tone: 'bad', text: zh ? `免费 Shap-E 空间异常：HTTP ${res.status}` : `Free Shap-E HTTP ${res.status}` }
    } catch (e) {
      return { ok: false, tone: 'bad', text: (zh ? '免费 Shap-E 连接失败：' : 'Free Shap-E unreachable: ') + String((e && e.message) || e) }
    }
  }
  const key = readKey()
  if (!key) return { ok: false, tone: 'bad', text: zh ? '付费 Tripo：Key 未配置' : 'Paid Tripo: key missing' }
  const regions = [cfg.region, cfg.region === 'cn' ? 'global' : 'cn']
  const endAt = Date.now() + budgetMs
  let lastErr = null
  for (let i = 0; i < regions.length; i++) {
    const remaining = endAt - Date.now()
    if (remaining < 300) { lastErr = { status: 0, message: '检测超时' }; break }
    const region = regions[i]
    try {
      const res = await fetch(baseUrl(region) + '/account/balance', {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(Math.min(20000, remaining)),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || (body.code !== undefined && body.code !== 0)) {
        lastErr = { status: res.status, message: String(body.message || ('HTTP ' + res.status)) }
        // Only an auth error may mean the key belongs to the other endpoint.
        // A network timeout is not a wrong key: don't fall through to "Key 无效".
        if (res.status === 401 || res.status === 403) continue
        break
      }
      const d = body.data || {}
      const bal = Number(d.balance)
      const frozen = Number(d.frozen || 0)
      const n = Number.isFinite(bal) ? bal : 0
      const usable = n - (Number.isFinite(frozen) ? frozen : 0)
      const switched = region !== cfg.region
      if (switched) saveConfig({ ...cfg, region })
      const autoNote = switched
        ? (zh ? `（已自动切到${region === 'cn' ? '国内' : '海外'}接口）` : ` (auto-switched to ${region})`)
        : ''
      if (usable > 0) {
        return { ok: true, tone: 'good', text: zh ? `付费 Tripo 连接成功：可用余额 ${usable} 积分${frozen > 0 ? `（冻结 ${frozen}）` : ''}${autoNote}` : `Paid Tripo connected: available balance ${usable}${autoNote}` }
      }
      return { ok: false, tone: 'bad', text: zh ? `付费 Tripo 余额为零，无法生成（余额 ${n}，冻结 ${frozen}）` : `Paid Tripo balance is 0 — cannot generate (balance ${n}, frozen ${frozen})` }
    } catch (e) {
      const why = String(((e && e.name) || '') + ' ' + ((e && e.message) || e))
      lastErr = { status: 0, message: /abort|timeout/i.test(why) ? (zh ? '连接超时（网络或 VPN）' : 'timed out (network or VPN)') : String((e && e.message) || e) }
      break
    }
  }
  if (lastErr && (lastErr.status === 401 || lastErr.status === 403)) {
    return { ok: false, tone: 'bad', text: zh ? '付费 Tripo：连接失败，Key 无效' : 'Paid Tripo: connection failed, invalid key' }
  }
  return { ok: false, tone: 'bad', text: (zh ? '付费 Tripo 连接失败：' : 'Paid Tripo connection failed: ') + ((lastErr && lastErr.message) || 'unknown') }
}

function readJsonBody(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        try { req.destroy() } catch {}
        reject(new Error('请求体过大'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.trim() ? JSON.parse(text) : {})
      } catch {
        reject(new Error('请求体不是有效 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, obj) {
  try {
    if (!res.headersSent) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    }
    res.end(JSON.stringify(obj))
  } catch {}
}

function webStatePayload() {
  const cfg = loadConfig()
  const snap = snapshot(true)
  return {
    ok: true,
    version: VERSION,
    config: {
      provider: cfg.provider, model: cfg.model, quality: cfg.quality, region: cfg.region,
      faceLimit: cfg.faceLimit, texture: cfg.texture, pbr: cfg.pbr,
      hasKey: Boolean(readKey()), hasHf: Boolean(readHfToken()),
    },
    status: state.status,
    progress: state.progress,
    statusText: snap.statusText,
    hintText: snap.hintText,
    hintTone: snap.hintTone,
    error: state.error || state.downloadError || '',
    saved: state.saved || '',
    downloading: state.downloading,
    downloadPct: state.downloadPct,
    modelReady: Boolean(state.modelUrl),
    updateLatest: state.updateLatest || '',
  }
}

function webSave(body) {
  const cfg = loadConfig()
  const b = body && typeof body === 'object' ? body : {}
  const provider = b.provider === 'free' || b.provider === 'threews' ? 'free' : b.provider === 'tripo' ? 'tripo' : cfg.provider
  const quality = Object.prototype.hasOwnProperty.call(QUALITIES, b.quality) ? b.quality : cfg.quality
  const region = b.region === 'cn' || b.region === 'global' ? b.region : cfg.region
  const model = typeof b.model === 'string' && Object.prototype.hasOwnProperty.call(MODELS, b.model) ? b.model : cfg.model
  const bool = (raw, fallback) => typeof raw === 'boolean' ? raw : raw === 'true' ? true : raw === 'false' ? false : fallback
  const texture = bool(b.texture, cfg.texture)
  const pbr = bool(b.pbr, cfg.pbr)
  let faceLimit = cfg.faceLimit
  if (b.faceLimit !== undefined && b.faceLimit !== null && String(b.faceLimit).trim() !== '') {
    const n = Number(String(b.faceLimit).trim())
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: '面数上限无效' }
    faceLimit = Math.min(2000000, Math.round(n))
  }
  const key = typeof b.apiKey === 'string' ? b.apiKey.trim() : ''
  if (key && provider === 'tripo' && !key.startsWith('tsk_')) {
    return { ok: false, error: 'Key 格式不对：要填 tsk_ 开头的 Secret Key（不是 tcli_ Client ID）' }
  }
  const hf = typeof b.hfToken === 'string' ? b.hfToken.trim() : ''
  saveConfig({ quality, region, faceLimit, model, texture, pbr, provider })
  if (key) writeKey(key)
  if (hf) writeHfToken(hf)
  return { ok: true }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const registerPanel = (id, def) => {
      const out = { ...def }
      if (out.actions) out.actions = wrapActions(out.actions)
      if (out.data) {
        const orig = out.data
        out.data = function (...a) {
          try { return orig.apply(this, a) } catch (e) {
            recordInternalError('data:' + id, e)
            throw e
          }
        }
      }
      return ctx.dshGo.panel(id, out)
    }

    // 输入框上方的「生成3D」按钮：取输入框文字提交，不发送对话内容
    // 输入框上方的「3D 设置」按钮：一步打开设置面板
    ctx.dshGo.on('tripo3d-open-settings', wrapAction('tripo3d-open-settings', () => ({ open: 'panel:tripo3d-settings' })))

    // App 插件详情里的设置项（settings.items）：服务选择 + 3D 面板入口 + 实时状态副标题
    ctx.dshGo.settings((scope, emit) => {
      const tick = () => {
        const cfg = loadConfig()
        const st = state.status === 'running'
          ? '生成中 ' + (state.progress || 0) + '%'
          : state.status === 'submitting'
            ? '提交中…'
            : state.status === 'success'
              ? (state.saved ? '模型已保存' : '模型已生成')
              : state.status === 'failed'
                ? '失败：' + String(state.error || '')
                : '空闲'
        emit({
          'tripo-provider': { value: cfg.provider, subtitle: cfg.provider === 'free' ? '免费 Shap-E（无需 Key）' : '付费 Tripo' },
          'tripo-settings-open': { subtitle: readKey() ? 'Tripo Key 已配置' : (cfg.provider === 'free' ? '免费模式无需 Key' : 'Tripo Key 未配置') },
          'tripo-generate-open': { subtitle: st },
          'tripo-errors-open': { subtitle: state.errorLog.length ? ('最近 ' + state.errorLog.length + ' 条') : '暂无错误' },
        })
      }
      tick()
      const timer = setInterval(tick, 1000)
      return () => clearInterval(timer)
    })

    ctx.dshGo.on('tripo-provider', wrapAction('tripo-provider', (scope, event) => {
      const zh = !String(event.locale).startsWith('en')
      const raw = changedValue(event, 'provider')
      const p = raw === 'free' || raw === 'threews' ? 'free' : raw === 'tripo' ? 'tripo' : null
      if (!p) return { toast: zh ? '未识别的生成服务' : 'Unknown provider' }
      saveConfig({ ...loadConfig(), provider: p })
      if (p === 'tripo' && !readKey()) {
        return { toast: zh ? '已切换到付费 Tripo，请在「3D 设置」里填 Key' : 'Switched to paid Tripo — add a key in 3D settings' }
      }
      return { toast: p === 'free' ? (zh ? '已切换到免费 Shap-E' : 'Switched to free Shap-E') : (zh ? '已切换到付费 Tripo' : 'Switched to paid Tripo') }
    }))

    ctx.dshGo.on('tripo3d-gen', wrapAction('tripo3d-gen', (scope, event) => {
      const zh = !String(event.locale).startsWith('en')
      if (state.status === 'running' || state.status === 'submitting') {
        return { toast: zh ? '已有任务在生成中' : 'A task is already running' }
      }
      if (state.downloading) {
        return { toast: zh ? '模型正在下载，稍等' : 'The model is still downloading' }
      }
      const prompt = String(scope.draft || '').trim()
      if (!prompt) return { toast: zh ? '先在输入框写描述' : 'Type a prompt first' }
      const cfg0 = loadConfig()
      if (cfg0.provider !== 'free' && !readKey()) {
        return { toast: zh ? '缺少 Tripo Key，已打开设置' : 'Tripo key missing — opening settings', open: 'panel:tripo3d-settings' }
      }

      const clipped = prompt.length > 1024
      const text = prompt.slice(0, 1024)
      resetState(text)
      submitInBackground(text, zh)
      return {
        toast: clipped
          ? (zh ? '描述超 1024 字已截断，正在提交' : 'Prompt clipped; submitting')
          : (zh ? '正在提交，进度看上方状态条' : 'Submitting — see the strip'),
      }
    }))

    // 输入框上方状态条：实时显示任务进度；点它打开面板
    ctx.dshGo.strip('tripo3d-status', (scope, emit, caps) => {
      const zh = !String(caps.locale).startsWith('en')
      const tick = () => emit({ text: stripText(zh), icon: 'model' })
      tick()
      const timer = setInterval(tick, 500)
      return () => clearInterval(timer)
    })

    // 主面板：状态详情 + 下载 / 刷新 / 设置入口
    registerPanel('tripo3d-panel', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? 'Tripo 3D 生成' : 'Tripo 3D',
          children: [
            {
              type: 'keyValue',
              items: [
                ['服务', { $: 'data.providerText' }],
                ['状态', { $: 'data.statusText' }],
                ['描述', { $: 'data.promptText' }],
                ['任务', { $: 'data.taskText' }],
              ],
            },
            { type: 'progress', value: { $: 'data.progress' }, label: { $: 'data.progressLabel' } },
            { type: 'callout', text: { $: 'data.hintText' }, tone: { $: 'data.hintTone' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '下载模型' : 'Download', action: 'download', style: 'primary', icon: 'download' },
                { label: zh ? '设置' : 'Settings', action: 'settings', icon: 'wrench' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
                { label: zh ? '软件下载' : 'Tripo app', action: 'tripo-download', icon: 'downloads' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '错误报告' : 'Error report', action: 'report', icon: 'bug' },
                { label: zh ? '发到 GitHub' : 'Open issue', action: 'report-github', icon: 'external' },
                { label: zh ? '停止等待' : 'Stop waiting', action: 'stop', icon: 'stop' },
                { label: zh ? '一键修复' : 'Repair', action: 'repair', icon: 'wrench' },
              ],
            },
            { type: 'text', text: { $: 'data.summaryText' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        const tick = () => {
          const cfg = loadConfig()
          emit({
            ...snapshot(zh),
            summaryText: zh
              ? (cfg.provider === 'free'
                ? '当前：免费 Shap-E（无需 Key，草稿画质）'
                : `当前：付费 Tripo · ${MODELS[cfg.model].label} · ${QUALITIES[cfg.quality].label} · 面数 ${cfg.faceLimit || '自适应'} · ${cfg.region === 'cn' ? '国内' : '海外'}`)
              : (cfg.provider === 'free'
                ? 'Now: free Shap-E (no key, draft)'
                : `Now: paid Tripo · ${cfg.model} · ${cfg.quality} · faces ${cfg.faceLimit || 'auto'} · ${cfg.region}`),
          })
        }
        tick()
        const timer = setInterval(tick, 500)
        return () => clearInterval(timer)
      },
      actions: {
        download: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          if (state.downloading) return { toast: zh ? '正在下载中' : 'Already saving' }
          if (!state.modelUrl) return { toast: zh ? '还没有可下载的模型' : 'Nothing to download yet' }
          saveModel()
          return { toast: zh ? '开始下载模型' : 'Downloading model' }
        },
        'tripo-download': () => ({ link: 'https://www.tripo3d.ai/tripo-app' }),
        settings: () => ({ open: 'panel:tripo3d-settings' }),
        refresh: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          pollOnce().catch(() => {})
          return { toast: zh ? '已刷新' : 'Refreshed' }
        },
        report: () => ({ open: 'panel:tripo3d-errors' }),
        'report-github': () => ({ link: issueUrl() }),
        stop: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          if (state.status !== 'running' && state.status !== 'submitting') {
            return { toast: zh ? '当前没有进行中的任务' : 'No task is running' }
          }
          abortFree()
          state.status = 'failed'
          state.error = zh ? '已停止等待' : 'Stopped waiting'
          state.taskId = ''
          state.pollUrl = ''
          state.provider = ''
          return { toast: zh ? '已停止等待（服务端任务可能还在）' : 'Stopped waiting' }
        },
        repair: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return repairState(zh)
        },
      },
    })

    // 错误报告面板：显示错误记录，可复制 / 发 GitHub / 一键修复
    registerPanel('tripo3d-errors', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '错误报告' : 'Error report',
          children: [
            {
              type: 'keyValue',
              items: [
                ['版本', { $: 'data.versionText' }],
                ['服务', { $: 'data.providerText' }],
                ['状态', { $: 'data.statusText' }],
                ['最近错误', { $: 'data.lastError' }],
              ],
            },
            { type: 'callout', text: { $: 'data.tipText' }, tone: { $: 'data.tipTone' } },
            { type: 'list', items: { $: 'data.errorItems' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '复制报告' : 'Copy report', action: 'copy', style: 'primary', icon: 'copy' },
                { label: zh ? '发到 GitHub' : 'Open issue', action: 'github', icon: 'external' },
                { label: zh ? '一键修复' : 'Repair', action: 'repair', icon: 'wrench' },
                { label: zh ? '返回' : 'Back', action: 'back', icon: 'reply' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        const cfg = loadConfig()
        const names = zh
          ? { idle: '空闲', submitting: '提交中', running: '生成中', success: '完成', failed: '失败' }
          : { idle: 'Idle', submitting: 'Submitting', running: 'Running', success: 'Done', failed: 'Failed' }
        emit({
          versionText: 'v' + VERSION,
          providerText: cfg.provider === 'free' ? '免费 Shap-E' : '付费 Tripo',
          statusText: names[state.status] || state.status,
          lastError: state.error || state.downloadError || (zh ? '无' : 'none'),
          errorItems: state.errorLog.slice(-12).reverse().map((e) => ({ title: e.m, subtitle: e.d ? (e.t + ' · ' + String(e.d).slice(0, 140)) : e.t })),
          tipText: state.errorLog.length
            ? (zh ? '复制报告发给作者，或发到 GitHub issue' : 'Copy the report or open an issue')
            : (zh ? '还没有错误记录' : 'No errors recorded'),
          tipTone: state.errorLog.length ? 'warn' : 'info',
        })
      },
      actions: {
        copy: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return { copy: reportText(), toast: zh ? '错误报告已复制' : 'Report copied' }
        },
        github: () => ({ link: issueUrl() }),
        repair: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          const res = repairState(zh)
          return {
            ...res,
            patch: {
              errorItems: [],
              lastError: zh ? '无' : 'none',
              statusText: zh ? '空闲' : 'Idle',
              tipText: zh ? '已修复，记录已清空' : 'Repaired; log cleared',
              tipTone: 'good',
            },
          }
        },
        back: () => ({ open: 'panel:tripo3d-panel' }),
      },
    })

    // 设置面板：服务、API Key、模型版本、精度、接口、面数、贴图/PBR
    registerPanel('tripo3d-settings', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          v: 2,
          type: 'stack',
          title: zh ? '3D 设置' : '3D Settings',
          children: [
            { type: 'text', text: { $: 'data.providerText' } },
            { type: 'text', text: { $: 'data.keyStatus' } },
            { type: 'callout', text: { $: 'data.testText' }, tone: { $: 'data.testTone' } },
            {
              type: 'form',
              label: zh ? '生成设置' : 'Generation',
              submit: 'save',
              submitLabel: zh ? '保存设置' : 'Save',
              children: [
                {
                  type: 'select',
                  label: zh ? '生成服务' : 'Provider',
                  bind: 'data.provider',
                  onChange: 'quick-provider',
                  options: [
                    { label: zh ? 'Tripo（付费）' : 'Tripo (paid)', value: 'tripo' },
                    { label: zh ? 'Shap-E（免费，无需 Key）' : 'Shap-E (free, no key)', value: 'free' },
                  ],
                },
                {
                  type: 'textField',
                  label: zh ? 'Tripo API Key（留空不修改）' : 'Tripo API Key (blank keeps it)',
                  bind: 'data.apiKey',
                  placeholder: 'tsk_...',
                  maxLength: 200,
                },
                {
                  type: 'textField',
                  label: zh ? 'HF Token（免费模式可选，留空不修改）' : 'HF Token (free mode optional)',
                  bind: 'data.hfToken',
                  placeholder: 'hf_...',
                  maxLength: 200,
                },
                {
                  type: 'select',
                  label: zh ? '模型版本' : 'Model',
                  bind: 'data.model',
                  onChange: 'quick-model',
                  options: [
                    { label: zh ? 'v3.1（推荐）' : 'v3.1 (recommended)', value: 'v3.1-20260211' },
                    { label: zh ? 'v3.0（稳定）' : 'v3.0 (stable)', value: 'v3.0-20250812' },
                    { label: zh ? 'v3.5（预览）' : 'v3.5 (preview)', value: 'v3.5-20261108' },
                  ],
                },
                {
                  type: 'select',
                  label: zh ? '3D 精度' : 'Quality',
                  bind: 'data.quality',
                  onChange: 'quick-quality',
                  options: [
                    { label: zh ? '标准' : 'Standard', value: 'standard' },
                    { label: zh ? '精细' : 'Detailed', value: 'detailed' },
                    { label: zh ? '极致' : 'Extreme', value: 'extreme' },
                  ],
                },
                {
                  type: 'select',
                  label: zh ? '接口' : 'Endpoint',
                  bind: 'data.region',
                  onChange: 'quick-region',
                  options: [
                    { label: zh ? '海外' : 'Global', value: 'global' },
                    { label: zh ? '国内' : 'China', value: 'cn' },
                  ],
                },
                {
                  type: 'textField',
                  label: zh ? '面数上限（0=自适应）' : 'Face limit (0 = auto)',
                  bind: 'data.faceLimit',
                  onChange: 'quick-faceLimit',
                  placeholder: '0',
                  maxLength: 10,
                },
                { type: 'toggle', label: zh ? '生成贴图' : 'Texture', bind: 'data.texture', onChange: 'quick-texture' },
                { type: 'toggle', label: zh ? 'PBR 材质' : 'PBR', bind: 'data.pbr', onChange: 'quick-pbr' },
              ],
            },
            { type: 'text', text: { $: 'data.noteText' }, tone: 'muted' },
            { type: 'text', text: { $: 'data.updateText' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '检测已保存服务' : 'Test saved service', action: 'test', style: 'primary', icon: 'check' },
                { label: zh ? '检查更新' : 'Check update', action: 'check-update', icon: 'refresh' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? 'HF Token 页' : 'HF tokens', action: 'hf-tokens', icon: 'external' },
                { label: zh ? '国外官网' : 'Global site', action: 'tripo-global', icon: 'external' },
                { label: zh ? '国内官网' : 'China site', action: 'tripo-cn', icon: 'external' },
                { label: zh ? '返回' : 'Back', action: 'back', icon: 'reply' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        const cfg = loadConfig()
        const key = readKey()
        const isFree = cfg.provider === 'free'
        const hfToken = readHfToken()
        emit({
          apiKey: '',
          hfToken: '',
          provider: cfg.provider,
          quality: cfg.quality,
          region: cfg.region,
          model: cfg.model,
          texture: cfg.texture,
          pbr: cfg.pbr,
          faceLimit: String(cfg.faceLimit || 0),
          providerText: isFree
            ? (zh ? '当前服务：免费 Shap-E（无需 Key）' : 'Current: Free Shap-E (no key)')
            : (zh ? '当前服务：付费 Tripo' : 'Current: Paid Tripo'),
          testText: isFree
            ? (zh ? '免费 Shap-E：点「检测已保存服务」看空间是否在线' : 'Free Shap-E: tap "Test saved service" to check if it is online')
            : (zh ? '付费 Tripo：点「检测已保存服务」查看连接和余额' : 'Paid Tripo: tap "Test saved service" to check connection and balance'),
          testTone: 'info',
          keyStatus: isFree
            ? (zh ? `免费模式：HF Token ${hfToken ? '已配置（额度更多）' : '未填（用匿名额度）'}` : `Free mode: HF token ${hfToken ? 'set' : 'not set'}`)
            : (zh ? `Tripo Key：${key ? '已配置' : '未配置'}` : `Tripo key: ${key ? 'set' : 'not set'}`),
          noteText: zh
            ? `Key 填一次并保存后就会一直记住，下次不用重新填（留空保存 = 不修改当前 Key）· ${freeNote(zh)} · 额度用完可换 VPN 节点或填免费 HF Token（huggingface.co/settings/tokens） · v${VERSION}`
            : `Fill a key once and save — it is remembered, no need to enter it again (leave blank to keep the saved one) · ${freeNote(zh)} · quota hit? switch VPN or add a free HF token · v${VERSION}`,
          updateText: state.updateLatest
            ? (compareVersions(state.updateLatest, VERSION) > 0
              ? (zh ? `发现新版本 ${state.updateLatest}（当前 v${VERSION}）——去插件市场更新（更新后需重启引擎）` : `New version ${state.updateLatest} available (current v${VERSION}) — update in the plugin market (restart the engine after updating)`)
              : (zh ? `已是最新版本 v${VERSION}` : `Up to date (v${VERSION})`))
            : (zh ? `当前版本 v${VERSION}，可点「检查更新」` : `Current version v${VERSION} — tap "Check update"`),
        })
      },
      actions: {
        'quick-provider': (scope, event) => applyQuickChange('provider', event, !String(event.locale).startsWith('en')),
        'quick-model': (scope, event) => applyQuickChange('model', event, !String(event.locale).startsWith('en')),
        'quick-quality': (scope, event) => applyQuickChange('quality', event, !String(event.locale).startsWith('en')),
        'quick-region': (scope, event) => applyQuickChange('region', event, !String(event.locale).startsWith('en')),
        'quick-faceLimit': (scope, event) => applyQuickChange('faceLimit', event, !String(event.locale).startsWith('en')),
        'quick-texture': (scope, event) => applyQuickChange('texture', event, !String(event.locale).startsWith('en')),
        'quick-pbr': (scope, event) => applyQuickChange('pbr', event, !String(event.locale).startsWith('en')),
        save: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          try {
            const clone = JSON.parse(JSON.stringify(event || {}))
            const scrub = (o) => {
              if (!o || typeof o !== 'object') return
              for (const k of Object.keys(o)) {
                if (/(apikey|threewskey|hftoken)/i.test(k) && typeof o[k] === 'string') o[k] = '<len:' + o[k].length + '>'
                else scrub(o[k])
              }
            }
            scrub(clone)
            writeFileSync('/tmp/tripo-save-debug.json', JSON.stringify({ at: new Date().toISOString(), event: clone }, null, 2))
          } catch {}
          const v = pickFormValues(event)
          const cfg = loadConfig()
          const provider = v.provider === 'free' || v.provider === 'threews' ? 'free' : v.provider === 'tripo' ? 'tripo' : cfg.provider
          const quality = Object.prototype.hasOwnProperty.call(QUALITIES, v.quality) ? v.quality : cfg.quality
          const region = v.region === 'cn' ? 'cn' : v.region === 'global' ? 'global' : cfg.region
          const model = typeof v.model === 'string' && Object.prototype.hasOwnProperty.call(MODELS, v.model) ? v.model : cfg.model
          const bool = (raw, fallback) => typeof raw === 'boolean' ? raw : raw === 'true' ? true : raw === 'false' ? false : fallback
          const texture = bool(v.texture, cfg.texture)
          const pbr = bool(v.pbr, cfg.pbr)
          let faceLimit = cfg.faceLimit
          if (v.faceLimit !== undefined && v.faceLimit !== null && String(v.faceLimit).trim() !== '') {
            const n = Number(String(v.faceLimit).trim())
            if (Number.isFinite(n) && n >= 0) faceLimit = Math.min(2000000, Math.round(n))
          }
          const key = typeof v.apiKey === 'string' ? v.apiKey.trim() : ''
          if (key && provider === 'tripo' && !key.startsWith('tsk_')) {
            return {
              toast: zh
                ? 'Key 格式不对：要填 tsk_ 开头的 Secret Key（不是 tcli_ Client ID）'
                : 'Wrong key format: use the tsk_ Secret Key (not the tcli_ Client ID)',
            }
          }
          saveConfig({ quality, region, faceLimit, model, texture, pbr, provider })
          if (key) writeKey(key)
          const hfTok = typeof v.hfToken === 'string' ? v.hfToken.trim() : ''
          if (hfTok) writeHfToken(hfTok)
          const hasKey = readKey().length > 0
          const isFree = provider === 'free'
          const hasHf = Boolean(readHfToken())
          return {
            toast: zh
              ? (key ? '设置已保存，Key 已更新' : '设置已保存')
              : (key ? 'Saved, key updated' : 'Settings saved'),
            patch: {
              apiKey: '',
              hfToken: '',
              provider,
              quality, region, model, texture, pbr,
              faceLimit: String(faceLimit || 0),
              providerText: isFree
                ? (zh ? '当前服务：免费 Shap-E（无需 Key）' : 'Current: Free Shap-E (no key)')
                : (zh ? '当前服务：付费 Tripo' : 'Current: Paid Tripo'),
              testText: isFree
                ? (zh ? '免费 Shap-E：点「检测已保存服务」看空间是否在线' : 'Free Shap-E: tap "Test saved service" to check if it is online')
                : (zh ? '已切换到付费 Tripo，请点「检测已保存服务」' : 'Switched to Paid Tripo — tap "Test saved service"'),
              testTone: 'info',
              keyStatus: isFree
                ? (zh ? `免费模式：HF Token ${hasHf ? '已配置（额度更多）' : '未填（用匿名额度）'}` : `Free mode: HF token ${hasHf ? 'set' : 'not set'}`)
                : (zh ? `Tripo Key：${hasKey ? '已配置' : '未配置'}` : `Tripo key: ${hasKey ? 'set' : 'not set'}`),
            },
          }
        },
        'check-update': (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return {
            pending: { label: zh ? '检查更新中…' : 'Checking update…', timeoutMs: 15000 },
            result: async () => {
              try {
                const latest = await latestNpmVersion()
                if (!latest) throw new Error('empty response')
                state.updateLatest = latest
                const newer = compareVersions(latest, VERSION) > 0
                const text = newer
                  ? (zh ? `发现新版本 ${latest}（当前 v${VERSION}）——去插件市场更新（更新后需重启引擎）` : `New version ${latest} available (current v${VERSION}) — update in the plugin market (restart the engine after updating)`)
                  : (zh ? `已是最新版本 v${VERSION}` : `Up to date (v${VERSION})`)
                return {
                  toast: newer ? (zh ? `有新版本 ${latest}` : `New version ${latest}`) : (zh ? '已是最新版本' : 'Up to date'),
                  patch: { updateText: text },
                }
              } catch (e) {
                recordError('检查更新失败: ' + String((e && e.message) || e))
                return {
                  toast: zh ? '检查更新失败' : 'Update check failed',
                  patch: { updateText: (zh ? '检查更新失败：' : 'Update check failed: ') + String((e && e.message) || e) },
                }
              }
            },
          }
        },
        test: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return {
            pending: { label: zh ? '检测中…' : 'Testing…', timeoutMs: 30000 },
            result: async () => {
              try {
                const r = await testProvider(zh, 25000)
                if (!r.ok) recordError('检测失败: ' + r.text)
                return {
                  toast: r.ok ? (zh ? '检测通过' : 'Check passed') : (zh ? '检测未通过' : 'Check failed'),
                  patch: { testText: r.text, testTone: r.tone },
                }
              } catch (e) {
                recordInternalError('test', e)
                return {
                  toast: zh ? '检测异常' : 'Check error',
                  patch: { testText: (zh ? '检测出错：' : 'Check error: ') + String((e && e.message) || e), testTone: 'bad' },
                }
              }
            },
          }
        },
        'hf-tokens': () => ({ link: 'https://huggingface.co/settings/tokens' }),
        'tripo-global': () => ({ link: 'https://www.tripo3d.ai' }),
        'tripo-cn': () => ({ link: 'https://www.tripo3d.com' }),
        back: () => ({ open: 'panel:tripo3d-panel' }),
      },
    })

    // 插件详情页里的「设置」入口：只放一个按钮，点了才进入设置面板
    registerPanel('tripo3d-plugin-settings', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '3D 设置' : '3D Settings',
          children: [
            { type: 'text', text: zh ? '可以让 AI 生成 3D 模型' : 'Let AI generate 3D models', tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '打开设置' : 'Open settings', action: 'open', style: 'primary', icon: 'wrench' },
                { label: zh ? '错误报告' : 'Errors', action: 'open-errors', icon: 'bug' },
              ],
            },
          ],
        }
      },
      actions: {
        open: () => ({ open: 'panel:tripo3d-settings' }),
        'open-errors': () => ({ open: 'panel:tripo3d-errors' }),
      },
    })
  })

  // DSH Web（网页版 Harness）：设置与实时状态 API，配合 client.js 的 bundle 配置页使用
  ctx.inject(['webServer'], (host) => {
    const isLoopback = (req) => {
      try {
        const ra = String((req.socket && req.socket.remoteAddress) || '')
        return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1'
      } catch { return false }
    }
    const isOwner = (req, peer) => {
      try {
        if (peer && peer.principal && typeof peer.principal.kind === 'string') {
          return peer.principal.kind === 'owner'
        }
      } catch {}
      try {
        const conn = typeof host.get === 'function' ? host.get('connection') : host.connection
        const adm = conn && typeof conn.admit === 'function' ? conn.admit(req) : null
        if (adm && typeof adm.then !== 'function') {
          if ('rejection' in adm) return false
          if (adm.peer && adm.peer.principal && typeof adm.peer.principal.kind === 'string') {
            return adm.peer.principal.kind === 'owner'
          }
        }
      } catch {}
      // Older DSH Web hosts don't pass a peer and lack connection.admit; the
      // host's own route auth already admitted the request. Allow loopback only.
      return isLoopback(req)
    }
    host.effect(() => {
      const offs = []
      const add = (path, method, fn) => {
        const d = host.webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res, peer) => {
            if (!isOwner(req, peer)) return sendJson(res, 403, { ok: false, error: '需要主机会话授权（owner）' })
            if (req.method !== method) {
              try { res.setHeader('allow', method) } catch {}
              return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
            }
            try {
              if (method === 'GET') return await fn(req, res)
              const body = await readJsonBody(req)
              return await fn(req, res, body)
            } catch (e) {
              sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })
        offs.push(d)
      }
      add('/local-tripo3d/api/state', 'GET', (req, res) => sendJson(res, 200, webStatePayload()))
      add('/local-tripo3d/api/save', 'POST', (req, res, body) => {
        const r = webSave(body)
        sendJson(res, r.ok ? 200 : 400, r)
      })
      add('/local-tripo3d/api/test', 'POST', async (req, res) => {
        const r = await testProvider(true, 25000)
        if (!r.ok) recordError('检测失败: ' + r.text)
        sendJson(res, 200, { ok: r.ok, text: r.text, tone: r.tone })
      })
      add('/local-tripo3d/api/generate', 'POST', (req, res, body) => {
        if (state.status === 'running' || state.status === 'submitting') {
          return sendJson(res, 409, { ok: false, error: '已有任务在生成中' })
        }
        if (state.downloading) return sendJson(res, 409, { ok: false, error: '模型正在下载' })
        const prompt = String((body && body.prompt) || '').trim()
        if (!prompt) return sendJson(res, 400, { ok: false, error: '请先写描述' })
        const cfg = loadConfig()
        if (cfg.provider !== 'free' && !readKey()) {
          return sendJson(res, 400, { ok: false, error: '缺少 Tripo Key，请先在设置里填写' })
        }
        const text = prompt.slice(0, 1024)
        resetState(text)
        submitInBackground(text, true)
        sendJson(res, 200, { ok: true })
      })
      add('/local-tripo3d/api/download', 'POST', (req, res) => {
        if (!state.modelUrl) return sendJson(res, 400, { ok: false, error: '还没有可下载的模型' })
        if (state.downloading) return sendJson(res, 409, { ok: false, error: '正在下载' })
        saveModel()
        sendJson(res, 200, { ok: true })
      })
      return () => {
        for (const d of offs) {
          try { if (typeof d === 'function') d() } catch {}
        }
      }
    }, 'local-tripo3d web api')
  })
}
