/**
 * dsh-dsml-guard — 专治 DSML 泄漏 + 有条件的自动续跑
 *
 * 为什么需要它（本机实测，2026-10-28）：
 *   - 245 个 v4 会话里 28 次真实泄漏，全部来自 deepseek-v4.1-flash 的第三方直连
 *     （beichen 18 / beichen-ds 9 / aiaaa 1）。
 *   - 泄漏那一轮的 `turn/end.reason` 一律是 `{"kind":"completed"}` —— 上游写完了
 *     标记、正常关流，宿主认为这一轮顺利结束。所以 market 里的 dsh-auto-continue
 *     永远触发不了（它只认 kind==='error' 且错误码在白名单里）。
 *   - 12 次 `invoke-block`（整段 <｜DSML｜invoke …> 写进正文）里，泄漏前的正文中位数
 *     只有 1 个字符、同一消息里 tool-call 块数为 0 —— 这一轮什么也没产出。
 *     17 次 `tail-close`（只有结尾闭合标签）正文中位数 755 字符，答案是完整的。
 *
 * 两件事分开做：
 *   ① 清洗：把正文里的 DSML 标记抹掉（代码围栏内不动，那是人在讨论语法）。
 *   ② 续跑：只在「发继续能真正解决」时补一条 继续 ——
 *        - 这一轮泄漏且什么都没产出（invoke-block，或正文极短的 tail-close）；
 *        - 本机/上游网络临时波动、单次回复输出 token 到顶（max-tokens，继续能接着写）；
 *        - 上游空响应 / 流中断 / 5xx / 超时这类抖动。
 *      余额、额度、鉴权、上下文总体超限（CONTEXT_WINDOW_EXCEEDED / HTTP_413）、
 *      未知模型这类「发继续也照样报错，只能新开对话或压缩」的一律不续。
 *      同一会话连续续跑上限默认 3 次；中间出现一次正常回复就清零重算。
 *
 * 约束（踩过才知道）：
 *   - `llm/stream` 监听器必须**同步**返回 AsyncIterable；把监听器写成 async 会让
 *     返回值变成 Promise，宿主抛 "stream is not async iterable"。这里返回的是
 *     async generator 对象（调用 asyncGenerator() 本身是同步的）。
 *   - 注入消息的 source 必须是 producer-owned kind（`plugin:<label>`），否则 v4
 *     会话行准入抛 "format v4 message requires a producer-owned source kind"。
 *   - 不 import '@deepseek-ai/dsh-llm'：createUserMessage 在这里内联，避免宿主
 *     版本差异把插件整只拖死。
 */

/**
 * schemastery 只在**宿主里**才解析得到：profile 的 node_modules 有它，但插件源码目录
 * （`E:\DSHWORK\DSH插件\dsh-dsml-guard`）没有自己的 node_modules，`node test/run.mjs`
 * 这类离线单测直接用静态 import 会 ERR_MODULE_NOT_FOUND。
 *
 * 所以这里用 createRequire 兜底：拿得到就定义带 `.volatile()` 的 `Config`（宿主设置页
 * 才会自动生成表单）；拿不到（离线测试 / 精简环境）就让 `Config` 为 undefined，
 * 插件其余逻辑（含 resolveConfig 的开关合并）完全照常工作。
 *
 * ★ 2026-12-07 修的真 bug：插件在 profile 里是**符号链接**（
 *   `…\profiles\desktop\node_modules\dsh-dsml-guard` → `E:\DSHWORK\…\dsh-dsml-guard`）。
 *   Node 默认把模块解析成**真实路径**，于是 `import.meta.url` 落在 E 盘源码目录，
 *   从那里往上找 `node_modules` 一路都没有 schemastery —— 拿到的 `z` 是 undefined，
 *   `Config` 跟着变 undefined，宿主 `settings.describe()` 就静默跳过本插件，
 *   **设置页整个不出现**（不报错、只消失）。离线单测走的是源码路径，恰好复现不了。
 *
 *   所以先按正常路径试，再退回 DSH_HOME 下各 profile 的 node_modules。
 */
let z
try {
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  try {
    z = require('@deepseek-ai/schemastery')
  } catch {
    // 真实路径下找不到（典型情况就是上面说的符号链接）：去 profile 的 node_modules 找。
    z = undefined
    const { join } = await import('node:path')
    const { readdirSync } = await import('node:fs')
    const home = process.env.DSH_HOME
    if (home !== undefined && home !== '') {
      const profiles = join(home, 'profiles')
      let names = []
      try {
        names = readdirSync(profiles)
      } catch {
        names = []
      }
      for (const name of names) {
        try {
          // createRequire 需要一个**文件**路径作基准，借一个不存在的占位名即可。
          const probe = createRequire(join(profiles, name, 'node_modules', '_probe.js'))
          z = probe('@deepseek-ai/schemastery')
          break
        } catch {
          /* 这个 profile 没有，继续找下一个 */
        }
      }
    }
  }
} catch {
  z = undefined
}

// ── DSML 标记的两种竖线写法 ───────────────────────────────────────────
// 本机捕获的全是**双全角竖线** ｜｜DSML｜｜；插件自带文档里是单竖线；还有 ASCII 的 ||DSML||。
// 三种都要认，否则清洗器对着真实流量一个字都不动（@goodandready 那个插件就是这么失效的）。
const BAR = '\uFF5C' // ｜
const BARS = `(?:${BAR}{1,2}|\\|{1,2})`
const OPEN_NAMES = '(?:tool_calls|tool-calls|toolcalls|invoke)'
const ALL_NAMES = '(?:tool_calls|tool-calls|toolcalls|invoke|parameter|calls|tool)'

const RE_OPENER = new RegExp(`^<${BARS}DSML${BARS}\\s*${OPEN_NAMES}(?:\\s[^>]*)?>`, 'i')
const RE_CLOSER = new RegExp(`^<\\/${BARS}DSML${BARS}\\s*${ALL_NAMES}\\s*>`, 'i')
/**
 * 单个标签（不是「块的开始」也不是「块的结尾」）—— 例如真实流量里捕获的
 * `<｜｜DSML｜｜ calls>`：外层的 tool_calls 包裹在泄漏时常常只剩这个残片，
 * 或者块的 openers 被摘掉后内部的 `<parameter …>` 还留在正文里。
 * 这些一律按「残渣」丢掉，只丢标签本身，不动它周围的字。
 */
const RE_DEBRIS_TAG = new RegExp(`^</?${BARS}DSML${BARS}\\s*${ALL_NAMES}(?:\\s[^>]*)?>`, 'i')
/**
 * 光头标记：`<｜｜DSML｜｜>` —— 标记后面**没有标签名**。
 * 真实流量里出现过（beichen，2026-10-22）：块的 openers 被摘掉，只剩这层壳。
 * 它自己不成块，但必须从显示里抹掉，否则用户还是会看到一截标记。
 */
const RE_BARE_TAG = new RegExp(`^</?${BARS}DSML${BARS}\\s*>`, 'i')
const RE_ANY_TAG = new RegExp(`</?${BARS}DSML${BARS}\\s*${ALL_NAMES}(?:\\s[^>]*)?>`, 'gi')
const RE_TAG_WALK = new RegExp(
  `<(/?)${BARS}DSML${BARS}\\s*${ALL_NAMES}(?:\\s[^>]*)?>`,
  'gi',
)
/** 只有这几种才参与「块」的深度配对；`parameter` 在块内部，不改变深度。 */
const DEPTH_NAMES = new Set(['tool_calls', 'tool-calls', 'toolcalls', 'invoke', 'calls'])
const RE_MARKER = new RegExp(`${BARS}DSML${BARS}`, 'i')
/** 末尾只剩闭合标签的情形（tail-close）。 */
const RE_TAIL_CLOSERS = new RegExp(
  `(?:\\s*<\\/${BARS}DSML${BARS}\\s*${ALL_NAMES}\\s*>)+\\s*$`,
  'i',
)

const FENCE = ['```', '~~~']

/**
 * 这个片段是否像「一个还没写完的标记开头」，值得压住等下一个分片。
 *
 * 竖线写法有三套（｜｜ / ｜ / ||），逐字符比前缀会把组合数乘起来；先把任何连续竖线
 * 归一成 `#`，前缀表就只剩一份。
 */
const PARTIAL_PREFIXES = ['#', '#D', '#DS', '#DSM', '#DSML', '#DSML#']
function looksLikePartialMarker(text) {
  if (text.length > 40) return false
  if (!text.startsWith('<')) return false
  let body = text.slice(1)
  if (body.startsWith('/')) body = body.slice(1)
  body = body.trimStart()
  if (body.includes('>')) return false // 已经收口的标签交给正规的正则
  const normalized = body.replace(/[｜|]+/gu, '#')
  if (normalized === '') return true
  return PARTIAL_PREFIXES.some(
    (prefix) => prefix.startsWith(normalized) || normalized.startsWith(prefix),
  )
}

/** 从 start（一个 opener 的起点）向后找配对的块尾；找不到返回 -1。 */
function findBlockEnd(buffer, start) {
  const first = RE_OPENER.exec(buffer.slice(start))
  if (first === null) return -1
  let depth = 0
  let cursor = start
  RE_TAG_WALK.lastIndex = start
  let match
  while ((match = RE_TAG_WALK.exec(buffer)) !== null) {
    const closing = match[1] === '/'
    const name = /DSML(?:｜{1,2}|\|{1,2})\s*([A-Za-z_-]+)/.exec(match[0])
    const rawName = name === null ? '' : name[1].toLowerCase()
    if (DEPTH_NAMES.has(rawName)) {
      depth += closing ? -1 : 1
      if (depth === 0) return match.index + match[0].length
    }
    cursor = match.index + match[0].length
    if (cursor > buffer.length) break
  }
  return -1
}

/**
 * 单遍清洗器：喂分片、拿回可以安全显示的部分。
 *
 * @param {{final?: boolean, track?: object}} options - `track` 收集诊断信息：
 *   `{ leak, block, tailClose, proseChars }`。
 */
export function createStreamSanitizer(options = {}) {
  const track = options.track ?? { leak: false, block: false, tailClose: false, proseChars: 0 }
  /**
   * 命中的整段 DSML 工具调用，是「删掉」还是「包进围栏留在正文」。
   *
   * 用户实测（m02746）：整段删掉时那一轮会白跑 —— 宿主 agent-loop 组装完
   * assistant 消息后 `toolCalls.length === 0` 就 `return {kind:'completed'}`，
   * 于是这一轮既没有工具可执行、也没有正文可看，看起来就是「会话停了」。
   * 而空文本块本身不会让历史出错（serialize.ts 会 skip 空的 text block）。
   *
   * 包围栏之后：内容不丢，`track.block` 仍为 true，`decideContinue` 里那条
   * 「DSML 把整段调用写进正文 + 没真发过 tool-call」的补发「继续」照旧生效，
   * 白跑的那一轮照样会被续上。
   */
  const fenceMarkers = options.fenceMarkers === true
  let buffer = ''
  let inFence = false

  const emitProse = (text) => {
    if (text !== '') track.proseChars += text.length
    return text
  }

  function drain(final) {
    let out = ''
    let index = 0
    while (index < buffer.length) {
      if (inFence) {
        const closeAt = Math.min(
          ...FENCE.map((fence) => {
            const at = buffer.indexOf(fence, index)
            return at === -1 ? Number.POSITIVE_INFINITY : at
          }),
        )
        if (closeAt === Number.POSITIVE_INFINITY) {
          out += emitProse(buffer.slice(index))
          index = buffer.length
          break
        }
        out += emitProse(buffer.slice(index, closeAt + 3))
        inFence = false
        index = closeAt + 3
        continue
      }

      // 下一个可能改变状态的位置：`<` 或代码围栏
      const nextTag = buffer.indexOf('<', index)
      const nextFence = Math.min(
        ...FENCE.map((fence) => {
          const at = buffer.indexOf(fence, index)
          return at === -1 ? Number.POSITIVE_INFINITY : at
        }),
      )
      const next = Math.min(nextTag === -1 ? Number.POSITIVE_INFINITY : nextTag, nextFence)

      if (next === Number.POSITIVE_INFINITY) {
        out += emitProse(buffer.slice(index))
        index = buffer.length
        break
      }
      if (next > index) {
        out += emitProse(buffer.slice(index, next))
        index = next
      }
      if (nextFence === next) {
        out += emitProse(buffer.slice(index, index + 3))
        inFence = true
        index += 3
        continue
      }

      // 位于 `<`
      const rest = buffer.slice(index)
      if (looksLikePartialMarker(rest)) {
        if (final) {
          // 收尾了还是半截标记：整段当作残渣丢掉
          if (RE_MARKER.test(rest)) {
            track.leak = true
            track.tailClose = true
            index = buffer.length
            break
          }
          out += emitProse(rest)
          index = buffer.length
          break
        }
        break // 压住，等下一个分片
      }

      if (RE_OPENER.test(rest)) {
        const end = findBlockEnd(buffer, index)
        if (end === -1) {
          if (!final) break // 块还没写完，压住
          // 收尾仍不完整：opener 之后全是标记
          track.leak = true
          track.block = true
          if (fenceMarkers) {
            // 用户要求（m02746）：不删内容，整段包进围栏留在正文。
            // 这里不计进 proseChars —— 它是标记本身，不是模型写的正文。
            out += fenceizeCode(buffer.slice(index), 'text')
          }
          index = buffer.length
          break
        }
        track.leak = true
        track.block = true
        if (fenceMarkers) {
          // 整块工具调用漏进了正文：原样保留内容，只包一层围栏，让它显示成代码块
          // 而不是一段散文（内容一字不动、不伪造 tool-call，理由见 fenceizeCode 上方）。
          out += fenceizeCode(buffer.slice(index, end), 'text')
        }
        index = end
        continue
      }
      if (RE_CLOSER.test(rest)) {
        track.leak = true
        track.tailClose = true
        const tagEnd = rest.indexOf('>')
        index += tagEnd + 1
        continue
      }
      // 开标签 / 孤立包裹残片（`<｜｜DSML｜｜ calls>` 这类）：整颗标签丢掉，周围的字保留
      if (RE_DEBRIS_TAG.test(rest) || RE_BARE_TAG.test(rest)) {
        track.leak = true
        track.tailClose = true
        const tagEnd = rest.indexOf('>')
        index += tagEnd + 1
        continue
      }
      // 普通文本里的 `<`
      //
      // 例外：上游常先吐一个被截断的 `<`，紧接着才吐完整标记（`<` + `<｜｜DSML｜｜ ...>`）。
      // 那个孤零零的 `<` 是标记的残渣，不是正文；留着它会让围栏落在行中、
      // markdown 认不出代码块。判定方式：下一个字符也是 `<`，且从那里开始就是完整 opener。
      if (buffer[index + 1] === '<' && RE_OPENER.test(buffer.slice(index + 1))) {
        track.leak = true
        index += 1
        continue
      }
      out += emitProse('<')
      index += 1
    }

    buffer = buffer.slice(index)
    // 收尾后残留的裸闭合标签（没有 opener 配对的）也清掉
    if (final && buffer !== '') {
      if (RE_MARKER.test(buffer)) {
        track.leak = true
        track.tailClose = true
        buffer = ''
      }
    }
    return out
  }

  return {
    get track() {
      return track
    },
    push(text) {
      buffer += text
      return drain(false)
    },
    flush() {
      return drain(true)
    },
  }
}

