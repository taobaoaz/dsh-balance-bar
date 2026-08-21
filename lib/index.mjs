/**
 * 余额/额度条 Node half（v0.3）：统一状态路由 GET /api/balance-bar/status
 * 按已配置的凭据逐个提供方查询——
 *   kimi-coding（KIMI_CODING_API_KEY）：GET https://api.kimi.com/coding/v1/usages
 *     → kind: 'quota'，5小时/周/月窗口额度（limit/used/remaining/resetTime）；
 *   deepseek（DEEPSEEK_API_KEY）：GET {baseURL}/user/balance
 *     → kind: 'balance'，币种余额（总额/赠送/充值）；
 *   moonshot（MOONSHOT_API_KEY 或 KIMI_API_KEY，可选）：GET /v1/users/me/balance
 *     → kind: 'balance'；
 *   zai（ZAI_API_KEY，可选）：GET https://api.z.ai/api/monitor/usage/quota/limit
 *     → kind: 'quota'（GLM Coding Plan 窗口，实验性宽容解析）；
 *   openrouter（OPENROUTER_API_KEY，可选）：GET /api/v1/auth/key
 *     → kind: 'quota'（limit/usage；无上限时退化为 usage 行）；
 *   siliconflow（SILICONFLOW_API_KEY，可选）：GET /v1/user/info
 *     → kind: 'balance'（CNY 总额/充值/赠送）。
 * 凭据分层：env → ctx.credentials 服务 → $DSH_HOME/.credentials.yaml。
 * ref 形状遵循官方 dsh-credentials 契约（POSIX 环境变量标识符，运行时
 * 即 CredentialRef brand 的字符串）；按官方 seam 约定每次请求现解析、
 * 不跨操作缓存凭据本体（缓存的只是查询结果）。
 * 每提供方 60s 进程缓存，?refresh=1 强制刷新；TLS 拦截环境自动降级
 * insecure 重试一次并标注。保留旧路由 /api/balance-bar/balance（deepseek）。
 */
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

/** Cordis 插件名。 */
export const name = 'balance-bar'

/** 需要宿主 web server 与凭据服务（均为 dsh-base 组合内的服务）。 */
export const inject = ['webServer', 'credentials']

const CACHE_MS = 60_000
const DEEPSEEK_PUBLIC_BASE_URL = 'https://api.deepseek.com'
const KIMI_CODING_BASE_URL = 'https://api.kimi.com/coding'
const MOONSHOT_BASE_URL = 'https://api.moonshot.cn'
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api'
const SILICONFLOW_BASE_URL = 'https://api.siliconflow.cn'
const ZAI_BASE_URL = 'https://api.z.ai'

/** 解析 $DSH_HOME（与官方 dsh-home-paths 同策略）。 */
function resolveDshHome() {
  return process.env.DSH_HOME?.trim()
    ? process.env.DSH_HOME
    : join(process.env.HOME ?? process.env.USERPROFILE ?? '/tmp', '.dsh')
}

/**
 * 从 $DSH_HOME/.credentials.yaml 读某个 ref（行级解析足够）。
 * 兼容两种布局：version 1（`refs:` 下缩进嵌套，dsh-credentials-local
 * 启动时会把旧文件自动迁移成它）与迁移前的扁平顶层键。
 */
function keyFromCredentialsFile(ref) {
  try {
    const text = readFileSync(join(resolveDshHome(), '.credentials.yaml'), 'utf8')
    const value = String.raw`['"]?([^'"\s]+)['"]?\s*$`
    let inRefs = false
    for (const line of text.split('\n')) {
      if (/^\S/.test(line)) {
        // 顶层键：扁平布局直接匹配；同时跟踪是否进入 refs: 段。
        const flat = new RegExp(`^${ref}:\\s*${value}`).exec(line)
        if (flat) return flat[1]
        inRefs = /^refs:\s*(#.*)?$/.test(line)
        continue
      }
      if (inRefs) {
        const nested = new RegExp(`^\\s+${ref}:\\s*${value}`).exec(line)
        if (nested) return nested[1]
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 分层解析凭据：env → ctx.credentials 服务 → 凭据文件。 */
async function resolveCredential(ctx, ref) {
  const fromEnv = process.env[ref]?.trim()
  if (fromEnv) return fromEnv
  try {
    const service = ctx.credentials
    if (service?.resolve !== undefined) {
      const resolved = await service.resolve(ref)
      if (resolved?.value) return resolved.value
    }
  } catch {
    // 服务不可用时落到文件层。
  }
  return keyFromCredentialsFile(ref)
}

/** https.request GET JSON（可关证书校验，供 TLS 拦截环境降级）。 */
function httpsJson(url, headers, insecure) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method: 'GET', headers, rejectUnauthorized: !insecure }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c.toString('utf8') })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body }) })
    })
    req.on('error', reject)
    req.setTimeout(15_000, () => { req.destroy(new Error('request timed out')) })
    req.end()
  })
}

