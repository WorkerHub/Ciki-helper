/**
 * 后台服务工人：扩展里所有 Confluence 网络请求的唯一出口 + 内容脚本注册 + 事件桥中继。
 *
 * 为什么请求都放这里：
 * - 一个队列 -> 串行、随机间隔（100–300ms），节流口径只有一处；
 * - 服务工人被回收也不要紧，队列状态落 storage.session；
 * - 除了这里，没有任何地方能拿浏览器会话去请求 Confluence（域名白名单在这里查）。
 */
import {
  ConfluenceQueue,
  type QueueSnapshot
} from "@/background/confluence-queue"
import {
  EXTERNAL_IMAGE_TIMEOUT_MS,
  fetchExternalBytes
} from "@/background/external-image"
import { installImageRelay, RELAY_CONFIG } from "@/content/relay"
import { arrayBufferToDataUrl } from "@/shared/bytes"
import { ImportError } from "@/shared/errors"
import {
  describeImageTooLarge,
  describeRejectedImageType,
  isAcceptedImageType,
  maxImageBytesFor,
  resolveImageContentType
} from "@/shared/image-type"
import type {
  CapturedPageDom,
  FetchedBytes,
  PageProbe,
  RequestMessage
} from "@/shared/messages"
import { fail, ok, sendToTab } from "@/shared/messages"
import {
  loadQueueSnapshot,
  putRun,
  saveQueueSnapshot,
  setBridgeStatus
} from "@/shared/run-store"
import {
  isSameOrigin,
  loadSettings,
  originOf,
  type Settings
} from "@/shared/settings"

const CONTENT_SCRIPT_ID = "ciki-content"

let queuePromise: Promise<ConfluenceQueue> | null = null
let syncChain: Promise<void> = Promise.resolve()

async function getQueue(): Promise<ConfluenceQueue> {
  if (!queuePromise) {
    queuePromise = loadQueueSnapshot()
      .then(
        (snapshot) =>
          new ConfluenceQueue(
            {
              fetch: (url, init) => fetch(url, init),
              now: () => Date.now(),
              sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
              random: () => Math.random(),
              onRecord: (state: QueueSnapshot) => {
                void saveQueueSnapshot(state)
              }
            },
            snapshot
          )
      )
      .catch((error) => {
        queuePromise = null
        throw error
      })
  }
  return queuePromise
}

/** 只允许请求用户填的那一个 Confluence 实例（协议 + 域名 + 端口都要对上）。 */
async function assertAllowed(url: string): Promise<Settings> {
  const settings = await loadSettings()
  if (!settings.confluenceUrl) {
    throw new ImportError("UNEXPECTED", "还没填写源站地址", {
      hint: "点插件图标 →「设置」填源站地址，并允许访问该域名。"
    })
  }
  if (!isSameOrigin(url, settings.confluenceUrl)) {
    throw new ImportError("UNEXPECTED", "拒绝请求：这个地址不属于已配置的源站")
  }
  return settings
}

function filenameFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname
    return decodeURIComponent(path.split("/").pop() || "")
  } catch {
    return ""
  }
}

async function fetchJson(url: string): Promise<{ json: unknown }> {
  await assertAllowed(url)
  const instance = await getQueue()
  const response = await instance.fetch(url, {
    headers: { Accept: "application/json" }
  })
  const text = await response.text()
  try {
    return { json: text ? JSON.parse(text) : null }
  } catch {
    throw new ImportError("BAD_RESPONSE", "源站返回的不是 JSON（地址可能不对）")
  }
}

