/**
 * 余额/额度条 Node half（v0.2）：统一状态路由 GET /api/balance-bar/status
 * 按已配置的凭据逐个提供方查询——
 *   kimi-coding（KIMI_CODING_API_KEY）：GET https://api.kimi.com/coding/v1/usages
 *     → kind: 'quota'，5小时/周/月窗口额度（limit/used/remaining/resetTime）；
 *   deepseek（DEEPSEEK_API_KEY）：GET {baseURL}/user/balance
 *     → kind: 'balance'，币种余额（总额/赠送/充值）；
 *   moonshot（MOONSHOT_API_KEY 或 KIMI_API_KEY，可选）：GET /v1/users/me/balance
 *     → kind: 'balance'。
 * 凭据分层：env → ctx.credentials 服务 → $DSH_HOME/.credentials.yaml。
 * 每提供方 60s 进程缓存，?refresh=1 强制刷新；TLS 拦截环境自动降级
 * insecure 重试一次并标注。保留旧路由 /api/balance-bar/balance（deepseek）。
 */
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

/** Cordis 插件名。 */
export const name = 'balance-bar'

/** 需要宿主 web server（web 组合）。credentials 走运行时可选读取，不做硬 inject。 */
export const inject = ['webServer']

const CACHE_MS = 60_000
const DEEPSEEK_PUBLIC_BASE_URL = 'https://api.deepseek.com'
const KIMI_CODING_BASE_URL = 'https://api.kimi.com/coding'
const MOONSHOT_BASE_URL = 'https://api.moonshot.cn'

/** 解析 $DSH_HOME（与官方 dsh-home-paths 同策略）。 */
function resolveDshHome() {
  return process.env.DSH_HOME?.trim()
    ? process.env.DSH_HOME
    : join(process.env.HOME ?? process.env.USERPROFILE ?? '/tmp', '.dsh')
}

/** 从 $DSH_HOME/.credentials.yaml 读某个 ref（严格映射文件，行级解析足够）。 */
function keyFromCredentialsFile(ref) {
  try {
    const text = readFileSync(join(resolveDshHome(), '.credentials.yaml'), 'utf8')
    const match = new RegExp(`^${ref}:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, 'm').exec(text)
    return match?.[1]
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

/** 窗口分钟数 → 中文标签（300 分钟 → 5小时额度）。 */
function windowLabel(minutes) {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}天额度`
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}小时额度`
  return `${minutes}分钟额度`
}

const TIME_UNIT_MINUTES = {
  TIME_UNIT_MINUTE: 1,
  TIME_UNIT_HOUR: 60,
  TIME_UNIT_DAY: 1440,
}

/** 顶层 usage 的周期标签：按重置时间距离推断 日/周/月。 */
function cycleLabel(resetTime) {
  const days = (Date.parse(resetTime ?? '') - Date.now()) / 86_400_000
  if (!Number.isFinite(days)) return '周期额度'
  if (days <= 1.5) return '日额度'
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

/* ---------------- 装配 ---------------- */

/** 提供方定义：凭据 ref 列表（任一命中即查询）+ 查询函数。 */
const PROVIDERS = [
  { id: 'kimi-coding', refs: ['KIMI_CODING_API_KEY'], query: queryKimiCoding },
  { id: 'deepseek', refs: ['DEEPSEEK_API_KEY'], query: queryDeepseek },
  { id: 'moonshot', refs: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'], query: queryMoonshot },
]

/** 注册余额/额度路由。 */
export function apply(ctx) {
  ctx.effect(() => {
    const webServer = ctx.webServer
    if (webServer?.register === undefined) return () => {}
    const cache = new Map()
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
