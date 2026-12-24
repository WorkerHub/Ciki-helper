/**
 * 插件设置 —— 全部存在 chrome.storage.local，源码里不出现任何域名。
 *
 * 两个地址都由用户自己填：
 * - confluenceUrl：实例地址（自建版填站点根；Cloud 版带到 /wiki）；
 * - cikiUrl：ciki 的访问地址，用于导入接口与「在 ciki 打开」。
 * 导入令牌是 ciki 设置页生成的一次性明文，只存本地、不外传。
 */

export const SETTINGS_KEY = "settings"

/** 源站正文读取方式：dom = 直接从已打开标签页 DOM 读取（不调 REST）；rest = 调 Confluence REST API。 */
export type SourceReadMode = "dom" | "rest"

export const DEFAULT_UPLOAD_CONCURRENCY = 4
export const MIN_UPLOAD_CONCURRENCY = 1
export const MAX_UPLOAD_CONCURRENCY = 6

export interface Settings {
  confluenceUrl: string
  cikiUrl: string
  importToken: string
  sourceReadMode: SourceReadMode
  /** 单页图片并发转存数（1–6，默认 4；源站回源下载仍由后台队列严格串行）。 */
  uploadConcurrency: number
  /** 上次剪藏选的空间；空间列表接口不给 isDefault 标记，所以自己记一个。 */
  defaultSpaceId: string
  defaultSpaceName: string
  defaultParentId: string | null
  defaultParentTitle: string
  /** 探测成功后记住的可用基址（含 contextPath），下次优先用它。 */
  confluenceBase: string
}

export const EMPTY_SETTINGS: Settings = {
  confluenceUrl: "",
  cikiUrl: "",
  importToken: "",
  sourceReadMode: "dom",
  uploadConcurrency: DEFAULT_UPLOAD_CONCURRENCY,
  defaultSpaceId: "",
  defaultSpaceName: "",
  defaultParentId: null,
  defaultParentTitle: "",
  confluenceBase: ""
}

export function normalizeReadMode(value: unknown): SourceReadMode {
  return value === "rest" ? "rest" : "dom"
}

export function normalizeUploadConcurrency(value: unknown): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN
  if (!Number.isFinite(num)) return DEFAULT_UPLOAD_CONCURRENCY
  return Math.min(
    MAX_UPLOAD_CONCURRENCY,
    Math.max(MIN_UPLOAD_CONCURRENCY, Math.trunc(num))
  )
}

/** 只接受 http(s)，去掉尾斜杠、query 与 hash：其它协议（file:/javascript:）一律不受理。 */
export function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (!url.hostname) return null
  url.hash = ""
  const path = url.pathname.replace(/\/+$/, "")
  return `${url.origin}${path}`
}

/** 站点 origin（协议 + 域名 + 端口）；非法地址返回空串。 */
export function originOf(raw: string): string {
  const normalized = normalizeHttpUrl(raw)
  if (!normalized) return ""
  return new URL(normalized).origin
}

/**
 * 按用户填的实际协议拼可选域名权限的 match pattern（http 站点只申请 http）。
 * 与 manifest 里可选域名的全站通配声明配合，用户保存地址时才按需申请。
 */
export function permissionPattern(raw: string): string | null {
  const origin = originOf(raw)
  return origin ? `${origin}/*` : null
}

/** 同一个站点（协议 + 域名 + 端口）才允许用当前浏览器会话去取。 */
export function isSameOrigin(url: string, raw: string): boolean {
  const origin = originOf(raw)
  if (!origin) return false
  const normalized = normalizeHttpUrl(url)
  if (!normalized) return false
  return new URL(normalized).origin === origin
}

/** 某个页面 URL 是否落在已配置站点基址下（支持同源不同 path 前缀的部署）。 */
export function matchesBaseUrl(
  pageUrl: string,
  configuredUrl: string
): boolean {
  const base = normalizeHttpUrl(configuredUrl)
  const page = normalizeHttpUrl(pageUrl)
  if (!base || !page) return false
  const baseObj = new URL(base)
  const pageObj = new URL(page)
  if (baseObj.origin !== pageObj.origin) return false
  const basePath = baseObj.pathname.replace(/\/+$/, "")
  if (!basePath) return true
  const pagePath = pageObj.pathname.replace(/\/+$/, "")
  return pagePath === basePath || pagePath.startsWith(`${basePath}/`)
}

