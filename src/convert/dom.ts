/**
 * Confluence 渲染页 DOM → §5 清洗管线认得的「剪贴板形态」HTML。
 *
 * 用于「页面 DOM 读取」模式（不请求 /rest/api/content 与 /child/attachment）：
 * 1. content script 侧用 capturePageDom() 从当前已打开页面拿到标题与主正文 HTML；
 * 2. 确认小窗里用 parseDomHtml() 剔除导航宏与页面控件、展开 expand 宏、识别代码块
 *    折叠态与图片引用（缩略图自动归一为原图路径 /download/attachments/...）；
 * 3. 图片逐张走原有下载/上传链路完成后，用 renderDom() 回填图床地址或未转存占位，
 *    输出与 storage.ts 同形的结果，后续清洗、列宽与 TipTap 转换完全复用。
 */

import { isHostedImageSrc, safeExternalUrl } from "@/convert/media"
import type {
  ImageOutcome,
  ImageRef,
  InlineImageData,
  RenderedStorage
} from "@/convert/storage"
import { arrayBufferToDataUrl } from "@/shared/bytes"
import type { CapturedPageDom } from "@/shared/messages"
import { isSameOrigin } from "@/shared/settings"

export interface PreparedDom {
  doc: Document
  root: HTMLElement
  refs: ImageRef[]
  droppedMacros: string[]
  attachmentLinks: { filename: string; url: string }[]
}

const TITLE_SELECTORS = [
  "#title-text",
  "[data-testid='title-text']",
  ".page-title h1",
  "#main-content h1",
  "#content h1"
]

const BODY_SELECTORS = [
  "#main-content",
  ".wiki-content",
  "[data-testid='ak-renderer-document']",
  "#content"
]

/** 导航类宏的渲染 DOM 选择器 → 报告里的宏名。 */
const NAV_MACRO_SELECTORS: { selector: string; name: string }[] = [
  { selector: ".toc-macro, [data-macro-name='toc']", name: "toc" },
  {
    selector: ".plugin_pagetree, [data-macro-name='pagetree']",
    name: "pagetree"
  },
  {
    selector: ".childpages-macro, [data-macro-name='children']",
    name: "children"
  },
  {
    selector: ".recently-updated, [data-macro-name='recently-updated']",
    name: "recently-updated"
  },
  {
    selector: ".search-macro, [data-macro-name='livesearch']",
    name: "livesearch"
  },
  {
    selector: ".content-by-label, [data-macro-name='contentbylabel']",
    name: "contentbylabel"
  },
  {
    selector: ".contributors-summary, [data-macro-name='contributors']",
    name: "contributors"
  },
  {
    selector: ".labels-list, [data-macro-name='labels-list']",
    name: "labels-list"
  }
]

/** 非正文 UI 控件（避免把元数据、评论按钮、代码块折叠工具条漏进正文）。 */
const CHROME_SELECTORS = [
  "#ciki-import-button",
  ".page-metadata",
  ".page-metadata-modification-info",
  "#likes-and-labels-container",
  "#comments-section",
  ".inline-comment-marker-button",
  ".aui-icon",
  ".sr-only",
  ".assistive",
  ".codeHeader .collapse-source",
  ".codeHeader .expand-control",
  ".expand-control-icon"
].join(",")

/** Confluence 7.x 常见表情图 → 纯文本/emoji，不按内容图片下载。 */
const EMOTICON_TEXT: Record<string, string> = {
  tick: "✅",
  cross: "❌",
  warning: "⚠️",
  information: "ℹ️",
  question: "❓",
  "light-on": "💡",
  "light-off": "💡",
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  smile: "😊",
  sad: "😢",
  wink: "😉",
  cheeky: "😜",
  laugh: "😄",
  "blue-star": "⭐",
  "red-star": "⭐",
  "green-star": "⭐",
  "yellow-star": "⭐",
  plus: "➕",
  minus: "➖"
}

const UI_ICON_PATH =
  /\/(?:s\/[^/]+\/_\/)?images\/icons\/|\/download\/resources\//i
const SVG_SHAPE_SELECTOR =
  "path,rect,circle,ellipse,polygon,polyline,line,text,image,use"
const DIAGRAM_CONTAINER_SELECTOR =
  ".mermaid,.drawio,.plantuml,.gliffy,.diagram,[data-macro-name]"

function parseNumericSize(raw: string | null): number | null {
  if (!raw) return null
  const match = /^([\d.]+)(?:px)?$/i.exec(raw.trim())
  if (!match) return null
  const value = Number.parseFloat(match[1])
  return Number.isFinite(value) ? value : null
}

