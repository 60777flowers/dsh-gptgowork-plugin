/**
 * 子代理看板 —— 浏览器半个插件。
 *
 * 一个设置页：把所有顶层会话的子代理列成表（步数/工具/写/编译/空闲/上下文/判定），
 * 5 秒轮询 Host 的 `/api/gptgowork/board`（同源、需要登录 cookie）。
 *
 * 面板本身不判定、不推断：只渲染 Host 给出的 verdict 与数字。读不到就说读不到。
 */
window.__ModuleLoader__.load({
  id: 'dsh-gptgowork-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/api/gptgowork/board'
    const POLL_MS = 5000
    const PANEL_ID = 'gptgowork-board'

    const COLOR_VERDICT = {
      ok: '#2f9e44',
      think: '#868e96',
      'tool-running': '#868e96',
      'tool-hung': '#e8590c',
      'no-build': '#e8590c',
      'build-red': '#c92a2a',
      dropped: '#c92a2a',
      stalled: '#c92a2a',
      'context-hot': '#e8590c',
      'context-dead': '#c92a2a',
      'low-activity': '#868e96',
      unknown: '#868e96',
    }

    const styles = {
      page: { padding: '4px 0', font: 'inherit', color: 'var(--dsw-alias-label-primary, inherit)' },
      mascot: {
        display: 'block',
        width: '100%',
        maxWidth: 360,
        height: 'auto',
        borderRadius: 10,
        marginBottom: 12,
        opacity: 0.95,
      },
      head: { display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 10 },
      title: { fontSize: 14, fontWeight: 600 },
      muted: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, #868e96)' },
      button: {
        font: 'inherit',
        fontSize: 12,
        padding: '3px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2, #ced4da)',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      group: {
        border: '1px solid var(--dsw-alias-border-l2, #dee2e6)',
        borderRadius: 8,
        padding: '10px 12px',
        marginBottom: 10,
      },
      groupHead: { display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 6, minWidth: 0 },
      groupTitle: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      row: {
        display: 'grid',
        gridTemplateColumns: 'minmax(120px, 1.4fr) 64px minmax(150px, 1.6fr) 70px 56px 92px',
        gap: 8,
        alignItems: 'baseline',
        padding: '5px 0',
        borderTop: '1px solid var(--dsw-alias-border-l2, #f1f3f5)',
        fontSize: 12,
      },
      rowHead: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #868e96)', borderTop: 'none' },
      label: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      num: { fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary, #868e96)' },
      verdict: { fontWeight: 600 },
      note: { fontSize: 11, color: 'var(--dsw-alias-label-secondary, #868e96)', marginTop: 2, gridColumn: '1 / -1' },
    }

    const text = (value) => (value === null || value === undefined ? '—' : String(value))

    function Row({ child }) {
      const color = COLOR_VERDICT[child.verdict] || '#868e96'
      return h(
        React.Fragment,
        null,
        h('span', { style: styles.label, title: child.id }, child.label),
        h('span', { style: styles.num }, child.live ? '运行中' : '已结束'),
        h(
          'span',
          { style: styles.num },
          `${child.steps}步 / ${child.toolCalls}工具 / ${child.writes}写 / ${child.builds}编译`,
        ),
        h('span', { style: styles.num }, `${child.idleSec}s`),
        h('span', { style: styles.num }, child.ctxPct === null ? 'ctx?' : `${child.ctxPct}%`),
        h('span', { style: { ...styles.verdict, color } }, child.verdict),
        child.note ? h('span', { style: styles.note }, child.note) : null,
      )
    }

    function Group({ group }) {
      const sw = group.modelSwitch || {}
      const modelLine = `子代理换模型：${sw.host ? '已开启' : '未开启'}${sw.host ? (sw.here ? '（本会话可用）' : '（本会话未记录，需新会话）') : ''}`
      return h(
        'div',
        { style: styles.group },
        h(
          'div',
          { style: styles.groupHead },
          h('span', { style: styles.groupTitle, title: group.id }, group.title || group.id.slice(0, 8)),
          h('span', { style: styles.muted }, `${group.children.length} 个子代理`),
          h('span', { style: styles.muted }, modelLine),
        ),
        h(
          'div',
          { style: styles.row },
          h('span', { style: { ...styles.rowHead, ...styles.label } }, '子代理'),
          h('span', { style: styles.rowHead }, '状态'),
          h('span', { style: styles.rowHead }, '活动'),
          h('span', { style: styles.rowHead }, '空闲'),
          h('span', { style: styles.rowHead }, '上下文'),
          h('span', { style: styles.rowHead }, '判定'),
        ),
        group.children.map((child) => h('div', { key: child.id, style: styles.row }, h(Row, { child }))),
      )
    }

    function BoardPage() {
      const [state, setState] = useState({ status: 'loading', data: null, error: '' })
      const [enabled, setEnabled] = useState(null)
      const [busy, setBusy] = useState(false)
      const timer = useRef(null)

      const readState = useCallback(async () => {
        try {
          const response = await fetch('/api/gptgowork/state', {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          const on = body && body.enabled === true
          setEnabled(on)
          return on
        } catch {
          setEnabled(null)
          return false
        }
      }, [])

      const load = useCallback(async () => {
        const on = await readState()
        if (!on) {
          setState({ status: 'off', data: null, error: '' })
          return
        }
        try {
          const response = await fetch(API, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          if (!data || data.ok !== true) throw new Error(data && data.error ? String(data.error) : '响应异常')
          setState({ status: 'ready', data, error: '' })
        } catch (error) {
          setState((prev) => ({ status: 'error', data: prev.data, error: String(error && error.message ? error.message : error) }))
        }
      }, [readState])

      const toggle = useCallback(async () => {
        const next = enabled !== true
        setBusy(true)
        try {
          await fetch('/api/gptgowork/enabled', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ enabled: next }),
          })
        } catch {
          // 软开关不重载插件；万一这一拍失败，状态由下一轮轮询确认真实结果。
        }
        setTimeout(() => {
          setBusy(false)
          void load()
        }, 250)
      }, [enabled, load])

      useEffect(() => {
        let alive = true
        const tick = () => {
          if (!alive) return
          void load()
          timer.current = setTimeout(tick, POLL_MS)
        }
        tick()
        return () => {
          alive = false
          if (timer.current) clearTimeout(timer.current)
        }
      }, [load])

      const data = state.data
      const groups = data && Array.isArray(data.groups) ? data.groups : []
      const stamp = data && data.at ? new Date(data.at).toLocaleTimeString() : ''

      return h(
        'div',
        { style: styles.page },
        h('img', {
          src: '/api/gptgowork/asset',
          alt: '',
          'aria-hidden': 'true',
          style: styles.mascot,
          onError: (event) => {
            event.currentTarget.style.display = 'none'
          },
        }),
        h(
          'div',
          { style: styles.head },
          h('span', { style: styles.title }, '子代理看板'),
          h(
            'span',
            { style: { ...styles.muted, color: enabled === true ? '#2f9e44' : enabled === false ? '#868e96' : undefined } },
            enabled === true ? '监督已开启' : enabled === false ? '监督已关闭' : '状态未知',
          ),
          h('span', { style: styles.muted }, state.status === 'loading' ? '读取中…' : stamp ? `更新于 ${stamp}` : ''),
          state.status === 'error' ? h('span', { style: { ...styles.muted, color: '#c92a2a' } }, `读取失败：${state.error}`) : null,
          h('span', { style: { flex: 1 } }),
          h(
            'button',
            {
              style: { ...styles.button, opacity: busy ? 0.6 : 1 },
              disabled: busy || enabled === null,
              onClick: () => void toggle(),
            },
            busy ? '切换中…' : enabled === true ? '关闭监督' : '开启监督',
          ),
          h('button', { style: styles.button, onClick: () => void load() }, '刷新'),
        ),
        enabled === false
          ? h(
              'div',
              { style: styles.muted },
              '监督已关闭：四个工具、提示词段落、看板注入都不在运行时里（不占 token）。点「开启监督」立即生效，不需要重启或刷新页面。',
            )
          : groups.length === 0
          ? h(
              'div',
              { style: styles.muted },
              state.status === 'error' && !data
                ? '读不到 Host 的看板数据。若一直如此，说明路由没有注册（重启应用后再试）。'
                : '当前没有子代理。委派之后这里会按会话列出它们的步数、工具、编译次数与判定。',
            )
          : groups.map((group) => h(Group, { key: group.id, group })),
      )
    }

    /** 侧栏图标：一个极简的三层堆叠，表示"有下级"。 */
    function Glyph() {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 2, y: 2, width: 12, height: 3, rx: 1, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { x: 4, y: 6.5, width: 8, height: 3, rx: 1, fill: 'currentColor', opacity: 0.6 }),
        h('rect', { x: 6, y: 11, width: 4, height: 3, rx: 1, fill: 'currentColor', opacity: 0.35 }),
      )
    }

    /** 独立页面（侧栏面板）：比设置页多一圈内边距。 */
    function PanelPage() {
      return h('div', { style: { padding: '16px 20px', height: '100%', overflow: 'auto' } }, h(BoardPage))
    }

    return {
      // 只用 slots：不依赖 locale，少一个可能影响组合的依赖。
      inject: ['slots'],
      apply(ctx) {
        // 侧栏图标 + 同名 main 面板：和本机已验证的本地面板同一套约定。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 40,
              label: () => '子代理看板',
            },
            Glyph,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
            },
            PanelPage,
          ),
        )
        // 设置页里也放一份（同一份数据，便于从设置直接看）。
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: PANEL_ID,
              order: 80,
              label: () => '子代理看板',
            },
            BoardPage,
          ),
        )
      },
    }
  },
})
