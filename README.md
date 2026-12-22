# dsh-dsml-guard

> 专治 DSML 泄漏：把模型漏进正文的标记抹掉，并在「这一轮其实什么都没产出」或「上游临时失败」时自动补一条 **继续**。
> 只在**发「继续」能真正解决**时续跑（单次回复 token 到顶、空响应/流中断/5xx、被误分类成坏请求的网络抖动）；
> 余额、额度、鉴权、上下文总体超限这类发继续只会再报错的，一律不动。默认连续 3 次失败后停发。
> 与 DSH 自带「重试策略」重叠的四个码默认交给宿主重试，插件不重复打（见「与 DSH 自带重试策略的分工」）。
> 0.1.11 起还管第三条通道：模型把宿主每步注入的上下文、或自己刚发起的工具参数复述回正文时，直接从正文删掉
> （这两种在别处都已有权威记录），见「①d 上下文回显处理」。
> 0.1.13 起管第四条通道：上游漏掉 `｜｜DSML｜｜` 标记、直接把工具调用 XML 写进正文时，原样包进代码围栏留在正文，
> 见「①e 裸工具调用 XML 包围栏」。
> 0.1.14 起管第五条通道：上游擅自输出内部上下文压缩摘要（`<summary>## 1. Primary Request and Intent …</summary>`）
> 或整段多文字混杂/含 placeholder token 的严重乱码时，整段清掉并在这一轮没有产出时补发「继续」，
> 见「①f 内部摘要泄露与严重乱码」。

**当前版本：0.1.14**（2026-12-22）。
插件市场（awesome-dsh-plugin / dshmarket）收录的是仓库 URL、版本从 npm 自动刷新，无需在条目里写版本号。

## 为什么需要它

本机实测（2026-10-28，扫 245 个 v4 会话 / 1.5 GB 文本）：

| 事实 | 读数 |
| --- | --- |
| 真实泄漏 | 28 次，全部来自 `deepseek-v4.1-flash` 第三方直连（beichen 18 / beichen-ds 9 / aiaaa 1） |
| 泄漏那一轮的 `turn/end` | **一律 `{"kind":"completed"}`** —— 宿主认为正常结束 |
| `invoke-block` 形态（整段调用写进正文） | 12 次，泄漏前正文中位数 **1 个字符**，同消息 tool-call 块 **0 个** |
| `tail-close` 形态（只有结尾闭合标签） | 17 次，泄漏前正文中位数 **755 字符**，答案是完整的 |

两条直接推论：

1. 市场里的 `dsh-auto-continue` **永远触发不了这种情况** —— 它只认 `kind === 'error'` 且错误码在白名单里，而这里是 `completed`。
2. 市面上唯一那个清洗插件（`@goodandready/dsh-dsml-artifact-guard`）的正则写死**单竖线** `｜DSML｜`，
   而真实流量是**双竖线** `｜｜DSML｜｜`。实测：双竖线样本 38/38、62/62、44/44 字符**原样放行**，
   只有单竖线样本被清（69 → 15）。所以它对本机这条链路等于没装。

## 它做什么

**① 清洗**（`llm/stream` 钩子，只改显示，不动请求）

认三种竖线写法：`｜｜DSML｜｜`（实测主流）、`｜DSML｜`、`||DSML||`。处理四种残渣：

- 完整 `invoke` / `tool_calls` 块 → **包进 `text` 代码围栏留在正文**（0.1.9 起；见下面 ①a，
  0.1.8 及更早是整块摘掉，会丢内容）；
- 结尾连缀的闭合标签 → 摘掉；
- 孤立的外层包裹残片 `<｜｜DSML｜｜ calls>` → 摘掉；
- 光头标记 `<｜｜DSML｜｜>`（后面没有标签名）→ 摘掉。

**①a DSML 包围栏**（`dsmlToFence`，0.1.9 起，默认开）

整段工具调用漏进正文时，不再整段删掉，改为**原样包进 ```text 围栏留在正文**：

```
```text
<｜｜DSML｜｜ tool_calls><｜｜DSML｜｜ invoke name="pwsh">…</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>
```
```

**为什么改**（用户实测，m02746）：删掉会让那一轮**白跑**。宿主 `dsh-agent-loop/src/agent.ts`
组装完 assistant 消息后走 `const toolCalls = message.content.filter(b => b.type === 'tool-call'); if (toolCalls.length === 0) return { kind: 'completed' }`
—— 整段调用进了正文就既没有工具可执行、也没有正文可看，这一轮看起来像「会话停了」。
而空 text block 并不会弄坏历史：`dsh-llm-deepseek/src/serialize.ts` 对 `text.length === 0`
的块直接 `return []`，对空消息 `continue`。所以包围栏是安全且更好的选择：内容不丢、
`track.block` 仍为 true、「这一轮没真发过 tool-call → 补发继续」的兜底照旧触发。

代价对照（本机实测）：全库 45 个含 DSML 的 text 块里 12 个是真工具调用，旧行为**9 个被清空、
共丢 8809 字符**，其中一例是 6364 字的完整 `round5-brief.md` 文件内容。关掉开关回到旧行为。

**代码围栏 ``` 与行内 `code` 里一律不动** —— 那是人在讨论语法，删了才是坏事。

**清洗作用于「落历史的那条路径」，不只是屏幕。** 这一点是承重的：

- 适配器在 `finish` 前发 `block-end`，它携带的是**完整 block 全文**；
- 真实存档实证（2026-10-29）：4/4 条脏消息的落盘正文与 `block-end.text` **逐字节相等**，
  与 `text-delta` 拼接**不相等**；
- 所以只在 `text-delta` 上清洗 = 屏幕干净、历史仍脏 → 下一轮又把标记喂回上游。
  插件在 `block-end` 上把文本块替换成「实际发出去的内容」，让 **历史 = 屏幕**。

这条就是「上下文污染」的断点：**新会话从第一轮起，历史里不会再留下标记。**

**①b THINKING 归位**（`thinkingToReasoning`，0.1.6 起，默认开）

上游偶尔把**思考内容漏进正文**：正文里出现 `<thinking>**Build still running**</thinking>`
这类标签文字。本机 728 条 assistant 消息里有 135 条这样，形态分布：

| 形态 | 数量 |
| --- | --- |
| 成对闭合 `<thinking>…</thinking>` | 86 |
| **没有闭合** `<thinking>…`（生成被截断） | 42 |
| 双开双闭 | 6 |
| 一开双闭 / 孤立多余闭合标签 | 2 |

- 117 条标签在块首、18 条在中间；93 条有闭合标签里只有 9 条闭标签后面还跟着正文。
- **`reasoning` 块本身就是 DSH 的原生类型**（同一批消息里有 464 个干净的 reasoning 块），
  客户端有专门的折叠渲染器 `ReasoningRow.tsx`。

**为什么是「改块类型」而不是「补标签」**：DSH 不认识 `<thinking>` 这个语法，正文里补全
`</thinking>` 之后它依然只是一段字面文字，照原样显示、照原样回灌下一轮上下文 —— 补标签
不产生任何效果。真能让它变成「思考」的通道是 `block-end` 携带的 `block.type`：
`BlockAssembler.push()` 里 `case 'block-end'` 是「首次 close 生效、以 `chunk.block` 为准」，
而 `agent-loop` 的 `for await (const chunk of stream) live.push(chunk)` 正是插件
`llm/stream` yield 出去的东西。所以做的是**把这段文字从 text 块搬到 reasoning 块**。

