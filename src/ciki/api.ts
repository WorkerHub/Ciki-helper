/**
 * ciki 导入接口客户端 —— 插件里唯一跟 ciki 说话的地方。
 *
 * 字段按 Ciki 仓 docs/api-contract.md 冻结的契约：会话侧 camelCase，
 * 导入侧保留 space_id 这组 snake_case（插件导出契约就是这么定的）。
 * - GET  /api/import/spaces           → [{ id, name }]（可编辑的空间，默认空间在前）
 * - GET  /api/import/parents?space_id= → [{ id, title, parentId }]
 * - POST /api/import/check            ← { title, parentId, space_id } → { exists, pageId? }
 * - POST /api/import/files            （multipart，字段名 file）→ { url }
 * - POST /api/import/pages            ← { title, parentId, space_id, contentJson, conflict } → { pageId, url }
 * 鉴权是导入令牌：Authorization: Bearer <token>，不接受会话 Cookie（职责分离）。
 *
 * id 自 Ciki 升级后是整数（`id`/`pageId`/`parentId` 都是 JSON 数字），插件内部仍按
 * 不透明字符串透传：解析边界用 asId 把数字转成十进制字符串，发请求时照旧发字符串
 * （服务端 readIdInput 两种都收）。
 */
import { ImportError, type ImportErrorCode } from "@/shared/errors"

export interface ImportSpace {
  id: string
  name: string
}

export interface ImportParent {
  id: string
  title: string
  parentId: string | null
}

export interface CheckResult {
  exists: boolean
  pageId?: string
}

export interface CreatePageInput {
  title: string
  /** 写入落点；插件始终显式给出，不依赖服务端的默认空间兜底。 */
  spaceId: string
  parentId: string | null
  contentJson: string
  conflict: "update" | "create_copy"
}

export interface CreatePageResult {
  pageId: string
  url?: string
}

export interface UploadedImage {
  url: string
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * 接口里的 id：数字（安全正整数）读成十进制字符串，字符串 trim 后非空原样给出，
 * 其余形态（0、负数、对象、空串）给 null，由调用方决定是报错还是当没有。
 */
function asId(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    return trimmed === "" ? null : trimmed
  }
  return null
}

/**
 * 列表接口少给 id 说明 ciki 契约变了：明确报结构不符，别静默丢条目——
 * 丢掉的后果是空列表（误报「没有可写入的空间」）或空 id 被服务端当默认空间。
 */
function requireId(value: unknown, path: string): string {
  const id = asId(value)
  if (!id) {
    throw new ImportError("BAD_RESPONSE", `${path} 里有条目的 id 读不出来`)
  }
  return id
}

/** ciki 导入接口用 code 表达的业务错误，在这里翻成人话。 */
const SPACE_ERRORS: Record<
  string,
  { code: ImportErrorCode; title: string; hint: string }
