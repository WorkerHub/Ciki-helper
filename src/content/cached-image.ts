/**
 * 在源站标签页上下文内复用浏览器已加载的原图（零网络请求）。
 *
 * 为什么必须在 content script 里读而不是后台 Service Worker：
 * Chrome 对 HTTP 缓存按顶层站点分区，后台 chrome-extension:// 的 fetch 命不中
 * 源站标签页的缓存；而在当前标签页用 `cache: "only-if-cached"` 可以直接读到
 * 浏览器刚加载的原始字节（PNG/JPG/WebP/GIF 动图/SVG 均无损），且未命中时绝不发网络请求。
 *
 * 两级兜底：
 * 1. `fetch(url, { cache: "only-if-cached", mode: "same-origin", credentials: "same-origin" })`；
 * 2. 若响应带 `Cache-Control: no-store` 导致 HTTP 缓存未命中，对已加载完成的静态栅格原图
 *    （排除 GIF 动图、SVG 矢量和缩略图）用 `<canvas>` 按 naturalWidth×naturalHeight 导出。
 * 均未命中时返回 null，由上层无缝回退到后台串行队列下载。
 */
import { arrayBufferToDataUrl } from "@/shared/bytes"
import {
  isAcceptedImageType,
  maxImageBytesFor,
  resolveImageContentType
} from "@/shared/image-type"
import type { FetchedBytes } from "@/shared/messages"

export interface CachedImageDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  doc: Document
  pageUrl: string
}

const SKIP_CANVAS_EXT = /\.(?:gif|svg)(?:$|[?#])/i

function canvasMimeFor(filename: string, url: string): string {
  const probe = `${filename} ${url}`.toLowerCase()
  if (/\.jpe?g(?:$|[?#\s])/.test(probe)) return "image/jpeg"
  if (/\.webp(?:$|[?#\s])/.test(probe)) return "image/webp"
  return "image/png"
}

function filenameFromUrl(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "")
  } catch {
    return ""
  }
}

async function readFromHttpCache(
  url: string,
  filename: string,
  doFetch: CachedImageDeps["fetch"]
): Promise<FetchedBytes | null> {
  let response: Response
  try {
    response = await doFetch(url, {
      cache: "only-if-cached",
      mode: "same-origin",
      credentials: "same-origin"
    })
  } catch {
    return null
  }
  if (!response.ok) return null

  const resolvedName = filename || filenameFromUrl(url)
  const rawType = response.headers.get("content-type") || ""
  const { contentType } = resolveImageContentType(rawType, resolvedName)
  if (!isAcceptedImageType(contentType)) return null

  const maxBytes = maxImageBytesFor(contentType)
  const declaredLength = Number.parseInt(
    response.headers.get("content-length") || "",
    10
  )
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return null
  }

  let buffer: ArrayBuffer
  try {
    buffer = await response.arrayBuffer()
  } catch {
    return null
  }
  if (!buffer.byteLength || buffer.byteLength > maxBytes) return null

  return {
    dataUrl: arrayBufferToDataUrl(buffer, contentType),
    contentType,
    filename: resolvedName,
    byteLength: buffer.byteLength
  }
}

function findLoadedOriginalImg(
  doc: Document,
  targetUrl: string,
  pageUrl: string
): HTMLImageElement | null {
  let targetPath = ""
  try {
    targetPath = new URL(targetUrl).pathname
  } catch {
    return null
  }

  for (const img of Array.from(doc.querySelectorAll("img"))) {
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      continue
    }
    if (img.classList.contains("confluence-thumbnail")) continue
    const loadedSrc =
      img.currentSrc ||
      (() => {
        const raw = img.getAttribute("src") || ""
        if (!raw) return ""
        try {
          return new URL(raw, pageUrl).href
        } catch {
          return ""
        }
      })()
    if (!loadedSrc || loadedSrc.includes("/download/thumbnails/")) continue
    if (loadedSrc === targetUrl) return img
    try {
      if (new URL(loadedSrc).pathname === targetPath) return img
    } catch {
      // ignore invalid URL
    }
  }
  return null
}

async function readFromDecodedCanvas(
  url: string,
  filename: string,
  doc: Document,
  pageUrl: string
): Promise<FetchedBytes | null> {
  if (SKIP_CANVAS_EXT.test(filename) || SKIP_CANVAS_EXT.test(url)) {
    return null
  }
  const img = findLoadedOriginalImg(doc, url, pageUrl)
  if (!img) return null

  const targetType = canvasMimeFor(filename, url)
  try {
    const canvas = doc.createElement("canvas")
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.drawImage(img, 0, 0)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        resolve,
        targetType,
        targetType === "image/jpeg" ? 0.95 : undefined
      )
    })
    if (!blob?.size || blob.size > maxImageBytesFor(targetType)) {
      return null
    }
    const buffer = await blob.arrayBuffer()
    const resolvedName = filename || filenameFromUrl(url)
    return {
      dataUrl: arrayBufferToDataUrl(buffer, targetType),
      contentType: targetType,
      filename: resolvedName,
      byteLength: buffer.byteLength
    }
  } catch {
    // 跨域污染或环境无 2d canvas 时静默退回正常下载
    return null
  }
}

/**
 * 尝试从当前标签页复用浏览器已加载的原图字节（零网络请求）。
 * 缩略图、未加载图片或缓存未命中的 GIF/SVG 会返回 null，交由后台队列下载。
 */
export async function readCachedImageFromTab(
  url: string,
  filename = "",
  deps: Partial<CachedImageDeps> = {}
): Promise<FetchedBytes | null> {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  const doc = deps.doc ?? document
  const pageUrl = deps.pageUrl ?? window.location.href

  if (!url || url.includes("/download/thumbnails/")) return null

  // 只允许读取与当前页面同源的缓存
  try {
    if (new URL(url).origin !== new URL(pageUrl).origin) return null
  } catch {
    return null
  }

  const fromCache = await readFromHttpCache(url, filename, doFetch)
  if (fromCache) return fromCache

  return readFromDecodedCanvas(url, filename, doc, pageUrl)
}
