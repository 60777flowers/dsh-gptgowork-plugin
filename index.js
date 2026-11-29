/**
 * 子代理监督（v1）：给主代理一只看得见子代理真实产出的眼睛。
 *
 * 判定只用会话日志里的客观计数（步数、工具调用、写文件次数、编译次数、
 * 最后一次编译的状态、空闲时长、最后一次 turn 是否正常收尾、上下文占用），
 * 不替子代理说话，也不自动发任何消息——是否加压、加多重，全部由主代理决定。
 *
 * 提供四个工具：
 *   • child_board   每个直接子代理一行事实 + 一条判定。
 *   • child_nudge   主代理写 facts 与 demand，按 L1/L2/L3 模板投递。
 *   • child_peek    看最近两步的思考片段，判断长思考是在推进还是在打转。
 *   • child_handoff 上下文废掉时生成交接包，并可选地先中断它。
 * 外加一段提示词与一段每次请求重建的看板上下文。
 *
 * @module dsh-gptgowork-plugin
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis 插件名。 */
export const name = 'gptgowork'

/** 面板用的插画：只在本包目录里读，缓存一次。 */
const MASCOT_PATH = new URL('./assets/mascot.jpg', import.meta.url)
let mascotCache

async function mascotBytes() {
  if (mascotCache === undefined) {
    // readFileSync 返回 Buffer，可以直接当 Response body。
    mascotCache = readFileSync(MASCOT_PATH)
  }
  return mascotCache
}

/**
 * 软开关：状态只存在插件自己的数据目录里，不走 profile 配置。
 * 切换时在运行时装卸工具与提示词，不重载插件、不写 loader。
 */
const STATE_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugins-data', 'dsh-gptgowork-plugin')
const STATE_FILE = join(STATE_DIR, 'state.json')

/** 读总开关：文件不存在 / 解析失败 / 字段不是 boolean 都回落 fallback。 */
function readSoftEnabled(fallback) {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return parsed && typeof parsed.enabled === 'boolean' ? parsed.enabled : fallback
  } catch {
    return fallback
  }
}