function svgDimensions(svg: Element): {
  width: number | null
  height: number | null
} {
  let width = parseNumericSize(svg.getAttribute("width"))
  let height = parseNumericSize(svg.getAttribute("height"))
  if (width === null || height === null) {
    const viewBox = (svg.getAttribute("viewBox") || "")
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part))
    if (viewBox.length === 4 && viewBox.every(Number.isFinite)) {
      if (width === null) width = viewBox[2]
      if (height === null) height = viewBox[3]
    }
  }
  return { width, height }
}

/**
 * 判断 DOM 里的内联 <svg> 是否为正文图表（排除小 UI 图标 / 按钮图标）。
 */
function isContentSvg(svg: Element): boolean {
  if (svg.closest("a,button,.aui-icon,.expand-control,.codeHeader")) {
    return false
  }
  const cls = (svg.getAttribute("class") || "").toLowerCase()
  if (/\bicon\b|aui-icon/.test(cls)) return false
  const inDiagram = Boolean(svg.closest(DIAGRAM_CONTAINER_SELECTOR))
  if (svg.getAttribute("aria-hidden") === "true" && !inDiagram) return false
  if (!svg.querySelector(SVG_SHAPE_SELECTOR)) return false

  const { width, height } = svgDimensions(svg)
  if (
    width !== null &&
    height !== null &&
    width <= 32 &&
    height <= 32 &&
    !inDiagram
  ) {
    return false
  }
  return true
}

function serializeSvgToInlineData(svg: Element): InlineImageData | null {
  const clone = svg.cloneNode(true) as Element
  if (!clone.getAttribute("xmlns")) {
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  }
  const markup =
    typeof XMLSerializer !== "undefined"
      ? new XMLSerializer().serializeToString(clone)
      : clone.outerHTML
  if (!markup.trim()) return null
  const bytes = new TextEncoder().encode(markup)
  return {
    dataUrl: arrayBufferToDataUrl(bytes.buffer, "image/svg+xml"),
    contentType: "image/svg+xml",
    byteLength: bytes.byteLength
  }
}

/** 将 data:image/svg+xml（base64 或 URL 编码）统一归一为 base64 形态，供上传图床。 */
function parseSvgDataUrl(raw: string): InlineImageData | null {
  const match = /^data:image\/svg(?:\+xml)?(?:;[^,]*)?,([\s\S]*)$/i.exec(raw)
  if (!match) return null
  const header = raw.slice(0, raw.indexOf(",")).toLowerCase()
  const payload = match[1]
  try {
    if (header.includes(";base64")) {
      const normalizedPayload = payload.replace(/\s+/g, "")
      const binary = atob(normalizedPayload)
      return {
        dataUrl: `data:image/svg+xml;base64,${normalizedPayload}`,
        contentType: "image/svg+xml",
        byteLength: binary.length
      }
    }
    const decoded = decodeURIComponent(payload)
    const bytes = new TextEncoder().encode(decoded)
    return {
      dataUrl: arrayBufferToDataUrl(bytes.buffer, "image/svg+xml"),
      contentType: "image/svg+xml",
      byteLength: bytes.byteLength
    }
  } catch {
    return null
  }
}

function extractTitle(doc: Document): string {
  for (const selector of TITLE_SELECTORS) {
    const element = doc.querySelector(selector)
    if (!element) continue
    const clone = element.cloneNode(true) as Element
    clone.querySelector("#ciki-import-button")?.remove()
    const text = (clone.textContent ?? "").trim()
    if (text) return text
  }
  return doc.title.trim() || "未命名页面"
}

/**
 * 在当前 Confluence 标签页（content script）侧采集原始标题与正文 HTML。
 * 不修改页面实时 DOM。
 */
export function capturePageDom(
  doc: Document = document,
  pageUrl: string = window.location.href
): CapturedPageDom | null {
  let body: Element | null = null
  for (const selector of BODY_SELECTORS) {
    const candidate = doc.querySelector(selector)
    if (candidate) {
      body = candidate
      break
    }
  }
  if (!body) return null
  const clone = body.cloneNode(true) as Element
  // 把实时 DOM 上浏览器实际加载的 currentSrc 记到克隆节点上（HTML 属性里不含 currentSrc），
  // 供后续判断是缩略图还是原图，以及精确命中浏览器 HTTP 缓存。
  const liveImgs = body.querySelectorAll("img")
  const clonedImgs = clone.querySelectorAll("img")
  liveImgs.forEach((liveImg, index) => {
    const clonedImg = clonedImgs[index]
    if (!clonedImg) return
    const loadedSrc = liveImg.currentSrc || ""
    if (loadedSrc) {
      clonedImg.setAttribute("data-ciki-loaded-src", loadedSrc)
    }
  })
  clone.querySelector("#ciki-import-button")?.remove()
  return {
    title: extractTitle(doc),
    html: clone.innerHTML,
    pageUrl
  }
}