具体行为：

- 流式阶段用一个「闸门」把思考段截下，不让它先以正文形式闪一下；`text-delta` 只放行正文。
- `block-end` 时按标签把整块切成「正文 / 思考」片段，思考片用新建 index（`100000+n`）
  落成 `{type:'reasoning', text}` 块；正文片沿用原 index。客户端 `assistant.ts` 里
  `blocks` 是稀疏数组（`readonly (AssistantBlock | undefined)[]`，注释「Missing indices are
  invisible」），乱序新增块是安全的。
- **未闭合的按「到块尾都是思考」处理** —— 上游被截断时就是这个形态。
- 正文里**孤立多出来的 `</thinking>`**（开标签被上游丢了）直接抹掉，不当思考。
- **代码区里的标签不动**：围栏块与行内 `code` 里出现的 `<think>` 一律当正文原样保留。
  这条不是洁癖 —— 全库 22471 个真实 text 块里有 7 个是在**讨论这个标签本身**
  （「a stray 8-byte `` `<think>` `` discards a completed 11.7k-token generation, ~2×/day」），
  旧逻辑会把标签后面的正文整段搬进 reasoning 块，实测两个最严重的分别误搬 **2083 字**（seq=738）
  和 **2616 字**（seq=164）。判据在 `codeRanges(text)` 里，按 CommonMark 的围栏规则配对，
  行内反引号以「同等长度成对 + 空行断段」收口。
- 代价：块数变化会让 `replayState` 的块签名对不上，该条消息失去「回放保真」元数据
  （`assembled()` 里 `if (envelope.blocks.length !== all.length) return { blocks, replay: undefined }`，
  以及 `validateReplay` 的 `block count mismatch` → `onDegrade`）。实测 728 条里已有 45 条
  本来就没有 `replayState`，这不影响对话本身。

关掉这个开关（设置页「THINKING 归位」）就回到 0.1.5 的行为：标签文字原样留在正文里。

**①c 代码泄露包围栏**（`codeLeakFence`，0.1.7 起，默认开）

上游有时会**把要执行的命令或补丁念进正文**，而不是真的发起 `pwsh` / `apply_patch` 调用。
问题会话 `session-26470037…` 里实测到三段（都是 text 块，且在任何 `tool-call` 的
`arguments` 里都**找不到** —— 也就是说命令从未被执行）：

| seq | 形态 | 长度 |
| --- | --- | --- |
| 3141 | `$ffmpeg='…ffmpeg.exe'; $dir='…'; foreach($f in @('S01_remade_1080p.mp4',…)){…}` | 415 |
| 3316 | `$blender='…blender.exe'; $blend='…blend'; $script=@' import bpy … '@; & $blender …` | 576 |
| 2675 | `*** Begin Patch / *** Add File: …motion_v02.py / +…`（28 行 `+`，含 `S01 = [...]` 参数表） | 8113 |

处理方式：**内容一字不改，只包一层 markdown 代码围栏**（`powershell` / `diff`），让它显示成
代码块而不是一段散文。

为什么不是「转成真 tool-call 让 DSH 执行」：`agent-loop` 的顺序是先
`createAssistantMessage({ content: live.blocks() })`，**之后**才
`message.content.filter(block => block.type === 'tool-call')` 去执行。插件在 `llm/stream`
里注入的 tool-call 块会进 `live.blocks()`，因此**会被真的执行** —— 那等于替模型执行它并没有
发起的命令（改文件、跑渲染），副作用不可逆。所以只做显示层归位。

判据刻意收得很紧（块级、起点锚定）：`^\$\w+\s*=` 且同时出现 `& '…'` / `foreach(` /
`Join-Path` / `Test-Path` / `Write-Output` 之一，或整段 `*** Begin Patch … *** End Patch`。
本会话 233 个 text 块里只命中 3 个（就是上表三条），**零误伤** —— 正常的 markdown 围栏、
行内 `$变量`、`+ 列表项` 都不动。

关闭开关（设置页「代码泄露包围栏」）即完全跳过这一步。

**①d 上下文回显处理**（`contextEchoGuard`，0.1.11 起，默认开）

前两条通道都建立在「上游吐出了 DSML 标记 / 以 `$var=` 开头的命令」上。但 `session-553cd20e…`
里还有一种前置条件完全不同的泄露：**上游把宿主每步注入的上下文、或自己刚发起的工具参数
原样复述进正文**。这类文本里没有任何标记，也不以 `$var=` 开头 —— 旧通道对它一个字节都不动，
用户看到的正文就是「没生效」。

2026-12-07 在 462 个 v4 会话 / 30,589 个 assistant text 块上全量扫描，实测 8 例，全在一个会话：

| seq | 形态 | 长度 | 处理 |
| --- | --- | --- | --- |
| 1537 | ` \nElapsed since the preceding step context: 1m 33s.` | 51 | 删 |
| 1563 | `This assistant turn started at 2026-12-05T18:55:18+08:00 and lasts 5 minutes 13 seconds so far.` | 98 | 删 |
| 1573 | ` Last user message: “继续”` + 整段上一轮摘要 | 1032 | 删 |
| 9335 | `Time sampled while preparing turn 68, step 40: …` + `[指南] 你正在长会话中…` | 172 | 删 |
| 3151 | `Time sampled while preparing turn 8, step 8: …` | 86 | 删 |
| 1401 | `description: \`…\`` + `command: \`$env:…\`` + `workdir:` + `stdout:`/`stderr:`/`result:` | 959 | 删 |
| 605 | ` เงินฟรี.**Checking rendered variants**` | 40 | 切前缀，留 `**Checking rendered variants**` |
| 386 | ` Proceeding.` | 12 | 删 |

判断依据：这些字符串是**宿主注入**的，不是模型产出的证据 —— 同一会话里 `This assistant turn
started at` / `Elapsed since the preceding step context` / `Last user message:` 也以
`source.kind='time-context'` 的 user 消息出现 48 次，而 31 条真实用户消息里 0 条含它们。

三类处理策略（见 `detectContextEcho` 上方注释）：

- **删**：宿主上下文回显。这是注入内容的逐字复制，删掉不丢任何模型产出；留着反而把上一轮
  摘要再喂回上游 —— 这正是「上下文被污染」的机制。
- **删**：工具参数回显。这 959 字是**上一次工具调用的参数**，真正的调用记录在 tool-call 块里
  （对用户可见、可复制），正文再念一遍纯属重复。曾经想过「包围栏留着」，但那仍然让它留在
  正文里，与「这些内容不该出现在正文」的诉求相反。
- **切前缀**：外文广告词。`เงินฟรี.**Checking rendered variants**` 前半截是注入垃圾、后半截
  是模型真写的进度标题，整块删会误删正文，所以只切掉开头那串外文与标点（**不吃 `*`/`_`**，
  否则 `**…**` 会被吃掉半个星号）。

判据刻意收得很窄（全部锚定**块首**）：① 五条宿主标记字面量；② 块首是 `description:`/`command:`/
`workdir:`/`stdout:`/`stderr:` 且块内至少两个参数行；③ 整块只有一个续写类填充词
（`Proceeding.` / `Continuing.` 等，`Approved.` / `Done.` 不在此列）；④ 不含中日韩文字 + 短块 +
含泰/高棉/阿拉伯/天城文。**「短块 + 无中文」单独不构成判据** —— 该组合在本机命中 64 例，
全是 `Now let me read the core documents.` 这类合法过渡句，所以退回去按具体形态判。