/** 是否证书类错误（本机 TLS 拦截环境的典型失败）。 */
function isCertError(error) {
  const text = String(error?.code ?? '') + String(error?.message ?? '')
  return /CERT|SSL|UNABLE_TO|self.signed|certificate/i.test(text)
}

/** GET JSON；证书错误时降级 insecure 重试一次。返回 {status, body, insecure}。 */
async function fetchJson(url, apiKey) {
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }
  try {
    return { ...(await httpsJson(url, headers, false)), insecure: false }
  } catch (error) {
    if (!isCertError(error)) throw error
    return { ...(await httpsJson(url, headers, true)), insecure: true }
  }
}

/* ---------------- deepseek（余额） ---------------- */

async function queryDeepseek(apiKey) {
  const baseURL = (process.env.DEEPSEEK_BASE_URL?.trim() || DEEPSEEK_PUBLIC_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/user/balance`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`deepseek balance API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const parsed = JSON.parse(result.body)
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    kind: 'balance',
    insecure: result.insecure,
    available: parsed.is_available === true,
    balances: (parsed.balance_infos ?? []).map((info) => ({
      currency: info.currency ?? '',
      total: Number.parseFloat(info.total_balance ?? '0') || 0,
      granted: Number.parseFloat(info.granted_balance ?? '0') || 0,
      toppedUp: Number.parseFloat(info.topped_up_balance ?? '0') || 0,
    })),
  }
}

/* ---------------- kimi-coding（额度窗口） ---------------- */

/** 窗口分钟数 → 中文标签（300 分钟 → 5小时额度，7 天 → 周额度）。 */
function windowLabel(minutes) {
  if (minutes === 10080) return '周额度'
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}天额度`
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}小时额度`
  return `${minutes}分钟额度`
}

const TIME_UNIT_MINUTES = {
  TIME_UNIT_MINUTE: 1,
  TIME_UNIT_HOUR: 60,
  TIME_UNIT_DAY: 1440,
}

/**
 * 顶层 usage 的周期标签。Kimi For Coding 没有日额度——实测 API 确认顶层
 * usage 是周窗口（resetTime 与 limits[] 的 5 小时窗口锚定同一时间原点，
 * 相邻重置间隔恰为 7 天整数倍）。API 不返回窗口长度，只能按重置距离
 * 估计：≤8 天视为周额度，更远视为月额度。
 */
function cycleLabel(resetTime) {
  const days = (Date.parse(resetTime ?? '') - Date.now()) / 86_400_000
  if (!Number.isFinite(days)) return '周期额度'
  if (days <= 8) return '周额度'
  return '月额度'
}

function quotaNumbers(detail) {
  return {
    limit: Number.parseFloat(detail?.limit ?? '0') || 0,
    used: Number.parseFloat(detail?.used ?? '0') || 0,
    remaining: Number.parseFloat(detail?.remaining ?? '0') || 0,
    resetTime: detail?.resetTime ?? null,
  }
}