function resolveUrl(raw: string, pageUrl: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/^(?:javascript:|vbscript:|mailto:|tel:|#)/i.test(trimmed)) return ""
  if (/^data:/i.test(trimmed)) return trimmed
  try {
    const resolved = new URL(trimmed, pageUrl)
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return ""
    }
    return resolved.href
  } catch {
    return ""
  }
}

/**
 * 判断页面实际加载的 `<img>` 是否为 Confluence 缩略图。
 * 命中缩略图时绝不复用缓存，而是按 fullUrl（/download/attachments/...）向源站拉高清原图。
 */
export function isThumbnailImage(
  img: Element,
  loadedUrl: string,
  fullUrl: string
): boolean {
  if (img.classList.contains("confluence-thumbnail")) return true
  if (loadedUrl.includes("/download/thumbnails/")) return true
  if (loadedUrl && fullUrl) {
    try {
      if (new URL(loadedUrl).pathname !== new URL(fullUrl).pathname) {
        return true
      }
    } catch {
      // 地址异常时保守按非缩略图外的逻辑处理
    }
  }
  return false
}

/** Confluence 缩略图地址归一为原图下载地址：/download/thumbnails/... → /download/attachments/... */
export function normalizeConfluenceImageUrl(
  url: string,
  confluenceUrl: string
): string {
  if (!isSameOrigin(url, confluenceUrl)) return url
  try {
    const parsed = new URL(url)
    if (parsed.pathname.includes("/download/thumbnails/")) {
      parsed.pathname = parsed.pathname.replace(
        "/download/thumbnails/",
        "/download/attachments/"
      )
      return parsed.href
    }
    return url
  } catch {
    return url
  }
}

function filenameFromUrl(url: string): string {
  try {
    const segment = new URL(url).pathname.split("/").pop() || ""
    return decodeURIComponent(segment)
  } catch {
    return ""
  }
}

function dedupeNames(names: string[]): string[] {
  return names.filter((name, index) => names.indexOf(name) === index)
}

function detectCodeCollapse(container: Element): "true" | "false" {
  const params =
    container.getAttribute("data-syntaxhighlighter-params") ||
    container
      .querySelector("[data-syntaxhighlighter-params]")
      ?.getAttribute("data-syntaxhighlighter-params") ||
    ""
  if (/collapse\s*:\s*true/i.test(params)) return "true"
  if (/collapse\s*:\s*false/i.test(params)) return "false"

  const classes = (container.getAttribute("class") || "").split(/\s+/)
  if (
    classes.includes("collapsed") ||
    container.querySelector(".syntaxhighlighter.collapsed, .collapse-source")
  ) {
    return "true"
  }
  return "false"
}

/** 识别 Confluence 7.x 代码宏并标注 data-collapsed，顺便清理空的 codeHeader。 */
function prepareCodeBlocks(root: HTMLElement): void {
  root.querySelectorAll(".code.panel, .code-block").forEach((panel) => {
    const collapsed = detectCodeCollapse(panel)
    const target =
      panel.querySelector("pre.syntaxhighlighter-pre") ??
      panel.querySelector(".syntaxhighlighter") ??
      panel.querySelector("pre")
    if (target && !target.hasAttribute("data-collapsed")) {
      target.setAttribute("data-collapsed", collapsed)
    }
    panel.querySelectorAll(".codeHeader, .code-header").forEach((header) => {
      header
        .querySelectorAll(".collapse-source, .expand-control")
        .forEach((el) => {
          el.remove()
        })
      if (!(header.textContent ?? "").trim()) header.remove()
    })
  })

  // 未被 .code.panel 包裹的独立 syntaxhighlighter 块
  root
    .querySelectorAll("pre.syntaxhighlighter-pre, div.syntaxhighlighter")
    .forEach((block) => {
      if (block.hasAttribute("data-collapsed")) return
      block.setAttribute("data-collapsed", detectCodeCollapse(block))
    })
}