关闭开关（设置页「上下文回显处理」）即完全跳过这一步。

**①e 裸工具调用 XML 包围栏**（`bareToolCallGuard`，0.1.13 起，默认开）

上游有时会把工具调用写进正文，却**漏掉了 `｜｜DSML｜｜` 标记**，只剩下工具名 + 参数对 + `</tool_call>`：

| 会话 | seq | 形态 | 长度 |
| --- | --- | --- | --- |
| `session-45af89d1…` | 1464 | `<edit<arg_key>file_path</arg_key><arg_value>…</arg_value>…</tool_call>` | 527 |
| `session-45af89d1…` | 2061 | `<read_image<arg_key>file_path</arg_key><arg_value>C:\…\5cce….png</arg_value></tool_call>` | 176 |

两条都既没有 `｜｜DSML｜｜` 标记、也不以 `$var=` 开头、更不是上下文回显 —— 之前四条通道
对它一个字节都不动。2026-12-17 全库 466 会话 / 11,777 个 assistant text 块扫描实测 2 例
（就是上表两条），另 1 例是本次对话里讨论这段 XML 的正文，被代码区判据正确排除，零误伤。

处理方式与 0.1.9 的 DSML 整段调用一致：**内容一字不改、不伪造成 tool-call（绝不执行）**，
原样包进 ```text 围栏留在正文；流式阶段由闸门压住，原始 XML 不会先以正文闪一下；
同时记 `block`，让「这一轮没真发过 tool-call → 补发继续」的兜底照旧生效。

判据收得很窄：必须在代码区（围栏 / 行内反引号）之外，出现工具名紧接 `<arg_key>`（或
`<tool_call>` / `<function_call>` 包裹），且同时有 `<arg_key>…</arg_key>` 与
`<arg_value>…</arg_value>` 参数对。正常讨论 XML 语法、HTML 标签、只提工具名都不会命中。

关闭开关（设置页「裸工具调用 XML 包围栏」）即完全跳过这一步。

**①f 内部摘要泄露与严重乱码**（`summaryLeakGuard` / `garbledTextGuard`，0.1.14 起，默认开）

触发场景：`session-97e1163a…` 先出现整段乱码，下一轮上游又把内部上下文压缩摘要当正文吐了出来：

- **内部摘要泄露**：正文里出现 `<summary>…</summary>`，内部是 `## 1. Primary Request and Intent` /
  `1. **主要请求和意图：**` 这类压缩摘要小节。2026-12-22 全库 522 会话 / 11,892 个 assistant text 块
  实测 5 例，**没有任何一条用户消息要求过它** —— 全是上游擅自输出，且会污染下一轮历史。
  处理：整段删除（不包围栏，摘要不是给用户的正文）；流式阶段块首是 `<summary>` 时由闸门压住不外发；
  删掉后若这一轮没真发过 tool-call，补发「继续」。代码围栏/行内反引号里讨论 `<summary>` 的正文不误伤。
- **严重乱码**：正文里混入 ≥3 种非汉字非拉丁文字（俄语/阿拉伯语/希伯来语/日语/韩语/希腊语/泰语等，
  ≥6 个外文字符），或出现 `<|place_holder…|>` / `<｜place▁holder…｜>` 占位符 token。
  实测样本 `session-97e1163a` turn4 seq5686（7 种文字、82 个外文字符、7 个占位符）。
  处理：整块丢弃；代码区（围栏/行内反引号）里的内容不判；单个 U+FFFD（`如���：`）不触发，避免误删正常回复。

两者命中都会记 `leak` 并置 `dropped`，让 `decideContinue` 在这一轮没发过 tool-call 时补发「继续」；
设置页开关「内部摘要泄露处理」「严重乱码丢弃」可单独关闭。

### 关于「越漏越多」：本机数据不支持这个假设

2026-10-29 在 245 个会话 / 1.5 GB 文本上量过：

| 量测 | 读数 |
| --- | --- |
| 同一会话前半段 vs 后半段泄漏率 | 0.2% → 0.3%（几乎无差别） |
| 此前已漏 0 次 → 下一轮再漏 | 11/7855 = **0.1%** |
| 此前已漏 1 次 → 下一轮再漏 | 4/4356 = **0.1%** |
| 此前已漏 2 次 → 下一轮再漏 | 4/91 = 4.4%（样本仅 91，不足以支撑） |
| 输入 token 200k 以上 | 泄漏 0/428 = **0%**（泄漏全集中在 0–50k：27/71872） |