/** 一次性清洗（测试与回放用）。 */
export function sanitizeText(text, options = {}) {
  const track = { leak: false, block: false, tailClose: false, proseChars: 0 }
  const sanitizer = createStreamSanitizer({ ...options, track })
  return { text: sanitizer.push(text) + sanitizer.flush(), track }
}

/** 正文里是否出现 DSML 标记（代码围栏内不算，那是讨论语法）。 */
export function detectLeak(text) {
  return sanitizeText(text).track.leak
}

// ── THINKING 泄露：把「标签文字」搬回 reasoning 块 ──────────────────────
/**
 * 为什么是「改块类型」而不是「补标签」：
 *
 * 宿主 DSH 不认识 `<thinking>` 这个语法。TextBlock 里写 `<thinking>…</thinking>`，
 * 它只是一段字面文字，照原样显示、照原样回灌下一轮上下文 —— 补全标签不产生任何效果。
 * 宿主真正认识的思考载体是 `ReasoningBlock`（`{type:'reasoning', text}`），客户端有
 * 专门的折叠渲染器（`ReasoningRow.tsx`）。所以「补齐」的正确等价物是：
 * **把这段内容从 text 块搬到 reasoning 块**。
 *
 * 通道证据：`BlockAssembler.push()` 的 `case 'block-end'` 是
 *   `const partial = this.ensure(chunk.index, chunk.block.type); if (partial.block) return; partial.block = chunk.block`
 * —— `block-end` 携带的 `block.type` 是最终权威，即使 `block-start` 声明的是 text。
 * 而 `agent-loop` 里 `for await (const chunk of stream) live.push(chunk)` 的 stream
 * 正是本插件 `llm/stream` yield 出去的东西，所以改 chunk 就能改落盘历史。
 */
/**
 * 上游把「思考」念进正文时用的标签名。
 *
 * `analysis` 是 0.1.7 依实测补进来的：问题会话 seq=3947 出现
 * `<analysis 彩票代理> Latest mirror patch yields stable reduction…`——
 * 带属性（属性还是噪声）、内容是英文推理，整段漏进正文。全库共 7 例 `<analysis>`。
 */
const THINK_TAG_NAMES = 'thinking|think|reasoning|analysis'
const RE_THINK_OPEN = new RegExp(`<\\s*(?:${THINK_TAG_NAMES})(?:\\s[^>]*)?>`, 'i')
const RE_THINK_CLOSE = new RegExp(`<\\s*/\\s*(?:${THINK_TAG_NAMES})\\s*>`, 'i')
/** 全局版：正文里孤立多出来的闭合标签是坏标签，直接抹掉（真实样本里出现过）。 */
const RE_THINK_CLOSE_ALL = new RegExp(`<\\s*/\\s*(?:${THINK_TAG_NAMES})\\s*>`, 'gi')
/** 流式时最长压住的字符数：够容纳一个带属性的开标签，超过就认为不是标签。 */
const THINK_HOLD = 40

/**
 * 找出正文里的「代码区域」（围栏块 + 行内反引号），返回按起点排序的 `[start, end)` 区间。
 *
 * 为什么需要它：`<think>` 这几个词在正常正文里也会出现 —— 本机 22471 个 text 块里有 7 个
 * 是在**引用别人的 issue / 讨论语法**，例如
 *   「a stray 8-byte `<think>` discards a completed 11.7k-token generation」
 *   「会话里 135 条泄露形态为 `<thinking>**…**</thinking>` 成对」
 * 这些标签在反引号或围栏里，是**被讨论的对象**，不是上游漏出来的思考。若不排除，
 * 它们后面的整段正文会被误判成思考、搬进 reasoning 块（实测 seq=738 会误搬 2083 字）。
 */
function codeRanges(text) {
  const ranges = []
  // ① 围栏块：``` 或 ~~~ 起头，同种符号且长度不短于开启时才算闭合
  const fenceRe = /^[ \t]*(`{3,}|~{3,})/gm
  let openFence = null
  let fence = fenceRe.exec(text)
  while (fence !== null) {
    const mark = fence[1]
    if (openFence === null) {
      openFence = { start: fence.index, mark: mark[0], len: mark.length }
    } else if (openFence.mark === mark[0] && mark.length >= openFence.len) {
      ranges.push([openFence.start, fence.index + fence[0].length])
      openFence = null
    }
    fence = fenceRe.exec(text)
  }
  if (openFence !== null) ranges.push([openFence.start, text.length])
  const covered = (pos) => ranges.some(([a, b]) => pos >= a && pos < b)

  // ② 行内反引号：同段落内（遇空行即放弃）、同等长度的反引号串成对
  let i = 0
  while (i < text.length) {
    const tick = text.indexOf('`', i)
    if (tick === -1) break
    if (covered(tick)) {
      i = tick + 1
      continue
    }
    let runLen = 0
    while (text[tick + runLen] === '`') runLen += 1
    let j = tick + runLen
    let close = -1
    while (j < text.length) {
      const next = text.indexOf('`', j)
      if (next === -1) break
      // 空行代表段落结束，行内代码不跨段
      if (/\n[ \t]*\n/.test(text.slice(j, next))) break
      let len = 0
      while (text[next + len] === '`') len += 1
      if (len === runLen) {
        close = next
        break
      }
      j = next + len
    }
    if (close === -1) {
      i = tick + runLen
      continue
    }
    ranges.push([tick, close + runLen])
    i = close + runLen
  }
  return ranges.sort((a, b) => a[0] - b[0])
}

/**
 * 把一段正文按 thinking 标签切成有序片段（纯函数，测试与 block-end 收口共用）。
 *
 * 真实泄露形态（本机 135 例统计）：117 例标签在块首、18 例在中间；86 例成对闭合、
 * 42 例**没有闭合**（上游生成被截断，标签后直接换块）、6 例双开双闭、1 例一开双闭。
 * 未闭合时，从开标签到文本结尾全部算思考内容 —— 块都结束了，思考当然也结束。
 *
 * @param {string} text 宿主给的 block 全文（未经 DSML 清洗的原文）
 * @returns {Array<{kind: 'thinking' | 'text', text: string}>} 按出现顺序，已合并相邻同类、去掉空片
 */
export function splitThinkingSegments(text) {
  if (typeof text !== 'string' || text === '') return []
  /** @type {Array<{kind: 'thinking' | 'text', text: string}>} */
  const segments = []
  const push = (kind, value) => {
    // 正文片段里若还残留闭合标签，那一定是没有配套开标签的坏标签（真实样本见过
    // `<thinking>a</thinking>\n\n正文…</thinking>`）—— 不当思考，但必须抹掉。
    if (kind === 'text') value = value.replace(RE_THINK_CLOSE_ALL, '')
    if (value === '') return
    const last = segments[segments.length - 1]
    if (last !== undefined && last.kind === kind) last.text += value
    else segments.push({ kind, text: value })
  }

  const protectedRanges = codeRanges(text)
  const isProtected = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b)

  let rest = text
  /** `rest[0]` 在原文里的下标（代码区判定要用原文坐标）。 */
  let base = 0
  while (rest !== '') {
    const open = RE_THINK_OPEN.exec(rest)
    if (open === null) {
      push('text', rest)
      break
    }
    push('text', rest.slice(0, open.index))
    // 开标签落在代码区（围栏 / 行内反引号）里 ⇒ 这是在「讨论语法」，不是泄露的思考。
    // 原样当正文，跳过这个标签继续往后找。
    if (isProtected(base + open.index)) {
      push('text', open[0])
      base += open.index + open[0].length
      rest = rest.slice(open.index + open[0].length)
      continue
    }
    let after = rest.slice(open.index + open[0].length)
    base += open.index + open[0].length
    const close = RE_THINK_CLOSE.exec(after)
    if (close === null) {
      push('thinking', after)
      break
    }
    push('thinking', after.slice(0, close.index))
    rest = after.slice(close.index + close[0].length)
    base += close.index + close[0].length
    // 闭合标签后紧跟的换行属于排版，不留在正文开头
    if (rest.startsWith('\r\n')) {
      rest = rest.slice(2)
      base += 2
    } else if (rest.startsWith('\n')) {
      rest = rest.slice(1)
      base += 1
    }
  }
  return segments
}

/**
 * 正文里有没有「孤立多出来的」闭合标签（没有对应开标签）。
 *
 * 真实样本里出现过 `<thinking>a</thinking>\n\n正文…</thinking>` 这种：开标签被上游
 * 吞掉过一次，剩一个孤零零的 `</thinking>` 留在正文尾部。它不需要当成思考，但绝不该
 * 留在正文里给用户看。
 */
export function hasOrphanThinkClose(text) {
  if (typeof text !== 'string' || text === '') return false
  const opens = text.match(new RegExp(RE_THINK_OPEN.source, 'gi'))?.length ?? 0
  const closes = text.match(RE_THINK_CLOSE_ALL)?.length ?? 0
  return closes > opens
}

export function detectThinkingLeak(text) {
  return splitThinkingSegments(text).some((segment) => segment.kind === 'thinking')
}

/**
 * 流式闸门：把「正在思考」的那一段从正文流里截下来，不让它先以正文形式闪一下；
 * 同时把截下来的思考内容按顺序记账，交给 block-end 一次性转成 reasoning 块。
 *
 * 注意它工作在 **DSML 清洗之后**：输入已是 sanitizer 吐出的可见正文。
 */
export function createThinkingGate() {
  /** 每个 block index 的有序片段（prose / thinking 交替） */
  const pieces = new Map()
  let index = 0
  let buffer = ''
  let inside = false
  /**
   * 本块已经放行出去的正文。判断「标签是不是在代码区里」需要看它前面的上下文
   * （围栏开没开、行内反引号配没配对），而 `buffer` 只是还没放行的那一小段。
   */
  let seen = ''

  const bucket = () => {
    let list = pieces.get(index)
    if (list === undefined) {
      list = []
      pieces.set(index, list)
    }
    return list
  }
  const push = (kind, value) => {
    if (value === '') return
    const list = bucket()
    const last = list[list.length - 1]
    if (last !== undefined && last.kind === kind) last.text += value
    else list.push({ kind, text: value })
  }

  /** 缓冲区末尾是否可能是「还没写完的标签」，是则返回该起始位置。 */
  const holdFrom = (text) => {
    const from = Math.max(0, text.length - THINK_HOLD)
    const lt = text.lastIndexOf('<')
    if (lt < from) return -1
    const tail = text.slice(lt)
    // 已是完整标签 → 不必压；只有「< 加若干字母、还没收尾」才压
    return /^<\s*\/?[a-zA-Z]{0,10}$/.test(tail) ? lt : -1
  }

  /** 某个绝对位置是否落在代码区（围栏 / 行内反引号）里。 */
  const isProtectedAt = (pos) => codeRanges(seen + buffer).some(([a, b]) => pos >= a && pos < b)

  return {
    /** 设定当前流到哪个 block。 */
    at(nextIndex) {
      index = nextIndex
      seen = ''
    },
    /**
     * 喂一段可见正文。
     * @returns {string} 现在就可以当正文发出去的部分（其余被压住或归入思考）
     */
    push(text) {
      buffer += text
      /** 本轮起点快照：`buffer` 永远只从头部切片，所以「消耗了多少」= 长度差。 */
      const snapshot = buffer
      let out = ''
      for (;;) {
        if (!inside) {
          const open = RE_THINK_OPEN.exec(buffer)
          if (open !== null && isProtectedAt(seen.length + open.index)) {
            // 落在代码区里的标签是「被讨论的语法」，当正文放行。
            out += buffer.slice(0, open.index + open[0].length)
            buffer = buffer.slice(open.index + open[0].length)
            continue
          }
          if (open !== null) {
            out += buffer.slice(0, open.index)
            buffer = buffer.slice(open.index + open[0].length)
            inside = true
            continue
          }
          const hold = holdFrom(buffer)
          if (hold >= 0) {
            out += buffer.slice(0, hold)
            buffer = buffer.slice(hold)
            break
          }
          out += buffer
          buffer = ''
          break
        }
        const close = RE_THINK_CLOSE.exec(buffer)
        if (close !== null) {
          push('thinking', buffer.slice(0, close.index))
          buffer = buffer.slice(close.index + close[0].length)
          inside = false
          if (buffer.startsWith('\r\n')) buffer = buffer.slice(2)
          else if (buffer.startsWith('\n')) buffer = buffer.slice(1)
          continue
        }
        const hold = holdFrom(buffer)
        if (hold >= 0) {
          push('thinking', buffer.slice(0, hold))
          buffer = buffer.slice(hold)
          break
        }
        push('thinking', buffer)
        buffer = ''
        break
      }
      seen += snapshot.slice(0, snapshot.length - buffer.length)
      // out 里只可能是正文（思考都被 push 进片段表了）。若正文里冒出没有配套开标签的
      // 闭合标签，那是上游把开标签弄丢了 —— 抹掉，别让用户看到。
      return out.replace(RE_THINK_CLOSE_ALL, '')
    },
    /** 块结束：把压住的内容与未闭合的思考全部结算，返回该块的完整片段表。 */
    settle(atIndex = index) {
      const target = atIndex
      if (buffer !== '') {
        const keep = index
        index = target
        push(inside ? 'thinking' : 'text', buffer)
        buffer = ''
        index = keep
      }
      const list = pieces.get(target) ?? []
      pieces.delete(target)
      const merged = []
      for (const piece of list) {
        const last = merged[merged.length - 1]
        if (last !== undefined && last.kind === piece.kind) last.text += piece.text
        else merged.push({ ...piece })
      }
      return merged
    },
    /** 丢掉某个 block 的记账（流里出现异常重复 index 时用）。 */
    forget(atIndex = index) {
      pieces.delete(atIndex)
    },
  }
}