/** 写总开关：目录不在就建，内容永远是合法 JSON。 */
function writeSoftEnabled(value) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    writeFileSync(STATE_FILE, `${JSON.stringify({ enabled: value === true }, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 需要的 Host 服务。 */
export const inject = ['tools', 'subagents', 'systemPrompt']

const DEFAULTS = {
  /**
   * 总开关的**初始默认值**。真正的状态在 state.json（软开关），
   * 面板切换会覆盖它；这里只决定第一次运行时是开还是关。
   */
  enabled: true,
  stallMs: 900_000,
  thinkMs: 300_000,
  minToolCalls: 2,
  board: true,
  boardMaxRows: 6,
  contextHot: 0.7,
  contextDead: 0.9,
  toolNames: { board: 'child_board', nudge: 'child_nudge', peek: 'child_peek', handoff: 'child_handoff' },
}

/** 写产物的工具名。 */
const WRITE_TOOLS = new Set(['write', 'edit'])

/** 能跑编译的工具名。 */
const SHELL_TOOLS = new Set(['pwsh', 'bash'])

/** 一次调用算不算「编译尝试」：只认 lake build / lake env / lean <file> 这类真编译。 */
const BUILD_RE = /(\blake\s+(build|env)\b)|(\blean\s+--)|(\blean\s+\S+\.lean\b)/

const LEVELS = new Set(['L1', 'L2', 'L3'])

/** 合并配置，缺项回落默认值。 */
function resolveConfig(config) {
  const given = config && typeof config === 'object' ? config : {}
  const names = given.toolNames && typeof given.toolNames === 'object' ? given.toolNames : {}
  return {
    enabled: given.enabled === undefined ? DEFAULTS.enabled : given.enabled !== false,
    stallMs: finite(given.stallMs, DEFAULTS.stallMs),
    thinkMs: finite(given.thinkMs, DEFAULTS.thinkMs),
    minToolCalls: finite(given.minToolCalls, DEFAULTS.minToolCalls),
    board: given.board === undefined ? DEFAULTS.board : given.board !== false,
    boardMaxRows: finite(given.boardMaxRows, DEFAULTS.boardMaxRows),
    contextHot: ratio(given.contextHot, DEFAULTS.contextHot),
    contextDead: ratio(given.contextDead, DEFAULTS.contextDead),
    toolNames: {
      board: text(names.board, DEFAULTS.toolNames.board),
      nudge: text(names.nudge, DEFAULTS.toolNames.nudge),
      peek: text(names.peek, DEFAULTS.toolNames.peek),
      handoff: text(names.handoff, DEFAULTS.toolNames.handoff),
    },
  }
}

function finite(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function ratio(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function seconds(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.round(ms / 1000)
}

function shortId(id) {
  return String(id).replace(/^session-/, '').slice(0, 6)
}

function percent(value) {
  return `${Math.round(value * 100)}%`
}

/** 截断到 n 个字符，保留尾部（最近的思考更有信息量）。 */
function tail(value, limit) {
  const body = String(value || '').replace(/\s+\n/g, '\n').trim()
  if (body.length <= limit) return body
  return `…${body.slice(body.length - limit)}`
}

/** 一个会话能不能读到日志（冷会话读不到，此时不许编计数）。 */
function readableSession(session) {
  return Boolean(
    session && typeof session.snapshotEvents === 'function' && typeof session.seq === 'number' && session.seq > 0,
  )
}

/** 扫描一份事件日志，得到客观计数。 */
function scan(events, createdAt) {
  const list = Array.isArray(events) ? events : []
  const callNames = new Map()
  const pendingCalls = new Map()
  const callKinds = new Map()
  let lastToolName = ''
  let buildOutcome = null
  let lastWriteTime = 0
  let lastBuildTime = 0
  let steps = 0
  let toolCalls = 0
  let writes = 0
  let builds = 0
  let lastTime = typeof createdAt === 'number' ? createdAt : 0
  let lastBuildError = null
  let lastTurnEnd = null

  for (const event of list) {
    if (typeof event.time === 'number' && event.time > lastTime) lastTime = event.time
    switch (event.type) {
      case 'step/start':
        steps += 1
        break
      case 'tool/call': {
        toolCalls += 1
        const toolName = event.data && event.data.name
        const callId = event.data && event.data.callId
        const isBuild = SHELL_TOOLS.has(toolName) && BUILD_RE.test(String(event.data.arguments || ''))
        if (callId !== undefined) {
          callNames.set(callId, toolName)
          callKinds.set(callId, isBuild)
          pendingCalls.set(callId, {
            name: String(toolName || 'tool'),
            time: typeof event.time === 'number' ? event.time : 0,
          })
        }
        lastToolName = String(toolName || '')
        if (WRITE_TOOLS.has(toolName)) {
          writes += 1
          lastWriteTime = typeof event.time === 'number' ? event.time : 0
        } else if (isBuild) builds += 1
        break
      }
      case 'tool/result': {
        const message = event.data && event.data.message
        const callId = message && message.toolCallId
        if (callId !== undefined) pendingCalls.delete(callId)
        // 只有真正的编译调用才更新编译状态：普通 shell 失败不能算"编译红"。
        if (callId === undefined || callKinds.get(callId) !== true) break
        lastBuildTime = typeof event.time === 'number' ? event.time : 0
        if (event.data.error) {
          buildOutcome = 'red'
          lastBuildError = String(event.data.error.reason || event.data.error.code || 'error')
        } else {
          buildOutcome = 'ok'
          lastBuildError = null
        }
        break
      }
      case 'turn/end':
        lastTurnEnd = event.data && event.data.reason ? event.data.reason.kind : null
        break
      default:
        break
    }
  }

  const longest = [...pendingCalls.values()].sort((a, b) => a.time - b.time)[0]
  return {
    steps,
    toolCalls,
    writes,
    builds,
    lastTime,
    lastBuildError,
    buildOutcome,
    lastWriteTime,
    lastBuildTime,
    lastTurnEnd,
    pendingTool: longest ? longest.name : '',
    pendingSince: longest ? longest.time : 0,
  }
}

/**
 * 上下文占用：读 token-meter 的 contextPressure 投影。
 * 读不到就返回 undefined——绝不用步数瞎估。
 */
function contextUse(projections, session) {
  if (!projections || typeof projections.stateOf !== 'function' || !session) return undefined
  let state
  try {
    state = projections.stateOf(session, 'contextPressure')
  } catch {
    return undefined
  }
  if (!state || typeof state !== 'object') return undefined
  const window = typeof state.contextWindow === 'number' && state.contextWindow > 0 ? state.contextWindow : undefined
  const used =
    typeof state.projectedTokens === 'number'
      ? state.projectedTokens
      : typeof state.pressureTokens === 'number'
        ? state.pressureTokens
        : typeof state.surfaceTokens === 'number'
          ? state.surfaceTokens
          : undefined
  if (window === undefined || used === undefined) return undefined
  return { used, window, ratio: Math.min(1, used / window) }
}

/** 判定一条记录，返回 { verdict, note }。 */
function classify(record, cfg, now) {
  // 计数读不到时不许编数字：直接说不知道，交由主代理看子代理自己的报告。
  if (!record.readable) return { verdict: 'unknown', note: '子会话不在内存，计数读不到' }

  const idleMs = record.lastTime > 0 ? now - record.lastTime : 0

  if (!record.live && record.lastTurnEnd !== null && record.lastTurnEnd !== 'completed') {
    return { verdict: 'dropped', note: `最后一轮以 ${record.lastTurnEnd} 结束，没有正常收尾` }
  }
  if (record.context && record.context.ratio >= cfg.contextDead) {
    return {
      verdict: 'context-dead',
      note: `上下文已用 ${percent(record.context.ratio)}，再催也没空间可用：让它收口，换新子代理接手`,
    }
  }
  if (record.live && record.pendingTool) {
    const waited = record.pendingSince > 0 ? now - record.pendingSince : 0
    if (waited > cfg.stallMs) {
      return {
        verdict: 'tool-hung',
        note: `工具 ${record.pendingTool} 已 ${seconds(waited)}s 未返回：先按还在跑处理（长编译常见），要不要过问你自己判断`,
      }
    }
    return {
      verdict: 'tool-running',
      note: `正在跑 ${record.pendingTool}（${seconds(waited)}s）：工具执行期间没有事件是正常的，别当成卡死`,
    }
  }
  if (record.live && idleMs > cfg.stallMs) {
    return { verdict: 'stalled', note: `${seconds(idleMs)}s 内没有任何事件` }
  }
  if (record.writes > 0 && record.builds === 0) {
    return {
      verdict: 'no-build',
      note: `改了 ${record.writes} 次文件，一次编译都没跑（只读/改注释类任务可忽略）`,
    }
  }
  if (record.builds > 0 && record.lastBuildError !== null) {
    const fixedSince = record.lastWriteTime > record.lastBuildTime
    return {
      verdict: 'build-red',
      note: fixedSince
        ? `编译失败后又改过文件，但还没重新编译（上次错误：${record.lastBuildError}）`
        : `最近一次编译还是红的（${record.lastBuildError}），之后没再动`,
    }
  }
  if (record.context && record.context.ratio >= cfg.contextHot) {
    return { verdict: 'context-hot', note: `上下文已用 ${percent(record.context.ratio)}，优先让它做收尾动作` }
  }
  if (!record.live && record.toolCalls < cfg.minToolCalls) {
    return { verdict: 'low-activity', note: `只调用 ${record.toolCalls} 次工具就结束了（活动量低，不代表没推进）` }
  }
  if (record.live && idleMs > cfg.thinkMs) {
    return { verdict: 'think', note: `静默 ${seconds(idleMs)}s（可能仍在思考）` }
  }
  return { verdict: 'ok', note: '' }
}

/**
 * L1/L2/L3 的加压模板。
 * 口径：确认任务在实质上推进。不设死线、不设字数、不要命令输出/路径/diff——
 * 这些都把审查压力转嫁给做题的模型；判断与催促的强度由主代理自己拿。
 */
function composePressure(level, facts, demand) {
  const evidence = facts.length > 0 ? facts.join('；') : '（未给出事实）'
  const focus = demand ? `重点说：${demand}。` : ''
  if (level === 'L1') {
    return `进度核对：${evidence}。说清你正在攻哪一步，以及这一步相比上一条回复推进了什么。${focus}`
  }
  if (level === 'L2') {
    return `实质性推进：${evidence}。说清这轮推进了什么——新的论断、更强的引理、被排除的路线都算；如果还在原地，说卡在哪。${focus}`
  }
  return `收口：${evidence}。说一下现在推进到哪、关键论断是什么、卡在哪；或者直接说放弃和原因。我会据此决定下一步由谁继续。${focus}`
}

/** 读子代理最近的思考与正文片段（只读最近两条 assistant 消息）。 */
function peekThinking(events, limit) {
  const list = Array.isArray(events) ? events : []
  const picked = []
  for (let index = list.length - 1; index >= 0 && picked.length < 2; index -= 1) {
    const event = list[index]
    if (event.type !== 'assistant/message') continue
    const content = event.data && event.data.message ? event.data.message.content : undefined
    if (!Array.isArray(content)) continue
    const reasoning = content
      .filter((block) => block.type === 'reasoning')
      .map((block) => block.text)
      .join('\n')
    const body = content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    if (!reasoning && !body) continue
    picked.push({ turn: event.data.turn, step: event.data.step, reasoning, body, time: event.time })
  }
  if (picked.length === 0) return null
  const latest = picked[0]
  const earlier = picked[1]
  const parts = []
  if (latest.reasoning) parts.push(`[最近一步的思考]\n${tail(latest.reasoning, limit)}`)
  if (latest.body) parts.push(`[最近一步的正文]\n${tail(latest.body, Math.max(200, Math.floor(limit / 3)))}`)
  if (earlier && earlier.reasoning) {
    parts.push(`[再往前一步的思考]\n${tail(earlier.reasoning, Math.max(200, Math.floor(limit / 3)))}`)
  }
  return { text: parts.join('\n\n'), turn: latest.turn, step: latest.step, at: latest.time }
}

/** 从写文件的工具调用里取出它碰过的文件。 */
function touchedFiles(events) {
  const seen = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (event.type !== 'tool/call' || !WRITE_TOOLS.has(event.data && event.data.name)) continue
    let parsed
    try {
      parsed = JSON.parse(String(event.data.arguments || '{}'))
    } catch {
      continue
    }
    const path = parsed && (parsed.file_path || parsed.path)
    if (typeof path === 'string' && path.length > 0) seen.add(path)
  }
  return [...seen]
}

/** 子代理最后一条 assistant 正文（不含 reasoning），用于交接。 */
function lastBody(events, limit) {
  const list = Array.isArray(events) ? events : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const event = list[index]
    if (event.type !== 'assistant/message') continue
    const content = event.data && event.data.message ? event.data.message.content : undefined
    if (!Array.isArray(content)) continue
    const body = content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (body.length > 0) return tail(body, limit)
  }
  return ''
}

/** 构造一个 model-facing 工具（本地插件不导入运行时包，所以按契约手写定义）。 */
function makeTool({ name, description, parameters, outputProperties, render, execute }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: {
        type: 'object',
        properties: outputProperties,
        required: Object.keys(outputProperties),
        additionalProperties: false,
      },
      render,
    },
    execute,
  }
}

/**
 * 插件入口。
 * @param ctx Cordis Context
 * @param config 该行的 config
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  // 软开关：config.enabled 只是初值；之后一律读 state.json，不再写回配置。
  let softOn = readSoftEnabled(cfg.enabled)
  const boardCache = new Map()
  const dirty = new Set()
  const refreshing = new Set()
  const featureDisposers = []
  let disposed = false

  // 控制面最先挂、且永不卸载：否则关掉之后就再也没有入口把它点回来。
  // 常驻的是"状态 / 开关 / 插画"三条路由，外加一条看板数据路由（关着时回空快照）；
  // 工具、提示词段落、看板注入属于功能面，由软开关在运行时装卸。
  mountWhenReady(mountControlRoutes)

  const sessions = () => ctx.get('sessions')
  const projections = () => ctx.get('sessionProjections')
  const agentOf = (id) => {
    const agents = ctx.get('agents')
    return agents && typeof agents.get === 'function' ? agents.get(id) : undefined
  }

  /**
   * 两层事实分开报：
   *   host —— Host 设置里那个开关是否打开（决定「新会话」能否换模型）；
   *   here —— 调用方会话自己记录的授权清单（决定「这个会话」现在能否换模型）。
   * 老会话即使开关已打开也不会有第二层，这正是 provider 被拒的真实原因。
   */
  function modelSwitch(agent) {
    const settings = ctx.get('subagentModelSelection')
    let host = false
    let reason = '开关行未加载'
    if (settings && typeof settings.current === 'function') {
      try {
        const current = settings.current()
        host = current.enabled === true && Array.isArray(current.allowedModels) && current.allowedModels.length > 0
        reason = host ? `${current.allowedModels.length} 条路由` : '开关未打开或清单为空'
      } catch (error) {
        reason = String(error && error.message ? error.message : error)
      }
    }

    let here = false
    const registry = projections()
    const session = agent && agent.session
    if (registry && typeof registry.stateOf === 'function' && session) {
      try {
        const policy = registry.stateOf(session, 'subagentModelSelectionPolicy')
        here = Array.isArray(policy) && policy.length > 0
      } catch {
        here = false
      }
    }
    return { host, here, reason }
  }

  /**
   * 读一次完整看板。行里只存原始计数，判定与空闲秒数一律在渲染时按当前时间算，
   * 这样"静默中的子代理"不会因为缓存而永远停在旧的空闲秒数上。
   */
  async function readBoard(agent, options = {}) {
    const includeSettled = options.includeSettled !== false
    const coldAllowed = options.cold !== false
    const catalog = await ctx.subagents.listChildren(agent.id)
    const rows = []
    for (const entry of catalog) {
      const live = agentOf(entry.id) !== undefined
      if (!live && !includeSettled) continue
      const session = sessions() && typeof sessions().get === 'function' ? sessions().get(entry.id) : undefined
      const loaded = readableSession(session)
        ? { events: session.snapshotEvents(), session }
        : coldAllowed
          ? await loadEvents(entry)
          : undefined
      const readable = loaded !== undefined
      const counters = scan(readable ? loaded.events : undefined, entry.createdAt)
      const context = loaded && loaded.session ? contextUse(projections(), loaded.session) : undefined
      rows.push({
        id: String(entry.id),
        label: entry.label || entry.mode || 'child',
        mode: entry.mode,
        live,
        readable,
        context,
        counters,
      })
    }
    return { rows, switch: modelSwitch(agent) }
  }

  /** 一行的紧凑事实串（按当前时间重算判定与空闲）。 */
  function factLine(row, now) {
    const state = row.live ? 'running' : 'settled'
    if (!row.readable) {
      return `- ${row.label} (${shortId(row.id)}) · ${state} · 计数不可读 · unknown（子会话不在内存，计数读不到）`
    }
    const counters = row.counters
    const judged = classify({ ...counters, live: row.live, readable: true, context: row.context }, cfg, now)
    const idle = counters.lastTime > 0 ? seconds(now - counters.lastTime) : 0
    const head = `- ${row.label} (${shortId(row.id)}) · ${state} · ${counters.steps}步/${counters.toolCalls}工具/${counters.writes}写/${counters.builds}编译 · 空闲${idle}s · ctx${row.context ? percent(row.context.ratio) : '?'} · ${judged.verdict}`
    const peek = judged.verdict === 'think' && row.live ? ' · 可 peek 看它在想什么' : ''
    return judged.note ? `${head}${peek}（${judged.note}）` : `${head}${peek}`
  }

  /** 判定说明，只在出现需要处理的判定时附上。 */
  const LEGEND =
    '判定：no-build=改了文件没编译 · build-red=编译红着没再动 · dropped=没走完就结束 · stalled=>15分钟无事件 · tool-running=工具正在跑（编译中正常） · tool-hung=工具>15分钟未返回（先按还在跑处理） · low-activity=活动量低（不代表没推进） · think=长思考（不算偷懒，可 peek） · context-hot=上下文吃紧 · context-dead=上下文已废（该换新上下文，别加压）'

  /** 取"在跑的全部 + 刚结束的最近两条"，供注入看板使用。 */
  function pickBoardRows(rows, now) {
    const running = rows.filter((row) => row.live)
    const settledRecent = rows
      .filter((row) => !row.live && row.readable && row.counters.lastTime > 0 && seconds(now - row.counters.lastTime) <= 600)
      .sort((a, b) => b.counters.lastTime - a.counters.lastTime)
      .slice(0, 2)
    return [...running, ...settledRecent]
  }

  /** 渲染看板文本（纯函数，渲染时按 now 重算判定）。 */
  function renderBoard(rows, sw, now) {
    const kept = pickBoardRows(rows, now)
    if (kept.length === 0) return ''
    const head = `## 子代理看板（Host 开关 ${sw.host ? 'on' : 'off'} · 本会话可换模型 ${sw.here ? '是' : '否'}）`
    const shown = kept.slice(0, cfg.boardMaxRows)
    const lines = shown.map((row) => factLine(row, now))
    if (kept.length > shown.length) lines.push(`- …另有 ${kept.length - shown.length} 个子代理（用 child_board 看全量）`)
    const flagged = kept.some((row) => {
      const judged = classify({ ...row.counters, live: row.live, readable: row.readable, context: row.context }, cfg, now)
      return judged.verdict !== 'ok' && judged.verdict !== 'think'
    })
    const extra = []
    if (!sw.host) extra.push('Host 开关 off：子代理只能沿用主代理的模型。请让用户打开 Plugins → 子智能体 → 模型选择。')
    else if (!sw.here) extra.push('本会话没有记录授权清单（开关打开前创建的）：要给子代理换模型，需要开一个新会话。')
    if (flagged) extra.push(LEGEND)
    return [head, ...lines, ...extra].join('\n')
  }

  /**
   * 刷新某个父会话的看板缓存：脏标记 + 单飞循环。
   * 刷新进行中来的事件只置脏，不丢；本轮刷新完立刻按最新状态再算一次，
   * 避免"排队期间的变化永远进不了看板"。
   */
  function scheduleRefresh(parentId) {
    if (disposed || !cfg.board) return
    dirty.add(parentId)
    if (refreshing.has(parentId)) return
    void runRefresh(parentId)
  }

  async function runRefresh(parentId) {
    refreshing.add(parentId)
    try {
      while (dirty.has(parentId) && !disposed) {
        dirty.delete(parentId)
        const agent = agentOf(parentId)
        if (!agent) {
          boardCache.delete(parentId)
          break
        }
        const snapshot = await readBoard(agent, { includeSettled: true, cold: false })
        boardCache.set(parentId, snapshot)
      }
    } catch (error) {
      // 失败时把脏标记放回去，否则这一代之后再没有事件就永久停在旧结果。
      dirty.add(parentId)
      ctx.logger?.debug?.(
        `gptgowork: board refresh failed: ${String(error && error.message ? error.message : error)}`,
      )
    } finally {
      refreshing.delete(parentId)
      if (!disposed && dirty.has(parentId)) {
        const timer = setTimeout(() => {
          if (!disposed) scheduleRefresh(parentId)
        }, 1000)
        if (typeof timer?.unref === 'function') timer.unref()
      }
    }
  }

  /** 按 id / id 前缀 / label 定位一个直接子代理。 */
  function matchChild(catalog, wanted) {
    const key = String(wanted || '').trim()
    if (key.length === 0) throw new Error('child 不能为空：给 id 前缀或 label')
    const matched = catalog.filter((entry) => {
      const id = String(entry.id)
      return id === key || id.replace(/^session-/, '').startsWith(key) || (entry.label && entry.label === key)
    })
    if (matched.length === 0) throw new Error(`没有匹配的子代理：${key}。先用 ${cfg.toolNames.board} 看一遍。`)
    if (matched.length > 1) throw new Error(`"${key}" 匹配到 ${matched.length} 个子代理，请给更长的 id 前缀`)
    return matched[0]
  }

  const isSubagent = (agent) =>
    Boolean(agent && agent.session && agent.session.header && agent.session.header.origin === 'subagent')

  /**
   * 取一个子代理的事件日志：还活着就用内存里的，已经出内存就走 sessionQuery
   * 读持久化日志——事后的复盘、交接包都靠这一步。
   * @returns { events, session? } 或 undefined（确实读不到）
   */
  async function loadEvents(entry) {
    const live = sessions() && typeof sessions().get === 'function' ? sessions().get(entry.id) : undefined
    if (readableSession(live)) return { events: live.snapshotEvents(), session: live }
    const query = ctx.get('sessionQuery')
    if (query && typeof query.readSession === 'function') {
      try {
        const snapshot = await query.readSession(entry.id)
        if (snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0) {
          return { events: snapshot.events, session: undefined }
        }
      } catch (error) {
        ctx.logger?.debug?.(
          `gptgowork: 读取 ${shortId(entry.id)} 的持久化日志失败：${String(error && error.message ? error.message : error)}`,
        )
      }
    }
    return undefined
  }

  // ── 功能面：四个工具 + 提示词段落 + 看板上下文，可随时装卸 ────────
  /** 记一个 disposer，返回原值，便于 `track(ctx.tools.register(...))` 一行内联。 */
  function track(disposer) {
    featureDisposers.push(disposer)
    return disposer
  }

  /**
   * 装上功能面（幂等）：已经在装就直接返回，重复点「开启」不会重复注册。
   * 每个 register 都返回 dispose，收进 featureDisposers，关闭时逐个调用。
   */
  function mountFeatures() {
    if (featureDisposers.length > 0) return

    // ── 工具 1：看板 ──────────────────────────────────────────────
    track(ctx.tools.register(
      makeTool({
        name: cfg.toolNames.board,
        description:
          '列出当前直接子代理的客观进度：步数、工具调用、写文件次数、编译次数、空闲秒数、上下文占用，以及一条判定（no-build/build-red/dropped/stalled/empty/think/context-hot/context-dead/ok）。判定只看会话计数，不看子代理自己的说法。子代理运行期间、以及它报告完成之后各调用一次。',
        parameters: {
          type: 'object',
          properties: {
            includeSettled: {
              type: 'boolean',
              description: '是否包含已经结束的子代理（默认 true；只看在跑的设 false）。',
            },
          },
          additionalProperties: false,
        },
        outputProperties: {
          text: { type: 'string', description: '看板文本。' },
          modelSwitch: { type: 'string', description: 'Host 开关 on / off。' },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
        async execute(args, exec) {
          if (!softOn) throw new Error('监督已关闭：在面板里点「开启监督」。')
          const agent = exec.agent
          if (!agent) return { text: 'child_board 需要一个发起它的会话。', modelSwitch: 'off' }
          if (isSubagent(agent)) return { text: 'child_board 只给顶层会话用；子代理请直接干活。', modelSwitch: 'off' }
          const { rows, switch: sw } = await readBoard(agent, { includeSettled: args.includeSettled !== false })
          const switchLine = `Host 开关 ${sw.host ? 'on' : `off（${sw.reason}）`} · 本会话可换模型 ${sw.here ? '是' : '否'}`
          if (rows.length === 0) {
            return { text: `当前没有子代理。${switchLine}。`, modelSwitch: sw.host ? 'on' : 'off' }
          }
          const now = Date.now()
          const lines = rows.map((row) => factLine(row, now))
          const flagged = rows.some((row) => {
            const judged = classify({ ...row.counters, live: row.live, readable: row.readable, context: row.context }, cfg, now)
            return judged.verdict !== 'ok' && judged.verdict !== 'think'
          })
          const body = [`子代理 ${rows.length} 个（${switchLine}）`, ...lines]
          if (flagged) body.push(LEGEND)
          if (!sw.host) body.push('提醒用户：打开 Plugins → 子智能体 → 模型选择，子代理才能换模型。')
          else if (!sw.here) body.push('本会话未记录授权清单：要给子代理换模型请开新会话；本会话内仍可按原模型委派。')
          return { text: body.join('\n'), modelSwitch: sw.host ? 'on' : 'off' }
        },
      }),
    ))

    // ── 工具 2：加压 ──────────────────────────────────────────────
    track(ctx.tools.register(
      makeTool({
        name: cfg.toolNames.nudge,
        description:
          '给一个直接子代理发一条加压消息。facts 必须来自 child_board 的实测值（步数/工具数/编译次数/错误）。不设死线、不设字数、不要命令输出或路径——审查压力留在你这边：你从看板判断，再从它这里要「实质增量」。L1=进度核对（正在攻哪一步、相比上一轮推进了什么），L2=实质增量（论断/前提/依据，或卡在哪），L3=收口（推进到哪+关键论断+卡点，否则换人）。运行中的子代理会在最近的步边界收到；空闲的子代理会被唤起一轮。',
        parameters: {
          type: 'object',
          properties: {
            child: { type: 'string', description: '子代理 id（可只给 child_board 显示的前缀）或它的 label。' },
            level: { type: 'string', enum: ['L1', 'L2', 'L3'], description: '压力级别。' },
            facts: { type: 'array', items: { type: 'string' }, description: '来自看板的客观事实，逐条写。' },
            demand: { type: 'string', description: '可选：这一轮你想听到的具体增量或卡点。别写成命令清单，也别规定它该怎么做。' },
          },
          required: ['child', 'level'],
          additionalProperties: false,
        },
        outputProperties: {
          text: { type: 'string', description: '投递结果。' },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
        async execute(args, exec) {
          if (!softOn) throw new Error('监督已关闭：在面板里点「开启监督」。')
          const agent = exec.agent
          if (!agent) throw new Error('child_nudge 需要一个发起它的会话')
          if (isSubagent(agent)) throw new Error('child_nudge 只给顶层会话用')

          const level = String(args.level || 'L1').toUpperCase()
          if (!LEVELS.has(level)) throw new Error('level 必须是 L1、L2 或 L3')
          const demand = String(args.demand || '').trim()
          const facts = Array.isArray(args.facts)
            ? args.facts.map((fact) => String(fact)).filter((fact) => fact.length > 0)
            : []

          const catalog = await ctx.subagents.listChildren(agent.id)
          const target = matchChild(catalog, args.child)
          if (target.mode !== 'continuable') {
            throw new Error(
              `这个子代理是 ${target.mode} 模式，不能接收后续消息；只有本地 continuable（spawn）子代理能被加压。`,
            )
          }
          const sleeping = agentOf(target.id) === undefined
          const body = composePressure(level, facts, demand)
          await ctx.subagents.sendMessage(agent, target.id, [{ type: 'text', text: body }], { signal: exec.signal })
          const label = target.label || shortId(target.id)
          const note = sleeping ? '\n（它当时已空闲：这条消息会为它开始**新一轮**激活，而不是让旧轮继续。）' : ''
          return { text: `已向「${label}」加压 ${level}：\n${body}${note}` }
        },
      }),
    ))

    // ── 工具 3：瞄一眼它在想什么 ──────────────────────────────────
    track(ctx.tools.register(
      makeTool({
        name: cfg.toolNames.peek,
        description:
          '看一个正在运行的子代理最近两步的思考与正文片段（默认尾部 1200 字）。用于判断「长思考是在推进还是在原地打转」：若片段显示它在重复同一个论点、反复读同一处、或只在自我复述，就加压；若在逼近一个具体子目标，就让它继续。只读最近的推理片段，不代替它自己的交付。',
        parameters: {
          type: 'object',
          properties: {
            child: { type: 'string', description: '子代理 id（前缀即可）或 label。' },
            chars: { type: 'number', description: '最多返回多少字符，默认 1200，上限 4000。' },
          },
          required: ['child'],
          additionalProperties: false,
        },
        outputProperties: {
          text: { type: 'string', description: '思考片段与计数摘要。' },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
        async execute(args, exec) {
          if (!softOn) throw new Error('监督已关闭：在面板里点「开启监督」。')
          const agent = exec.agent
          if (!agent) throw new Error('child_peek 需要一个发起它的会话')
          if (isSubagent(agent)) throw new Error('child_peek 只给顶层会话用')

          const limit = Math.min(4000, Math.max(200, finite(args.chars, 1200)))
          const catalog = await ctx.subagents.listChildren(agent.id)
          const target = matchChild(catalog, args.child)
          const loaded = await loadEvents(target)
          if (!loaded) {
            return {
              text: `「${target.label || shortId(target.id)}」的日志读不到，没有思考片段可看。它的最终报告以完成通知为准。`,
            }
          }
          const counters = scan(loaded.events, target.createdAt)
          const context = loaded.session ? contextUse(projections(), loaded.session) : undefined
          const live = agentOf(target.id) !== undefined
          const judged = classify({ ...counters, live, readable: true, context }, cfg, Date.now())
          const seen = peekThinking(loaded.events, limit)
          const head = `${target.label || shortId(target.id)} · ${live ? 'running' : 'settled'} · ${counters.steps}步/${counters.toolCalls}工具/${counters.writes}写/${counters.builds}编译 · ctx${context ? percent(context.ratio) : '?'} · ${judged.verdict}`
          if (!seen) return { text: `${head}\n还没有可读的思考片段（它尚未产出 assistant 消息）。` }
          return { text: `${head}\n\n${seen.text}` }
        },
      }),
    ))

    // ── 工具 4：上下文交接 ────────────────────────────────────────
    track(ctx.tools.register(
      makeTool({
        name: cfg.toolNames.handoff,
        description:
          '给上下文已经吃满的子代理想换新上下文时用：生成一份交接包（它改过哪些文件、最后一次编译错误、它当前给出的结论），并在 stop=true 时先中断它，避免它继续烧一个已经废掉的上下文。把交接包贴进新 subagent 的提示词，新子代理从现状接手而不是从零重来。',
        parameters: {
          type: 'object',
          properties: {
            child: { type: 'string', description: '子代理 id（前缀即可）或 label。' },
            stop: { type: 'boolean', description: '是否先中断它（默认 false；决定要换人时再设 true）。' },
            chars: { type: 'number', description: '结论片段最多多少字符，默认 800。' },
          },
          required: ['child'],
          additionalProperties: false,
        },
        outputProperties: {
          text: { type: 'string', description: '交接包 + 是否已中断。' },
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
        async execute(args, exec) {
          if (!softOn) throw new Error('监督已关闭：在面板里点「开启监督」。')
          const agent = exec.agent
          if (!agent) throw new Error('child_handoff 需要一个发起它的会话')
          if (isSubagent(agent)) throw new Error('child_handoff 只给顶层会话用')

          const catalog = await ctx.subagents.listChildren(agent.id)
          const target = matchChild(catalog, args.child)
          const label = target.label || shortId(target.id)
          const loaded = await loadEvents(target)
          if (!loaded) {
            return { text: `「${label}」的日志读不到，交接包做不出来。若要接手，请让用户把它的最终报告贴给你。` }
          }

          const counters = scan(loaded.events, target.createdAt)
          const context = loaded.session ? contextUse(projections(), loaded.session) : undefined
          const files = touchedFiles(loaded.events)
          const conclusion = lastBody(loaded.events, Math.min(2000, Math.max(200, finite(args.chars, 800))))

          let stopped = false
          if (args.stop === true) {
            ctx.subagents.interrupt(target.id, { kind: 'ancestor', agent })
            stopped = true
          }

          const lines = [`交接包：${label} (${shortId(target.id)})`]
          lines.push(`- 它做到：${counters.steps}步 / ${counters.toolCalls}次工具 / ${counters.writes}次写文件 / ${counters.builds}次编译`)
          if (context) lines.push(`- 上下文：已用 ${percent(context.ratio)}（${context.used}/${context.window} tokens）`)
          if (counters.buildOutcome === 'red') lines.push(`- 最后一次编译：红（${counters.lastBuildError}）`)
          else if (counters.buildOutcome === 'ok') lines.push('- 最后一次编译：绿')
          else if (counters.builds > 0) lines.push('- 最后一次编译：结果未知（调用过但没看到结果）')
          else lines.push('- 编译：从未跑过')
          lines.push(`- 它碰过的文件：${files.length > 0 ? files.join('、') : '无（只读工作）'}`)
          if (conclusion) lines.push(`- 它当前的结论（原样截取）：\n${conclusion}`)
          if (stopped) lines.push('- 已中断该子代理；它未认领的 inbox 工作保留。')
          lines.push('用法：把上面整段贴进新的 subagent 提示词，并写明「从现状接手，不要重做已完成部分」。')
          return { text: lines.join('\n') }
        },
      }),
    ))

    // 提示词段落与看板上下文也归功能面管：关掉后连 token 都不占。
    track(mountPromptSection())
    if (cfg.board) track(mountBoardContext())
  }

  /** 卸下功能面：逐个 dispose，已经卸过的忽略。 */
  function unmountFeatures() {
    while (featureDisposers.length > 0) {
      const dispose = featureDisposers.pop()
      try {
        dispose?.()
      } catch {
        // 已经卸载过了：忽略。
      }
    }
  }

  // ── 面板路由 ────────────────────────────────────────────────
  // 只读、同源、需要登录 cookie（connection.fetch 负责鉴权）。
  // `requestBody` 合法值只有 'buffered' | 'streaming'（ConnectionRequestBodyMode），
  // 写别的值会让共享处理器把请求判成 400。
  //
  // 分两层：
  //   · 控制面（状态 / 开关 / 插画）—— 永远注册，软开关关掉后仍能点回来；
  //   · 看板数据 —— 也常挂，但开关关着时只回空快照（工具与提示词此时已卸载）。
  function boardJson(value, status = 200) {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  function mountControlRoutes(connection) {
    if (!connection || !connection.fetch || typeof connection.fetch.register !== 'function') return undefined
    const disposers = []

    // 当前总开关状态（面板据此决定显示"已关闭"还是表格）。
    disposers.push(
      connection.fetch.register({
        path: '/api/gptgowork/state',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => boardJson({ ok: true, enabled: softOn }),
      }),
    )

    // 翻转软开关：只写 state.json，然后在运行时装卸工具与提示词——
    // 不碰配置、不重载插件，所以面板和这一拍请求都不会断。
    disposers.push(
      connection.fetch.register({
        path: '/api/gptgowork/enabled',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return boardJson({ ok: false, error: '请求体需要 JSON：{"enabled": true|false}' }, 400)
          }
          if (!body || typeof body.enabled !== 'boolean') {
            return boardJson({ ok: false, error: 'enabled 必须是 true 或 false' }, 400)
          }
          const want = body.enabled
          if (!writeSoftEnabled(want)) {
            ctx.logger?.warn?.(`gptgowork: 写状态文件失败（${STATE_FILE}）—— 这次切换只在本次运行内有效。`)
          }
          softOn = want
          if (want) mountFeatures()
          else unmountFeatures()
          ctx.logger?.info?.(`gptgowork: 软开关 -> ${want ? 'on' : 'off'}（工具已${want ? '注册' : '移除'}）`)
          return boardJson({ ok: true, enabled: want })
        },
      }),
    )

    // 面板插画：包里读一次、内存缓存。
    disposers.push(
      connection.fetch.register({
        path: '/api/gptgowork/asset',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => {
          try {
            return new Response(await mascotBytes(), {
              status: 200,
              headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' },
            })
          } catch {
            return new Response('', { status: 404 })
          }
        },
      }),
    )

    return () => {
      for (const dispose of disposers) void dispose?.()
    }
  }

  /** 看板数据路由：无条件常挂；软开关关着时直接回空快照，面板据此显示"已关闭"。 */
  function mountBoardRoute(connection) {
    if (!connection || !connection.fetch || typeof connection.fetch.register !== 'function') return undefined
    return connection.fetch.register({
      path: '/api/gptgowork/board',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        if (!softOn) return boardJson({ ok: true, enabled: false, groups: [] })
        try {
          return boardJson(await boardSnapshot())
        } catch (error) {
          return boardJson({ ok: false, error: String(error && error.message ? error.message : error) }, 500)
        }
      },
    })
  }

  /** connection 可能比本行晚加载：早到就直接挂，晚到就等它就绪。 */
  function mountWhenReady(mount) {
    if (ctx.get('connection') !== undefined) {
      ctx.effect(() => mount(ctx.get('connection')))
      return
    }
    ctx.inject(['connection'], (scoped) => {
      const disposer = mount(scoped.connection)
      return () => disposer?.()
    })
  }

  // 看板数据路由无条件常挂：开关关着时它自己回空快照，所以面板随时能点回来。
  mountWhenReady(mountBoardRoute)

  /**
   * 面板用的全量快照：每个有子代理的顶层会话一组。
   * 冷会话不读盘（轮询成本），读不到就标 unknown。
   */
  async function boardSnapshot() {
    const now = Date.now()
    const list = ctx.get('agents')?.list?.() ?? []
    const groups = []
    for (const agent of list) {
      const isChild = isSubagent(agent)
      if (isChild) continue
      let catalog = []
      try {
        catalog = await ctx.subagents.listChildren(agent.id)
      } catch {
        continue
      }
      if (catalog.length === 0) continue
      const rows = []
      for (const entry of catalog) {
        const live = agentOf(entry.id) !== undefined
        const session = sessions() && typeof sessions().get === 'function' ? sessions().get(entry.id) : undefined
        const readable = readableSession(session)
        const counters = scan(readable ? session.snapshotEvents() : undefined, entry.createdAt)
        const context = readable ? contextUse(projections(), session) : undefined
        const judged = classify({ ...counters, live, readable, context }, cfg, now)
        rows.push({
          id: String(entry.id),
          label: entry.label || entry.mode || 'child',
          mode: entry.mode,
          live,
          readable,
          steps: counters.steps,
          toolCalls: counters.toolCalls,
          writes: counters.writes,
          builds: counters.builds,
          idleSec: counters.lastTime > 0 ? seconds(now - counters.lastTime) : 0,
          ctxPct: context ? Math.round(context.ratio * 100) : null,
          verdict: judged.verdict,
          note: judged.note,
        })
      }
      rows.sort((a, b) => Number(b.live) - Number(a.live) || a.idleSec - b.idleSec)
      const sw = modelSwitch(agent)
      let title = ''
      try {
        const query = ctx.get('sessionQuery')
        if (query && typeof query.readTitle === 'function') {
          const snapshot = await query.readTitle(agent.id)
          title = snapshot && snapshot.title ? String(snapshot.title) : ''
        }
      } catch {
        title = ''
      }
      groups.push({ id: String(agent.id), title, modelSwitch: sw, children: rows })
    }
    return { ok: true, at: now, groups, enabled: softOn }
  }

  // ── 提示词 ────────────────────────────────────────────────────
  /** 返回 section 的 disposer，交给 mountFeatures 收集。 */
  function mountPromptSection() {
    return ctx.systemPrompt.section({
      name: 'tool:gptgowork',
      order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: (context) => {
        if (context.agent && isSubagent(context.agent)) return ''
        if (ctx.tools.get(cfg.toolNames.board, context.scope) === undefined) return ''
        return [
          `Delegate with \`subagent\`, and supervise with \`${cfg.toolNames.board}\`.`,
          `Use \`${cfg.toolNames.board}\` to notice anomalies in behaviour — steps, tool calls, builds, context — and read the child's own report for substance: counters show activity, they cannot judge a proof.`,
          `Rows that usually deserve a look: no-build, build-red, dropped, stalled, tool-hung. That is a starting point, not a permission check: press whenever the task itself tells you the work is drifting.`,
          `If a row reads think, you may \`${cfg.toolNames.peek}\` into its last reasoning to see whether it is closing on a subgoal or going in circles. Leaving it alone is a valid answer.`,
          `Press with \`${cfg.toolNames.nudge}\`: facts copied from the board, plus what you want to hear about the actual advance.`,
          `Give the child room: state the goal and let it own both the method it uses and the standard it works to. Never prescribe tactics, never demand command transcripts, file paths or diffs, and set no deadlines or word limits — those push your review burden onto the model that should be doing the mathematics.`,
          `A spent context rarely improves with pressure; a handoff plus a fresh child is one option, not the only one.`,
        ].join(' ')
      },
    })
  }

  // ── 看板上下文：每次请求重建 ──────────────────────────────────
  /** 返回 context 的 disposer；`text` 里再加一道 softOn 兜底（正常卸载后根本走不到）。 */
  function mountBoardContext() {
    return ctx.systemPrompt.context({
      name: 'gptgowork:board',
      order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 1,
      text: (context) => {
        if (!softOn) return ''
        if (!context.agent) return ''
        const snapshot = boardCache.get(context.agent.id)
        if (!snapshot) return ''
        return renderBoard(snapshot.rows, snapshot.switch, Date.now())
      },
    })
  }

  // ── 缓存维护：子会话事件、agent 状态变化 ──────────────────────
  ctx.on('session/event', (session) => {
    const parent = session && session.header ? session.header.parentSession : undefined
    if (parent !== undefined) scheduleRefresh(String(parent))
  })

  ctx.on('agent/status', (payload) => {
    const agent = payload && payload.agent
    if (!agent) return
    if (isSubagent(agent)) {
      const parent = agent.session.header.parentSession
      if (parent !== undefined) scheduleRefresh(String(parent))
    }
  })

  // 装配：软开关开着就装功能面；关着就只留控制面，面板随时能点回来。
  if (softOn) {
    mountFeatures()
  } else {
    ctx.logger?.info?.(
      'gptgowork: 软开关关闭（state.json: enabled=false）—— 工具、提示词、看板注入都不注册；面板仍在，随时可以点开。',
    )
  }

  // 启动自检：开关没开会一直提示，直到用户打开。
  const initial = modelSwitch(undefined)
  if (!initial.host) {
    ctx.logger?.info?.(
      `gptgowork: 子代理模型开关未打开（${initial.reason}）—— 子代理只能沿用主代理的模型；看板会提示主代理请用户打开。`,
    )
  }

  ctx.effect(() => () => {
    disposed = true
    unmountFeatures()
    boardCache.clear()
    dirty.clear()
    refreshing.clear()
  })
}