/** 导出给测试：附件字节下载 + MIME 归一（ciki 只认白名单里的四种）。 */
export async function fetchBytes(
  url: string,
  options: { requireImage?: boolean } = {}
): Promise<FetchedBytes> {
  await assertAllowed(url)
  const instance = await getQueue()
  const response = await instance.fetch(url)
  const filename = filenameFromUrl(url)
  const rawType = response.headers.get("content-type") || ""
  const { declared, contentType: resolvedImageType } = resolveImageContentType(
    rawType,
    filename
  )
  // 粘贴补抓（bridge:fetch）会直接把字节交给网页侧：必须严格校验响应是白名单图片，
  // 绝不能把源站的 HTML / JSON / 非图片附件借登录态读出来交回给页面。
  if (options.requireImage && !isAcceptedImageType(resolvedImageType)) {
    throw new ImportError("BAD_RESPONSE", describeRejectedImageType(declared))
  }
  const contentType = resolvedImageType || declared
  const maxBytes = maxImageBytesFor(contentType)
  const declaredLength = Number.parseInt(
    response.headers.get("content-length") || "",
    10
  )
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ImportError(
      "PAYLOAD_TOO_LARGE",
      describeImageTooLarge(contentType)
    )
  }
  const buffer = await response.arrayBuffer()
  if (!buffer.byteLength) {
    throw new ImportError("HTTP", "附件下载回来是空的（可能是权限或附件已删）")
  }
  if (buffer.byteLength > maxBytes) {
    throw new ImportError(
      "PAYLOAD_TOO_LARGE",
      describeImageTooLarge(contentType)
    )
  }
  // 归一成 ciki 认的 MIME（去 ;charset=、image/jpg→image/jpeg、image/svg→image/svg+xml、
  // 通用二进制按扩展名兜底）：带参数的 data URL 与 contentType 会被 ciki 的校验判非法。
  return {
    dataUrl: arrayBufferToDataUrl(buffer, contentType),
    contentType,
    filename,
    byteLength: buffer.byteLength
  }
}

/**
 * 粘贴/编辑页补抓的统一出口：
 * - 与源站同源 → 走 ConfluenceQueue（带浏览器登录态、串行限速、严格图片类型校验）；
 * - 站外第三方 http(s) 图 → 走 fetchExternalBytes（绝不带登录态；已授权域名直接拉，未授权先以 CORS 试公开图床）。
 */
export async function fetchBridgeBytes(url: string): Promise<FetchedBytes> {
  const settings = await loadSettings()
  if (settings.confluenceUrl && isSameOrigin(url, settings.confluenceUrl)) {
    return fetchBytes(url, { requireImage: true })
  }
  return fetchExternalBytes(url, {}, EXTERNAL_IMAGE_TIMEOUT_MS, {
    allowCorsFallback: true
  })
}

async function prepareRun(
  message: Extract<RequestMessage, { type: "run:prepare" }>,
  sender: chrome.runtime.MessageSender
): Promise<{ runId: string }> {
  const tabId = message.tabId ?? sender.tab?.id
  if (!tabId) throw new ImportError("UNEXPECTED", "拿不到当前标签页")
  const probe: PageProbe =
    message.probe ??
    (await probeTab(tabId).catch(() => null)) ??
    ({
      pageId: "",
      contextPath: "",
      pageUrl: "",
      documentTitle: ""
    } as PageProbe)
  if (!probe.pageId) {
    throw new ImportError(
      "NOT_FOUND",
      "当前页没有 pageId，先打开一篇源站的文档页"
    )
  }

  const runId = crypto.randomUUID()
  await putRun({ runId, tabId, probe, createdAt: Date.now() })
  await chrome.windows.create({
    url: chrome.runtime.getURL(`confirm.html?run=${runId}`),
    type: "popup",
    width: 520,
    height: 760
  })
  return { runId }
}

async function captureTabDom(tabId: number): Promise<CapturedPageDom> {
  const settings = await loadSettings()
  if (!settings.confluenceUrl) {
    throw new ImportError("UNEXPECTED", "还没填写源站地址", {
      hint: "点插件图标 →「设置」填源站地址，并允许访问该域名。"
    })
  }
  let reply = await sendToTab<CapturedPageDom>(tabId, {
    type: "page:capture-dom"
  })
  if (!reply.ok) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      })
      reply = await sendToTab<CapturedPageDom>(tabId, {
        type: "page:capture-dom"
      })
    } catch {
      // 标签页已关闭或无权限注入时沿用下方报错
    }
  }
  if (!reply.ok) {
    throw new ImportError(
      reply.code === "NOT_FOUND" ? "NOT_FOUND" : "NOT_FOUND",
      reply.code === "NOT_FOUND"
        ? reply.message
        : "读不到原标签页的正文（标签页可能已关闭或跳转）",
      {
        hint:
          reply.hint ||
          "回到源站文档页重新点击「剪藏到 Ciki」，或到设置里切换为 REST API 读取。"
      }
    )
  }
  if (!isSameOrigin(reply.data.pageUrl, settings.confluenceUrl)) {
    throw new ImportError("UNEXPECTED", "原标签页已离开已配置的源站", {
      hint: "请回到源站文档页重新点击剪藏。"
    })
  }
  return reply.data
}