// ── 代码泄露：把「念出来的命令 / 补丁」包进代码围栏 ────────────────────
/**
 * 为什么是「包围栏」而不是「改成 tool-call」：
 *
 * 用户实测的泄露（问题会话 `session-26470037…`）是模型**把要执行的命令念进正文**，
 * 却没有真的发起 pwsh / apply_patch 调用：
 *   · `seq=3141`（415 字符）：`$ffmpeg='…ffmpeg.exe'; $dir='…'; foreach($f in @('S01_remade_1080p.mp4',…)){…}`
 *   · `seq=3316`（576 字符）：`$blender='…blender.exe'; $blend='…blend'; $script=@' import bpy … '@; & $blender …`
 *   · `seq=2675`（8113 字符）：`*** Begin Patch / *** Add File: …motion_v02.py / +…`（28 行 `+`）
 * 这几段在任何 tool-call 的 `arguments` 里都**找不到**（`_dup.py` 验证），也就是说命令
 * 从未被执行。把文本伪造成 tool-call 会让宿主真的去执行模型没发起的命令 —— 改文件、
 * 跑渲染，副作用不可逆。因此这里只做显示层归位：**原样保留内容，包进 markdown 围栏**，
 * 让它显示成代码块而不是一段散文。
 *
 * 判据刻意收得很紧（块级、起点锚定），因为真实数据里 25345 个 text 块只有 3 例这种形态；
 * 宁可漏判，也不能把正常的 markdown 围栏或行内 `$` 误包一层。
 */

/** 命令/补丁文本的起点特征：`$var=` 开头的 PowerShell，或 `*** Begin Patch`。 */
const RE_CODE_LEAK_START = /^\s*(?:\$\w+\s*=|\*\*\*[ \t]*Begin[ \t]+Patch\b)/

/** 流式判定用：这一小段「还有可能」是代码泄露的开头吗（要等够字符才能确定）。 */
function looksLikeCodeLeakPrefix(text) {
  const trimmed = text.replace(/^[\s\uFEFF]+/, '')
  if (trimmed === '') return true
  if (trimmed[0] === '$') return true
  if (trimmed[0] === '*') {
    // 只有 `*` / `**` 这种还可能是 `*** Begin Patch` 的前缀才继续等
    return trimmed.length < 3 && '***'.startsWith(trimmed)
  }
  return false
}

/**
 * 判断一整段文字是否属于「命令/补丁念进正文」。
 *
 * @param {string} text
 * @returns {'diff' | 'powershell' | null} 命中的围栏语言，未命中返回 null
 */
export function detectCodeLeak(text) {
  if (typeof text !== 'string') return null
  const body = text.trim()
  if (body === '') return null
  if (/^\*\*\*[ \t]*Begin[ \t]+Patch\b/i.test(body) && /\*\*\*[ \t]*End[ \t]+Patch\b/i.test(body)) {
    return 'diff'
  }
  if (/^\$\w+\s*=/.test(body)) {
    // 必须同时出现「执行/取路径/循环」这类形态，否则可能只是一句提到变量的说明
    if (/(?:&\s*['"$]|\bforeach\s*\(|\bJoin-Path\b|\bTest-Path\b|\bWrite-Output\b)/i.test(body)) {
      return 'powershell'
    }
  }
  return null
}

/**
 * 把一段代码泄露文本包进围栏（原文一字不动，只是加上围栏行）。
 *
 * 围栏字符按内容自适应：CommonMark 规定「关闭围栏的反引号数必须 ≥ 开启围栏」，
 * 所以待包内容里若本身含 ``` 行（例如模型念出来的命令里嵌了 markdown 示例），
 * 用三个反引号包就会被撑破、后面整篇都被渲染成代码块。做法：找内容里最长的
 * 连续反引号串，取比它长一位的围栏；内容没有反引号时仍用最常见的三反引号。
 */
export function fenceizeCode(text, lang) {
  const body = text.replace(/^\s*\n/, '').replace(/\s+$/, '')
  if (body === '') return text
  const longest = (body.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return ticks + lang + '\n' + body + '\n' + ticks
}

// ── 上下文回显（context echo）──────────────────────────────────────
/**
 * 第三条通道：模型把**宿主每一步注入的上下文**、或**自己刚发起的工具调用参数**
 * 原样复述进正文。这不是 DSML 标记（没有标签），也不是命令（不以 `$var=` 开头），
 * 前两条通道对它一个字节都不动 —— 用户在 `session-553cd20e` 里遇到的就是这类。
 *
 * 本机实测（462 个 v4 会话 / 30589 个 assistant text 块，2026-12-07 全量扫描）：
 *   · 宿主上下文尾巴被复述：5 例（`session-553cd20e` 3 例、`session-26470037` 1 例、
 *     `session-f25450f4` 1 例）。形态一律是**块首**紧贴标记原句：
 *     `Elapsed since the preceding step context: 1m 33s.` /
 *     `This assistant turn started at 2026-12-05T18:55:18+08:00 and lasts 5 minutes 13 seconds so far.` /
 *     `Last user message: 「继续」` 后接整段上一轮摘要 /
 *     `Time sampled while preparing turn 68, step 40: 2026-10-23T23:52:11+08:00[Asia/Shanghai]`。
 *     这些字符串是宿主注入的（同一会话里也以 `source.kind='time-context'` 的 user 消息出现
 *     48 次，而 31 条真实用户消息里 0 条含它们），**不可能是模型自己产出的正文**。
 *   · 工具参数回显：1 例（`session-553cd20e` seq=1401，959 字），块首是
 *     `description: \`读取扫描进度和已完成的强帧\`` + `command: \`$env:ReadInfo = …\`` + `workdir:`。
 *   · 外文广告词：1 例（同会话 seq=605，`เงินฟรี.` + `**Checking rendered variants**`）。
 *   · 单词填充：1 例（同会话 seq=386，整块就是 ` Proceeding.`）。
 *
 * 处理策略（0.1.11 定稿），按「这段内容在别处是否已有权威记录」分三类：
 *   · **删**：宿主上下文回显。它是注入内容的逐字复制，删掉不丢任何模型产出，
 *     留着只会把上一轮的摘要再喂回上游（正是污染上下文的机制）。
 *   · **删**：工具参数回显。这 959 字是**上一次工具调用的参数**，真正的调用记录在
 *     tool-call 块里（对用户可见、可复制），正文再念一遍纯属重复。早期版本想过
 *     「包进围栏留着」，但那样它仍然留在正文里 —— 用户要的是它不出现。
 *   · **只切掉垃圾前缀**：外文广告词。`เงินฟรี.**Checking rendered variants**` 里
 *     前半截是注入产物、后半截是模型真写的进度标题 —— 整块删会误删正文，所以只
 *     切掉开头那一串非中日韩文字与标点；切完为空才整块丢。
 *   · **删**：单词填充。整块只有一个 `Proceeding.`，没有信息。
 *
 * 判据不按文字系统一刀切（否则真实的外语对话会被误伤），只认「不含中日韩文字 +
 * 短块 + 属泰/高棉/阿拉伯/天城文」这一窄形态；单词填充也只认实测到的续写词。
 */

/** 宿主每步注入的上下文标记：出现在**块首**即判定为复述。 */
const RE_HOST_CONTEXT_ECHO =
  /^[\s\uFEFF]*(?:This assistant turn started at|Elapsed since the preceding step context:|Elapsed since the preceding model-visible message:|Last user message:|Time sampled while preparing turn|Browser time zone for this request:)/

/** 工具调用参数的序列化形态（宿主把 tool-call arguments 摊平后就是这个样子）。 */
const RE_TOOL_PARAM_HEAD = /^[\s\uFEFF]*(?:description|command|workdir|stdout|stderr)\s*:/
const RE_TOOL_PARAM_LINE = /(?:^|\n)[ \t]*(?:description|command|workdir|stdout|stderr)\s*:/g

/** 续写类填充词：整块只有这一个词 + 句号时，是上游退化的空转信号。 */
const FILLER_WORDS = new Set(['proceeding', 'continuing', 'resuming', 'onward'])
const RE_SINGLE_WORD = /^[\s\uFEFF]*([A-Za-z]{3,20})\.?[\s\uFEFF]*$/

/** 不含中日韩文字，且含泰/高棉/阿拉伯/天城文 —— 实测的广告词形态。 */
const RE_CJK_ANY = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef\u3040-\u30ff]/
const RE_AD_SCRIPT = /[\u0e00-\u0e7f\u1780-\u17ff\u0600-\u06ff\u0900-\u097f]/

/**
 * 块首那串「外文字符 + 空格 + 标点」，一直吃到遇到普通正文（ASCII 字母/中文）为止。
 * 刻意**不吃 `*` 和 `_`**：`**Checking …**` 里的星号是 markdown 加粗，属于模型正文，
 * 吃掉了会留下半个 `**` 变成乱码。
 */
const RE_AD_PREFIX =
  /^[\s\uFEFF]*(?:[\u0e00-\u0e7f\u1780-\u17ff\u0600-\u06ff\u0900-\u097f\u00a0-\u00bf\s.。、,，!！?？~—–\-]+)/u

/**
 * 判断一整段文字是否属于「上下文回显」类泄露。
 *
 * @param {string} text
 * @returns {{ action: 'drop' | 'trim', reason: string, text?: string } | null}
 *   `drop` = 整块丢掉；`trim` = 只切掉开头垃圾、`text` 给出切剩下的正文。
 */
export function detectContextEcho(text) {
  if (typeof text !== 'string') return null
  if (text.trim() === '') return null

  // ① 宿主上下文尾巴：块首紧贴标记，整块都是对注入内容的复述。
  if (RE_HOST_CONTEXT_ECHO.test(text)) return { action: 'drop', reason: 'host-context' }

  // ② 工具参数回显：块首是参数名，且块内至少两个参数行（单行 `command: …` 可能只是散文）。
  if (RE_TOOL_PARAM_HEAD.test(text)) {
    const params = text.match(RE_TOOL_PARAM_LINE) ?? []
    if (params.length >= 2) return { action: 'drop', reason: 'tool-params' }
  }

  // ③ 单词填充：整块就是一个续写类填充词。
  const word = RE_SINGLE_WORD.exec(text)
  if (word !== null && FILLER_WORDS.has(word[1].toLowerCase())) {
    return { action: 'drop', reason: 'filler' }
  }

  // ④ 外文广告词：短、无中日韩文字、含泰/高棉/阿拉伯/天城文。只切掉开头那串垃圾
  //    （`เงินฟรี.`），后面的 `**Checking rendered variants**` 是模型自己写的，要留。
  if (text.length <= 120 && !RE_CJK_ANY.test(text) && RE_AD_SCRIPT.test(text)) {
    const rest = text.replace(RE_AD_PREFIX, '')
    if (rest.trim() === '') return { action: 'drop', reason: 'ad-junk' }
    return { action: 'trim', reason: 'ad-junk', text: rest }
  }

  return null
}

/** 判据只要求「块首」命中，所以压住开头这一小截就够；再长就是正常长文了。 */
const ECHO_HOLD = 200

/** 各判据的字面块首（①② 用它们做「还可能命中」的早期排除）。 */
const ECHO_HEADS = [
  'This assistant turn started at',
  'Elapsed since the preceding step context:',
  'Elapsed since the preceding model-visible message:',
  'Last user message:',
  'Time sampled while preparing turn',
  'Browser time zone for this request:',
  'description:',
  'command:',
  'workdir:',
  'stdout:',
  'stderr:',
]

/**
 * 这半截文字**还有没有可能**被判为回显？
 *
 * 用它做早期排除：正常正文（尤其含中文的）在第一个字符上就能排除，不必压满
 * `ECHO_HOLD` 才放行 —— 否则每个块开头都会顿一下，那是可感知的回归。
 */
export function couldBeEcho(text) {
  const t = text.replace(/^[\s\uFEFF]+/, '')
  if (t === '') return true
  // 四条判据都以「块首无中日韩文字」为前提：①② 是 ASCII 字面量，③ 是 ASCII 单词，
  // ④ 明确要求不含 CJK。首字符是 CJK 就全部出局。
  if (RE_CJK_ANY.test(t[0])) return false
  for (const head of ECHO_HEADS) {
    if (head.startsWith(t) || t.startsWith(head)) return true
  }
  // 到此 ①② 已不可能。③ 还可能需要看完整块（整块只有一个 ASCII 单词）。
  if (/^[A-Za-z]{1,20}\.?$/.test(t)) return true
  // ④ 需要含泰/高棉/阿拉伯/天城文字符。
  return RE_AD_SCRIPT.test(t)
}

/**
 * 上下文回显闸门：先压住块首一小段，别让 `Elapsed since …` 之类先当正文闪一下。
 *
 * 与 `createThinkingGate` 的分工：那个负责把思考段搬走（内容要留，只是换块）；
 * 这个负责「这一类到底是不是回显」的早期判定 —— 判为回显的块首整段吞掉，
 * 判为非回显的立刻放行，正常正文只在首字符上过一次判定，没有额外延迟。
 *
 * 最终结论仍在 block-end 用全文重算：闸门只是让屏幕不闪，历史由 block-end 决定。
 */
export function createEchoGate() {
  let buffer = ''
  /** 'hold' 还没判；'pass' 已判不是回显；'drop' 整块都是回显 */
  let mode = 'hold'

  return {
    at() {
      buffer = ''
      mode = 'hold'
    },
    /**
     * @param {string} text 可见正文（已在 THINKING 闸门之后）
     * @returns {string} 现在可以发出去的部分
     */
    push(text) {
      if (mode === 'pass') return text
      if (mode === 'drop') return ''
      buffer += text
      if (buffer.length >= ECHO_HOLD || !couldBeEcho(buffer)) {
        const verdict = detectContextEcho(buffer)
        if (verdict !== null && verdict.action === 'drop') {
          buffer = ''
          mode = 'drop'
          return ''
        }
        mode = 'pass'
        // trim：判完就立刻切掉垃圾前缀，否则这一截会带着 `เงินฟรี.` 一起发出去。
        const out = verdict !== null && verdict.action === 'trim' ? (verdict.text ?? '') : buffer
        buffer = ''
        return out
      }
      return ''
    },
    /** 块结束 / 流结束：把还压着的一小截交出来（被吞的块这里就是空串）。 */
    settle() {
      const out = mode === 'hold' ? buffer : ''
      buffer = ''
      mode = 'pass'
      // 压着的一小截还没满 ECHO_HOLD 就没来得及判：这里补判一次，
      // 否则 ` Proceeding.` 这种 12 字的整块回显会靠 block-end 兜底、先闪一下。
      if (out !== '') {
        const verdict = detectContextEcho(out)
        if (verdict !== null && verdict.action === 'drop') return ''
        // trim 同理：切掉垃圾前缀再放行，否则屏幕上会先闪一下 `เงินฟรี.`。
        if (verdict !== null && verdict.action === 'trim') return verdict.text ?? ''
      }
      return out
    },
  }
}

// ── 裸工具调用 XML（没有 DSML 竖线前缀的调用残片）──────────────────────
/**
 * 第四条正文泄露通道：上游把工具调用写进正文时**漏掉了 `｜｜DSML｜｜` 标记**，
 * 只剩下工具名 + `<arg_key>`/`<arg_value>` 参数对 + `</tool_call>` 收尾。
 *
 * 本机实测（2026-12-17，全库 466 会话 / 11767 个 assistant text 块）：
 *   · `session-45af89d1…` seq=1464（527 字）：
 *     `<edit<arg_key>file_path</arg_key><arg_value>E:\…\README.md</arg_value>…</tool_call>`
 *   · 同会话 seq=2061（176 字）：
 *     `<read_image<arg_key>file_path</arg_key><arg_value>C:\…\5cce….png</arg_value></tool_call>`
 * 两条都**没有** `｜｜DSML｜｜` 标记、也不以 `$var=` 开头、更不是上下文回显 ——
 * 现有四条通道（sanitize / thinkingToReasoning / codeLeakFence / contextEchoGuard）
 * 对它一个字节都不动，用户看到的就是一整段 XML 散文。
 *
 * 处理方式与 0.1.9 的 DSML 整段调用一致：**不删内容、也不伪造成 tool-call 去执行**，
 * 而是原样包进 ```text 围栏留在正文里（`fenceizeCode`），并记 `track.block = true`，
 * 让「这一轮没真发过 tool-call」时的续跑兜底照旧生效。
 *
 * 判据刻意收窄：必须在代码区（围栏 / 行内反引号）之外，出现工具名紧接 `<arg_key>`
 * （或 `<tool_call>` / `<function_call>` 包裹），且同时有 `<arg_key>…</arg_key>` 与
 * `<arg_value>…</arg_value>` 参数对。正常讨论 XML 语法、HTML 标签、普通 `<arg_key>`
 * 字样都不会命中。
 */

/** 裸调用起点：`<tool<arg_key>`（允许工具名后跟 `>` 与空白）或包裹标签。 */
const RE_BARE_DIRECT_START = /<([A-Za-z_][\w.-]*)\s*>?\s*<arg_key>/g
const RE_BARE_WRAP_START = /<(?:tool_call|function_call)(?:\s[^>]*)?>/g
const RE_BARE_ARG_KEY_PAIR = /<arg_key>[\s\S]*?<\/arg_key>/
const RE_BARE_ARG_VALUE_PAIR = /<arg_value>[\s\S]*?<\/arg_value>/

/**
 * 在 text 里找第一段「裸工具调用 XML」的范围（代码区之外）。
 * 未闭合（上游断流）时一直延伸到文本结尾。
 *
 * @returns {{ start: number, end: number } | null}
 */
function findBareToolCallRange(text, from = 0) {
  if (typeof text !== 'string' || text === '') return null
  const protectedRanges = codeRanges(text)
  const inCode = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b)

  // ① 直接形态：`<edit<arg_key>…</arg_value></tool_call>`
  let directRange = null
  RE_BARE_DIRECT_START.lastIndex = from
  let direct
  while ((direct = RE_BARE_DIRECT_START.exec(text)) !== null) {
    const start = direct.index
    if (inCode(start)) continue
    const closeAt = text.indexOf('</tool_call>', start)
    const end = closeAt === -1 ? text.length : closeAt + '</tool_call>'.length
    const chunk = text.slice(start, end)
    if (RE_BARE_ARG_KEY_PAIR.test(chunk) && RE_BARE_ARG_VALUE_PAIR.test(chunk)) {
      directRange = { start, end }
      break
    }
  }

  // ② 包裹形态：`<tool_call>…<arg_key>…</arg_value></tool_call>`
  let wrapRange = null
  RE_BARE_WRAP_START.lastIndex = from
  let wrap
  while ((wrap = RE_BARE_WRAP_START.exec(text)) !== null) {
    const start = wrap.index
    if (inCode(start)) continue
    const closeTag = wrap[0].startsWith('<function_call') ? '</function_call>' : '</tool_call>'
    const closeAt = text.indexOf(closeTag, start)
    const end = closeAt === -1 ? text.length : closeAt + closeTag.length
    const chunk = text.slice(start, end)
    if (RE_BARE_ARG_KEY_PAIR.test(chunk) && RE_BARE_ARG_VALUE_PAIR.test(chunk)) {
      wrapRange = { start, end }
      break
    }
  }
  if (directRange === null) return wrapRange
  if (wrapRange === null) return directRange
  return directRange.start <= wrapRange.start ? directRange : wrapRange
}

/** 这段文字里是否含裸工具调用 XML 泄漏（代码区里的语法讨论不算）。 */
export function detectBareToolCall(text) {
  return findBareToolCallRange(text) !== null
}

/**
 * 把正文里的裸工具调用 XML 原样包进 ```text 围栏，其余正文一个字不动。
 * 若调用前面/后面紧贴正文，补一个换行让围栏落在行首。
 */
export function fenceBareToolCalls(text) {
  if (typeof text !== 'string' || text === '') return text
  let out = ''
  let cursor = 0
  let guard = 0
  for (;;) {
    const range = findBareToolCallRange(text, cursor)
    if (range === null) break
    out += text.slice(cursor, range.start)
    const call = text.slice(range.start, range.end)
    const before = out
    const lead = before !== '' && !before.endsWith('\n') ? '\n' : ''
    const after = text.slice(range.end)
    const tail = after !== '' && !after.startsWith('\n') ? '\n' : ''
    out += lead + fenceizeCode(call, 'text') + tail
    cursor = range.end
    guard += 1
    if (guard > 50) break
  }
  out += text.slice(cursor)
  return out
}

/**
 * 裸工具调用闸门：流式阶段一旦看出开头是裸调用，就把整块压住不外发，
 * 避免原始 XML 先以正文闪一下；最终由 block-end 的围栏版整体替换。
 * 与 `createEchoGate` 同形：判非裸调用的立刻放行。
 */
function barePrefixVerdict(text) {
  const t = text.replace(/^[\s\uFEFF]+/, '')
  if (t === '') return 'hold'
  if (t[0] !== '<') return 'pass'
  // 只有 `<` 或 `<` + 空白：后面可能紧跟工具名，先压住等下一个分片
  if (/^<\s*$/.test(t)) return 'hold'
  const name = /^<([A-Za-z_][\w.-]*)/.exec(t)
  if (name === null) return 'pass'
  const toolName = name[1]
  const rest = t.slice(name[0].length)
  if (rest === '') return 'hold'
  // 直接形态：工具名后紧跟 `<arg_key>`
  if (rest.startsWith('<arg_key>')) return 'suppress'
  if (rest.startsWith('<') && '<arg_key>'.startsWith(rest)) return 'hold'
  // 包裹形态：`<tool_call>` / `<function_call>`
  if (toolName === 'tool_call' || toolName === 'function_call') {
    if (rest === '') return 'hold'
    if (!rest.startsWith('>') && !rest.startsWith(' ') && !rest.startsWith('\t')) return 'pass'
    const gt = rest.indexOf('>')
    if (gt === -1) return rest.length < 200 ? 'hold' : 'pass'
    const after = rest.slice(gt + 1).replace(/^[\s\uFEFF]+/, '')
    if (after === '') return 'hold'
    if (after.startsWith('<arg_key>')) return 'suppress'
    if (after.startsWith('<') && '<arg_key>'.startsWith(after)) return 'hold'
    return 'pass'
  }
  // 普通标签：只有 `<name>` 后面紧跟（或正在输入）`<arg_key>` 才算候选
  if (rest.startsWith('>')) {
    const after = rest.slice(1).replace(/^[\s\uFEFF]+/, '')
    if (after === '') return 'hold'
    if (after.startsWith('<arg_key>')) return 'suppress'
    if (after.startsWith('<') && '<arg_key>'.startsWith(after)) return 'hold'
    return 'pass'
  }
  // 工具名后跟空白但不是 `>`（例如 `<div class=…`）：不是裸调用
  return 'pass'
}

export function createBareToolCallGate() {
  let buffer = ''
  /** 'hold' 还没判；'pass' 已判不是裸调用；'suppress' 整块压住等 block-end */
  let mode = 'hold'
  return {
    at() {
      buffer = ''
      mode = 'hold'
    },
    /** @returns {string} 现在可以发出去的正文 */
    push(text) {
      if (mode === 'pass') return text
      if (mode === 'suppress') return ''
      buffer += text
      const verdict = barePrefixVerdict(buffer)
      if (verdict === 'suppress') {
        buffer = ''
        mode = 'suppress'
        return ''
      }
      if (verdict === 'pass') {
        const out = buffer
        buffer = ''
        mode = 'pass'
        return out
      }
      return ''
    },
    settle() {
      const out = mode === 'hold' ? buffer : ''
      buffer = ''
      mode = 'pass'
      return out
    },
  }
}

// ── 内部摘要泄露（<summary>）与严重乱码 ─────────────────────────────
/**
 * 上游把「内部上下文压缩摘要」整段当正文产出：
 *   `<summary>\n## 1. Primary Request and Intent …</summary>`
 * 或中文 `1. **主要请求和意图：**`。本机 522 个会话里实测 5 例（2026-12-22 扫描），
 * 没有一条用户消息要求过它 —— 全是上游擅自输出，且会污染下一轮历史。
 *
 * 判据：标签必须在代码区（围栏/行内反引号）之外，且内部像压缩摘要
 * （含已知小节标题，或位于块首且内容不短）。整段删掉，不包围栏：
 * 摘要本身就是给模型看的内部记录，不是给用户的正文。
 */
const RE_COMPACTION_HEADING =
  /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\d+[.、)]\s*)?(?:\*\*)?\s*(?:Primary Request and Intent|Key Technical Concepts|Files and Code Sections|All user messages|Pending Tasks|Current Work|Optional Next Step|Problem Solving|Errors and fixes|主要请求和意图|关键技术概念|文件和代码段|所有用户消息|待办任务|当前工作|可选的下一步|问题解决|错误和修复)/i
