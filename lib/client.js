/**
 * 余额/额度条 browser half（v0.2.1）：注册进 'conversation.input.right'
 * （模型选择右侧的工具行座位），渲染一个小药丸按钮，点击在模型选择上方
 * 弹出额度面板——coding plan 提供方（kimi-coding）显示各窗口额度条
 * （剩余百分比 + 进度条 + 重置时间），余额提供方（deepseek/moonshot）
 * 显示币种余额。弹层经 react-dom createPortal 挂 document.body（fixed
 * 定位，按药丸 rect 计算），不受工具行 overflow 裁剪。拉取自建路由
 * /api/balance-bar/status，120s 轮询。全部颜色走官方 --dsw-alias-*
 * 设计 token（design-platform.css 实证存在的集合）；零构建手写
 * ModuleLoader 包，inline 样式零 CSS 依赖。
 */
window.__ModuleLoader__.load({
  id: '@dsh-external/balance-bar',
  factory: (require) => {
    var exports = { exports: {} }.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { useState, useEffect, useCallback, useRef } = React

    const POLL_MS = 120_000
    const CURRENCY_SYMBOL = { CNY: '¥', USD: '$', EUR: '€' }
    const MEMBERSHIP_LABEL = {
      LEVEL_FREE: '免费版',
      LEVEL_ADVANCED: '高级版',
      LEVEL_PROFESSIONAL: '专业版',
      LEVEL_ULTIMATE: '旗舰版',
    }

    /* ---- 官方 token 速查（括号内为兜底） ---- */
    const T = {
      textPrimary: 'var(--dsw-alias-label-primary, #0f1115)',
      textSecondary: 'var(--dsw-alias-label-secondary, #61666b)',
      textTertiary: 'var(--dsw-alias-label-tertiary, #81858c)',
      textCaption: 'var(--dsw-alias-label-caption, #9aa0a6)',
      success: 'var(--dsw-alias-state-success-primary, #16a34a)',
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      error: 'var(--dsw-alias-state-error-primary, #dc2626)',
      track: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,.18))',
      cardBg: 'var(--dsw-alias-bg-overlay, #ffffff)',
      cardBorder: 'var(--dsw-alias-border-l2, rgba(0,0,0,.08))',
      divider: 'var(--dsw-alias-border-l2, rgba(0,0,0,.08))',
      tagBg: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))',
      hoverBg: 'var(--dsw-alias-button-tool-bar-hover, rgba(127,127,127,.12))',
    }

    /** 剩余百分比 → 状态色（≤10% 红 / ≤30% 黄 / 其余绿）。 */
    function ratioColor(ratio) {
      if (ratio <= 0.1) return T.error
      if (ratio <= 0.3) return T.warn
      return T.success
    }

    /** 重置时间 → 本地短格式（M/D HH:mm）。 */
    function formatReset(iso) {
      const t = new Date(iso)
      if (Number.isNaN(t.getTime())) return ''
      return `${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
    }

    /** 数值显示：整数原样，小数保留两位。 */
    function fmt(n) {
      return Number.isInteger(n) ? String(n) : n.toFixed(2)
    }

    /** 额度行：标签 + 剩余百分比 + 进度条 + 用量/重置。 */
    function QuotaRow({ quota }) {
      const ratio = quota.limit > 0 ? Math.max(0, Math.min(1, quota.remaining / quota.limit)) : 0
      const percent = Math.round(ratio * 100)
      const color = ratioColor(ratio)
      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '5px 0' } },
        React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' } },
          React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', color: T.textSecondary } }, quota.label),
          React.createElement(
            'span',
            { style: { fontSize: 12, lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color } },
            `剩余 ${percent}%`,
          ),
        ),
        React.createElement(
          'div',
          { style: { height: 4, borderRadius: 2, overflow: 'hidden', background: T.track } },
          React.createElement('div', { style: { width: `${percent}%`, height: '100%', borderRadius: 2, background: color, transition: 'width .3s ease' } }),
        ),
        React.createElement(
          'div',
          { style: { fontSize: 11, lineHeight: '14px', color: T.textCaption, fontVariantNumeric: 'tabular-nums' } },
          `已用 ${fmt(quota.used)}/${fmt(quota.limit)}${quota.resetTime ? ` · 重置 ${formatReset(quota.resetTime)}` : ''}`,
        ),
      )
    }

    /** 余额行：币种 + 总额（欠费/不可用红色），附充值/赠送构成。 */
    function BalanceRow({ info, available }) {
      const symbol = CURRENCY_SYMBOL[info.currency] ?? `${info.currency} `
      const bad = info.total < 0 || available === false
      return React.createElement(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 2, padding: '5px 0' } },
        React.createElement(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' } },
          React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', color: T.textSecondary } }, `余额 ${info.currency}`),
          React.createElement(
            'span',
            { style: { fontSize: 12, lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: bad ? T.error : T.textPrimary } },
            `${symbol}${info.total.toFixed(2)}${available === false ? ' · 不可用' : ''}`,
          ),
        ),
        React.createElement(
          'div',
          { style: { fontSize: 11, lineHeight: '14px', color: T.textCaption, fontVariantNumeric: 'tabular-nums' } },
          `充值 ${symbol}${info.toppedUp.toFixed(2)} · 赠送 ${symbol}${info.granted.toFixed(2)}`,
        ),
      )
    }

    /** 单个提供方区块：标题行（名称 + 会员标签）+ 额度/余额行。 */
    function ProviderSection({ provider }) {
      const children = [
        React.createElement(
          'div',
          { key: 'head', style: { display: 'flex', alignItems: 'center', gap: 6 } },
          React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', fontWeight: 500, color: T.textPrimary } }, provider.label ?? provider.id),
          provider.membership
            ? React.createElement(
                'span',
                {
                  key: 'tag',
                  style: { fontSize: 10, lineHeight: '14px', padding: '0 6px', borderRadius: 7, background: T.tagBg, color: T.textTertiary },
                },
                MEMBERSHIP_LABEL[provider.membership] ?? provider.membership,
              )
            : null,
          provider.insecure === true
            ? React.createElement(
                'span',
                {
                  key: 'insecure',
                  title: '本机 TLS 拦截环境，已关闭证书校验降级查询',
                  style: { fontSize: 10, lineHeight: '14px', padding: '0 6px', borderRadius: 7, background: T.tagBg, color: T.warn },
                },
                'TLS 降级',
              )
            : null,
        ),
      ]
      if (provider.kind === 'error') {
        children.push(
          React.createElement(
            'div',
            { key: 'err', style: { fontSize: 12, lineHeight: '16px', color: T.warn, padding: '5px 0' }, title: provider.message },
            '查询失败，点右上角刷新重试',
          ),
        )
      } else if (provider.kind === 'quota') {
        const quotas = provider.quotas ?? []
        if (quotas.length === 0) {
          children.push(React.createElement('div', { key: 'empty', style: { fontSize: 12, color: T.textTertiary, padding: '5px 0' } }, '无额度窗口数据'))
        }
        for (const [i, quota] of quotas.entries()) {
          children.push(React.createElement(QuotaRow, { key: `q${i}`, quota }))
        }
      } else if (provider.kind === 'usage') {
        // 无上限按量提供方：纯文本用量行（label + text）。
        for (const [i, entry] of (provider.entries ?? []).entries()) {
          children.push(
            React.createElement(
              'div',
              { key: `u${i}`, style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', padding: '5px 0' } },
              React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', color: T.textSecondary } }, entry.label),
              React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', fontVariantNumeric: 'tabular-nums', color: T.textPrimary } }, entry.text),
            ),
          )
        }
      } else {
        for (const [i, info] of (provider.balances ?? []).entries()) {
          children.push(React.createElement(BalanceRow, { key: `b${i}`, info, available: provider.available }))
        }
      }
      return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } }, ...children)
    }

    /** 药丸按钮 + portal 弹层面板。 */
    function BalanceBar() {
      const [providers, setProviders] = useState(null)
      const [open, setOpen] = useState(false)
      const [hover, setHover] = useState(false)
      const [refreshing, setRefreshing] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const buttonRef = useRef(null)
      const panelRef = useRef(null)
      const timer = useRef(null)

      const load = useCallback(async (force) => {
        try {
          const res = await fetch(`/api/balance-bar/status${force ? '?refresh=1' : ''}`)
          const body = await res.json()
          if (body.ok === true) setProviders(body.providers ?? [])
        } catch {
          // 轮询失败静默，保留旧数据等下一次。
        }
      }, [])

      useEffect(() => {
        void load(false)
        timer.current = setInterval(() => void load(false), POLL_MS)
        return () => { if (timer.current !== null) clearInterval(timer.current) }
      }, [load])

      /** 按药丸位置计算弹层 fixed 锚点（右对齐、上展开）。 */
      const updateAnchor = useCallback(() => {
        const el = buttonRef.current
        if (el === null) return
        const rect = el.getBoundingClientRect()
        setAnchor({ bottom: window.innerHeight - rect.top + 8, right: window.innerWidth - rect.right })
      }, [])

      // 打开时定位；打开期间跟随窗口 resize。
      useEffect(() => {
        if (!open) return undefined
        updateAnchor()
        window.addEventListener('resize', updateAnchor)
        return () => window.removeEventListener('resize', updateAnchor)
      }, [open, updateAnchor])

      // 点击面板外关闭（面板在 body portal 里，故同时判定按钮与面板）；Esc 关闭。
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          const target = event.target
          if (buttonRef.current !== null && buttonRef.current.contains(target)) return
          if (panelRef.current !== null && panelRef.current.contains(target)) return
          setOpen(false)
        }
        const onKey = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const refresh = useCallback(async () => {
        setRefreshing(true)
        try { await load(true) } finally { setRefreshing(false) }
      }, [load])

      // 药丸摘要：所有 quota 提供方的最低剩余比；无 quota 时显示首个余额。
      let summary = '额度'
      let summaryColor = T.textTertiary
      if (providers !== null && providers.length > 0) {
        const ratios = []
        for (const p of providers) {
          if (p.kind === 'quota') {
            for (const q of p.quotas ?? []) {
              if (q.limit > 0) ratios.push(q.remaining / q.limit)
            }
          }
        }
        if (ratios.length > 0) {
          const min = Math.min(...ratios)
          summary = `${Math.round(min * 100)}%`
          summaryColor = ratioColor(min)
        } else {
          const first = providers.find((p) => p.kind === 'balance' && (p.balances ?? []).length > 0)
          if (first !== undefined) {
            const info = first.balances[0]
            const symbol = CURRENCY_SYMBOL[info.currency] ?? ''
            summary = `${symbol}${info.total.toFixed(2)}`
            summaryColor = info.total < 0 || first.available === false ? T.error : T.textSecondary
          }
        }
      }

      const panelChildren = []
      if (providers === null) {
        panelChildren.push(React.createElement('div', { key: 'loading', style: { fontSize: 12, color: T.textTertiary, padding: '8px 0' } }, '查询中…'))
      } else if (providers.length === 0) {
        panelChildren.push(React.createElement('div', { key: 'none', style: { fontSize: 12, color: T.textTertiary, padding: '8px 0' } }, '未配置任何提供方凭据'))
      } else {
        for (const [i, p] of providers.entries()) {
          if (i > 0) panelChildren.push(React.createElement('div', { key: `div${i}`, style: { height: 1, background: T.divider } }))
          panelChildren.push(React.createElement(ProviderSection, { key: p.id, provider: p }))
        }
      }

      return React.createElement(
        'span',
        { style: { position: 'relative', display: 'inline-flex' } },
        React.createElement(
          'button',
          {
            ref: buttonRef,
            type: 'button',
            title: '账户额度 / 余额',
            onClick: () => {
              setOpen((v) => !v)
              if (!open) void load(false)
            },
            onMouseEnter: () => setHover(true),
            onMouseLeave: () => setHover(false),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              border: 'none',
              borderRadius: 6,
              background: hover || open ? T.hoverBg : 'transparent',
              padding: '2px 6px',
              cursor: 'pointer',
              fontSize: 12,
              lineHeight: '18px',
              fontFamily: 'inherit',
              fontVariantNumeric: 'tabular-nums',
              color: summaryColor,
            },
          },
          React.createElement('span', { style: { width: 5, height: 5, borderRadius: 3, background: summaryColor, flexShrink: 0 } }),
          summary,
        ),
        open && anchor !== null
          ? createPortal(
              React.createElement(
                'div',
                {
                  ref: panelRef,
                  style: {
                    position: 'fixed',
                    bottom: anchor.bottom,
                    right: anchor.right,
                    minWidth: 250,
                    maxWidth: 320,
                    padding: '10px 14px 12px',
                    borderRadius: 12,
                    background: T.cardBg,
                    border: `1px solid ${T.cardBorder}`,
                    boxShadow: '0 8px 28px rgba(0,0,0,.28)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    zIndex: 1000,
                  },
                },
                React.createElement(
                  'div',
                  { key: 'title', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                  React.createElement('span', { style: { fontSize: 12, lineHeight: '16px', fontWeight: 500, color: T.textPrimary } }, '账户额度'),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      onClick: () => void refresh(),
                      style: {
                        border: 'none',
                        background: 'transparent',
                        padding: '0 4px',
                        cursor: 'pointer',
                        fontSize: 11,
                        lineHeight: '16px',
                        fontFamily: 'inherit',
                        color: T.textTertiary,
                      },
                    },
                    refreshing ? '刷新中…' : '刷新',
                  ),
                ),
                ...panelChildren,
              ),
              document.body,
            )
          : null,
      )
    }

    exports.name = 'balance-bar-client'
    exports.inject = ['slots']
    exports.apply = (ctx) => {
      ctx.slots.inject('conversation.input.right', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.right',
            id: 'balance-bar',
            order: 40,
            label: () => '额度',
            inject: () => ({})
          },
          BalanceBar,
        ),
      )
    }
    return exports
  },
})