也就是说：**泄漏率不随会话长度上升，也不随历史泄漏次数上升**。它更像一次独立的上游行为
抖动（上游偶尔漏写 `<｜DSML｜｜ tool_calls>` 包裹，vLLM 侧 [#55954](https://github.com/vllm-project/vllm/pull/55954)
已修、Rust 前端 [#58057](https://github.com/vllm-project/vllm/pull/58057) 仍未修）。

**但「污染」这件事在机制上真实存在** —— 不是因为泄漏率会升高，而是因为脏标记一旦落进历史，
就会每轮被重新发给上游，模型看到「我过去的思考里全是标记」这个形状，本机实测出现过它
把工作笔记写成正文（#147 那类）。`block-end` 清洗从源头堵住了这个路径。

### 存量脏历史（29 条 / 29,442 字符）

插件只对**新产生的**回合生效。已有存档里仍有 29 条脏消息（分布在 11 个会话，最大一条 18,395 字符）。
它们不影响新会话，但**如果你继续用那几个旧会话，脏历史还会被发出去**。三种处置：

1. **最省事**：在旧会话里跑一次 `/compact`，压缩会把脏段落折叠成摘要（摘要由模型写，不带标记）；
2. **手动**：新建会话接着干活，旧会话只作查阅；
3. **批量清洗存档**：写个脚本解码 v4 存档、就地重写那几条脏消息 —— 但那是改历史，
   需要单独确认后再做（本插件当前**不**提供这个动作）。


**② 续跑**（`session/event` 的 `turn/end`，通过 `agent.followup()` 补消息）

只在这几种情况下补「继续」：

- `invoke-block` 泄漏 **且** 这一轮没有发出过任何 `tool-call-delta` → 调用确实丢了，一轮没产出；
- `tail-close` 泄漏 **且** 正文短于 `tailCloseMinChars`（默认 80 字符）→ 视为没产出；
- `turn/end.reason.kind === 'max-tokens'`：**单次回复输出 token 到顶**（不是上下文超限），继续能接着写；
- `turn/end` 错误码属于可重试集：`TIMEOUT` / `TRANSPORT` / `SERVER` / `MALFORMED_RESPONSE` /
  `PI_AI_ERROR` / `UNKNOWN` / `EMPTY_RESPONSE` / `STREAM_CLOSED` / `NETWORK_ERROR`；
- 兜底码（`INVALID_REQUEST` / `CLIENT_ERROR` / `PI_AI_ERROR` / `UNKNOWN` 等）**报文**里是
  `i/o timeout` / `read tcp` / `stream interrupted` 这类本机/上游网络波动时，按报文推翻顶层分类续跑
  （本机实测大量 `INVALID_REQUEST` 其实是 `read tcp … i/o timeout`）。

**不续跑**（发继续也会照样报错，浪费一次往返）：

`QUOTA`、`QUOTA_EXCEEDED`、`ACCOUNT_QUOTA`、`RATE_LIMIT`、`AUTH`、`MISSING_CREDENTIAL`、
`CONTEXT_WINDOW_EXCEEDED`、`UNKNOWN_MODEL`、`HTTP_413`、`CLIENT_ERROR`、`INVALID_REQUEST`；
以及 `aborted` / `interrupted`（用户自己按了停，不该替他续）。
兜底码报文里是「未配置凭据 / 请先登录 / 无此模型 / 余额不足」时按报文否决。
明确永久码（额度/鉴权/上下文/体积）按码否决、信任码本身，不被报文里的网络措辞带偏。

> **0.1.8 起的两处例外**：`AUTH` 与 `INVALID_REQUEST` 仍留在 `neverCodes`（默认不续），
> 但在设置页留了勾选框，**勾上就允许越过 `neverCodes`**。依据是本机 459 个会话的实测续跑率：
>
> | 错误码 | 出错次数 | 之后补过「继续」 | 续后真出内容 | 续后跑完整轮 |
> | --- | --- | --- | --- | --- |
> | `AUTH` | 44 | 13 | 10 | **7** |
> | `INVALID_REQUEST` | 89 | 54 | 34 | **20** |
>
> `AUTH` 有效是因为「换了密钥/充值之后再发继续」确实能接着干；`INVALID_REQUEST` 有效是因为
> 它有大量本机 `read tcp … i/o timeout` 被误分类成 400。其余 `neverCodes`（`QUOTA` /
> `CONTEXT_WINDOW_EXCEEDED` / `MISSING_CREDENTIAL` …）没有这个例外，勾了也照样拦下。

还有两道闸：

- **同一会话连续续跑上限** `maxConsecutive`（默认 **3**，夹在 1–100）：连续 3 次「失败 → 继续」后不再发；
  **中间只要有一次正常回复就清零重算**（`失败-继续-正常回复-失败-继续-失败-继续-失败` 到这里只算 2 次，仍会继续发）。
  不续跑的永久错误不算正常回复、不打断连续链，计数保持不变；
- **用户一说话就清空**：你手动发消息会取消待发的续跑并把计数归零（插件自己补的那条不算干预）。

## 适用版本

| 项 | 要求 | 说明 |
| --- | --- | --- |
| DeepSeek Harness | **`>=0.2.1-rc.2 <0.4.0-0`** | 实测于 `0.2.1-rc.3`（Windows，Electron 桌面端）。用到的两个钩子 `llm/stream`、`session/event` 与 `agent.followup()` 均在该区间内的宿主上存在；0.3.x 上界已放开（见 changelog 的 0.1.12 前一条）。 |
| Node.js | **`>=20`** | 只在用了 `crypto.randomUUID()`、`AsyncIterator` 这类标准 API，没有原生依赖。 |
| 运行平台 | **不限** | 纯宿主插件，无浏览器端代码、无二进制、无构建脚本。 |
| 模型 | **不限**，但问题主要出现在第三方直连的 `deepseek-v4.1-flash` | 本机 28 次泄漏全部来自这条链路；官方通道未观察到。 |

> `0.2.0` 及更早的宿主没有实测过，`engines.dsh` 因此从 `0.2.1-rc.2` 起算。
> 装到范围外的宿主上，DSH 会在安装时按 `engines` 直接拒绝。

## 安装

**给别人装，就这一条**（从 npm 装，无需构建授权、无需本地编译）：

```sh
dsh plugin --profile <你的 profile> add dsh-dsml-guard
```

当前 npm 最新版是 **0.1.14**。想锁死版本、避免以后自动漂移，写成 `dsh-dsml-guard@0.1.14`。

`--profile` 填对方实际在用的那个：
**桌面应用用 `desktop`**，自启的 `dsh web` 服务用 `web`。填错 profile 等于没装 —— 重启多少次都不会加载。

装完**重启 DSH**。

不用 npm 也可以直接从 GitHub 装（锁 tag，内容不会漂移）：

```sh
dsh plugin --profile <profile> add https://github.com/Jessicaisleep/dsh-dsml-guard/archive/refs/tags/v0.1.14.tar.gz
```

> 用 GitHub 源装会在对方机器上跑构建脚本（本包没有构建步骤，只是 pnpm 的常规授权流程），
> 且 `github:owner/repo` 这种简写会被解析成 SSH 地址而匿名被拒，所以上面写的是完整 tar.gz 地址。

改源码时用本地路径装（每次改动后要重新 `add` 一次才生效）：

```powershell
dsh plugin --profile desktop add "file:E:\DSHWORK\DSH插件\dsh-dsml-guard"
```

然后重启 DSH。配置文件 `profiles/desktop/cordis.patch.yml` 里出现下面这段即视为加载：

```yaml
- id: dsml-guard
  name: dsh-dsml-guard
```

想确认真的挂上了，可以看这一行有没有进宿主配置：

```powershell
dsh --profile web --dump-config | Select-String "dsml-guard"
```

（`desktop` profile 由 Electron 独占，`--dump-config` 会被拒绝，这是正常的。）

## 发版（Git 工作流，不走本地 npm token）

发布由 GitHub Actions 用 **npm Trusted Publishing（OIDC）** 完成，本地不需要任何 npm token，也就不会再被 2FA 挡住。
推一个 `v*` tag 就发一版；普通提交只触发 `ci.yml`（Node 20/22/24 三档跑测试 + `npm pack --dry-run`），**不会发版**。

`publish.yml` 在 tag 推送后自动执行：语法检查 → 119 条单元测试 → 校验 tag 与 `package.json` 版本一致 → `npm publish`。

**常规流程**（版本号交给 npm 改 + 打 tag，一次到位）：

```sh
npm version patch        # 或 minor / major：改 package.json 并打一个 vX.Y.Z tag
git push --follow-tags   # 推提交 + 推 tag，触发 publish.yml
```

三个踩过的坑，照着避：

1. **tag 必须和 `package.json` 的 `version` 逐字一致**。`publish.yml` 里有一步
   `Verify tag matches package version`，不一致直接 `::error::tag v$TAG does not match package.json version $VER` 退出。
2. **如果已经手工把 `package.json` 改成了目标版本号，就不要再跑 `npm version patch`** —— 它会再 +1（0.1.9 → 0.1.10），
   和 tag 对不上。这种情况直接 `git tag -a v0.1.10 -m "release 0.1.10"` 然后推 tag 即可。
3. **本机 `github.com:443` 时段性连不上**（SSH 又没配密钥）。推不上去时不用硬扛：
   `api.github.com` 一直通，可以用它的 **Git Data API**（造 blob/tree/commit/tag 对象，再 `PATCH /git/refs/heads/main`、
   `POST /git/refs` 建 tag ref）把提交和 tag 直接推上去，完全绕开 `github.com:443`。
   注意造对象时内容要取自 `git cat-file blob <sha>`（保证 CRLF/BOM 与本地对象库一致），
   commit/tag 的 message 要带尾随换行，否则远端 sha 和本地对不上。
   工作区里的 `E:\DSHWORK\github-helper\README.md` 有这套通道的说明与脚本。

### 一次性配置（已经做过，换电脑或换仓库才需要重来）

在 npmjs.com → 该 package → **Settings → Trusted Publisher → GitHub Actions** 填：

| 字段 | 值 |
| --- | --- |
| Organization or user | `Jessicaisleep` |
| Repository | `dsh-dsml-guard` |
| Workflow filename | `publish.yml` |
| Environment | 留空 |

> 配好之后，本地 `pnpm publish` 就不再需要了；也建议到 npm 上**吊销**之前那个 `npm_` token（它现在没用了，留着只是多一个可被滥用的凭据）。

## 更新日志

| 版本 | 日期 | 内容 |
| --- | --- | --- |
| 0.1.0 | 2026-10-28 | 初版：DSML 标记清洗（`text-delta`）+ 证据门控的自动续跑 |
| 0.1.1 | 2026-10-29 | 补上 `block-end` 清洗，让「历史 = 屏幕」；加 `ci.yml` / `publish.yml`（OIDC 发版）与 `test/history.mjs` |
| 0.1.2 | 2026-10-29 | 纯发版（package.json 版本号推进），代码与 0.1.1 相同 |
| **0.1.3** | **2026-11-12** | 连续续跑上限 5→**3**、正常回复/`reason` 为空的正常完成轮清零；新增 `max-tokens` 续跑；可重试集补 `EMPTY_RESPONSE/STREAM_CLOSED/NETWORK_ERROR`；对 `INVALID_REQUEST/CLIENT_ERROR/PI_AI_ERROR/UNKNOWN` 做报文级细分（本机/上游网络波动续、永久配置错误否）；`decideSend` 纯函数化并加端到端用例（单测总数扩到 35 条） |

| **0.1.4** | **2026-11-17** | 新增 `skipHostRetriedCodes`（默认 `true`）：与 DSH ≥0.2.2 模型设置页「重试策略」（`@deepseek-ai/dsh-llm-retry`，默认「仅临时错误」）重叠的 `EMPTY_RESPONSE/SERVER/TIMEOUT/TRANSPORT` 交给宿主在 step 内退避重试，插件不再叠加一条「继续」；置 `false` 恢复 0.1.3 的兜底。清洗与 `max-tokens`/泄漏续跑不受影响（真实会话回放 28 条、残留 0 条、判续 18 条，与 0.1.3 一致）。单测 35→42 |
| **0.1.5** | **2026-11-24** | 新增客户端设置页（`settings.section`，id `dsml-guard`）：DSML 补全开关、THINKING 归位、自动续跑各错误类型中英对照多选、发送「继续」次数等。修掉 `export default` 吞掉 `Config` 导致设置页静默消失的坑（宿主 `unwrapExports` 只认 `exports.default ?? exports`）。`dsh.client.inject` 去掉服务名与不存在的包。勾选与 DSH 重叠的错误码后先检测宿主本轮是否真的重试过（`llm/retry` 事件），生效时不叠加续跑并提示去关 DSH 重试。单测 42→46 |
| **0.1.6** | **2026-11-24** | 新增 `thinkingToReasoning`（默认开）：把漏进正文的 `<thinking>`/`<think>`/`<reasoning>` 段搬进真正的 reasoning 块，不再当正文显示；未闭合按「到块尾都是思考」处理，孤立多余的 `</thinking>` 直接抹掉。设置页加对应开关。顺带修掉「闸门压住块尾正文导致屏幕与历史不一致」的问题。真实会话 135 条泄露样本回放：135/135 正确分片。单测 46→59 |
| **0.1.7** | **2026-11-24** | 新增 `codeLeakFence`（默认开）：上游把要执行的命令 / 补丁念进正文时（`$var=…; & exe`、`*** Begin Patch …`），把这段包进 markdown 代码围栏显示，内容一字不改、**不会被执行**。`THINK_TAG_NAMES` 补上 `analysis`（实测有带属性的 `<analysis 彩票代理>` 漏进正文）。真实会话 233 个 text 块：命中 3 个（就是实测那三条命令/补丁），零误伤。单测 59→68 |
| **0.1.8** | **2026-11-24** | 按本机 459 个会话的实测续跑率重排可选项：新增 `retryInvalidRequest`（`INVALID_REQUEST` 89 次里 54 次续跑、20 次跑完整轮），`retryAuth` 的说明改为「实测 44 次里 13 次续跑、7 次跑完整轮」而不是「续跑通常无效」；两者标 `forceable`，**勾上才越过 `neverCodes`**，`QUOTA`/`CONTEXT_WINDOW_EXCEEDED` 等仍被拦。`TIMEOUT`/`TRANSPORT` 的 hint 补上实测「续跑基本救不回来」。单测 68→71 |
| **0.1.9** | **2026-11-24** | 新增 `dsmlToFence`（默认开）：整段 DSML 工具调用漏进正文时，**不再整段删掉，改为包进 ```text 围栏留在正文**。原因是删掉会让那一轮白跑（`agent-loop` 见 `toolCalls.length === 0` 就 `completed`，既没工具可执行也没正文可看），而空 text block 不会弄坏历史（`serialize.ts` 直接 `return []`）。本机实测旧行为 9 个块被清空、共丢 8809 字符（含 6364 字文件内容）。顺带修掉「上游先吐一个截断的 `<` 再吐标记」时围栏落在行中的问题。设置页加「DSML 包围栏」开关。单测 71→72 |
| **0.1.10** | **2026-11-24** | 修掉 THINKING 判据在「代码区里讨论语法」处的误伤：新增 `codeRanges(text)`，围栏块与行内反引号里的 `<think>` 一律当正文原样保留，不再把后面的正文搬进 reasoning 块（全库 22471 个 text 块里 7 个属于此类，最严重两例分别误搬 2083 字、 2616 字）。命中块 1384→1377，代码区误伤 7→0。单测 72→78 |
| **0.1.11** | **2026-12-07** | 新增 `contextEchoGuard`（默认开），第三条正文泄露通道：上游把**宿主每步注入的上下文**（`This assistant turn started at …` / `Elapsed since the preceding step context: …` / `Last user message: …` / `Time sampled while preparing turn …`）或**自己刚发起的工具参数**（`description:` / `command:` / `workdir:` / `stdout:` / `stderr:`）原样复述进正文时，整段删除（工具参数的权威记录在 tool-call 块里，正文不必再念一遍）；整块只有续写填充词 `Proceeding.` 的删除；短块外文广告词只切掉开头垃圾前缀、保留后半截正文。诱因是 `session-553cd20e…` 的 6 处泄露，旧两条通道对它一个字节都不动（既无 DSML 标记，也不以 `$var=` 开头）。全库 463 会话 / 23,880 个 text 块实测 8 例、零误伤（「短块 + 无中文」单独命中 64 例全为合法过渡句，故不采用该判据）。**顺带修掉一个会让设置页整个消失的既有 bug**：插件在 profile 里是符号链接，Node 把 `import.meta.url` 解析成 E 盘真实路径，从那里找不到 `@deepseek-ai/schemastery`，`Config` 变 `undefined`，宿主 `settings.describe()` 静默跳过本插件（0.1.5 之后一直如此）。现在会回退去 `$DSH_HOME/profiles/*/node_modules` 找。单测 78→88 |
| **0.1.13** | **2026-12-17** | 新增 `bareToolCallGuard`（默认开），第四条正文泄露通道：上游漏掉 `｜｜DSML｜｜` 标记、直接把工具调用 XML 写进正文（`<edit<arg_key>…</arg_value></tool_call>` / `<read_image<arg_key>…</arg_value></tool_call>`）时，原样包进 ```text 围栏留在正文，内容不丢、不执行；记 `block` 让续跑兜底生效。诱因是 `session-45af89d1…` seq=1464 / 2061 两处泄露，旧四条通道对它一个字节都不动。全库 466 会话 / 11,777 个 text 块实测 2 例、零误伤。设置页加「裸工具调用 XML 包围栏」开关。单测 88→98 |
| **0.1.14** | **2026-12-22** | 新增 `summaryLeakGuard` 与 `garbledTextGuard`（默认开）：内部上下文压缩摘要（`<summary>## 1. Primary Request and Intent …</summary>`）整段删掉；多文字混杂/含 placeholder token 的严重乱码整块丢弃；两者命中且这一轮没发过 tool-call 时补发「继续」。诱因是 `session-97e1163a…`：先出现乱码（turn4 seq5686），随后 turn5 上游把摘要当正文产出，会话异常终止。全库 522 会话实测摘要 5 例、乱码 2 例（其中含误伤保护样本）。设置页加「内部摘要泄露处理」「严重乱码丢弃」开关。单测 98→119 |

> `0.1.3` 的完整判定依据见下方「与同类插件的覆盖对比」；`0.1.4` 的分工见「与 DSH 自带重试策略的分工」。

## 配置（可选）

```yaml
- id: dsml-guard
  name: dsh-dsml-guard
  config:
    enabled: true            # 总开关
    sanitize: true           # 抹标记
    dsmlToFence: true        # 整段工具调用漏进正文时包进围栏留下来，不删（见「①a DSML 包围栏」）
    thinkingToReasoning: true   # 把漏进正文的 thinking 段搬进 reasoning 块（见「①b THINKING 归位」）
    codeLeakFence: true      # 把念进正文的命令/补丁包进代码围栏（见「①c 代码泄露包围栏」）
    contextEchoGuard: true   # 宿主上下文/工具参数被复述进正文时整段删掉（见「①d 上下文回显处理」）
    bareToolCallGuard: true  # 漏掉 DSML 标记的裸工具调用 XML 包进代码围栏（见「①e 裸工具调用 XML 包围栏」）
    summaryLeakGuard: true   # <summary> 内部上下文摘要整段删掉（见「①f 内部摘要泄露与严重乱码」）
    garbledTextGuard: true   # 多文字混杂/placeholder token 严重乱码整块丢弃（见「①f」）
    autoContinue: true       # 自动补「继续」
    continueText: "继续"
    maxConsecutive: 3        # 连续续跑上限（默认 3，正常回复清零）
    tailCloseMinChars: 80    # tail-close 形态下，正文短于这个才续跑
    skipHostRetriedCodes: true   # 与 DSH「重试策略」重叠的四个码交给宿主，不重复续跑（见下节）
    retryCodes: [TIMEOUT, TRANSPORT, SERVER, MALFORMED_RESPONSE, PI_AI_ERROR, UNKNOWN,
                 EMPTY_RESPONSE, STREAM_CLOSED, NETWORK_ERROR]
    neverCodes: [QUOTA, QUOTA_EXCEEDED, ACCOUNT_QUOTA, RATE_LIMIT, AUTH,
                 MISSING_CREDENTIAL, CONTEXT_WINDOW_EXCEEDED, UNKNOWN_MODEL,
                 HTTP_413, CLIENT_ERROR, INVALID_REQUEST]
    # 14 个错误类型勾选框（设置页写，不写就走默认）。0.1.8 新增两项：
    retryAuth: false            # 勾上后允许越过 neverCodes（实测换密钥后续跑有效）
    retryInvalidRequest: false  # 勾上后允许越过 neverCodes（实测多为 read tcp i/o timeout）
```

## 与 DSH 自带重试策略的分工（0.1.4）

DSH 0.2.2 起，模型设置页每个 API 下多了**「重试策略」**（默认「仅临时错误」）。执行器是
`@deepseek-ai/dsh-llm-retry`，挂在 `agent/request-error` 上，**在同一个 step 内**重跑失败的请求：
默认 5 次、500ms→10s 指数退避、±10% 抖动，可重试集
`EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT`。它不新开 turn、不追加 user 消息，
失败的那段部分输出直接丢弃（不进历史、不进上下文）。

两者层次不同（宿主在 step 内重发同一请求，本插件在 turn 结束后补一条「继续」），但错误码上有四个重叠。
0.1.4 起**默认把重叠面交给宿主**，插件不再对同一份请求再打一轮：

| 错误码 / 场景 | 谁处理（默认） |
| --- | --- |
| `EMPTY_RESPONSE` `SERVER` `TIMEOUT` `TRANSPORT` | 宿主 `llm-retry`（插件跳过） |
| `MALFORMED_RESPONSE` `PI_AI_ERROR` `UNKNOWN` `STREAM_CLOSED` `NETWORK_ERROR`、以及报文级细分 | 插件（宿主不管这些） |
| `QUOTA` `CONTEXT_WINDOW_EXCEEDED` `HTTP_413` `RATE_LIMIT` … | 谁都不续 |
| `AUTH` `INVALID_REQUEST` | 默认谁都不续；设置页勾上才由插件续（见「② 续跑」下的 0.1.8 例外表） |
| DSML 泄漏形态、`max-tokens` | 插件（宿主没有这个概念） |

开关就是一行配置，判据代码两条都留着，只是不再叠加发送：

```yaml
- id: dsml-guard
  name: dsh-dsml-guard
  config:
    skipHostRetriedCodes: false   # 恢复 0.1.3 的行为：宿主重试耗尽后，插件再补一条继续
```

> **什么时候该切成 `false`**：宿主根本没有这套重试时 —— DSH < 0.2.2，或者从 profile 的
> `cordis.patch.yml` 里摘掉了 `llm-retry` 那一行。注意**删掉 `retryPolicy` 并不等于关掉重试**：
> `llm-deepseek` 的缺省就是 `normal` + 5 次；设置页也只有 `normal` / `always` 两档，没有「关」。
> 另外**不建议把重试策略选成「所有错误」**：那是无上限重试，
> 连 `AUTH / QUOTA / CONTEXT_WINDOW_EXCEEDED` 都会一直重打，正好踩穿本插件刻意保护的边界。
>
> 本插件不监听 `agent/request-error`，与 `llm-retry` 不在同一条 waterfall 上，两者不会互相抢决策。

## 测试

```powershell
node test/run.mjs          # 119 条单元用例，不含真实会话
node test/replay-real.mjs  # 端到端：动态扫描会话存档，把捕获到的泄漏正文原样喂进来
```

`replay-real.mjs` 是验收关键：它要求**围栏外的正文一条标记都不许剩**。
它每次动态扫描 `D:\Program Files (x86)\DSH_Data\sessions`，样本数随存档快照变化、会漂移。
本次实测（2026-11-12）：样本 28 条，清洗后 0 条残留，判定续跑 18 条（12 invoke-block + 6 tail-close）。

`test/history.mjs` 覆盖另一条链路，已并入 `node test/run.mjs` 一起跑：宿主是用 **`block-end` 携带的
完整 block 全文**组装 `AssistantMessage` 落进会话历史的。只清洗 `text-delta` 的话，**屏幕干净、历史仍是脏的**，
下一轮又把标记喂回上游 —— 这正是「上下文被污染」的机制。插件现在把 `block-end` 的文本换成本轮实际发出去的内容，
断言「显示 == 历史」两边都不含标记。

> **0.1.1 起的修正**：`0.1.0` 只处理 `text-delta`，没有覆盖 `block-end`，所以历史里仍会留下标记。

THINKING 归位（0.1.6）另有一组用例：`splitThinkingSegments` 的成对闭合/未闭合/多段交替/别名/
孤立闭合标签/无标签回归，`createThinkingGate` 的半截标签压住与闭合后恢复外发，以及
`llm/stream` 端到端「带 thinking 的 text 块被拆成 reasoning + text 两块」「未闭合整块转
reasoning」「关掉开关后不拆块」「普通回复不被误改」。

代码泄露包围栏（0.1.7）的用例：`detectCodeLeak` 的 PowerShell 命令 / `*** Begin Patch` 命中，
以及「普通正文、正常 markdown 围栏、`+ 列表项`、只写 Begin 没写 End」四种不误伤；`fenceizeCode`
只加围栏不改正文；`llm/stream` 端到端「命令被包进 powershell 围栏且去掉围栏行后与原文完全一致」
「patch 包进 diff 围栏」「关掉开关后保持原样」「thinking 段里的命令也包围栏且仍归 reasoning 块」。

上下文回显（0.1.11）的用例：`detectContextEcho` 对七段真实样本（抄自 `session-553cd20e…`
的 seq 386/605/1401/1537/1563/1573 及另一会话的 9335）逐个断言动作类型；「广告词只切前缀、
`**Checking rendered variants**` 的星号不被吃掉」；七条正常正文不误判（中文过渡句、`Done.`、
`Approved.`、俄文正文、正文里提到 `description:` 等）；`resolveConfig` 三态；`llm/stream`
端到端「宿主上下文整块删、屏幕与历史都为空」「工具参数整块删」「广告词只放行后半截」
「关掉开关后保持原样」「正常正文一个字符都不动」。

裸工具调用 XML（0.1.13）的用例：`detectBareToolCall` 对 `session-45af89d1…` 的
seq=1464 / 2061 两段真实样本命中，普通正文、代码围栏里的语法讨论、行内反引号、只提工具名
都不误伤；`fenceBareToolCalls` 原样包围栏且正文保留；`llm/stream` 端到端「原始 XML 不以
围栏外散文闪出、历史 = 屏幕的围栏版」「关掉开关后保持原样」「正常正文一个字符都不动」；
`apply` 端到端「裸调用丢了且没发过 tool-call → 补发继续」「真发过 tool-call → 不续」。

内部摘要与严重乱码（0.1.14）的用例：`detectSummaryLeak` 英文/中文/未闭合/前有正文/代码区讨论/
短标签不误伤；`createSummaryGate` 块首 `<summary>` 压住、普通正文放行；`detectGarbled` 多文字
混杂与 placeholder 命中、代码区/正常中英混排/单个 U+FFFD/超短片段不误伤；`llm/stream` 端到端
「摘要不外发、历史 block-end 置空」「乱码块 block-end 置空」「关掉开关后原样保留」；
`apply` 端到端「摘要/乱码被清且没发过 tool-call → 补发继续」。

续跑可选码（0.1.8）的用例：`AUTH` / `INVALID_REQUEST` 默认不续、显式勾选后越过 `neverCodes` 续跑；
`QUOTA` 勾了也不越过（没有 `forceable` 标记）。

## 与同类插件的覆盖对比（0.1.3 的判定依据）

用户要求「和市场的同类插件涵盖范围比，看是否需要增加一些」。判定口径不是照抄码表，而是
**「发『继续』能不能真正解决」**：本机/上游网络临时波动、单次回复 token 到顶、空响应这类能；
余额/额度/鉴权、上下文总体超限（`CONTEXT_WINDOW_EXCEEDED` / `HTTP_413`，只能新开对话/压缩）这类不能。

调研对象与结论（2026-11-12）：

| 插件 | 层次 / 触发条件 | 对本插件的取舍 |
| --- | --- | --- |
| `dsh-auto-continue` v0.4.7（spix18，[GitHub](https://github.com/spix18/dsh-auto-continue)） | turn 级；`max-tokens` 续；可重试集 `RATE_LIMIT/QUOTA/ACCOUNT_QUOTA/EMPTY_RESPONSE`；`invalid_request_error` 靠报文匹配；默认 20 次、1–2 秒随机退避、用户发消息清零 | 采纳 `max-tokens` 续跑、`EMPTY_RESPONSE`、报文级分类、连续计数+正常回复清零。**不采纳**它的 `QUOTA/RATE_LIMIT` 续跑：本机报文是账号受限/余额不足/定时解禁，1–2 秒后立即发继续无益，且 dsh-llm 已在 step 内带退避重试过 RATE_LIMIT；保留本插件原有「额度类一律不续」的已验收行为 |
| `@aiwayds/dsh-llm-net-retry`（[README](https://github.com/fan56/dsh-llm-net-retry/blob/main/README.md)） | **step 级**有界重试（挂在 `agent/request-error`），非 turn 级继续；官方默认可重试集 `EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT`；分类盲区 `MALFORMED_RESPONSE`、`STREAM_CLOSED`、`PI_AI_ERROR` 兜底（network_error / unexpected EOF / tls bad record MAC 等） | 层次不同、互补不冲突。采纳其可重试集与「分类盲区」清单，补进 `EMPTY_RESPONSE/STREAM_CLOSED/NETWORK_ERROR`；`SERVER/TIMEOUT/TRANSPORT` 本插件已有 |
| `dsh-client-auto-continue`、`@windypro-rourou/dsh-auto-continue` | 浏览器/宿主引擎侧；有暂停、循环打断、按次数换续跑文案、模型回退等 | 与 turn 级 `agent.followup` 不同层，本插件不引入界面/模型回退，保持单一职责 |

本机证据（调研时的临时探针扫全部 v4 会话 317 个 error 轮；探针已清理，数据保留在此）：

- `max-tokens` 有 7 次（`{"kind":"max-tokens"}`，无 error 对象）——改前完全没处理；
- `INVALID_REQUEST` 88 次里大量其实是 `read tcp 127.0.0.1:7863->…: i/o timeout`（本机网络波动被顶层码误分类），
  所以顶层码不足以判定，需**报文级细分**：兜底码（INVALID_REQUEST/CLIENT_ERROR/PI_AI_ERROR/UNKNOWN…）
  报文是传输层信号就续、是「未配置凭据/无此模型/余额不足」就否；
- `UNKNOWN` 里出现过 `未配置凭据，请先登录`（永久错误），按报文否决；
- PI_AI_ERROR 的 `in_flight_budget_exhausted … Retry after in-flight requests settle` 是可重试的，
  正则刻意避开 `credits/add credits` 这类含糊措辞，不误杀。

> 明确永久码（额度/鉴权/上下文/体积）按码否决、信任码本身，不被报文里的网络措辞带偏 —— 这是刻意保留的已验收行为。

## 已知限制

- **只处理流式正文**。如果某个适配器把标记塞进 `reasoning-delta` 而不是 `text-delta` / `block-end`，这里看不到。
- **续跑的判据是启发式的**：`tailCloseMinChars` 这条阈值来自实测分布（完整答案是 755 字符量级，
  空产出是 1 字符量级），80 字符是我在两者之间取的保守值，不是上游给的信号。
- 插件**不改请求**，所以上游该漏还是会漏；它只保证「漏了你也看不见墙，且这一轮不会白跑」。
- **临时错误默认不再兜底**（0.1.4 起）：`EMPTY_RESPONSE/SERVER/TIMEOUT/TRANSPORT` 交给 DSH 的 `llm-retry`
  在 step 内重试（它只有 `normal` / `always` 两档，不提供「完全关闭」的档位），重试耗尽后这一轮就以错误结束，
  不会再有插件补的「继续」。要旧行为就把 `skipHostRetriedCodes` 置 `false`。
- **上下文回显的判据是「块首字面量」**（0.1.11）：宿主换了注入措辞（比如把
  `Time sampled while preparing turn` 改成别的句子）就会漏检，需要同步更新
  `RE_HOST_CONTEXT_ECHO`。反过来，如果正常正文恰好以这些句子开头（例如在讨论本插件时引用），
  会被误删 —— 所以 `contextEchoGuard` 是**可关**的，且关掉后完全跳过这一步。
- **回显块被整段删除时，那一轮可能只剩空正文**：`agent-loop` 见 `toolCalls.length === 0` 会直接
  `completed`。这是刻意的（注入内容的逐字复制没有保留价值，留着反而污染下一轮），但如果用户
  需要「那一轮到底做了什么」的记录，应去会话历史里看宿主自己写的 `<time-context>` 消息。

## 踩坑记录：`export default` 会吞掉 `Config`，导致设置页永远不出现

**症状**：插件能正常清洗、能正常续跑，但 DSH 设置页左侧导航里根本没有「DSML 防护」这一项，
浏览器 console 也没有任何报错。

**根因**：宿主 Cordis Loader 的 `unwrapExports`（见
`app.asar/dsh/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js` 尾部）实现是

```js
unwrapExports(exports) {
  if (isNullable(exports)) return exports
  exports = exports.default ?? exports      // 有 default 就直接换成它
  if (!exports.__esModule) return exports
  return exports.default ?? exports
}
```

也就是说 **只要模块有 `export default`，所有命名导出都被丢弃**。而设置页的注册链是
`runtime.Config` → `settings.describe()` → 客户端 `configForms.whileServed()` → `slots.register`，
第一环断掉就静默地没有页面：

- `dsh-settings` 的 `describe()` 拿 `entry.fiber.runtime.Config`，且要求它 `'toJSON' in schema`；
  `Config` 是 `undefined` 就直接 `return []`，该 entry 连 descriptor 都不产生；
- 客户端 `whileServed(['dsml-guard'])` 看的是 describe 结果里的 `ns` 集合，没有就永不触发注册。

**正确写法**：`Config` 必须同时挂在 default 导出上（或者干脆不写 `export default`）：

```js
export const name = 'dsml-guard'
export const inject = ['agents', 'llm']
export default { apply, inject, name, Config }   // ← Config 不能漏
```

顺带两条同类约束：

- `Config` 里**至少要有一个 `.volatile()` 字段**，否则 `describe()` 的 `volatileForm()` 返回
  `undefined`，同样不产生 descriptor。（这也是 `dsh-bilibili` 没有设置页的原因：它的 `Config` 没有 volatile 字段。）
- `dsh.client.inject` 里填的是**包名**，不是 Cordis 服务名。写了不存在的包不会报错
  （`parseDshClient` 不校验、`arriveGraphRow` 对 `graphRows.get()` 返回 undefined 静默跳过），
  但也提供不了任何依赖 —— 客户端实际依赖由 `lib/client.js` 自己的 `inject = ['slots','configForms']` 声明。

**验证方法**（不需要 DevTools）：在 `apply` 里把探针写进 `document.title`，再用
`windows_computer_use_list_windows` 读窗口标题即可。client.js 改动走 HMR 立即生效；
index.js 改动必须重启 DSH（`disable` + `enable` 会复用已加载模块，不会重跑 `unwrapExports`）。

## 踩坑记录：插件是符号链接时，`Config` 一样会变 `undefined`（2026-12-07 修）

上一节那个坑（`export default` 吞掉 `Config`）是**代码写法**问题；这一个更隐蔽，是**加载路径**问题。

**症状**：与上一节完全一样 —— 设置页里没有「DSML 防护」，没有任何报错，插件其余功能全部正常。
所以很容易误判成「又是 default 导出那个坑」，但代码里 `Config` 明明挂上去了。

**根因**：插件源码放在 `E:\DSHWORK\DSH插件\dsh-dsml-guard`，profile 里那条是**符号链接**
（`…\profiles\desktop\node_modules\dsh-dsml-guard` → 上面那个目录）。Node 的模块解析默认
**先把符号链接解成真实路径**，所以 `import.meta.url` 落在 E 盘源码目录，而源码目录没有自己的
`node_modules`，从它往上（`E:\DSHWORK\DSH插件`、`E:\DSHWORK`、`E:\`）都没有
`@deepseek-ai/schemastery` → 插件顶部那段 `createRequire(import.meta.url)(…)` 抛
MODULE_NOT_FOUND → `z = undefined` → `Config = undefined` → `describe()` 直接 `return []`。

实测对照（同一份代码、同一个进程环境）：

| 加载方式 | `Config` |
| --- | --- |
| `import('E:/…/dsh-dsml-guard/lib/index.js')`（源码真实路径） | `undefined` |
| `import('./node_modules/dsh-dsml-guard/lib/index.js')`（profile 符号链接） | `undefined` |
| 同上 + `--preserve-symlinks` | **defined**（25 个字段） |
| `import('dsh-dsml-guard')`（按包名，宿主就是这么加载的） | defined |

注意表格第三、四行：宿主按**包名** import 时能拿到（Node 保留 profile 下的解析基准），
但只要任何工具/自检脚本按目录路径加载就会掉进坑里。所以修法不能依赖调用方，
要让插件自己能从两个方向都拿到 schemastery。

**修法**（lib/index.js 顶部）：先按正常 `createRequire(import.meta.url)` 找，找不到就回退遍历
`$DSH_HOME/profiles/*/node_modules`，用 `createRequire(join(profiles, name, 'node_modules', '_probe.js'))`
借一个不存在的占位文件作基准去 require。`DSH_HOME` 没设（纯离线单测）时仍然降级为
`Config = undefined`，其余逻辑不受影响。

**回归**：`test/run.mjs` 里「schemastery 可解析时 Config 必须真的定义（符号链接场景回归）」
—— 环境里有 schemastery 就必须拿到 `Config`，并且 `Config.dict.contextEchoGuard` 必须在。
用「临时把回退分支短路」的方式验证过这条用例确实会红（`87 passed, 1 failed`），
恢复后 `88 passed, 0 failed`。

**教训**：`Config === undefined` 有两个完全不同的成因（写法 vs 加载路径），
只看「代码里挂没挂」不能排除后者。判断当前实例到底有没有拿到 `Config`，得实际加载一次看。