> = {
  SPACE_FORBIDDEN: {
    code: "SPACE_FORBIDDEN",
    title: "没有这个空间的写入权限",
    hint: "换一个空间，或让空间管理员把你的角色改成 editor 及以上。"
  },
  SPACE_MISMATCH: {
    code: "SPACE_MISMATCH",
    title: "父页不在所选空间",
    hint: "关掉弹窗重新剪藏一次，让空间与父级重新读一遍。"
  },
  DEFAULT_SPACE_MISSING: {
    code: "DEFAULT_SPACE_MISSING",
    title: "ciki 还没完成数据库升级",
    hint: "让管理员在 ciki 的「系统管理 → 数据库维护」里做一次升级，然后重新剪藏。"
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export const CIKI_TIMEOUT_MS = 30_000
export const MAX_UPLOAD_RETRIES = 3
export const UPLOAD_BACKOFF_BASE_MS = 500
const MAX_RETRY_AFTER_SEC = 30

export interface ImportApiOptions {
  timeoutMs?: number
  maxUploadRetries?: number
  backoffBaseMs?: number
  sleep?: (ms: number) => Promise<void>
}

function parseRetryAfterSeconds(
  body: Record<string, unknown>,
  headerValue: string | null
): number | undefined {
  if (
    typeof body.retryAfter === "number" &&
    Number.isFinite(body.retryAfter) &&
    body.retryAfter > 0
  ) {
    return body.retryAfter
  }
  if (typeof body.retryAfter === "string") {
    const parsed = Number.parseFloat(body.retryAfter)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (headerValue) {
    const parsed = Number.parseFloat(headerValue)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

export class ImportApi {
  private readonly base: string
  private readonly token: string
  private readonly timeoutMs: number
  private readonly maxUploadRetries: number
  private readonly backoffBaseMs: number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(
    baseUrl: string,
    token: string,
    timeoutOrOptions: number | ImportApiOptions = CIKI_TIMEOUT_MS
  ) {
    this.base = baseUrl.replace(/\/+$/, "")
    this.token = token.trim()
    const options =
      typeof timeoutOrOptions === "number"
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions
    this.timeoutMs = options.timeoutMs ?? CIKI_TIMEOUT_MS
    this.maxUploadRetries = options.maxUploadRetries ?? MAX_UPLOAD_RETRIES
    this.backoffBaseMs = options.backoffBaseMs ?? UPLOAD_BACKOFF_BASE_MS
    this.sleep =
      options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  }

  private async request(
    path: string,
    init: RequestInit = {}
  ): Promise<unknown> {
    const url = `${this.base}${path}`
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        credentials: "omit",
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(init.headers ?? {})
        }
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ImportError(
          "NETWORK",
          `请求 ciki 超时（${Math.round(this.timeoutMs / 1000)} 秒没有响应）`,
          {
            title: "请求 ciki 超时",
            hint: "ciki 响应太慢或暂时不可达，稍后再试。"
          }
        )
      }
      const message = error instanceof Error ? error.message : String(error)
      throw new ImportError("NETWORK", message, {
        title: "连不上 ciki",
        hint: "连不上 ciki：检查设置里的 ciki 地址，以及浏览器是否给这个域名授权了插件访问。"
      })
    }
    if (response.status === 401) {
      throw new ImportError("TOKEN_INVALID", "导入令牌被拒绝（401）", {
        status: 401
      })
    }
    if (response.status === 413) {
      const body = asRecord(await readJson(response))
      if (asString(body.code) === "FILE_TOO_LARGE") {
        const limitBytes =
          typeof body.limitBytes === "number" && body.limitBytes > 0
            ? body.limitBytes
            : 0
        const limitText = limitBytes
          ? `${Math.round(limitBytes / 1024 / 1024)} MB`
          : "上限"
        const detail =
          asString(body.error) || `文件体积超过 ciki 上限（${limitText}）`
        throw new ImportError("PAYLOAD_TOO_LARGE", detail, {
          title: "文件超出 ciki 大小上限",
          hint: "请缩小图片体积后再剪藏。",
          status: 413
        })
      }
      throw new ImportError("PAYLOAD_TOO_LARGE", "ciki 拒收（413）", {
        status: 413
      })
    }
    if (response.status === 429) {
      const body = asRecord(await readJson(response))
      const retryAfter = parseRetryAfterSeconds(
        body,
        response.headers.get("retry-after")
      )
      throw new ImportError("RATE_LIMITED", "ciki 返回 429", {
        title: "ciki 正在限流",
        hint: "ciki 返回了限流响应，请稍后再手动重试。",
        status: 429,
        retryAfter
      })
    }
    if (!response.ok) {
      const body = asRecord(await readJson(response))
      const detail = asString(body.error) || `HTTP ${response.status}`
      const mapped = SPACE_ERRORS[asString(body.code)]
      if (mapped) {
        throw new ImportError(mapped.code, detail, {
          title: mapped.title,
          hint: mapped.hint,
          status: response.status
        })
      }
      throw new ImportError("HTTP", detail, {
        title: "ciki 接口返回异常",
        hint: "看下面的状态码与错误信息；如果反复出现，请检查 ciki 服务状态或联系维护者。",
        status: response.status
      })
    }
    return readJson(response)
  }

  /** 导入令牌可写入的空间；默认空间排在最前，但接口不给 isDefault 标记。 */
  async spaces(): Promise<ImportSpace[]> {
    let body: unknown
    try {
      body = await this.request("/api/import/spaces")
    } catch (error) {
      // 老版本 ciki 没有这个端点：别报成「结构对不上」，直接说清楚要升级
      if (error instanceof ImportError && error.status === 404) {
        throw new ImportError("HTTP", "ciki 上没有 /api/import/spaces（404）", {
          status: 404,
          title: "ciki 还没有空间接口",
          hint: "插件与 ciki 版本对不上：让管理员把 ciki 升级到带空间（Space）的版本后再剪藏。"
        })
      }
      throw error
    }
    if (!Array.isArray(body)) {
      throw new ImportError("BAD_RESPONSE", "/api/import/spaces 返回的不是数组")
    }
    return body.map((item) => {
      const record = asRecord(item)
      const id = requireId(record.id, "/api/import/spaces")
      return { id, name: asString(record.name) || id }
    })
  }

  async parents(spaceId = ""): Promise<ImportParent[]> {
    const query = spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : ""
    const body = await this.request(`/api/import/parents${query}`)
    if (!Array.isArray(body)) {
      throw new ImportError(
        "BAD_RESPONSE",
        "/api/import/parents 返回的不是数组"
      )
    }
    return body.map((item) => {
      const record = asRecord(item)
      return {
        id: requireId(record.id, "/api/import/parents"),
        title: asString(record.title),
        parentId: asId(record.parentId)
      }
    })
  }

  async check(
    title: string,
    parentId: string | null,
    spaceId: string
  ): Promise<CheckResult> {
    const body = asRecord(
      await this.request("/api/import/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, parentId, space_id: spaceId })
      })
    )
    return {
      exists: Boolean(body.exists),
      pageId: asId(body.pageId) ?? undefined
    }
  }

  /**
   * 单张图片上传：
   * - 429 按响应体 retryAfter（秒）等待后重试；
   * - 网络抖动或 5xx 做有限指数退避（500ms → 1000ms → 2000ms）；
   * - 400 / 401 / 403 / 413 属于不可重试错误，立刻抛出。
   */
  async upload(bytes: Blob, filename: string): Promise<UploadedImage> {
    for (let attempt = 0; ; attempt += 1) {
      const form = new FormData()
      form.append("file", bytes, filename)
      try {
        const body = asRecord(
          await this.request("/api/import/files", {
            method: "POST",
            body: form
          })
        )
        const url = asString(body.url)
        if (!url) {
          throw new ImportError(
            "BAD_RESPONSE",
            "/api/import/files 没有返回 url"
          )
        }
        return { url }
      } catch (error) {
        if (
          attempt >= this.maxUploadRetries ||
          !(error instanceof ImportError)
        ) {
          throw error
        }
        if (error.code === "RATE_LIMITED") {
          const seconds = Math.min(
            MAX_RETRY_AFTER_SEC,
            Math.max(0.2, error.retryAfter ?? 1)
          )
          await this.sleep(Math.round(seconds * 1000))
          continue
        }
        // 已经等满 30 秒超时不再重复连等 3 次，避免断网/代理挂死时把确认窗拖住几分钟
        const isFullTimeout =
          error.code === "NETWORK" && error.customTitle === "请求 ciki 超时"
        const retryableServerOrNet =
          (error.code === "NETWORK" && !isFullTimeout) ||
          (error.code === "HTTP" &&
            typeof error.status === "number" &&
            error.status >= 500 &&
            error.status < 600)
        if (!retryableServerOrNet) throw error
        await this.sleep(this.backoffBaseMs * 2 ** attempt)
      }
    }
  }

  async createPage(input: CreatePageInput): Promise<CreatePageResult> {
    const body = asRecord(
      await this.request("/api/import/pages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: input.title,
          parentId: input.parentId,
          space_id: input.spaceId,
          contentJson: input.contentJson,
          conflict: input.conflict
        })
      })
    )
    const pageId = asId(body.pageId)
    if (!pageId) {
      throw new ImportError("BAD_RESPONSE", "/api/import/pages 没有返回 pageId")
    }
    return { pageId, url: asString(body.url) || undefined }
  }
}

/**
 * 把导入接口回的 url 变成可点的绝对地址。
 *
 * 真实后端回的是根相对路径 `/p/<pageId>`：直接塞进 `<a href>` 会被浏览器当成本页
 * （扩展页）的相对路径，点开就是 chrome-extension://…/p/… 的 404。
 */
export function cikiPageUrl(
  cikiUrl: string,
  url?: string,
  pageId?: string
): string {
  const target = (url ?? "").trim() || (pageId ? `/p/${pageId}` : "")
  if (!target) return ""
  if (/^https?:\/\//i.test(target)) return target
  const base = cikiUrl.trim().replace(/\/+$/, "")
  if (!base) return target
  return `${base}${target.startsWith("/") ? "" : "/"}${target}`
}

/** data URL ↔ Blob 的转换放在 shared/bytes，这里只做转出，方便调用方一次 import。 */
export { arrayBufferToDataUrl, dataUrlToBlob } from "@/shared/bytes"