/** 展开 Confluence 7.x 的 expand 宏（.expand-container），输出形态与 storage.ts 对齐。 */
function flattenExpandMacros(root: HTMLElement, doc: Document): void {
  root.querySelectorAll(".expand-container").forEach((container) => {
    const title = (
      container.querySelector(".expand-control-text")?.textContent ?? ""
    ).trim()
    const content = container.querySelector(".expand-content")
    const fragment = doc.createDocumentFragment()
    if (title) {
      const head = doc.createElement("p")
      const strong = doc.createElement("strong")
      strong.textContent = title
      head.appendChild(strong)
      fragment.appendChild(head)
    }
    if (content) {
      Array.from(content.childNodes).forEach((node) => {
        fragment.appendChild(node)
      })
    }
    container.replaceWith(fragment)
  })
}

/**
 * 解析捕获到的 Confluence 渲染页 HTML：
 * 剔除导航宏与页面控件、展开 expand、标注代码折叠态、解析链接并给图片引用编号。
 */
export function parseDomHtml(
  html: string,
  pageUrl: string,
  confluenceUrl: string
): PreparedDom {
  const doc = new DOMParser().parseFromString(
    `<!doctype html><html><body><div id="__dom">${html}</div></body></html>`,
    "text/html"
  )
  const root = doc.getElementById("__dom")
  if (!root) throw new Error("转换器：页面 DOM 无法解析")

  const droppedMacros: string[] = []
  for (const entry of NAV_MACRO_SELECTORS) {
    const matches = root.querySelectorAll(entry.selector)
    if (matches.length) {
      droppedMacros.push(entry.name)
      matches.forEach((el) => {
        el.remove()
      })
    }
  }

  prepareCodeBlocks(root)
  root.querySelectorAll(CHROME_SELECTORS).forEach((el) => {
    el.remove()
  })
  flattenExpandMacros(root, doc)

  // 相对链接补成绝对地址，同时记录正文里的非图片附件链接
  const attachmentLinks: { filename: string; url: string }[] = []
  const seenAttachmentUrls = new Set<string>()
  root.querySelectorAll("a[href]").forEach((anchor) => {
    const rawHref = anchor.getAttribute("href") || ""
    const resolved = resolveUrl(rawHref, pageUrl)
    if (!resolved || !/^https?:\/\//i.test(resolved)) {
      anchor.removeAttribute("href")
      return
    }
    anchor.setAttribute("href", resolved)
    const isAttachmentLink =
      anchor.classList.contains("confluence-embedded-file") ||
      (isSameOrigin(resolved, confluenceUrl) &&
        resolved.includes("/download/attachments/"))
    if (
      isAttachmentLink &&
      !anchor.querySelector("img") &&
      !seenAttachmentUrls.has(resolved)
    ) {
      seenAttachmentUrls.add(resolved)
      const filename =
        anchor.getAttribute("data-linked-resource-default-alias")?.trim() ||
        filenameFromUrl(resolved) ||
        (anchor.textContent ?? "").trim() ||
        "附件"
      attachmentLinks.push({ filename, url: resolved })
    }
  })

  // 收集正文图片引用（跳过表情图、界面图标、已内联的合规 base64 栅格图）
  const refs: ImageRef[] = []
  root.querySelectorAll("img").forEach((img) => {
    if (
      img.classList.contains("emoticon") ||
      img.hasAttribute("data-emoticon-name")
    ) {
      const name = (img.getAttribute("data-emoticon-name") || "").toLowerCase()
      const text = EMOTICON_TEXT[name] ?? (img.getAttribute("alt") || "")
      img.replaceWith(doc.createTextNode(text))
      return
    }

    const loadedRaw = (
      img.getAttribute("data-ciki-loaded-src") ||
      img.getAttribute("src") ||
      ""
    ).trim()
    img.removeAttribute("data-ciki-loaded-src")
    const rawUrl = (
      img.getAttribute("data-image-src") ||
      img.getAttribute("data-src") ||
      loadedRaw
    ).trim()
    if (!rawUrl) {
      img.remove()
      return
    }
    if (
      !img.classList.contains("confluence-embedded-image") &&
      UI_ICON_PATH.test(rawUrl)
    ) {
      img.remove()
      return
    }
    if (isHostedImageSrc(rawUrl)) {
      img.setAttribute("src", rawUrl)
      return
    }

    // data:image/svg+xml 不能直接写进正文：归一成 base64 交由上传管线进 ciki 图床净化
    const inlineSvg = parseSvgDataUrl(rawUrl)
    if (inlineSvg) {
      const index = refs.length
      const filename =
        img.getAttribute("data-linked-resource-default-alias")?.trim() ||
        `inline-svg-${index + 1}.svg`
      const alt = (
        img.getAttribute("alt") ||
        img.getAttribute("title") ||
        filename
      ).trim()
      refs.push({
        index,
        kind: "attachment",
        filename,
        inlineData: inlineSvg,
        alt
      })
      img.setAttribute("data-ciki-img-ref", String(index))
      return
    }

    const resolved = resolveUrl(rawUrl, pageUrl)
    if (!resolved || !/^https?:\/\//i.test(resolved)) {
      img.remove()
      return
    }
    const normalizedUrl = normalizeConfluenceImageUrl(resolved, confluenceUrl)
    const loadedUrl = resolveUrl(loadedRaw, pageUrl)
    const sameOrigin = isSameOrigin(normalizedUrl, confluenceUrl)
    const isThumbnail = isThumbnailImage(img, loadedUrl, normalizedUrl)
    const preferCache =
      sameOrigin && !isThumbnail && Boolean(loadedUrl || normalizedUrl)
    const filename =
      img.getAttribute("data-linked-resource-default-alias")?.trim() ||
      filenameFromUrl(normalizedUrl)
    const alt = (
      img.getAttribute("alt") ||
      img.getAttribute("title") ||
      filename
    ).trim()

    const index = refs.length
    refs.push({
      index,
      kind: sameOrigin ? "attachment" : "external",
      filename,
      url: normalizedUrl,
      ...(preferCache
        ? { loadedUrl: loadedUrl || normalizedUrl, preferCache: true }
        : {}),
      alt
    })
    img.setAttribute("data-ciki-img-ref", String(index))
  })

  // 独立内联 <svg> 图表（如 Mermaid / PlantUML / Draw.io）：序列化成 image/svg+xml 上传图床
  Array.from(root.querySelectorAll("svg")).forEach((svg) => {
    if (!svg.parentNode) return
    if (svg.parentElement?.closest("svg")) return
    if (!isContentSvg(svg)) {
      svg.remove()
      return
    }
    const inlineData = serializeSvgToInlineData(svg)
    if (!inlineData) {
      svg.remove()
      return
    }
    const index = refs.length
    const title = (
      svg.querySelector("title")?.textContent ||
      svg.getAttribute("aria-label") ||
      ""
    ).trim()
    const filename = `diagram-${index + 1}.svg`
    refs.push({
      index,
      kind: "attachment",
      filename,
      inlineData,
      alt: title || filename
    })
    const img = doc.createElement("img")
    img.setAttribute("data-ciki-img-ref", String(index))
    if (title) img.setAttribute("alt", title)
    svg.replaceWith(img)
  })

  return {
    doc,
    root,
    refs,
    droppedMacros: dedupeNames(droppedMacros),
    attachmentLinks
  }
}