const RE_SUMMARY_OPEN = /<\s*summary(?:\s[^>]*)?>/gi

/** 在代码区之外找所有匹配 `re`（必须带 g）的位置。 */
function matchesOutsideCode(text, re, isProtected) {
  const out = []
  const clone = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  let m
  while ((m = clone.exec(text)) !== null) {
    if (!isProtected(m.index)) out.push(m)
    if (m[0] === '') clone.lastIndex += 1
  }
  return out
}

/**
 * 找正文里「整段内部摘要」的区间（闭区间转为 `[start, end)`）。
 * 未闭合的 `<summary>` 只在内容确实像摘要时删到块尾（上游截断形态）。
 */
function summaryLeakRanges(text) {
  if (typeof text !== 'string' || text === '') return []
  if (!/<[^>]*summary/i.test(text)) return []
  const protectedRanges = codeRanges(text)
  const covered = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b)
  const ranges = []
  const opens = matchesOutsideCode(text, RE_SUMMARY_OPEN, covered)
  for (const open of opens) {
    const start = open.index
    if (ranges.length > 0 && start < ranges[ranges.length - 1][1]) continue
    const openEnd = start + open[0].length
    // 从 openEnd 起找代码区外的闭合标签
    const closeRe = /<\s*\/\s*summary\s*>/gi
    closeRe.lastIndex = openEnd
    let close = closeRe.exec(text)
    while (close !== null && covered(close.index)) close = closeRe.exec(text)
    const innerEnd = close === null ? text.length : close.index
    const end = close === null ? text.length : close.index + close[0].length
    const inner = text.slice(openEnd, innerEnd)
    const before = text.slice(0, start)
    const heading = RE_COMPACTION_HEADING.test(inner)
    const atBlockStart = before.trim() === ''
    if (heading || (atBlockStart && inner.length >= 150)) {
      ranges.push([start, end])
    }
  }
  return ranges
}

function summaryLeakVerdict(text) {
  const ranges = summaryLeakRanges(text)
  if (ranges.length === 0) return null
  let out = ''
  let cursor = 0
  for (const [a, b] of ranges) {
    out += text.slice(cursor, a)
    cursor = b
  }
  out += text.slice(cursor)
  // 删除后残留的孤立闭合标签一并抹掉（代码区里的不算，那是被讨论的对象）
  const protectedRanges = codeRanges(out)
  const covered = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b)
  const orphans = matchesOutsideCode(out, /<\s*\/\s*summary\s*>/gi, covered)
  for (let i = orphans.length - 1; i >= 0; i -= 1) {
    const m = orphans[i]
    out = out.slice(0, m.index) + out.slice(m.index + m[0].length)
  }
  out = out.trim()
  return out === '' ? { action: 'drop', text: '' } : { action: 'strip', text: out }
}

/**
 * 正文里居然整段 `<summary>` 时判定为内部摘要泄露。
 * @returns {{action:'drop'|'strip', text:string}|null}
 */
export function detectSummaryLeak(text) {
  return summaryLeakVerdict(text)
}

/**
 * 流式闸门：块开头就是 `<summary>` 时先把开头压住，整段压掉避免闪一下。
 * 和 `createEchoGate` 同形；判非 `<summary>` 的立刻放行。
 */
export function createSummaryGate() {
  let buffer = ''
  /** 'hold' 还没判；'pass' 已判不是摘要；'drop' 开头就是 <summary>，整块压住 */
  let mode = 'hold'
  return {
    at() {
      buffer = ''
      mode = 'hold'
    },
    push(text) {
      if (mode === 'pass') return text
      if (mode === 'drop') return ''
      buffer += text
      const t = buffer.replace(/^[\s\uFEFF]+/, '')
      if (t === '') return ''
      if (t[0] !== '<') {
        mode = 'pass'
        const out = buffer
        buffer = ''
        return out
      }
      const afterLt = t.slice(1).replace(/^\s+/, '')
      if (afterLt === '') return ''
      const lower = afterLt.toLowerCase()
      if (lower.startsWith('summary')) {
        const rest = lower.slice(7)
        if (rest === '') return ''
        if (rest[0] === '>') {
          buffer = ''
          mode = 'drop'
          return ''
        }
      } else if ('summary'.startsWith(lower)) {
        return ''
      }
      mode = 'pass'
      const out = buffer
      buffer = ''
      return out
    },
    settle() {
      const out = mode === 'hold' ? buffer : ''
      buffer = ''
      mode = 'pass'
      return out
    },
  }
}

/**
 * 严重乱码判据。
 *
 * 真实样本（session-97e1163a，turn4 seq5686）：中文正文里混入大量随机外文词
 * （俄语、阿拉伯语、希伯来语、日语、韩语、希腊语、泰语 7 种文字，82 个外文字符）
 * 以及 `<|place_holder_mm_span_0442|>`、`<｜place▁holder▁no▁707｜>` 占位符，
 * 整段已经不可读。代码围栏/行内反引号内的内容不算（可能在讨论语言或贴样本）。
 *
 * 命中条件（任一）：
 *   ① 块内（代码区外）出现 placeholder token；
 *   ② 代码区外出现 ≥3 种「非汉字非拉丁」文字，且外文字符 ≥6。
 * 单个 U+FFFD（`如���：`）是偶发替换符，不触发（避免误删正常回复）。
 */
const RE_PLACEHOLDER_TOKEN = /<\|place_holder[^>]*\|>|<｜place[^｜]*holder[^｜]*｜>/gi

