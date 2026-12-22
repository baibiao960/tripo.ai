// local-tripo3d web client: shows settings + live status/generation in the DSH Web plugin page.
// Format: lazy-CJS factory registered with the DSH client module loader (no build step).
(() => {
  window.__ModuleLoader__.load({
    id: 'local-tripo3d',
    factory: (require) => {
      var module = { exports: {} }
      var exports = module.exports
      var ReactMod = require('react')
      var React = ReactMod && ReactMod.default ? ReactMod.default : ReactMod
      var h = React.createElement

      var CSS = [
        '.lt3d-root{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:1.5;padding:6px 0;max-width:620px}',
        '.lt3d-title{font-weight:600;margin-top:4px}',
        '.lt3d-row{display:flex;align-items:center;gap:8px}',
        '.lt3d-label{width:110px;flex:none;opacity:.7}',
        '.lt3d-input{flex:1;min-width:0;padding:6px 8px;border:1px solid rgba(127,127,127,.35);border-radius:8px;background:rgba(127,127,127,.08);color:inherit;font:inherit}',
        '.lt3d-textarea{width:100%;resize:vertical}',
        '.lt3d-btn{padding:6px 12px;border:1px solid rgba(127,127,127,.35);border-radius:8px;background:rgba(127,127,127,.14);color:inherit;cursor:pointer;font:inherit}',
        '.lt3d-btn.primary{background:#2b6cff;border-color:#2b6cff;color:#fff}',
        '.lt3d-btn:disabled{opacity:.5;cursor:default}',
        '.lt3d-status{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:8px;background:rgba(127,127,127,.1)}',
        '.lt3d-msg{font-size:12px;opacity:.85;word-break:break-word}',
      ].join('')

      async function api(path, options) {
        var r = await fetch('/local-tripo3d/api/' + path, Object.assign({
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
        }, options || {}))
        var data = null
        try { data = await r.json() } catch (e) { data = null }
        if (!r.ok || (data && data.ok === false)) throw new Error((data && data.error) || ('HTTP ' + r.status))
        return data
      }

      function Panel() {
        var stPair = React.useState(null)
        var st = stPair[0], setSt = stPair[1]
        var fPair = React.useState({
          provider: 'free', apiKey: '', hfToken: '', model: 'v3.1-20260211', quality: 'standard',
          region: 'global', faceLimit: '0', texture: true, pbr: true,
        })
        var form = fPair[0], setForm = fPair[1]
        var mPair = React.useState('')
        var msg = mPair[0], setMsg = mPair[1]
        var bPair = React.useState(false)
        var busy = bPair[0], setBusy = bPair[1]
        var pPair = React.useState('')
        var prompt = pPair[0], setPrompt = pPair[1]
        var initRef = React.useRef(false)

        React.useEffect(function () {
          var alive = true
          async function load() {
            try {
              var s = await api('state')
              if (!alive) return
              setSt(s)
              if (!initRef.current && s.config) {
                initRef.current = true
                var c = s.config
                setForm(function (f) {
                  return Object.assign({}, f, {
                    provider: c.provider, model: c.model, quality: c.quality, region: c.region,
                    faceLimit: String(c.faceLimit || 0), texture: !!c.texture, pbr: !!c.pbr,
                  })
                })
              }
            } catch (e) {
              if (alive && !initRef.current) setMsg('读取状态失败：' + e.message)
            }
          }
          load()
          var id = setInterval(load, 800)
          return function () { alive = false; clearInterval(id) }
        }, [])

        function setField(name) {
          return function (e) {
            var v = e.target.type === 'checkbox' ? e.target.checked : e.target.value
            setForm(function (f) {
              var n = Object.assign({}, f)
              n[name] = v
              return n
            })
          }
        }

        function run(label, fn) {
          setBusy(true)
          setMsg('')
          Promise.resolve().then(fn).catch(function (e) {
            setMsg(label + '失败：' + e.message)
          }).then(function () { setBusy(false) })
        }

        function save() {
          run('保存', async function () {
            await api('save', { method: 'POST', body: JSON.stringify(form) })
            setForm(function (f) { return Object.assign({}, f, { apiKey: '', hfToken: '' }) })
            setMsg('设置已保存')
          })
        }
        function test() {
          run('检测', async function () {
            var r = await api('test', { method: 'POST', body: '{}' })
            setMsg(r.text || (r.ok ? '连接正常' : '连接失败'))
          })
        }
        function generate() {
          run('提交', async function () {
            await api('generate', { method: 'POST', body: JSON.stringify({ prompt: prompt }) })
            setMsg('已提交，正在生成…')
          })
        }
        function download() {
          run('下载', async function () {
            await api('download', { method: 'POST', body: '{}' })
            setMsg('开始下载模型')
          })
        }

        function row(label, input, key) {
          return h('div', { className: 'lt3d-row', key: key },
            h('span', { className: 'lt3d-label' }, label), input)
        }
        function sel(name, options) {
          return h('select', { className: 'lt3d-input', value: form[name], onChange: setField(name) },
            options.map(function (o) { return h('option', { key: o[0], value: o[0] }, o[1]) }))
        }
        function text(name, placeholder, type) {
          return h('input', {
            className: 'lt3d-input', type: type || 'text', value: form[name],
            placeholder: placeholder || '', onChange: setField(name),
          })
        }
        function check(name) {
          return h('input', { type: 'checkbox', checked: !!form[name], onChange: setField(name) })
        }

        if (!st) {
          return h('div', { className: 'lt3d-root' },
            h('style', null, CSS),
            h('div', { className: 'lt3d-msg' }, '正在读取 3D 插件状态…'))
        }

        var running = st.status === 'running' || st.status === 'submitting'
        var statusLine = '状态：' + (st.statusText || st.status) + (st.status === 'running' ? ' ' + (st.progress || 0) + '%' : '')

        return h('div', { className: 'lt3d-root' }, [
          h('style', { key: 'css' }, CSS),
          h('div', { key: 'title', className: 'lt3d-title' }, '3D 生成 · 网页设置'),
          row('生成服务', sel('provider', [['free', '免费 Shap-E（默认，无需 Key）'], ['tripo', '付费 Tripo']]), 'provider'),
          row('Tripo API Key', text('apiKey', st.config.hasKey ? '已配置；留空不修改' : 'tsk_...（不是 tcli_ Client ID）', 'password'), 'key'),
          row('HF Token', text('hfToken', st.config.hasHf ? '已配置；留空不修改' : 'hf_...（可选，免费模式）', 'password'), 'hf'),
          row('模型版本', sel('model', [['v3.1-20260211', 'v3.1（推荐）'], ['v3.0-20250812', 'v3.0（稳定）'], ['v3.5-20261108', 'v3.5（预览）']]), 'model'),
          row('3D 精度', sel('quality', [['standard', '标准'], ['detailed', '精细'], ['extreme', '极致']]), 'quality'),
          row('接口', sel('region', [['global', '海外'], ['cn', '国内']]), 'region'),
          row('面数上限', text('faceLimit', '0=自适应'), 'face'),
          row('生成贴图', check('texture'), 'tex'),
          row('PBR 材质', check('pbr'), 'pbr'),
          h('div', { key: 'btns', className: 'lt3d-row' }, [
            h('button', { key: 'save', className: 'lt3d-btn primary', disabled: busy, onClick: save }, '保存设置'),
            h('button', { key: 'test', className: 'lt3d-btn', disabled: busy, onClick: test }, '检测连接'),
          ]),
          h('div', { key: 'status', className: 'lt3d-status' }, [
            h('div', { key: 's' }, statusLine),
            st.hintText ? h('div', { key: 'h', className: 'lt3d-msg' }, st.hintText) : null,
            st.error ? h('div', { key: 'e', className: 'lt3d-msg' }, '错误：' + st.error) : null,
            st.saved ? h('div', { key: 'p', className: 'lt3d-msg' }, '已保存：' + st.saved) : null,
          ]),
          msg ? h('div', { key: 'msg', className: 'lt3d-msg' }, msg) : null,
          h('div', { key: 'gtitle', className: 'lt3d-title' }, '生成 3D 模型'),
          h('textarea', {
            key: 'prompt', className: 'lt3d-input lt3d-textarea', rows: 2,
            placeholder: '写一句描述，例如：一只可爱的卡通猫', value: prompt,
            onChange: function (e) { setPrompt(e.target.value) },
          }),
          h('div', { key: 'gbtns', className: 'lt3d-row' }, [
            h('button', { key: 'gen', className: 'lt3d-btn primary', disabled: busy || running, onClick: generate }, running ? '生成中…' : '生成 3D 模型'),
            st.modelReady ? h('button', { key: 'dl', className: 'lt3d-btn', disabled: busy || st.downloading, onClick: download }, st.downloading ? ('下载中 ' + (st.downloadPct || 0) + '%') : '下载模型') : null,
          ]),
        ])
      }

      function apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', function () {
          return ctx.slots.register({
            name: 'plugins.bundle.config',
            key: 'local-tripo3d',
            inject: function () { return {} },
          }, Panel)
        })
        // Older DSH Web hosts (e.g. DSH 0.2.1) don't have plugins.bundle.config:
        // expose the same page as a Settings section so it stays reachable.
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'local-tripo3d-settings',
            order: 90,
            label: function () { return '3D 生成' },
            inject: function () { return {} },
          }, Panel)
        })
      }

      module.exports = { name: 'local-tripo3d-client', inject: ['slots'], apply: apply }
      return module.exports
    },
  })
})();