async function readTabCachedImage(
  tabId: number,
  url: string,
  filename: string
): Promise<FetchedBytes | null> {
  const settings = await loadSettings()
  if (
    !settings.confluenceUrl ||
    !isSameOrigin(url, settings.confluenceUrl) ||
    url.includes("/download/thumbnails/")
  ) {
    return null
  }
  const reply = await sendToTab<FetchedBytes | null>(tabId, {
    type: "page:read-cached-image",
    url,
    filename
  })
  return reply.ok ? reply.data : null
}

/** popup / 内容页兜底探测：在 MAIN world 里跑，才能读到页面挂载的 AJS.params。 */
async function probeTab(tabId: number): Promise<PageProbe> {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const meta = document.querySelector('meta[name="ajs-page-id"]')
      const metaId = meta?.getAttribute("content") || ""
      const ajs = (
        window as unknown as { AJS?: { params?: Record<string, unknown> } }
      ).AJS
      const ajsId = ajs?.params?.pageId ? String(ajs.params.pageId) : ""
      const query = /[?&]pageId=(\d+)/.exec(window.location.search)
      const path = /\/pages\/(\d+)/.exec(window.location.pathname)
      const metaCtx =
        document
          .querySelector('meta[name="ajs-context-path"]')
          ?.getAttribute("content") || ""
      const ajsCtx =
        typeof ajs?.params?.contextPath === "string"
          ? ajs.params.contextPath
          : ""
      return {
        pageId: metaId || ajsId || query?.[1] || path?.[1] || "",
        contextPath: (ajsCtx || metaCtx).replace(/\/+$/, ""),
        pageUrl: window.location.href,
        documentTitle: document.title
      }
    }
  })
  return injection?.result as PageProbe
}

async function installRelay(tabId: number): Promise<{ installed: boolean }> {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: installImageRelay,
    args: [RELAY_CONFIG]
  })
  return { installed: true }
}

/** 按已授权域名注册 / 更新 / 注销内容脚本。串行执行，避免事件并发导致重复注册或误注销。 */
function syncContentScripts(): Promise<void> {
  syncChain = syncChain.then(
    () => runSyncContentScripts(),
    () => runSyncContentScripts()
  )
  return syncChain
}

async function runSyncContentScripts(): Promise<void> {
  const settings = await loadSettings()
  const origins = [
    originOf(settings.confluenceUrl),
    originOf(settings.cikiUrl)
  ].filter(Boolean)
  const patterns: string[] = []
  for (const origin of origins) {
    if (!origin) continue
    const pattern = `${origin}/*`
    if (patterns.includes(pattern)) continue
    const granted = await chrome.permissions.contains({ origins: [pattern] })
    if (granted) patterns.push(pattern)
  }

  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({
      ids: [CONTENT_SCRIPT_ID]
    })
    if (existing.length) {
      await chrome.scripting.unregisterContentScripts({
        ids: [CONTENT_SCRIPT_ID]
      })
    }
    if (patterns.length) {
      await chrome.scripting.registerContentScripts([
        {
          id: CONTENT_SCRIPT_ID,
          matches: patterns,
          js: ["content.js"],
          runAt: "document_idle",
          allFrames: false,
          persistAcrossSessions: true
        }
      ])
    }
  } catch (error) {
    console.warn("[ciki] 注册内容脚本失败", error)
  }
}