/** 非汉字、非拉丁的外文字母（按「文字系统」分组，每组一个测试）。 */
const SCRIPT_RANGES = [
  ['greek', 0x0370, 0x03ff],
  ['greek-ext', 0x1f00, 0x1fff],
  ['cyrillic', 0x0400, 0x052f],
  ['hebrew', 0x0590, 0x05ff],
  ['arabic', 0x0600, 0x06ff],
  ['arabic-ext', 0x0750, 0x077f],
  ['devanagari', 0x0900, 0x097f],
  ['bengali', 0x0980, 0x09ff],
  ['thai', 0x0e00, 0x0e7f],
  ['khmer', 0x1780, 0x17ff],
  ['kana', 0x3040, 0x30ff],
  ['hangul', 0xac00, 0xd7af],
]

export function detectGarbled(text) {
  if (typeof text !== 'string' || text.length < 40) return null
  const protectedRanges = codeRanges(text)
  const covered = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b)
  const tokenMatches = matchesOutsideCode(text, RE_PLACEHOLDER_TOKEN, covered)
  if (tokenMatches.length > 0) {
    return { reason: 'placeholder-token', tokens: tokenMatches.length }
  }
  const scripts = new Set()
  let foreign = 0
  for (let i = 0; i < text.length; i += 1) {
    if (covered(i)) continue
    const cp = text.codePointAt(i)
    if (cp >= 0x10000) i += 1
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x20000 && cp <= 0x2a6df) ||
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a) ||
      (cp >= 0xc0 && cp <= 0x24f)
    ) {
      continue
    }
    for (const [name, lo, hi] of SCRIPT_RANGES) {
      if (cp >= lo && cp <= hi) {
        foreign += 1
        scripts.add(name)
        break
      }
    }
  }
  if (scripts.size >= 3 && foreign >= 6) {
    return { reason: 'mixed-scripts', scripts: [...scripts], foreignChars: foreign }
  }
  return null
}

// ── 续跑判据 ─────────────────────────────────────────────────────────
/**
 * 报文里「本机/上游网络临时波动」的明确信号。
 *
 * 上游常把传输层失败误分类成 `INVALID_REQUEST`（本机 88 个 INVALID_REQUEST 里
 * 大量是 `400: read body: read tcp 127.0.0.1:...: i/o timeout`）。这类发继续
 * 能真正解决。对照 @aiwayds/dsh-llm-net-retry 的 collectErrorStrings → 分类盲区
 * 做法，只认明确的传输层信号，避免把「余额不足 / prompt 太长 / 体积过大」误判成可续。
 */
const RE_TRANSIENT_MESSAGE =
  /\b(?:i\/o timeout|read tcp|connection reset|connection refused|socket hang up|network[_ ]error|unexpected eof|stream[_ ](?:read[_ ]error|interrupted|closed)|bad record mac|econnreset|econnrefused|etimedout|epipe|eai_again|tls handshake|timed out)\b/i

/**
 * 顶层码里属于「上游把什么都往里塞」的兜底分类，允许用报文推翻顶层判定。
 * 明确的永久错误码（QUOTA / AUTH / CONTEXT_WINDOW_EXCEEDED / HTTP_413 …）不在此列，
 * 信任码本身，不被报文带偏 —— 保留用户已验收的行为。
 */
const MISCLASSIFIED_CODES = new Set([
  'INVALID_REQUEST',
  'CLIENT_ERROR',
  'PI_AI_ERROR',
  'UNKNOWN',
  'MALFORMED_RESPONSE',
  'EMPTY_RESPONSE',
  'STREAM_CLOSED',
  'NETWORK_ERROR',
])

/**
 * 宿主自己已经在**同一个 step 内**重试过的错误码。
 *
 * DSH ≥0.2.2 的模型设置页多了「重试策略」（默认「仅临时错误」），执行器是
 * `@deepseek-ai/dsh-llm-retry`：它挂在 `agent/request-error` 上，重跑失败的 step
 * （同一 turn、同一份持久历史），默认 5 次、500ms→10s 指数退避、带 ±10% 抖动，
 * 默认可重试集就是 `EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT`
 * （asar 实测 0.2.2-rc.3：dsh-llm/lib/index.js 的 DEFAULT_RETRYABLE_CODES）。
 *
 * 与本插件 `retryCodes` 的交集就是下面这四个码。交集部分由宿主兜住之后，插件再补一条
 * 「继续」等于对同一份请求再打一轮 —— 拿到 turn/end 时重试早就耗尽了。
 * 所以默认交给宿主，插件只保留宿主不管的那部分（`MALFORMED_RESPONSE` / `PI_AI_ERROR` /
 * `UNKNOWN` / `STREAM_CLOSED` / `NETWORK_ERROR` 与报文化细分）。
 *
 * 刻意不含 `RATE_LIMIT`：插件本来就不续它（见 `neverCodes`），不是重叠面。
 */