/** 按图片下载/上传结果回填 DOM，输出可送进 cleanConfluenceHtml 的 HTML。 */
export function renderDom(
  prepared: PreparedDom,
  outcomes: Map<number, ImageOutcome>
): RenderedStorage {
  const clone = prepared.root.cloneNode(true) as HTMLElement
  const doc = clone.ownerDocument

  clone.querySelectorAll("img[data-ciki-img-ref]").forEach((img) => {
    const index = Number.parseInt(
      img.getAttribute("data-ciki-img-ref") || "",
      10
    )
    img.removeAttribute("data-ciki-img-ref")
    const ref = Number.isFinite(index) ? prepared.refs[index] : undefined
    const outcome = Number.isFinite(index) ? outcomes.get(index) : undefined
    const alt = (
      img.getAttribute("alt") ||
      ref?.alt ||
      outcome?.filename ||
      ""
    ).trim()
    if (alt) img.setAttribute("alt", alt)

    if (outcome?.status === "uploaded" && outcome.url) {
      img.setAttribute("src", outcome.url)
      img.removeAttribute("data-original-src")
      img.removeAttribute("data-confluence-img")
      return
    }

    const original = outcome?.downloadUrl || ref?.url || ""
    const safe = safeExternalUrl(original)
    if (safe) {
      img.removeAttribute("src")
      img.setAttribute("data-original-src", safe)
      img.setAttribute("data-confluence-img", "true")
      return
    }

    const paragraph = doc.createElement("p")
    paragraph.textContent = `🖼️ 图片未转存：${alt || outcome?.filename || ref?.filename || "未命名"}`
    img.replaceWith(paragraph)
  })

  return {
    html: clone.innerHTML.trim(),
    droppedMacros: prepared.droppedMacros,
    unknownMacros: [],
    attachmentLinks: prepared.attachmentLinks
  }
}