/**
 * 判断当前页面应挂载哪种能力（源站入口按钮 / ciki 粘贴补抓桥）。
 * 两站点分属不同 origin 时按 origin 分流；同源反代时按 path 最长前缀匹配，
 * 若两者基址完全相同则两侧能力同时挂载。
 */
export function resolveSiteRoles(
  pageUrl: string,
  settings: Pick<Settings, "confluenceUrl" | "cikiUrl">
): { confluence: boolean; ciki: boolean } {
  const confluenceOrigin = originOf(settings.confluenceUrl)
  const cikiOrigin = originOf(settings.cikiUrl)
  const pageOrigin = originOf(pageUrl)
  if (!pageOrigin) return { confluence: false, ciki: false }

  if (confluenceOrigin && cikiOrigin && confluenceOrigin === cikiOrigin) {
    if (pageOrigin !== confluenceOrigin) {
      return { confluence: false, ciki: false }
    }
    const matchConfluence = matchesBaseUrl(pageUrl, settings.confluenceUrl)
    const matchCiki = matchesBaseUrl(pageUrl, settings.cikiUrl)
    if (matchConfluence && matchCiki) {
      const confluencePath = new URL(
        normalizeHttpUrl(settings.confluenceUrl)!
      ).pathname.replace(/\/+$/, "")
      const cikiPath = new URL(
        normalizeHttpUrl(settings.cikiUrl)!
      ).pathname.replace(/\/+$/, "")
      if (confluencePath.length > cikiPath.length) {
        return { confluence: true, ciki: false }
      }
      if (cikiPath.length > confluencePath.length) {
        return { confluence: false, ciki: true }
      }
      return { confluence: true, ciki: true }
    }
    return { confluence: matchConfluence, ciki: matchCiki }
  }

  return {
    confluence: Boolean(confluenceOrigin && confluenceOrigin === pageOrigin),
    ciki: Boolean(cikiOrigin && cikiOrigin === pageOrigin)
  }
}

export function isConfigured(settings: Settings): boolean {
  return Boolean(
    originOf(settings.confluenceUrl) &&
      originOf(settings.cikiUrl) &&
      settings.importToken.trim()
  )
}

/**
 * 取正文时的基址候选：页面自己报的 contextPath 最可信，其次学到的基址、
 * 用户填的地址，最后是站点根。逐个试，第一个 200 的记下来。
 */
export function baseCandidates(settings: Settings, contextPath = ""): string[] {
  const candidates: string[] = []
  const origin = originOf(settings.confluenceUrl)
  const ctx = contextPath.trim().replace(/\/+$/, "")
  if (origin && ctx && ctx !== "/") candidates.push(`${origin}${ctx}`)
  if (settings.confluenceBase) candidates.push(settings.confluenceBase)
  if (settings.confluenceUrl) candidates.push(settings.confluenceUrl)
  if (origin) candidates.push(origin)
  return dedupe(candidates.map((value) => normalizeHttpUrl(value) ?? ""))
}

export function dedupe(values: string[]): string[] {
  return values.filter(
    (value, index) => value && values.indexOf(value) === index
  )
}

function storageArea(): chrome.storage.StorageArea {
  return chrome.storage.local
}

export async function loadSettings(): Promise<Settings> {
  const stored = await storageArea().get(SETTINGS_KEY)
  const value = stored[SETTINGS_KEY] as Partial<Settings> | undefined
  const merged = { ...EMPTY_SETTINGS, ...(value ?? {}) }
  return {
    ...merged,
    sourceReadMode: normalizeReadMode(merged.sourceReadMode),
    uploadConcurrency: normalizeUploadConcurrency(merged.uploadConcurrency)
  }
}

export async function saveSettings(
  patch: Partial<Settings>
): Promise<Settings> {
  const next = { ...(await loadSettings()), ...patch }
  await storageArea().set({ [SETTINGS_KEY]: next })
  return next
}

/** 设置变更广播：后台据此重注册 content script。 */
export async function notifySettingsChanged(): Promise<void> {
  try {
    await chrome.runtime.sendMessage({ type: "settings:changed" })
  } catch {
    // 后台还没醒、或页面正在卸载：下一次事件会补上，不打扰用户
  }
}