export const HOST_RETRIED_CODES = new Set([
  'EMPTY_RESPONSE',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

function looksTransient(message) {
  return RE_TRANSIENT_MESSAGE.test(message)
}

/**
 * 报文里「发继续也修不好」的凭据/配置类永久错误。
 * 这些本该由各自的顶层码（AUTH / MISSING_CREDENTIAL / UNKNOWN_MODEL / QUOTA）拦下，
 * 但本机出现过被塞进 `UNKNOWN`（`未配置凭据，请先登录`）的情形。按报文否决，
 * 与「载荷级分类」的市场做法一致。刻意避开 `credits / add credits` 这类含糊措辞 ——
 * PI_AI_ERROR 常见的 `in_flight_budget_exhausted` 写的是 "Retry after in-flight
 * requests settle"，那其实是可重试的，不能被误杀。
 */
const RE_PERMANENT_MESSAGE =
  /(?:no usable credential|未配置凭据|请先登录|log in first|missing credential|token expired or incorrect|insufficient balance|has no configured model|no configured model)/i

function looksPermanent(message) {
  return RE_PERMANENT_MESSAGE.test(message)
}

/**
 * 这个错误码是否被设置页明确取消勾选了。
 *
 * 与「不在 retryCodes 里」是两件事：retryCodes 只决定**最后一步**放不放行，
 * 而 MISCLASSIFIED_CODES 那段会先按报文把码重新判成可续。所以取消勾选必须是
 * 一道前置闸门，否则「关掉 TIMEOUT」会被报文里的 `timed out` 绕过。
 */
function disabled(cfg, code) {
  return Array.isArray(cfg?.disabledCodes) && cfg.disabledCodes.includes(code)
}

/**
 * 这个错误码是否被设置页**显式勾选**（用户要求插件也接手）。
 *
 * 与 `retryCodes.includes(code)` 的区别：默认 `retryCodes` 里就含 TRANSPORT/TIMEOUT 等
 * 宿主重叠码，但宿主豁免会先一步拦下它们。只有用户亲手勾上（进 forceCodes）才算「想接手」，
 * 但**能不能真的接手还要看宿主重试是否在生效**（见 `hostRetryActive`）。
 */
function forced(cfg, code) {
  return Array.isArray(cfg?.forceCodes) && cfg.forceCodes.includes(code)
}

/**
 * 用户亲手勾上、且这个码**允许越过 `neverCodes`** 的黑名单拦截。
 *
 * 背景：`neverCodes` 里多数是「发继续只会照样报错」的码（配额、上下文超限、缺凭据），
 * 这些不该给用户「勾了就能救」的错觉。但实测里有两类例外 ——
 *   · `AUTH`：44 次里 13 次续跑、7 次跑完整轮，用户换密钥/换额度后发继续确实能接着干；
 *   · `INVALID_REQUEST`：89 次里 54 次续跑、20 次跑完整轮，其中大量是本机
 *     `read tcp … i/o timeout` 被误分类成 400，这类续跑有效。
 * 所以这两个码留在 `neverCodes`（默认不续）但标了 `forceable`：勾上才越过。
 * `QUOTA` / `CONTEXT_WINDOW_EXCEEDED` / `MISSING_CREDENTIAL` 没有这个标记，勾了也拦。
 */
function forceable(cfg, code) {
  if (!forced(cfg, code)) return false
  const option = CODE_OPTIONS.find((candidate) => candidate.code === code)
  return option?.forceable === true
}

/**
 * 本轮 DSH 自带的「重试策略」（`@deepseek-ai/dsh-llm-retry`）是否真的在生效。
 *
 * 判据只用**运行时证据**：本轮里出现过 `llm/retry` 事件就说明宿主确实接管了这个错误码
 * 并排了退避重试；没出现过就说明它没接手（provider 没配 retryPolicy、该码不在
 * `retryableCodes` 里、或 llm-retry 根本没装）。
 *
 * 为什么不读 provider 的 retryPolicy：那份配置在 provider 注册表里，插件侧没有稳定读口；
 * 而 `llm/retry` 是宿主自己 `agent.session.append` 出来的事实，比读配置更可靠 ——
 * 「配置里写着要重试」和「这次真的重试了」是两件事，用户要的是后者。
 */
function hostRetryActive(state) {
  return state?.hostRetry === true
}

/**
 * 可在设置页逐项勾选的「自动续跑错误类型」注册表。
 *
 * 为什么每个码一个独立开关、而不是一个数组：
 *   0.2.2-rc.5 的 `validateVolatilePlacement` 禁止 volatile 字段出现在数组元素里
 *   （`volatile fields require a fixed object path without an enclosing volatile field`），
 *   而只有 volatile 字段能被设置页写入且不重启插件。所以「多选」= 一组 boolean。
 *
 * `group` 决定这一项是否与 DSH 自带「重试策略」重复（用户要求：重复项要写明、
 * 默认不勾、以 DSH 自带重试优先）。
 */
export const CODE_OPTIONS = [
  // ── 与 DSH 自带「重试策略」重复（默认不勾）──────────────────────────
  {
    field: 'retryEmptyResponse',
    code: 'EMPTY_RESPONSE',
    label: '空响应',
    hint: '上游返回了空内容，既没有正文也没有工具调用。与 DSH 设置里的「空响应」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryMalformedResponse',
    code: 'MALFORMED_RESPONSE',
    label: '响应格式错误',
    hint: '上游返回的数据结构无法解析。与 DSH 设置里的「响应格式错误」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryQuota',
    code: 'QUOTA',
    label: '配额已用尽',
    hint: '账号额度或余额已耗尽，续跑也只会再报一次。与 DSH 设置里的「配额已用尽」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryRateLimit',
    code: 'RATE_LIMIT',
    label: '请求限流',
    hint: '请求太频繁被上游限流。与 DSH 设置里的「请求限流」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryServer',
    code: 'SERVER',
    label: '服务器错误',
    hint: '上游返回 5xx 服务器故障。与 DSH 设置里的「服务器错误」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryStreamClosed',
    code: 'STREAM_CLOSED',
    label: '流提前结束',
    hint: '上游在正常收尾前关闭了输出流。与 DSH 设置里的「流提前结束」重复。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryTimeout',
    code: 'TIMEOUT',
    label: '超时',
    hint: '请求超时或流空闲超时（例如「Request timed out.」「pi-ai stream idle timeout」）。与 DSH 设置里的「超时」重复。本机实测 23 次里续跑 11 次、只有 2 次真出内容。',
    group: 'dsh',
    defaultOn: false,
  },
  {
    field: 'retryTransport',
    code: 'TRANSPORT',
    label: '网络中断',
    hint: '传输层断开或连接失败（例如「Connection error.」「upstream stream ended before a completion event」）。与 DSH 设置里的「网络错误」重复。本机实测 10 次里续跑 4 次、全部没有产出，靠继续基本救不回来。',
    group: 'dsh',
    defaultOn: false,
  },

  // ── 插件自有（DSH 自带重试不含，默认勾选）────────────────────────────
  {
    field: 'retryPiAiError',
    code: 'PI_AI_ERROR',
    label: '上游流被中断',
    hint: '上游响应流意外中断（例如「Upstream response stream was interrupted」）。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: true,
  },
  {
    field: 'retryUnknown',
    code: 'UNKNOWN',
    label: '未分类错误',
    hint: '上游返回了无法归类的错误，插件会按报错文本再判断是否值得续跑。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: true,
  },
  {
    field: 'retryNetworkError',
    code: 'NETWORK_ERROR',
    label: '网络错误（插件侧）',
    hint: 'DNS、TLS 或 socket 层网络错误。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: true,
  },
  {
    field: 'retryMaxTokens',
    code: 'MAX_TOKENS',
    label: '输出被截断',
    hint: '单次回复达到输出 token 上限，续跑能接着写。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: true,
  },
  {
    field: 'retryAuth',
    code: 'AUTH',
    label: '鉴权失败 / 密钥无效',
    hint: 'API 密钥无效或鉴权失败，界面上会显示成「API 密钥无效」。本机实测 44 次里续跑 13 次、10 次真出内容、7 次跑完整轮（换密钥/换额度后继续确实能接着干），所以留成可选项但不默认勾。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: false,
    // 允许勾选后越过 neverCodes：用户实测「换了密钥再发继续」是有效路径。
    forceable: true,
  },
  {
    field: 'retryInvalidRequest',
    code: 'INVALID_REQUEST',
    label: '请求被上游拒绝',
    hint: '上游返回 400/非预期拒绝。本机实测 89 次里续跑 54 次、34 次真出内容、20 次跑完整轮 —— 其中大量是 `read tcp … i/o timeout` 被误分类成 InvalidRequest，这类续跑有效；真正的坏请求仍会被报文判据拦下。DSH 自带重试不含此码。',
    group: 'plugin',
    defaultOn: false,
    // 同上：勾选后允许越过 neverCodes（默认不勾，行为不变）。
    forceable: true,
  },
]

/** 字段名 → 注册项，便于按开关反查错误码。 */
const CODE_BY_FIELD = new Map(CODE_OPTIONS.map((option) => [option.field, option]))

const DEFAULT_CONFIG = {
  enabled: true,
  /** 把泄漏的标记从显示里抹掉。 */
  sanitize: true,
  /**
   * DSML 整段工具调用漏进正文时：不删掉，包进代码围栏留在正文（0.1.9 起，默认开）。
   *
   * 为什么改（用户实测 m02746）：删掉会让那一轮白跑 —— 宿主 agent-loop 组装完
   * assistant 消息后 `toolCalls.length === 0` 就 `return {kind:'completed'}`，
   * 这一轮既没有工具可执行也没有正文可看。而空 text block 不会让历史出错
   * （serialize.ts 会 skip）。包围栏后内容不丢，`track.block` 仍为 true，
   * 「没真发过 tool-call」的补发「继续」照旧生效。
   */
  dsmlToFence: true,
  /**
   * THINKING 泄露：把正文里 `<thinking>…</thinking>` 的那一段搬回 reasoning 块。
   *
   * 为什么不是「补齐标签」：DSH 不认识 `<thinking>` 这个语法，补全标签它也只是字面文字。
   * 真正能让它变成「思考」的通道是 `block-end` 的 `block.type`（BlockAssembler 以它为准），
   * 所以这里做的是把这段文字从 text 块搬到 reasoning 块 —— 渲染上就是那个可折叠的思考行。
   * 见 `splitThinkingSegments` / `createThinkingGate` 上面的长注释。
   */
  thinkingToReasoning: true,
  /**
   * 代码泄露：上游把「准备执行的命令 / 补丁」念进正文时，把这段包进代码围栏。
   *
   * 只做显示层归位（内容一字不改、不进 tool-call、不改变执行语义），原因见
   * `detectCodeLeak` 上面的长注释。默认开。
   */
  codeLeakFence: true,
  /**
   * 上下文回显：上游把**宿主注入的上下文**（`Elapsed since…` / `This assistant turn started at…` /
   * `Last user message:` / `Time sampled while preparing turn…`）或**刚发起的工具调用参数**
   * 原样复述进正文时清理掉。实测 462 个会话里共 6 例，形态与处置见 `detectContextEcho`
   * 上面的长注释。默认开。
   */
  contextEchoGuard: true,
  /**
   * 裸工具调用 XML：上游把工具调用写进正文时漏掉 `｜｜DSML｜｜` 标记，只剩
   * `<edit<arg_key>…</arg_value></tool_call>` / `<read_image<arg_key>…</arg_value></tool_call>`
   * 这种形态。与 DSML 整段调用同样处理：原样包进 ```text 围栏留在正文，
   * 并记 `block`，让「这一轮没真发过 tool-call」的续跑兜底生效。默认开。
   */
  bareToolCallGuard: true,
  /**
   * 内部摘要泄露：上游把上下文压缩摘要（`<summary>## 1. Primary Request and Intent …</summary>`）
   * 当正文产出。整段删掉并记 `leak`+`dropped`；本轮没有真 tool-call 时补发「继续」。
   * 本机实测 5 例（2026-12-22 扫描 522 会话），没有一条用户消息要求过它。默认开。
   */
  summaryLeakGuard: true,
  /**
   * 严重乱码：正文里混入 ≥3 种非汉字非拉丁文字（≥6 字符）或 placeholder token
   * （`<|place_holder…|>` / `<｜place▁holder…｜>`）时整块丢弃并记 `dropped`。
   * 实测样本：session-97e1163a turn4 seq5686。代码区内的内容不判。默认开。
   */
  garbledTextGuard: true,
  /** 自动补发 继续。 */
  autoContinue: true,
  continueText: '继续',
  /** 同一会话连续续跑的上限，超过就停下等人（用户要求：连续 3 次失败后不再发继续）。 */
  maxConsecutive: 3,
  /**
   * 发「继续」能真正解决的失败：网络/上游临时波动、单次回复输出 token 到顶、空响应。
   * 依据本机 317 个 error 轮报文 + 市场同类插件对比（dsh-auto-continue / dsh-llm-net-retry）：
   *   · EMPTY_RESPONSE / STREAM_CLOSED / NETWORK_ERROR 属官方可重试集 / 分类盲区，本机 0 次但可能出现；
   *   · PI_AI_ERROR / MALFORMED_RESPONSE / SERVER / TIMEOUT / TRANSPORT / UNKNOWN 是既有上游抖动集。
   * 刻意不内置 QUOTA / RATE_LIMIT：本机报文显示是账号受限/余额不足/定时解禁，1–2 秒后立即发继续无益，
   * 且 dsh-llm 已在 step 内带退避重试过 RATE_LIMIT；保留用户已验收行为。
   */
  retryCodes: [
    'TIMEOUT',
    'TRANSPORT',
    'SERVER',
    'MALFORMED_RESPONSE',
    'PI_AI_ERROR',
    'UNKNOWN',
    'EMPTY_RESPONSE',
    'STREAM_CLOSED',
    'NETWORK_ERROR',
  ],
  /** 发继续只会再报一次同样的错，不续（尤其上下文总体超限：只能新开对话/压缩）。 */
  neverCodes: [
    'QUOTA',
    'QUOTA_EXCEEDED',
    'ACCOUNT_QUOTA',
    'RATE_LIMIT',
    'AUTH',
    'MISSING_CREDENTIAL',
    'CONTEXT_WINDOW_EXCEEDED',
    'UNKNOWN_MODEL',
    'HTTP_413',
    'CLIENT_ERROR',
    'INVALID_REQUEST',
  ],
  /** tail-close 且正文短于这个字符数，视为「这一轮什么都没产出」。 */
  tailCloseMinChars: 80,
  /**
   * ★ 与宿主重叠部分的开关（0.1.4）。
   * true（默认）= 与 DSH 自己的「重试策略」重叠的四个码
   *   （`EMPTY_RESPONSE / SERVER / TIMEOUT / TRANSPORT`，见 `HOST_RETRIED_CODES`）
   *   交给 `@deepseek-ai/dsh-llm-retry` 在 step 内退避重试，插件不再叠加一条「继续」，
   *   避免同一份请求被打两遍。
   * false = 恢复 0.1.3 的行为：宿主重试耗尽、turn 报错之后，插件再补一条继续兜底。
   * 什么时候该切 false：宿主根本没有这套重试时 —— DSH < 0.2.2，或从 profile 的
   * `cordis.patch.yml` 里摘掉了 `llm-retry` 那一行。（设置页只有 normal / always 两档，
   * 删掉 `retryPolicy` 并不等于关掉重试：llm-deepseek 的缺省就是 normal + 5 次。）
   * 代码里两套判据都保留，这里只是把重叠的那部分关掉，不删逻辑。
   */
  skipHostRetriedCodes: true,
}

/**
 * 设置页可见的配置字段（schemastery）。
 *
 * 两条硬约束决定了它的形状：
 *   ① 只有标了 `.volatile()` 的字段能被设置页写入，且改完**不重启插件**、原地生效；
 *   ② `validateVolatilePlacement` 禁止 volatile 字段出现在数组元素里
 *      （`volatile fields require a fixed object path without an enclosing volatile field`），
 *      所以「错误类型多选」只能拆成 14 个独立 boolean，不能是一个数组。
 *
 * `retryCodes` / `neverCodes` 刻意不进这里：它们是内部判据数组，由 DEFAULT_CONFIG 兜底，
 * 用户在界面上看到的是上面的 boolean 勾选框。
 *
 * `z` 拿不到时（离线单测）这里就是 undefined —— 宿主没拿到 schema 只按 profile 的 yaml
 * 取值，行为与 0.1.4 一致；判据本身由 resolveConfig 兜底，不受影响。
 */
export const Config =
  z === undefined
    ? undefined
    : z.object({
        /** 总开关：关掉后既不洗标记也不续跑。 */
        enabled: z.boolean().default(true).volatile(),
        /** DSML 补全：把漏进正文的标记抹掉。 */
        sanitize: z.boolean().default(true).volatile(),
        /** DSML 整段工具调用漏进正文时，包进代码围栏留在正文（不删内容）。 */
        dsmlToFence: z.boolean().default(true).volatile(),
        /** THINKING 泄露：把 `<thinking>…</thinking>` 那段从正文搬回思考块。 */
        thinkingToReasoning: z.boolean().default(true).volatile(),
        /** 代码泄露：把念进正文的命令/补丁包进代码围栏。 */
        codeLeakFence: z.boolean().default(true).volatile(),
        /** 上下文回显：把复述的宿主上下文与工具参数回显从正文里删掉。 */
        contextEchoGuard: z.boolean().default(true).volatile(),
        /** 裸工具调用 XML（没有 DSML 标记前缀）：包进代码围栏留在正文。 */
        bareToolCallGuard: z.boolean().default(true).volatile(),
        /** 内部摘要泄露（`<summary>…</summary>`）：整段删掉。 */
        summaryLeakGuard: z.boolean().default(true).volatile(),
        /** 严重乱码（多文字系统混杂 / placeholder token）：整块丢弃。 */
        garbledTextGuard: z.boolean().default(true).volatile(),
        /** 自动补发「继续」。 */
        autoContinue: z.boolean().default(true).volatile(),
        /** 补发的内容（默认「继续」）。 */
        continueText: z.string().default('继续').volatile(),
        /** 同一会话连续续跑上限。 */
        maxConsecutive: z.number().step(1).min(1).max(100).default(3).volatile(),
        /** tail-close 且正文短于这个字符数时视为「什么都没产出」。 */
        tailCloseMinChars: z.number().step(1).min(1).default(80).volatile(),
        /** 与 DSH 自带「重试策略」重叠的码是否交给宿主处理（默认交）。 */
        skipHostRetriedCodes: z.boolean().default(true).volatile(),

        // ── 14 个错误类型勾选框（顺序与 CODE_OPTIONS 一致，勿单独增删）────
        retryEmptyResponse: z.boolean().default(false).volatile(),
        retryMalformedResponse: z.boolean().default(false).volatile(),
        retryQuota: z.boolean().default(false).volatile(),
        retryRateLimit: z.boolean().default(false).volatile(),
        retryServer: z.boolean().default(false).volatile(),
        retryStreamClosed: z.boolean().default(false).volatile(),
        retryTimeout: z.boolean().default(false).volatile(),
        retryTransport: z.boolean().default(false).volatile(),
        retryPiAiError: z.boolean().default(true).volatile(),
        retryUnknown: z.boolean().default(true).volatile(),
        retryNetworkError: z.boolean().default(true).volatile(),
        retryMaxTokens: z.boolean().default(true).volatile(),
        retryAuth: z.boolean().default(false).volatile(),
        retryInvalidRequest: z.boolean().default(false).volatile(),
      })

/** 从配置对象里读值：兼容 schemastery 的 ref（有 `.get()`）与普通对象。 */
function slotValue(slot) {
  if (slot === undefined || slot === null) return undefined
  if (typeof slot === 'object' && typeof slot.get === 'function') return slot.get()
  return slot
}

/**
 * 把「插件配置」（可能是 schemastery 的 ref 对象，也可能是普通对象/未给）归一成
 * `resolveConfig` 认识的普通对象。
 *
 * 为什么要每次重新读：volatile 字段改动不会重启插件，`apply` 里不能只读一次快照，
 * 否则设置页改了开关要等下次重启才生效。`loader/volatile-update` 时重新归一即可。
 */
function readConfigSource(source) {
  if (source === undefined || source === null) return {}
  const plain = {}
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const value = slotValue(source[key])
    if (value !== undefined) plain[key] = value
  }
  for (const option of CODE_OPTIONS) {
    const value = slotValue(source[option.field])
    if (value !== undefined) plain[option.field] = value
  }
  return plain
}

/**
 * 从 `CODE_OPTIONS` 的 boolean 开关里读出「显式开启」和「显式关闭」的码。
 *
 * 只认**显式给出 boolean** 的字段：
 *   - 一个都没有（例如老 profile 里只有 retryCodes 数组、或单测直接 `resolveConfig({})`）
 *     → 返回 undefined，继续沿用 `retryCodes` / `neverCodes` 数组，行为与 0.1.4 完全一致；
 *   - 有（设置页总会写全 13 个）→ 这些开关成为权威，数组按差集合并。
 * 这样「加设置页」不会悄悄改掉老用户既有的续跑行为。
 */
function pickCodeSwitches(raw) {
  const present = CODE_OPTIONS.filter((option) => typeof raw?.[option.field] === 'boolean')
  if (present.length === 0) return undefined
  return {
    on: new Set(present.filter((option) => raw[option.field] === true).map((option) => option.code)),
    off: new Set(present.filter((option) => raw[option.field] === false).map((option) => option.code)),
  }
}

export function resolveConfig(raw = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(raw ?? {}) }
  merged.maxConsecutive = Math.max(1, Math.min(100, Number(merged.maxConsecutive) || 3))
  merged.tailCloseMinChars = Math.max(1, Number(merged.tailCloseMinChars) || 80)
  merged.retryCodes = Array.isArray(merged.retryCodes) ? merged.retryCodes : DEFAULT_CONFIG.retryCodes
  merged.neverCodes = Array.isArray(merged.neverCodes) ? merged.neverCodes : DEFAULT_CONFIG.neverCodes
  // 开关只认显式 false：缺省、undefined、写错类型一律按「关闭重叠」处理。
  merged.skipHostRetriedCodes = merged.skipHostRetriedCodes !== false
  // THINKING 归位同理：只有显式 false 才算关（默认开，缺省不该悄悄失效）。
  merged.thinkingToReasoning = merged.thinkingToReasoning !== false
  // 代码围栏同理。
  merged.codeLeakFence = merged.codeLeakFence !== false
  // 上下文回显同理：只有显式 false 才关。
  merged.contextEchoGuard = merged.contextEchoGuard !== false
  // 裸工具调用 XML 包围栏同理。
  merged.bareToolCallGuard = merged.bareToolCallGuard !== false
  // 内部摘要泄露与严重乱码同理：只有显式 false 才关。
  merged.summaryLeakGuard = merged.summaryLeakGuard !== false
  merged.garbledTextGuard = merged.garbledTextGuard !== false
  // DSML 整段调用包围栏同理（只有显式 false 才回到「整段删掉」的旧行为）。
  merged.dsmlToFence = merged.dsmlToFence !== false

  const switches = pickCodeSwitches(merged)
  if (switches === undefined) {
    merged.disabledCodes = []
    merged.forceCodes = []
  } else {
    const kept = merged.retryCodes.filter((code) => !switches.off.has(code))
    const added = [...switches.on].filter((code) => !kept.includes(code))
    merged.retryCodes = [...kept, ...added]
    /**
     * 显式勾选的码 = 用户要求「这一条我要插件也接手」。
     *
     * 它必须能越过 `HOST_RETRIED_CODES` 那道豁免：那四个码（EMPTY_RESPONSE /
     * SERVER / TIMEOUT / TRANSPORT）默认交给宿主 llm-retry，若插件此时再补一条
     * 就是同一份请求打两遍。但设置页里给它们留了勾选框，勾上就代表用户明确要求
     * 叠加一层兜底 —— 否则勾选框形同装饰。所以「显式勾选」只放开宿主豁免，
     * 不放宽 neverCodes（配额、鉴权这类永远不发）。
     */
    merged.forceCodes = [...switches.on]
    // 显式关掉的码要能被 decideContinue 提前拦下：光把它从 retryCodes 里拿掉还不够，
    // MISCLASSIFIED_CODES 那段会按报文把它重新判成「可续」。
    merged.disabledCodes = [...switches.off]
  }
  return merged
}

/**
 * 这一轮该不该补一条 继续？
 *
 * @param {any} reason - `turn/end` 的 reason 对象（可能是 undefined）。
 * @param {{leak:boolean, block:boolean, tailClose:boolean, hadToolCall:boolean, proseChars:number}} state
 *   本轮累计：是否泄漏、是哪种形态、有没有真的发出过 tool-call、正文多长。
 */
