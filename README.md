# local-tripo3d

给 dsh-go 手机 App 用的本地插件：**可以让 AI 生成 3D 模型**。输入框上方有「生成3D」按钮和进度状态条，
把一段文字变成 GLB 模型（支持付费 Tripo API 和免费 Shap-E，免费模式不用 Key）。

## 功能

- 输入框上方胶囊按钮「生成3D」：读取输入框里的描述，提交 Tripo 文生 3D 任务（不会自动发送对话）
- 状态条：显示任务进度（生成中 xx% / 完成 / 失败）
- 面板：查看状态、描述、任务号，下载模型（GLB）和预览图（WebP）到
  `/sdcard/Download/DSH-Go/tripo/`
- 设置面板：可以填 API Key、选模型版本（v3.1 / v3.0 / v3.5）、接口（海外 / 国内）、
  3D 精度（标准 / 精细 / 极致）、面数上限（0 = 自适应）、贴图 / PBR 开关；
  也可在 `全部功能` 里直接打开「3D 设置」
- 主面板的「软件下载」按钮：打开 Tripo 官方 App 下载页（https://www.tripo3d.ai/tripo-app）
- 所有按钮点击都会立即有反馈：生成按钮立刻弹「正在提交」并进入状态条进度；检测 2.4 秒内返回结果；
  操作失败会在状态条 / 面板提示里显示（不会无声卡住）
- 设置面板的「检测已保存服务」按钮：Tripo 实际查余额接口，按可用余额（余额 − 冻结）判断，
  有可用余额显示「连接成功」，为 0 显示「余额为零，无法生成」；免费 Shap-E 不需要 Key，选好直接生成即可
- `software/` 目录：单独存放的 v2rayNG arm64-v8a 安装包（来源与校验值见 `software/README.md`）
- 独立的「错误报告」面板（主面板的「错误报告」按钮、插件详情入口的「错误报告」按钮，或「全部功能」里打开）：显示版本、服务、状态、
  最近错误和错误记录列表；可复制报告、发到 GitHub issue、一键修复、返回
- 主面板的「停止等待」中断本地轮询（服务端任务可能仍在跑）；
  「一键修复」重置卡住的状态、清掉残缺 .part 文件、重写无效配置

## 安装

插件目录放到 `$DSH_HOME/dsh-go/plugins/local-tripo3d`（默认 `~/.dsh/dsh-go/plugins/`），然后：

```sh
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/local-tripo3d"
```

装好后在 dsh-go 的输入框上方能看到「生成3D」按钮；第一次点按会请求一次读取输入框文字。
如果没出现，在 App 的「引擎」页重启引擎。

## 免费模式（Shap-E，不用 Key）

设置面板里把「生成服务」选成 **Shap-E（免费，无需 Key）**，保存后直接输入框写描述点「生成3D」就行。
它调用 Hugging Face 公开的 Shap-E 演示接口（hysts/Shap-E 的 Gradio API），不用注册、不用 Key。

限制：公开演示空间可能会排队/限流，画质是草稿级，生成完给的是 GLB 文件；这个模式下 Tripo 的模型版本 /
精度 / 贴图 / 面数设置不生效。免费 GLB 下载后会自动补上默认材质（双面渲染）和顶点法线，避免在查看器里缺材质看不见。

匿名 ZeroGPU 额度用完时会提示「免费额度已用完」：换一个 VPN 节点，或在设置里填一个免费的 Hugging Face Token
（在 https://huggingface.co/settings/tokens 创建，存在 `~/.dsh/dsh-go/hf-token.txt`，可选）可继续生成。

「检测已保存服务」最长会等 25 秒（慢网络不会误报超时），期间按钮显示「检测中…」，结果会显示在设置页。

设置面板底部还有直达按钮：**国外官网** https://www.tripo3d.ai 、**国内官网** https://www.tripo3d.com 。

界面里的主面板「服务」行、设置页顶部「当前服务」、检测结果都会明确标注
**付费 Tripo** 或 **免费 Shap-E**；检测按钮只检测已保存的服务（改了设置先保存再检测）。

## API Key（不会写进仓库）

Key 不写进插件代码。在设置面板里填的 Key 会保存在手机本地 `$DSH_HOME/dsh-go/tripo-key.txt`（权限 600），
读取顺序：

1. 环境变量 `TRIPO_API_KEY`
2. `$DSH_HOME/dsh-go/tripo-key.txt`

不会去读其他渠道 / 其他插件的凭据。

检测和生成都用这里读到的 Key：没在设置里保存过 Key 时，检测会直接显示「Tripo Key 未配置」。

默认使用 Tripo 海外接口 `https://openapi.tripo3d.ai/v3`；
设置环境变量 `TRIPO_REGION=cn` 可切到国内接口 `https://openapi.tripo3d.com/v3`。

模型默认 `v3.1-20260211`（可在 `lib/index.js` 顶部的 `MODEL` 修改）。

## 开发检查

```sh
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" "$DSH_HOME/dsh-go/plugins/local-tripo3d" --load --lang zh
```

修改 `lib/` 里的代码后，需要在 App 的「引擎」页重启引擎才生效。

## 文件

- `package.json` — 插件清单（dsh-go 原生界面声明）
- `cordis.patch.yml` — DSH 组合补丁
- `lib/index.js` — 插件逻辑（调用 Tripo API、状态条、面板）
- `README.md`

## 许可

MIT


## 版本约定

每次更新插件都提升一次 `package.json` 的 `version`（如 0.2.0 → 0.2.1），错误报告和设置页会显示当前版本。

- **Key 填一次并保存后就会一直记住**，下次不用重新填；留空保存表示不修改当前 Key。
- 下拉、开关类设置改动后会**立即保存并生效**，同时弹出提示；API Key / HF Token / 面数上限填完点「保存设置」（面数上限改动也会即时生效）。
- 插件底层异常会统一捕获，记录在「错误报告」里（含简要堆栈），方便反馈。
- 防护：配置/Key 原子写入（600 权限）、Tripo Key 必须以 `tsk_` 开头、下载仅允许公网 https、模型 1GB/预览 30MB 上限、校验 GLB 魔数、路径约束、错误日志自动脱敏。
- 进度实时刷新：生成任务立即查询并每 1.5 秒轮询，状态条/主面板每 0.5 秒刷新；设置页新增「检查更新」按钮，可对比 npm 最新版本。
- **网页版 DSH（Web Harness）支持**：插件详情页会出现「3D 生成 · 网页设置」（client.js），可直接改服务/Key/模型/精度/接口/面数/贴图/PBR，并实时显示状态与进度，页面里也能直接填描述生成和下载模型。
- **默认生成服务为免费 Shap-E**（未保存过配置时）；在设置里切换为付费 Tripo 即可用 Key。
- DSH Go App 的插件详情页也支持设置项（settings.items）：生成服务下拉（免费/付费）+ 3D 设置 / 3D 生成 / 错误报告入口，副标题实时显示状态（生成中 %、错误条数等）。