async function queryKimiCoding(apiKey) {
  const baseURL = (process.env.KIMI_CODING_BASE_URL?.trim() || KIMI_CODING_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/v1/usages`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`kimi usages API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const parsed = JSON.parse(result.body)
  const quotas = []
  for (const entry of parsed.limits ?? []) {
    const minutes = (entry.window?.duration ?? 0) * (TIME_UNIT_MINUTES[entry.window?.timeUnit] ?? 0)
    quotas.push({ label: minutes > 0 ? windowLabel(minutes) : '窗口额度', ...quotaNumbers(entry.detail) })
  }
  if (parsed.usage?.limit !== undefined) {
    quotas.push({ label: cycleLabel(parsed.usage.resetTime), ...quotaNumbers(parsed.usage) })
  }
  return {
    id: 'kimi-coding',
    label: 'Kimi For Coding',
    kind: 'quota',
    insecure: result.insecure,
    membership: parsed.user?.membership?.level ?? null,
    quotas,
  }
}

/* ---------------- moonshot（余额，可选） ---------------- */

async function queryMoonshot(apiKey) {
  const baseURL = (process.env.MOONSHOT_BASE_URL?.trim() || MOONSHOT_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/v1/users/me/balance`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`moonshot balance API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const parsed = JSON.parse(result.body)
  const data = parsed.data ?? parsed
  const num = (v) => Number.parseFloat(v ?? '0') || 0
  return {
    id: 'moonshot',
    label: 'Kimi（开放平台）',
    kind: 'balance',
    insecure: result.insecure,
    available: num(data.available_balance ?? data.balance) > 0,
    balances: [{
      currency: 'CNY',
      total: num(data.available_balance ?? data.balance),
      granted: num(data.voucher_balance),
      toppedUp: num(data.cash_balance),
    }],
  }
}

/* ---------------- z.ai / GLM Coding Plan（额度窗口，实验性） ---------------- */

/** z.ai quota/limit 的窗口类型 → 中文标签。 */
function zaiWindowLabel(entry) {
  const type = String(entry?.type ?? '')
  const number = Number(entry?.number ?? 0)
  if (type === 'TIME_LIMIT') return number > 0 ? `${number}小时额度` : '窗口额度'
  if (type === 'TOKENS_LIMIT') return '周期额度'
  return type !== '' ? `${type} 额度` : '额度'
}

async function queryZai(apiKey) {
  const baseURL = (process.env.ZAI_BASE_URL?.trim() || ZAI_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/api/monitor/usage/quota/limit`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`z.ai quota API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const parsed = JSON.parse(result.body)
  const limits = parsed.data?.limits ?? parsed.limits ?? []
  const quotas = []
  for (const entry of limits) {
    // 宽容解析：percentage 视为已用百分比；nextResetTime 为 epoch 毫秒。
    const usedPercent = Number.parseFloat(entry?.percentage ?? '0') || 0
    const resetMs = Number(entry?.nextResetTime ?? 0)
    quotas.push({
      label: zaiWindowLabel(entry),
      limit: 100,
      used: Math.round(usedPercent),
      remaining: Math.max(0, Math.round(100 - usedPercent)),
      resetTime: resetMs > 0 ? new Date(resetMs).toISOString() : null,
    })
  }
  return {
    id: 'zai',
    label: 'GLM Coding Plan',
    kind: 'quota',
    insecure: result.insecure,
    experimental: true,
    quotas,
  }
}

/* ---------------- openrouter（额度/用量） ---------------- */

async function queryOpenrouter(apiKey) {
  const baseURL = (process.env.OPENROUTER_BASE_URL?.trim() || OPENROUTER_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/v1/auth/key`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`openrouter key API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const data = JSON.parse(result.body).data ?? {}
  const limit = Number.parseFloat(data.limit ?? 'NaN')
  const usage = Number.parseFloat(data.usage ?? '0') || 0
  if (Number.isFinite(limit) && limit > 0) {
    // 有上限：quota 语义（额度单位是 USD credit）。
    const remaining = Number.parseFloat(data.limit_remaining ?? 'NaN')
    return {
      id: 'openrouter',
      label: 'OpenRouter',
      kind: 'quota',
      insecure: result.insecure,
      quotas: [{
        label: '额度（USD）',
        limit,
        used: usage,
        remaining: Number.isFinite(remaining) ? remaining : Math.max(0, limit - usage),
        resetTime: null,
      }],
    }
  }
  // 无上限（按量/免费层）：只显示累计用量。
  return {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'usage',
    insecure: result.insecure,
    entries: [
      { label: '累计用量', text: `$${usage.toFixed(2)}${data.is_free_tier === true ? '（免费层）' : ''}` },
    ],
  }
}

/* ---------------- siliconflow（余额） ---------------- */

async function querySiliconflow(apiKey) {
  const baseURL = (process.env.SILICONFLOW_BASE_URL?.trim() || SILICONFLOW_BASE_URL).replace(/\/+$/, '')
  const result = await fetchJson(`${baseURL}/v1/user/info`, apiKey)
  if (result.status < 200 || result.status >= 300) {
    throw new Error(`siliconflow user info API returned ${result.status}: ${result.body.slice(0, 200)}`)
  }
  const parsed = JSON.parse(result.body)
  const data = parsed.data ?? parsed
  const num = (v) => Number.parseFloat(v ?? '0') || 0
  const total = num(data.totalBalance ?? data.balance)
  const toppedUp = num(data.chargeBalance)
  return {
    id: 'siliconflow',
    label: 'SiliconFlow',
    kind: 'balance',
    insecure: result.insecure,
    available: total > 0,
    balances: [{
      currency: 'CNY',
      total,
      granted: Math.max(0, total - toppedUp),
      toppedUp,
    }],
  }
}

/* ---------------- 装配 ---------------- */

/** 提供方定义：凭据 ref 列表（任一命中即查询）+ 查询函数。 */
const PROVIDERS = [
  { id: 'kimi-coding', refs: ['KIMI_CODING_API_KEY'], query: queryKimiCoding },
  { id: 'deepseek', refs: ['DEEPSEEK_API_KEY'], query: queryDeepseek },
  { id: 'moonshot', refs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'], query: queryMoonshot },
  { id: 'zai', refs: ['ZAI_API_KEY'], query: queryZai },
  { id: 'openrouter', refs: ['OPENROUTER_API_KEY'], query: queryOpenrouter },
  { id: 'siliconflow', refs: ['SILICONFLOW_API_KEY', 'SILICON_FLOW_API_KEY'], query: querySiliconflow },
]

/** 注册余额/额度路由。 */
export function apply(ctx) {
  ctx.effect(() => {
    const webServer = ctx.webServer
    if (webServer?.register === undefined) return () => {}
    const cache = new Map()
    let warnedEmpty = false
    const dispose = webServer.register({
      kind: 'prefix',
      path: '/api/balance-bar',
      handler: async (req, res) => {
        const json = (status, body) => {
          res.statusCode = status
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify(body))
        }
        const url = req?.url ?? '/'
        const method = req?.method ?? 'GET'
        const path = url.split('?')[0] ?? '/'
        const force = /[?&]refresh=1/.test(url)
        try {
          // 统一状态：全部已配置提供方
          if (method === 'GET' && (path === '/api/balance-bar/status' || path === '/api/balance-bar/status/')) {
            const providers = []
            for (const provider of PROVIDERS) {
              let apiKey
              for (const ref of provider.refs) {
                apiKey = await resolveCredential(ctx, ref)
                if (apiKey !== undefined) break
              }
              if (apiKey === undefined) continue
              const cached = cache.get(provider.id)
              if (!force && cached !== undefined && Date.now() - cached.at < CACHE_MS) {
                providers.push(cached.data)
                continue
              }
              try {
                const data = await provider.query(apiKey)
                cache.set(provider.id, { at: Date.now(), data })
                providers.push(data)
              } catch (error) {
                providers.push({
                  id: provider.id,
                  label: provider.id,
                  kind: 'error',
                  message: error instanceof Error ? error.message : String(error),
                })
              }
            }
            if (providers.length === 0 && !warnedEmpty) {
              warnedEmpty = true
              console.warn('[balance-bar] 未解析到任何提供方凭据（env / ctx.credentials / $DSH_HOME/.credentials.yaml 均为空）')
            }
            json(200, { ok: true, providers })
            return
          }
          // 旧路由：仅 deepseek 余额（向后兼容）
          if (method === 'GET' && (path === '/api/balance-bar/balance' || path === '/api/balance-bar/balance/')) {
            const apiKey = await resolveCredential(ctx, 'DEEPSEEK_API_KEY')
            if (apiKey === undefined) {
              json(200, { ok: true, configured: false })
              return
            }
            const data = await queryDeepseek(apiKey)
            json(200, { ok: true, configured: true, ...data })
            return
          }
          json(404, { ok: false, message: 'not found' })
        } catch (error) {
          json(502, { ok: false, message: error instanceof Error ? error.message : String(error) })
        }
      },
    })
    console.log('[balance-bar] registered /api/balance-bar/status (+ legacy /balance)')
    return dispose
  }, 'balance-bar: quota/balance status routes')
}
