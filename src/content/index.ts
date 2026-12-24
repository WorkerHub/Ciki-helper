/**
 * content script 的唯一入口（打成 IIFE，按当前页面所属的站点分流）：
 * - 用户在设置里填的 Confluence 实例：标题旁挂「搬到 ciki」按钮；
 * - ciki：粘贴补抓的事件桥插件侧（只认后台，不碰编辑器 DOM）。
 *
 * 同一份脚本会被 registerContentScripts 注册到两个已授权域名，也会被 popup
 * 用 activeTab 按需注入 —— 所以入口必须幂等。
 */

import { capturePageDom } from "@/convert/dom"
import { ImportError } from "@/shared/errors"
import type { PageProbe, Reply } from "@/shared/messages"
import { fail, ok, sendMessage } from "@/shared/messages"
import {
  loadSettings,
  normalizeHttpUrl,
  resolveSiteRoles
} from "@/shared/settings"
import { createBridge } from "./bridge"
import { readCachedImageFromTab } from "./cached-image"
import {
  BUTTON_ID,
  mountConfluenceButton,
  unmountConfluenceButton
} from "./confluence"
import { probeConfluencePage } from "./probe"

const GUARD = "__cikiHelperMounted"

/** 连点入口时只开一个小窗：置位到消息回来为止。 */
let starting = false

interface BridgeBytes {
  dataUrl: string
  contentType: string
  filename: string
}

function currentProbe(): PageProbe {
  const probed = probeConfluencePage()
  return {
    pageId: probed.pageId,
    contextPath: probed.contextPath,
    pageUrl: window.location.href,
    documentTitle: document.title
  }
}

async function startRun(): Promise<Reply<{ runId: string }>> {
  if (starting) {
    return fail(new ImportError("UNEXPECTED", "确认小窗正在打开，请稍候"))
  }
  const probe = currentProbe()
  starting = true
  try {
    // ISOLATED world 读不到页面挂载的 window.AJS.params：未探测到 pageId 时
    // 不传 probe，让后台在 MAIN world 里再做一次兜底探测。
    const reply = await sendMessage<{ runId: string }>(
      probe.pageId ? { type: "run:prepare", probe } : { type: "run:prepare" }
    )
    if (!reply.ok) {
      console.warn(`[ciki] 打开确认小窗失败：${reply.message}`)
    }
    return reply
  } finally {
    starting = false
  }
}

function listenForPopup(): void {
  chrome.runtime.onMessage.addListener(
    (
      message: { type?: string; url?: unknown; filename?: unknown } | undefined,
      _sender: unknown,
      sendResponse: (value: unknown) => void
    ) => {
      if (message?.type === "page:start") {
        void startRun().then(sendResponse)
        return true
      }
      if (message?.type === "page:capture-dom") {
        const captured = capturePageDom(document, window.location.href)
        if (!captured) {
          sendResponse(
            fail(
              new ImportError(
                "NOT_FOUND",
                "当前页找不到正文区域（#main-content / .wiki-content）",
                {
                  hint: "请确认已打开一篇源站文档页并加载完成，或到设置里切换为 REST API 读取。"
                }
              )
            )
          )
        } else {
          sendResponse(ok(captured))
        }
        return false
      }
      if (message?.type === "page:read-cached-image") {
        const url = typeof message.url === "string" ? message.url : ""
        const filename =
          typeof message.filename === "string" ? message.filename : ""
        void readCachedImageFromTab(url, filename)
          .then((data) => sendResponse(ok(data)))
          .catch(() => sendResponse(ok(null)))
        return true
      }
      return false
    }
  )
}

function mountConfluence(): void {
  let lastPageId = ""
  const sync = () => {
    const probed = probeConfluencePage()
    lastPageId = probed.pageId
    if (probed.pageId) {
      mountConfluenceButton(probed, () => {
        void startRun()
      })
    } else {
      unmountConfluenceButton()
    }
  }

  sync()
  // Confluence Cloud 等 SPA 站点切换文档时不会整页刷新：监听路由与 DOM 变化按需补挂/摘除按钮。
  let lastHref = window.location.href
  let scheduled = false
  const scheduleSync = () => {
    if (scheduled) return
    scheduled = true
    window.setTimeout(() => {
      scheduled = false
      sync()
    }, 150)
  }
  window.addEventListener("popstate", scheduleSync)
  window.addEventListener("hashchange", scheduleSync)
  if (typeof MutationObserver !== "undefined" && document.body) {
    const observer = new MutationObserver(() => {
      const hrefChanged = window.location.href !== lastHref
      if (hrefChanged) lastHref = window.location.href
      if (hrefChanged || (lastPageId && !document.getElementById(BUTTON_ID))) {
        scheduleSync()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  }
}

async function mountBridge(): Promise<void> {
  const bridge = createBridge({
    fetchBytes: (src) =>
      sendMessage<BridgeBytes>({ type: "bridge:fetch", src }),
    postToPage: (kind, detail) => {
      window.postMessage(
        { __cikiImageBridge: "to-page", kind, detail },
        window.location.origin
      )
    },
    // 站内图与站外 http(s) 图都交给后台分流：源站同源带登录态，站外图一律 credentials: "omit"
    isAllowedSrc: (src) => Boolean(normalizeHttpUrl(src)),
    onFailure: (message, src) => {
      void sendMessage({ type: "bridge:status", ok: false, message, src })
    },
    onSuccess: (src) => {
      void sendMessage({ type: "bridge:status", ok: true, message: "", src })
    }
  })

  // 顺序要紧：先挂监听，再让后台往 MAIN world 注入中继并广播 plugin-hello，
  // 否则页面立刻回的 hello 会落空。
  bridge.start()
  const installed = await sendMessage<{ installed: boolean }>({
    type: "bridge:install"
  })
  if (!installed.ok) {
    console.warn(`[ciki] 事件桥中继注入失败：${installed.message}`)
  }
}

async function main(): Promise<void> {
  const host = window as unknown as Record<string, unknown>
  if (host[GUARD]) return
  host[GUARD] = true

  listenForPopup()

  const settings = await loadSettings()
  const roles = resolveSiteRoles(window.location.href, settings)

  if (roles.confluence) {
    mountConfluence()
  }
  if (roles.ciki) {
    await mountBridge()
  }
}

void main()