export function decideContinue(reason, state, cfg = DEFAULT_CONFIG) {
  if (reason?.kind === 'aborted' || reason?.kind === 'interrupted') {
    return { retry: false, why: '这一轮是被人为取消/打断的，不替用户续' }
  }

  // 单次回复输出 token 到顶（finish_reason=max_tokens）：上游把答案截断了，
  // 发「继续」能接着写。与「上下文总体超限」(CONTEXT_WINDOW_EXCEEDED / HTTP_413)
  // 是不同的东西 —— 后者发继续只会再报一次 prompt is too long。
  // asar 实证：turn/end.reason = {kind:'max-tokens'}，无 error 对象，本机 7 次。
  if (reason?.kind === 'max-tokens') {
    if (disabled(cfg, 'MAX_TOKENS') || cfg.neverCodes.includes('MAX_TOKENS')) {
      return { retry: false, why: 'MAX_TOKENS 被配置成不续' }
    }
    return { retry: true, why: '单次回复输出 token 到顶，继续能接着写' }
  }

  if (reason?.kind === 'error') {
    const code = String(reason.error?.code ?? '')
    const message = String(reason.error?.message ?? '')

    // 设置页上被明确取消勾选的类型：无条件不续。
    // 必须放在 MISCLASSIFIED 报文判定之前 —— 否则「关掉 TIMEOUT」会被报文里的
    // `timed out` 重新判成可续，勾选框等于失效。
    if (disabled(cfg, code)) {
      return { retry: false, why: `${code} 已在设置里被取消勾选` }
    }

    /**
     * 与 DSH 自带「重试策略」重叠的四个码：只要宿主这一轮**确实在重试**，就不叠加「继续」。
     *
     * 用户要求（m00691）：勾上重叠码时不能无条件放行，要先检测 DSH 自带重试是否在生效；
     * 生效则勾了也不续，并提示「取消 DSH 自带重试后本选项才生效」。
     *
     * 「是否在生效」的判据是**运行时事实** `hostRetryActive(state)`（本轮出现过 `llm/retry`
     * 事件），不是 provider 配置：配置里写着要重试 ≠ 这次真重试了，而用户要的是后者。
     */
    if (cfg.skipHostRetriedCodes !== false && HOST_RETRIED_CODES.has(code)) {
      if (hostRetryActive(state)) {
        return {
          retry: false,
          why: forced(cfg, code)
            ? `${code} 已在设置里勾选，但 DSH 自带重试此刻仍在生效；取消 DSH 自带的「重试策略」后本选项才生效`
            : `${code} 已由宿主的重试策略在 step 内处理`,
        }
      }
      // 宿主这一轮没重试（没装 llm-retry、provider 没配 retryPolicy、或该码不在
      // retryableCodes 里）⇒ 重叠码处于「无人兜底」状态，勾了就由插件接手。
      if (forced(cfg, code)) {
        return { retry: true, why: `${code} 已勾选，且 DSH 自带重试本轮未生效，由插件续跑` }
      }
      // 没勾选：重叠码一律交给宿主这条通道，不走下面的 retryCodes —— 它们默认就在
      // retryCodes 里，穿透下去会把「默认交给宿主」翻成「插件补发」，那是 0.1.4 之前的行为。
      return { retry: false, why: `${code} 属于 DSH 自带重试覆盖的类型，插件默认不叠加` }
    }

    // 明确的永久错误（余额/额度/上下文/体积/鉴权）按码否决，信任码本身，
    // 不被报文里的网络措辞带偏 —— 保留用户已验收的「上下文总体超限不续」。
    // `forceable` 的两个码（AUTH / INVALID_REQUEST）勾上后放行，见 `forceable()`。
    if (cfg.neverCodes.includes(code) && !MISCLASSIFIED_CODES.has(code) && !forceable(cfg, code)) {
      return { retry: false, why: `${code} 发继续也会照样报错` }
    }
    // 兜底 / 易误分类的码（UNKNOWN / PI_AI_ERROR / INVALID_REQUEST …）：用报文细分。
    // 这类码上游什么都往里塞，需要按实际报文判断「继续能否真正解决」。
    if (MISCLASSIFIED_CODES.has(code) || code === '') {
      if (looksPermanent(message)) {
        return { retry: false, why: `${code || '未知码'} 报文是凭据/配置类永久错误` }
      }
      if (looksTransient(message)) {
        return { retry: true, why: `${code || '未知码'} 报文是本机/上游网络波动，续跑有意义` }
      }
    }
    if (cfg.neverCodes.includes(code) && !forceable(cfg, code)) {
      return { retry: false, why: `${code} 发继续也会照样报错` }
    }
    if (cfg.retryCodes.includes(code)) {
      return { retry: true, why: `${code} 属于上游抖动，续跑有意义` }
    }
    return { retry: false, why: `${code} 不在可续跑清单里` }
  }

  // 内部摘要泄露 / 严重乱码：整块被删掉，且这一轮没有真正发出过 tool-call ⇒ 补发继续。
  // 必须在 state.leak 分支之前判：这两种形态往往还带着其它 leak 标志，走 leak 分支
  // 会因为不是 block/tailClose 而误判成「泄漏但看不出中断」。
  if (state?.dropped === true && state.hadToolCall !== true) {
    return { retry: true, why: '正文是上游内部摘要或严重乱码，已整段清掉，这一轮没有有效产出' }
  }

  if (state?.leak === true && state.hadToolCall !== true) {
    if (state.block === true) {
      return { retry: true, why: 'DSML 把整段工具调用写进了正文，这一轮没有任何产出' }
    }
    if (state.tailClose === true && state.proseChars < cfg.tailCloseMinChars) {
      return {
        retry: true,
        why: `只有结尾闭合标签，正文仅 ${state.proseChars} 字符`,
      }
    }
    if (state.tailClose === true) {
      return { retry: false, why: '正文是完整的，只清标记、不续跑' }
    }
    return { retry: false, why: '泄漏但看不出中断' }
  }

  return { retry: false, why: '正常结束' }
}

/**
 * 「连续失败」语义的纯函数：把计数、上限、清零集中在一处，便于单测。
 *
 * 规则（用户 m00002 的精确定义）：
 *   · 需要续跑的失败 → 计数 +1；累计达到 maxConsecutive 后不再发送；
 *   · 出现一次「正常回复」→ 把连续计数清零，重新开始算；
 *   · 不续跑的永久错误（上下文超限、余额…）→ 发继续也没用，但**不打断连续失败**，
 *     计数保持不变（既不清零也不累加）；
 *   · 人为取消 / 打断（aborted / interrupted）→ 同样不算正常回复、不打断连续性。
 *
 * 「正常回复」的判定：reason 缺失 / 为空 / kind 缺失 / kind==='completed' 且 verdict 不续跑。
 * 注意 reason 缺失是本机实测的正常完成形态（ac-probe 注释亦指出），不能漏清零。
 * max-tokens 不在这里：它是「回复被截断」的失败而非正常回复，默认会续跑；即便被配成
 * 不续，也应保持连续计数不动，落到下面「不续跑的失败不打断连续链」分支。
 *
 * @returns {{send:boolean, consecutive:number, reset:boolean, why:string, limited:boolean}}
 */
export function decideSend(verdict, reason, consecutive, cfg = DEFAULT_CONFIG) {
  const kind = reason?.kind
  const count = Number(consecutive) || 0

  // 正常回复打断连续性：清零，且这一轮不发送、不重置本轮形态统计之外的东西。
  // verdict.retry===false 且（没有 reason，或 reason 是 completed 这类正常收尾）。
  const normalReply =
    !verdict.retry &&
    (reason === undefined ||
      reason === null ||
      kind === undefined ||
      kind === 'completed')

  if (normalReply) {
    return { send: false, consecutive: 0, reset: true, why: verdict.why, limited: false }
  }

  // 不续跑的失败（永久错误 / 人为取消）：不发送，也不打断连续失败链。
  if (!verdict.retry) {
    return {
      send: false,
      consecutive: count,
      reset: false,
      why: verdict.why,
      limited: false,
    }
  }

  // 需要续跑，但已达上限：不发送，计数停在 cap。
  if (count >= cfg.maxConsecutive) {
    return {
      send: false,
      consecutive: count,
      reset: false,
      why: `连续续跑已达上限 ${cfg.maxConsecutive}（${verdict.why}）`,
      limited: true,
    }
  }

  return {
    send: true,
    consecutive: count + 1,
    reset: false,
    why: verdict.why,
    limited: false,
  }
}

// ── 插件本体 ─────────────────────────────────────────────────────────
const SOURCE_KIND = 'plugin:dsml-guard'

/** 内联的 user message 构造（不依赖宿主包，v4 准入认 producer-owned source）。 */
function createPluginUserMessage(text) {
  return Object.freeze({
    role: 'user',
    id: globalThis.crypto.randomUUID(),
    content: Object.freeze([{ type: 'text', text }]),
    source: Object.freeze({ kind: SOURCE_KIND }),
  })
}