/** 按消息类型校验 sender 边界：内部消息只认扩展页面，桥接消息只认已配置的 ciki 标签页。 */
export function assertMessageSender(
  message: RequestMessage,
  sender: chrome.runtime.MessageSender,
  settings: Settings
): void {
  const runtimeId = chrome.runtime?.id
  if (runtimeId && sender.id && sender.id !== runtimeId) {
    throw new ImportError("UNEXPECTED", "拒绝来自外部扩展的消息")
  }
  const extensionPrefix =
    typeof chrome.runtime?.getURL === "function"
      ? chrome.runtime.getURL("")
      : runtimeId
        ? `chrome-extension://${runtimeId}/`
        : ""
  // options.html（open_in_tab: true）与 confirm.html（windows.create 弹窗）同样带有 sender.tab，
  // 必须按 chrome-extension://<id>/ 识别扩展页，不能仅靠 sender.tab 判成普通网页。
  const senderUrl = sender.url || sender.tab?.url || ""
  const isExtensionPage =
    !sender.tab ||
    (Boolean(extensionPrefix) && senderUrl.startsWith(extensionPrefix))

  switch (message.type) {
    case "confluence:dom":
    case "confluence:tab-image":
    case "confluence:json":
    case "confluence:bytes":
    case "image:bytes":
    case "queue:stats":
    case "settings:changed":
      if (!isExtensionPage) {
        throw new ImportError("UNEXPECTED", "拒绝来自网页标签页的内部请求")
      }
      return
    case "bridge:install":
    case "bridge:fetch":
    case "bridge:status":
      if (isExtensionPage || !isSameOrigin(senderUrl, settings.cikiUrl)) {
        throw new ImportError("UNEXPECTED", "拒绝非 ciki 页面发起的补抓请求")
      }
      return
    case "run:prepare":
      if (
        !isExtensionPage &&
        !isSameOrigin(senderUrl, settings.confluenceUrl)
      ) {
        throw new ImportError("UNEXPECTED", "拒绝非源站页面发起的剪藏请求")
      }
      return
    default:
      return
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void syncContentScripts()
})

chrome.runtime.onStartup.addListener(() => {
  void syncContentScripts()
})

chrome.permissions.onAdded.addListener(() => {
  void syncContentScripts()
})

chrome.permissions.onRemoved.addListener(() => {
  void syncContentScripts()
})

chrome.runtime.onMessage.addListener(
  (
    message: RequestMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (value: unknown) => void
  ) => {
    const run = async (): Promise<unknown> => {
      if (!message?.type) {
        return fail(new ImportError("UNEXPECTED", "未知消息"))
      }
      assertMessageSender(message, sender, await loadSettings())
      switch (message.type) {
        case "run:prepare":
          return ok(await prepareRun(message, sender))
        case "confluence:dom":
          return ok(await captureTabDom(message.tabId))
        case "confluence:tab-image":
          return ok(
            await readTabCachedImage(
              message.tabId,
              message.url,
              message.filename
            )
          )
        case "confluence:json":
          return ok(await fetchJson(message.url))
        case "confluence:bytes":
          return ok(await fetchBytes(message.url))
        case "image:bytes":
          return ok(await fetchExternalBytes(message.url))
        case "bridge:fetch":
          return ok(await fetchBridgeBytes(message.src))
        case "bridge:install": {
          const tabId = sender.tab?.id
          if (!tabId) throw new ImportError("UNEXPECTED", "拿不到当前标签页")
          return ok(await installRelay(tabId))
        }
        case "bridge:status":
          await setBridgeStatus({
            ok: message.ok,
            message: message.message,
            src: message.src,
            at: Date.now()
          })
          return ok(true)
        case "queue:stats":
          return ok({ snapshot: (await getQueue()).snapshot() })
        case "settings:changed":
          await syncContentScripts()
          return ok(true)
        default:
          return fail(new ImportError("UNEXPECTED", "未知消息"))
      }
    }

    void run()
      .then(sendResponse)
      .catch((error) => sendResponse(fail(error)))
    return true
  }
)
