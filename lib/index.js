// local-tripo3d：dsh-go 本地插件，在输入框上方加「生成3D」按钮和状态条，
// 面板里可设置 API Key、接口区域、3D 精度和面数上限。
// 插件跑在 DSH 引擎（Node）里；App 只画 package.json 声明的界面并回调这些处理函数。
// 插件代码里不写 Key：运行时从环境变量 / 本地 key 文件 / 已保存凭据临时读取。
import {
  readFileSync, existsSync, mkdirSync, writeFileSync, openSync, writeSync,
  closeSync, renameSync, chmodSync, unlinkSync, readdirSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'local-tripo3d'

const MODELS = {
  'v3.1-20260211': { label: 'v3.1' },
  'v3.0-20250812': { label: 'v3.0' },
  'v3.5-20261108': { label: 'v3.5' },
}
const DEFAULT_MODEL = 'v3.1-20260211'
const OUT_DIR = '/sdcard/Download/DSH-Go/tripo'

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
      }
    }
  } catch {}
  return def
}

function saveConfig(cfg) {
  try {
    mkdirSync(join(dshHome(), 'dsh-go'), { recursive: true })
    writeFileSync(configFile(), JSON.stringify(cfg, null, 2), { mode: 0o600 })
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
  try {
    const creds = readFileSync(join(dshHome(), '.credentials.yaml'), 'utf8')
    const m = creds.match(/^\s*CUSTOM_DEEP_API_KEY:\s*["']?([^\s"']+)["']?\s*$/m)
    if (m) return m[1]
  } catch {}
  return ''
}

function writeKey(key) {
  mkdirSync(join(dshHome(), 'dsh-go'), { recursive: true })
  writeFileSync(keyFile(), key.trim() + '\n', { mode: 0o600 })
  try { chmodSync(keyFile(), 0o600) } catch {}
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

function recordError(message) {
  const msg = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!msg) return
  const t = new Date().toTimeString().slice(0, 8)
  state.errorLog = [...state.errorLog, { t, m: msg }].slice(-20)
}

function reportText() {
  const cfg = loadConfig()
  const lines = [
    '【Tripo 3D 插件错误报告】',
    '时间：' + new Date().toLocaleString(),
    '版本：local-tripo3d 0.1.0',
    '状态：' + state.status,
    '任务：' + (state.taskId || '-'),
    '精度：' + cfg.quality + '  区域：' + cfg.region + '  面数：' + (cfg.faceLimit || '自适应'),
    'Key：' + (readKey() ? '已配置' : '未配置'),
    '错误：' + (state.error || state.downloadError || '无'),
  ]
  if (state.errorLog.length > 0) {
    lines.push('最近记录：')
    for (const e of state.errorLog.slice(-10)) lines.push('- ' + e.t + ' ' + e.m)
  }
  return lines.join('\n').slice(0, 1500)
}

function repairState(zh) {
  if (state.status === 'running' || state.status === 'submitting') {
    return { toast: zh ? '正在生成中，等完成再修复' : 'A task is running' }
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
  if (!readKey()) return { toast: zh ? '已重置，还需要填 API Key' : 'Reset; API key still missing' }
  return { toast: zh ? '已修复：状态已重置' : 'Repaired: state reset' }
}

function resetState(prompt) {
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
}

async function pollOnce(taskId = state.taskId) {
  if (!taskId) return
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
      await sleep(2000)
      await pollOnce(taskId)
    }
  } finally {
    polling = false
  }
}

async function submitTask(prompt, signal) {
  const key = readKey()
  if (!key) return { ok: false, message: '没有 Tripo Key' }
  const cfg = loadConfig()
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
  state.status = 'running'
  state.progress = 0
  pollLoop(state.taskId)
  return { ok: true, taskId: state.taskId }
}