export function apply(ctx, rawConfig = {}) {
  /**
   * 配置快照。volatile 字段被设置页改动时**不会重启插件**，所以这里必须重新读，
   * 不能像 0.1.4 那样在 apply 开头算一次就锁死 —— 否则用户勾了复选框要重启才生效。
   * `rawConfig` 里的字段是 schemastery 的 ref（有 `.get()`），`readConfigSource` 负责取值。
   */
  let cfg = resolveConfig(readConfigSource(rawConfig))

  // 设置页写入 → loader 广播 volatile 变更 → 这里重建快照。
  // 不重建的话，所有 ctx.on 回调闭包捕获的都是旧 cfg，UI 改了等于没改。
  let refreshConfig = () => {
    cfg = resolveConfig(readConfigSource(rawConfig))
  }
  ctx.effect(() => {
    const off = ctx.on('loader/volatile-update', () => refreshConfig())
    return () => {
      if (typeof off === 'function') off()
    }
  })

  /** sessionId → 状态 */
  const sessions = new Map()

  const stateOf = (sessionId) => {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = {
        // 本轮累计
        leak: false,
        block: false,
        tailClose: false,
        dropped: false,
        hadToolCall: false,
        proseChars: 0,
        // 本轮里 DSH 自带重试是否真的动过（见 hostRetryActive 的注释）
        hostRetry: false,
        // 跨轮
        consecutive: 0,
        timer: null,
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  const resetTurn = (state) => {
    state.leak = false
    state.block = false
    state.tailClose = false
    state.dropped = false
    state.hadToolCall = false
    state.proseChars = 0
  }

  // ① 流式清洗 + 统计本轮形态
  ctx.effect(() =>
    ctx.on('llm/stream', (options, next) => {
      const stream = next(options)
      // 五个清洗功能各自独立：DSML 抹标记（sanitize）、THINKING 搬块（thinkingToReasoning）、
      // 代码泄露包围栏（codeLeakFence）、上下文回显（contextEchoGuard）、
      // 裸工具调用 XML 包围栏（bareToolCallGuard）。
      // 都关掉时原样透传，零开销。
      if (!cfg.enabled) return stream
      if (
        !cfg.sanitize &&
        !cfg.thinkingToReasoning &&
        !cfg.codeLeakFence &&
        !cfg.contextEchoGuard &&
        !cfg.bareToolCallGuard &&
        !cfg.summaryLeakGuard &&
        !cfg.garbledTextGuard
      ) {
        return stream
      }

      return (async function* guard() {
        const sessionId = options?.sessionId
        const state = sessionId === undefined ? null : stateOf(sessionId)
        const track = { leak: false, block: false, tailClose: false, proseChars: 0 }
        const sanitizer = createStreamSanitizer({
          track,
          // 0.1.9：整段 DSML 工具调用漏进正文时不删内容，包进围栏留在正文。
          fenceMarkers: cfg.dsmlToFence !== false,
        })
        /** THINKING 闸门：只在本轮开启时才建，关掉时走原路径、零额外开销。 */
        const gate = cfg.thinkingToReasoning ? createThinkingGate() : null
        /** 上下文回显闸门：同样按需创建。 */
        const echoGate = cfg.contextEchoGuard === false ? null : createEchoGate()
        /** 裸工具调用闸门：同样按需创建。 */
        const bareGate = cfg.bareToolCallGuard === false ? null : createBareToolCallGate()
        /** 内部摘要闸门：块首是 `<summary>` 时先压住，避免流式闪一下。 */
        const summaryGate = cfg.summaryLeakGuard === false ? null : createSummaryGate()
        /** 本轮是否命中裸工具调用 XML（用于续跑判定与状态统计）。 */
        let bareLeak = false
        /** 本轮是否命中内部摘要 / 严重乱码。 */
        let summaryLeak = false
        let garbledLeak = false
        /** 是否有整块正文被删掉（摘要/乱码），用于续跑判定。 */
        let droppedBlock = false
        let toolCalls = 0
        /** 每个 text block 已经发出去的正文（用于把 block-end 的全文拉回一致）。 */
        const emitted = new Map()
        /** 重排后新增块的序号：宿主按 push 顺序排块，所以只要不小于已有 index 即可。 */
        let extraIndex = 0
        const nextExtraIndex = () => {
          extraIndex += 1
          return 100000 + extraIndex
        }
        /** 把一段片段表落成块（第一段沿用原 index，其余新建）。 */
        const emitSegments = function* (segments, baseIndex) {
          let first = true
          for (const segment of segments) {
            if (segment.text === '') continue
            const index = first ? baseIndex : nextExtraIndex()
            first = false
            const block =
              segment.kind === 'thinking'
                ? { type: 'reasoning', text: segment.text }
                : { type: 'text', text: segment.text }
            // 新块补一条 block-start，保持「start → end」的完整形状（客户端 block-start 会把
            // 该 index 重置成空块，所以只给新建的 index 补，原 index 不能碰）。
            if (index !== baseIndex) yield { type: 'block-start', index, blockType: block.type }
            yield { type: 'block-end', index, block }
          }
        }

        for await (const chunk of stream) {
          if (chunk?.type === 'block-start') {
            if (gate !== null) gate.at(chunk.index)
            if (echoGate !== null) echoGate.at(chunk.index)
            if (bareGate !== null) bareGate.at(chunk.index)
            if (summaryGate !== null) summaryGate.at(chunk.index)
            yield chunk
            continue
          }
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            const cleaned = sanitizer.push(chunk.text)
            // 思考段先被闸门截下，不以正文形式闪一下；放行的才是正文。
            const thought = gate === null ? cleaned : gate.push(cleaned)
            // 回显闸门再压一层：判断「这一段是不是宿主上下文/工具参数的回显」。
            const echoVisible = echoGate === null ? thought : echoGate.push(thought)
            // 裸工具调用闸门：识别出 `<tool<arg_key>` 形态就整块压住，避免 XML 闪一下。
            const bareVisible = bareGate === null ? echoVisible : bareGate.push(echoVisible)
            // 内部摘要闸门：块首是 `<summary>` 时整块压住。
            const visible = summaryGate === null ? bareVisible : summaryGate.push(bareVisible)
            if (visible !== '') {
              emitted.set(chunk.index, (emitted.get(chunk.index) ?? '') + visible)
              yield { ...chunk, text: visible }
            }
            continue
          }
          if (chunk?.type === 'tool-call-delta') toolCalls += 1

          /**
           * 承重的一步：block-end 携带的是**完整 block 全文**，而宿主是拿它组装
           * AssistantMessage 落进会话历史的（落盘的 assistant/message 里就是它）。
           * 只清 text-delta 的话，屏幕上干净、历史里仍是脏的 —— 下一轮又把标记喂回上游，
           * 正是「上下文被污染」的机制。所以这里把文本块换成我们实际发出去的内容。
           */
          if (chunk?.type === 'block-end') {
            const block = chunk.block
            if (block?.type === 'text' && typeof block.text === 'string') {
              // 先结算闸门，丢掉跨块的残留状态（思考内容以 segments 为准重算）。
              if (gate !== null) gate.settle(chunk.index)
              // 回显闸门压着的块首也要交出来：判为回显的块这里是空串，
              // 判为非回显的块这里是它压住的那一小截（否则屏幕会缺个开头）。
              if (echoGate !== null) {
                const head = echoGate.settle(chunk.index)
                if (head !== '') {
                  emitted.set(chunk.index, (emitted.get(chunk.index) ?? '') + head)
                  yield { type: 'text-delta', index: chunk.index, text: head }
                }
              }
              if (bareGate !== null) {
                const head = bareGate.settle(chunk.index)
                if (head !== '') {
                  emitted.set(chunk.index, (emitted.get(chunk.index) ?? '') + head)
                  yield { type: 'text-delta', index: chunk.index, text: head }
                }
              }
              if (summaryGate !== null) {
                const head = summaryGate.settle(chunk.index)
                if (head !== '') {
                  emitted.set(chunk.index, (emitted.get(chunk.index) ?? '') + head)
                  yield { type: 'text-delta', index: chunk.index, text: head }
                }
              }
              /**
               * THINKING 泄露：按标签把这一块切成「正文 / 思考」片段，各成一块。
               * 未闭合的按「到块尾都是思考」处理 —— 上游被截断时就是这个形态。
               *
               * 归一化后的全文才是历史该写的：block.text 是上游原始全文（含 DSML 标记、
               * 含 thinking 标签），而 sanitizeText 的产物和 text-delta 逐段放行的结果
               * 未必一致（分片边界不同，围栏/半截标记的处理会有差别）。以全文重算一次，
               * 既避免屏幕与历史不一致，也避免「闸门压住内容后 emitted 为空、退回脏全文」。
               */
              // 历史里写的必须是「加了围栏的版本」：DSML 整段调用在原文里，重算时要带着
              // fenceMarkers，否则 block-end 会退回没围栏的原文，屏幕与历史又不一致。
              const base = cfg.sanitize
                ? sanitizeText(block.text, { fenceMarkers: cfg.dsmlToFence !== false }).text
                : block.text
              const rawSegments = cfg.thinkingToReasoning
                ? splitThinkingSegments(base)
                : [{ kind: 'text', text: base }]
              /**
               * 代码泄露：这一段文字其实是「模型要执行的命令 / 补丁」，只是被念进了正文。
               * 内容一字不动，只给它包一层代码围栏，让它渲染成代码块。判据与理由见
               * `detectCodeLeak` 上面的长注释。
               *
               * 只能在 block-end 做：判定需要看整段文字（开头 `$var=` + 后面有 `&`/`foreach`），
               * 流式分片里看到前几个字符时还判断不了。好在宿主拿 block-end 的 block 全文
               * 覆盖该块（客户端 `case 'block-end': blocks[chunk.index] = toAssistantBlock(...)`），
               * 所以屏幕上最终呈现的就是加了围栏的版本，与写入历史的一致。
               */
              const segments =
                cfg.codeLeakFence === false
                  ? rawSegments
                  : rawSegments.map((segment) => {
                      // 思考块里也可能整段是命令（真实样本 seq=3141 的 reasoning 是干的，
                      // 但不排除上游把命令写进 thinking），一样包围栏，kind 保持不变。
                      const lang = detectCodeLeak(segment.text)
                      if (lang === null) return segment
                      return { kind: segment.kind, text: fenceizeCode(segment.text, lang) }
                    })
              /**
               * 上下文回显：上游把宿主每步注入的上下文（`This assistant turn started at …`、
               * `Last user message: …`）或自己刚发过的工具调用参数当成正文念一遍。
               * 这两类都**整块删掉**：前者是注入内容的逐字复制，后者在 tool-call 块里
               * 已有权威记录 —— 它们都不该以散文形态出现在正文里。
               * 只有外文广告词是「垃圾前缀 + 真正文」，切掉前缀、留下后半截。
               * 判据与理由见 detectContextEcho 上面的长注释。
               */
              const finalSegments = []
              for (const segment of segments) {
                const verdict = cfg.contextEchoGuard === false ? null : detectContextEcho(segment.text)
                if (verdict === null) {
                  finalSegments.push(segment)
                  continue
                }
                if (verdict.action === 'drop') continue
                // trim：切掉垃圾前缀后剩下的才是模型写的内容，kind 保持不变。
                const kept = verdict.text ?? ''
                if (kept.trim() !== '') {
                  finalSegments.push({ kind: segment.kind, text: kept })
                }
              }
              /**
               * 裸工具调用 XML：上游漏掉 `｜｜DSML｜｜` 标记、直接把工具名 + 参数对 +
               * `</tool_call>` 写进正文。与 DSML 整段调用一样，不删内容、不伪造成
               * tool-call，原样包进 ```text 围栏留在正文；并记 block，供续跑兜底。
               */
              if (cfg.bareToolCallGuard !== false) {
                for (const segment of finalSegments) {
                  if (!detectBareToolCall(segment.text)) continue
                  bareLeak = true
                  segment.text = fenceBareToolCalls(segment.text)
                }
              }
              /**
               * 内部摘要泄露：`<summary>## 1. Primary Request and Intent …</summary>`
               * 是上游擅自产出的上下文压缩摘要，整段删掉（不是给用户的正文）。
               */
              if (cfg.summaryLeakGuard !== false) {
                const kept = []
                for (const segment of finalSegments) {
                  if (segment.kind !== 'text') {
                    kept.push(segment)
                    continue
                  }
                  const verdict = detectSummaryLeak(segment.text)
                  if (verdict === null) {
                    kept.push(segment)
                    continue
                  }
                  summaryLeak = true
                  if (verdict.action === 'drop' || verdict.text.trim() === '') {
                    droppedBlock = true
                    continue
                  }
                  kept.push({ kind: 'text', text: verdict.text })
                }
                finalSegments.length = 0
                finalSegments.push(...kept)
              }
              /**
               * 严重乱码：多种外文文字混杂 / placeholder token，整块丢弃。
               * 只在 text 段判；thinking 段保留（本来就不以正文显示）。
               */
              if (cfg.garbledTextGuard !== false) {
                const kept = []
                for (const segment of finalSegments) {
                  if (segment.kind === 'text' && detectGarbled(segment.text) !== null) {
                    garbledLeak = true
                    droppedBlock = true
                    continue
                  }
                  kept.push(segment)
                }
                finalSegments.length = 0
                finalSegments.push(...kept)
              }
              if (finalSegments.length === 0) {
                // 整块都是回显，一个字都不留。仍然要收口（start 已发过），
                // 否则客户端那个 index 会停在「写了一半」的状态。
                yield { ...chunk, block: { ...block, text: '' } }
                continue
              }
              if (finalSegments.some((segment) => segment.kind === 'thinking')) {
                yield* emitSegments(finalSegments, chunk.index)
                continue
              }
              const cleanedText = finalSegments.map((segment) => segment.text).join('')
              const sent = emitted.get(chunk.index) ?? ''
              // 闸门可能把块尾一段正文压着没发（怕是半截标签）。既然整块已收口、
              // 判定就是正文，就把这段补发出去 —— 否则屏幕少一截、历史多一截。
              // 只有「已发的是全文前缀」时才补发；围栏化会让已发内容不再是前缀
              // （前面多了 ``` 那几行），那种情况交给下面的 block-end 整块覆盖。
              if (cleanedText !== sent && cleanedText.startsWith(sent)) {
                const rest = cleanedText.slice(sent.length)
                emitted.set(chunk.index, cleanedText)
                yield { type: 'text-delta', index: chunk.index, text: rest }
              }
              // 历史写的是 block-end 的全文，所以只要全文与上游原文不同就整体替换：
              // 客户端 `case 'block-end'` 会用它覆盖该 index 的块内容，屏幕随之对齐。
              if (cleanedText !== block.text) {
                yield { ...chunk, block: { ...block, text: cleanedText } }
                continue
              }
            }
            yield chunk
            continue
          }

          if (chunk?.type === 'finish') {
            const tail = sanitizer.flush()
            if (tail !== '') {
              const thought = gate === null ? tail : gate.push(tail)
              const visibleTail = echoGate === null ? thought : echoGate.push(thought)
              const bareTail = bareGate === null ? visibleTail : bareGate.push(visibleTail)
              const finalTail = summaryGate === null ? bareTail : summaryGate.push(bareTail)
              if (finalTail !== '') {
                // 尾巴也要算进「已发送」，否则最后一个 block 的 block-end 会对不上
                const index = chunk.index ?? 0
                emitted.set(index, (emitted.get(index) ?? '') + finalTail)
                yield { type: 'text-delta', index, text: finalTail }
              }
            }
            // 流结束时回显闸门里可能还压着块首那一小截（上游正好断流）：不是回显就补发。
            if (echoGate !== null) {
              const head = echoGate.settle(chunk.index ?? 0)
              if (head !== '') {
                const index = chunk.index ?? 0
                emitted.set(index, (emitted.get(index) ?? '') + head)
                yield { type: 'text-delta', index, text: head }
              }
            }
            if (bareGate !== null) {
              const head = bareGate.settle(chunk.index ?? 0)
              if (head !== '') {
                const index = chunk.index ?? 0
                emitted.set(index, (emitted.get(index) ?? '') + head)
                yield { type: 'text-delta', index, text: head }
              }
            }
            if (summaryGate !== null) {
              const head = summaryGate.settle(chunk.index ?? 0)
              if (head !== '') {
                const index = chunk.index ?? 0
                emitted.set(index, (emitted.get(index) ?? '') + head)
                yield { type: 'text-delta', index, text: head }
              }
            }
            // 流结束时闸门里可能还压着半截思考（上游正好在标签中途断流）
            if (gate !== null) {
              const leftover = gate.settle(chunk.index ?? 0)
              const thinking = leftover
                .filter((segment) => segment.kind === 'thinking')
                .map((segment) => segment.text)
                .join('')
              if (thinking !== '') {
                const index = nextExtraIndex()
                yield { type: 'block-start', index, blockType: 'reasoning' }
                yield { type: 'block-end', index, block: { type: 'reasoning', text: thinking } }
              }
            }
            if (state !== null) {
              state.leak = state.leak || track.leak || summaryLeak || garbledLeak
              state.block = state.block || track.block || bareLeak
              state.leak = state.leak || bareLeak
              state.tailClose = state.tailClose || track.tailClose
              state.proseChars += track.proseChars
              if (toolCalls > 0) state.hadToolCall = true
              if (droppedBlock) state.dropped = true
            }
            yield chunk
            continue
          }
          yield chunk
        }
      })()
    }),
  )

  // ② 结束判据 → 续跑
  ctx.effect(() =>
    ctx.on('session/event', (session, event) => {
      if (!cfg.enabled || !cfg.autoContinue) return
      const sessionId = session?.id ?? session?.sessionId
      if (sessionId === undefined) return
      const state = stateOf(sessionId)

      if (event.type === 'user/message') {
        const source = event.data?.source ?? {}
        if (source.kind === SOURCE_KIND) return // 自己补的那条
        // 用户自己说话了：取消待发的续跑，并把连续计数清零（自动续跑不算干预）
        if (state.timer !== null) {
          clearTimeout(state.timer)
          state.timer = null
        }
        state.consecutive = 0
        // 新一轮用户输入也意味着「上一轮宿主有没有重试」的证据过期了
        state.hostRetry = false
        return
      }

      // DSH 自带的 llm-retry 每次决定重试都会 append 这个事件（带 provider/policyKey/
      // retry/delayMs）。它出现 = 宿主真的接管了这个错误码，而不是「配置里写着要重试」。
      if (event.type === 'llm/retry') {
        state.hostRetry = true
        return
      }

      if (event.type !== 'turn/end') return

      const reason = event.data?.reason
      const verdict = decideContinue(reason, state, cfg)
      // 证据只对本轮有效：判完立刻失效，避免上一轮的 llm/retry 影响下一轮的判断
      state.hostRetry = false
      // 「连续」语义集中在纯函数 decideSend 里：正常回复清零、永久错误不打断、
      // 达上限停发。把算出来的计数写回会话状态。
      const decision = decideSend(verdict, reason, state.consecutive, cfg)
      state.consecutive = decision.consecutive
      if (decision.reset) resetTurn(state)

      if (decision.limited) {
        ctx.logger?.warn?.(
          `dsml-guard: 连续续跑已达上限 ${cfg.maxConsecutive}，停止自动继续（${verdict.why}）`,
        )
        return
      }
      if (!decision.send) return

      const attempt = decision.consecutive
      // 随机 1–2 秒：避开同一瞬间的重放，也不越退越远
      const delay = 1000 + Math.floor(Math.random() * 1000)

      ctx.logger?.info?.(
        `dsml-guard: ${sessionId} 第 ${attempt}/${cfg.maxConsecutive} 次续跑（${verdict.why}），${delay}ms 后发送`,
      )

      state.timer = setTimeout(() => {
        state.timer = null
        try {
          const agent = ctx.agents.get(sessionId)
          if (agent === undefined || agent === null) {
            ctx.logger?.warn?.(`dsml-guard: 会话 ${sessionId} 已经没有 agent 了，跳过续跑`)
            return
          }
          agent.followup(createPluginUserMessage(cfg.continueText))
          resetTurn(state)
          ctx.logger?.info?.(`dsml-guard: 已向 ${sessionId} 补发「${cfg.continueText}」`)
        } catch (error) {
          ctx.logger?.error?.(`dsml-guard: 补发失败 ${String(error?.message ?? error)}`)
        }
      }, delay)
    }),
  )

  ctx.effect(() => () => {
    for (const state of sessions.values()) {
      if (state.timer !== null) clearTimeout(state.timer)
    }
    sessions.clear()
  })
}

export const name = 'dsml-guard'
export const inject = ['agents', 'llm']

// 注意：`Config` 必须同时挂在 default 导出里。
// 宿主 Loader 的 unwrapExports 是 `exports = exports.default ?? exports`，
// 有 default 时命名导出一律被丢弃 —— 只写 `export const Config` 的话
// 宿主拿到的 plugin.Config 是 undefined，settings.describe() 就会跳过本插件，
// 设置页命名空间永远不注册（0.1.5 之前就是这样，设置页一直不出现）。
export default { apply, inject, name, Config }