async function fetchToFile(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const total = Number(res.headers.get('content-length') || 0)
  const tmp = dest + '.part'
  const reader = res.body.getReader()
  const fd = openSync(tmp, 'w')
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      writeSync(fd, value)
      received += value.length
      if (total > 0) state.downloadPct = Math.min(99, Math.round((received * 100) / total))
    }
    if (total > 0 && received !== total) throw new Error('下载不完整')
    closeSync(fd)
    renameSync(tmp, dest)
  } catch (e) {
    try { closeSync(fd) } catch {}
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
    const base = (state.taskId || 'model').slice(0, 8)
    const glb = join(OUT_DIR, base + '.glb')
    await fetchToFile(state.modelUrl, glb)
    state.saved = glb
    if (state.previewUrl) {
      try {
        await fetchToFile(state.previewUrl, join(OUT_DIR, base + '.webp'))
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
  if (state.status === 'running') return zh ? `3D 生成中 ${state.progress}%` : `3D ${state.progress}%`
  if (state.status === 'success') return state.saved ? (zh ? '3D 已保存' : '3D saved') : (zh ? '3D 完成 · 点开保存' : '3D ready · open')
  if (state.status === 'failed') return zh ? '3D 失败 · 点开看' : '3D failed · open'
  return zh ? '3D 生成' : '3D Gen'
}

function snapshot(zh) {
  let statusText = zh ? '空闲' : 'Idle'
  if (state.status === 'submitting') statusText = zh ? '提交中' : 'Submitting'
  else if (state.status === 'running') statusText = zh ? `生成中 ${state.progress}%` : `Running ${state.progress}%`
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

  return {
    statusText,
    promptText: promptShort || '—',
    taskText: state.taskId ? state.taskId.slice(0, 8) + '…' : '—',
    progress: state.progress,
    progressLabel: state.status === 'running' ? (zh ? '生成进度' : 'Progress') : '',
    hintText,
    hintTone,
  }
}

function pickFormValues(event) {
  const v = event && event.value
  if (!v || typeof v !== 'object') return {}
  if (v.data && typeof v.data === 'object' && !Array.isArray(v.data)) return v.data
  if (v.values && typeof v.values === 'object' && !Array.isArray(v.values)) return v.values
  if (v.fields && typeof v.fields === 'object' && !Array.isArray(v.fields)) return v.fields
  return v
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 输入框上方的「生成3D」按钮：取输入框文字提交，不发送对话内容
    ctx.dshGo.on('tripo3d-gen', (scope, event) => {
      const zh = !String(event.locale).startsWith('en')
      if (state.status === 'running' || state.status === 'submitting') {
        return { toast: zh ? '已有任务在生成中' : 'A task is already running' }
      }
      if (state.downloading) {
        return { toast: zh ? '模型正在下载，稍等' : 'The model is still downloading' }
      }
      const prompt = String(scope.draft || '').trim()
      if (!prompt) return { toast: zh ? '先在输入框写描述' : 'Type a prompt first' }
      if (!readKey()) return { toast: zh ? '缺少 Tripo Key，点状态条设置' : 'Tripo key missing — open the panel' }

      const clipped = prompt.length > 1024
      const text = prompt.slice(0, 1024)
      resetState(text)
      return {
        pending: { label: zh ? '提交中' : 'Submitting', timeoutMs: 30000 },
        result: async (signal) => {
          try {
            const r = await submitTask(text, signal)
            if (!r.ok) {
              state.status = 'failed'
              state.error = r.message
              return { toast: ((zh ? '提交失败：' : 'Failed: ') + r.message).slice(0, 40) }
            }
            return {
              toast: clipped
                ? (zh ? '描述已截断到 1024 字，任务已提交' : 'Prompt clipped to 1024; submitted')
                : (zh ? '已提交，进度看上方状态条' : 'Submitted — see the strip'),
            }
          } catch (e) {
            state.status = 'failed'
            state.error = e && e.name === 'AbortError' ? (zh ? '已取消' : 'Cancelled') : String((e && e.message) || e)
            if (!(e && e.name === 'AbortError')) recordError('提交出错: ' + state.error)
            return { toast: ((zh ? '提交出错：' : 'Error: ') + state.error).slice(0, 40) }
          }
        },
      }
    })

    // 输入框上方状态条：实时显示任务进度；点它打开面板
    ctx.dshGo.strip('tripo3d-status', (scope, emit, caps) => {
      const zh = !String(caps.locale).startsWith('en')
      const tick = () => emit({ text: stripText(zh), icon: 'model' })
      tick()
      const timer = setInterval(tick, 1000)
      return () => clearInterval(timer)
    })

    // 主面板：状态详情 + 下载 / 刷新 / 设置入口
    ctx.dshGo.panel('tripo3d-panel', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? 'Tripo 3D 生成' : 'Tripo 3D',
          children: [
            {
              type: 'keyValue',
              items: [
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
              ? `当前：${MODELS[cfg.model].label} · ${QUALITIES[cfg.quality].label} · 面数 ${cfg.faceLimit || '自适应'} · ${cfg.region === 'cn' ? '国内' : '海外'}`
              : `Now: ${cfg.model} · ${cfg.quality} · faces ${cfg.faceLimit || 'auto'} · ${cfg.region}`,
          })
        }
        tick()
        const timer = setInterval(tick, 1000)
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
        report: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return { copy: reportText(), toast: zh ? '错误报告已复制，贴给作者就行' : 'Error report copied' }
        },
        'report-github': () => {
          const body = reportText().slice(0, 1200)
          const url = 'https://github.com/baibiao960/tripo.ai/issues/new?title=' +
            encodeURIComponent('插件错误报告') + '&body=' + encodeURIComponent(body)
          return { link: url }
        },
        repair: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          return repairState(zh)
        },
      },
    })

    // 设置面板：API Key、接口区域、3D 精度、面数上限
    ctx.dshGo.panel('tripo3d-settings', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          v: 2,
          type: 'stack',
          title: zh ? '3D 设置' : '3D Settings',
          children: [
            { type: 'text', text: { $: 'data.keyStatus' } },
            {
              type: 'form',
              label: zh ? '生成设置' : 'Generation',
              submit: 'save',
              submitLabel: zh ? '保存设置' : 'Save',
              children: [
                {
                  type: 'textField',
                  label: zh ? 'API Key（留空不修改）' : 'API Key (blank keeps it)',
                  bind: 'data.apiKey',
                  placeholder: 'tsk_...',
                  maxLength: 200,
                },
                {
                  type: 'select',
                  label: zh ? '模型版本' : 'Model',
                  bind: 'data.model',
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
                  options: [
                    { label: zh ? '海外' : 'Global', value: 'global' },
                    { label: zh ? '国内' : 'China', value: 'cn' },
                  ],
                },
                {
                  type: 'textField',
                  label: zh ? '面数上限（0=自适应）' : 'Face limit (0 = auto)',
                  bind: 'data.faceLimit',
                  placeholder: '0',
                  maxLength: 10,
                },
                { type: 'toggle', label: zh ? '生成贴图' : 'Texture', bind: 'data.texture' },
                { type: 'toggle', label: zh ? 'PBR 材质' : 'PBR', bind: 'data.pbr' },
              ],
            },
            { type: 'text', text: { $: 'data.noteText' }, tone: 'muted' },
            {
              type: 'actions',
              items: [{ label: zh ? '返回' : 'Back', action: 'back', icon: 'reply' }],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        const cfg = loadConfig()
        const key = readKey()
        emit({
          apiKey: '',
          quality: cfg.quality,
          region: cfg.region,
          model: cfg.model,
          texture: cfg.texture,
          pbr: cfg.pbr,
          faceLimit: String(cfg.faceLimit || 0),
          keyStatus: key ? (zh ? 'API Key 已配置' : 'API key is set') : (zh ? 'API Key 未配置，请在下方填写' : 'No API key yet — enter it below'),
          noteText: zh
            ? 'Key 只保存在手机本地 ~/.dsh/dsh-go/tripo-key.txt'
            : 'Key is stored only on this phone in ~/.dsh/dsh-go/tripo-key.txt',
        })
      },
      actions: {
        save: (scope, event) => {
          const zh = !String(event.locale).startsWith('en')
          const v = pickFormValues(event)
          const cfg = loadConfig()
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
          saveConfig({ quality, region, faceLimit, model, texture, pbr })
          const key = typeof v.apiKey === 'string' ? v.apiKey.trim() : ''
          if (key) writeKey(key)
          const hasKey = readKey().length > 0
          return {
            toast: zh ? '设置已保存' : 'Settings saved',
            patch: {
              apiKey: '',
              quality, region, model, texture, pbr,
              faceLimit: String(faceLimit || 0),
              keyStatus: hasKey ? (zh ? 'API Key 已配置' : 'API key is set') : (zh ? 'API Key 未配置，请在下方填写' : 'No API key yet — enter it below'),
            },
          }
        },
        back: () => ({ open: 'panel:tripo3d-panel' }),
      },
    })

    // 插件详情页里的「设置」入口：只放一个按钮，点了才进入设置面板
    ctx.dshGo.panel('tripo3d-plugin-settings', {
      view: (scope, caps) => {
        const zh = !String(caps.locale).startsWith('en')
        return {
          type: 'stack',
          title: zh ? '3D 设置' : '3D Settings',
          children: [
            { type: 'text', text: zh ? 'API Key、精度、接口、面数上限' : 'API key, quality, endpoint, face limit', tone: 'muted' },
            {
              type: 'actions',
              items: [{ label: zh ? '打开设置' : 'Open settings', action: 'open', style: 'primary', icon: 'wrench' }],
            },
          ],
        }
      },
      actions: {
        open: () => ({ open: 'panel:tripo3d-settings' }),
      },
    })
  })
}
