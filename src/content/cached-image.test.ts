import { describe, expect, it } from "vitest"
import { MAX_SVG_BYTES } from "@/shared/image-type"
import { readCachedImageFromTab } from "./cached-image"

const PAGE_URL = "https://wiki.domain.com/pages/viewpage.action?pageId=46583618"
const ORIG_PNG = "https://wiki.domain.com/download/attachments/46583618/a.png"
const ORIG_SVG = "https://wiki.domain.com/download/attachments/46583618/a.svg"
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
)

describe("标签页浏览器缓存图片读取", () => {
  it("同源原图命中 HTTP 缓存时用 only-if-cached 直接返回原字节（不触发网络请求）", async () => {
    const seen: RequestInit[] = []
    const result = await readCachedImageFromTab(ORIG_PNG, "a.png", {
      pageUrl: PAGE_URL,
      fetch: async (_url, init) => {
        seen.push(init)
        return new Response(PNG, {
          status: 200,
          headers: { "Content-Type": "image/png;charset=UTF-8" }
        })
      }
    })
    expect(seen[0]).toMatchObject({
      cache: "only-if-cached",
      mode: "same-origin",
      credentials: "same-origin"
    })
    expect(result).toMatchObject({
      contentType: "image/png",
      filename: "a.png",
      byteLength: PNG.byteLength
    })
    expect(result?.dataUrl.startsWith("data:image/png;base64,")).toBe(true)
  })

  it("SVG 命中缓存时归一带 charset 的响应头并保原矢量字节", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'
    const result = await readCachedImageFromTab(ORIG_SVG, "a.svg", {
      pageUrl: PAGE_URL,
      fetch: async () =>
        new Response(svg, {
          status: 200,
          headers: { "Content-Type": "image/svg+xml; charset=utf-8" }
        })
    })
    expect(result?.contentType).toBe("image/svg+xml")
    expect(result?.dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true)
  })

  it("缩略图路径与跨域地址绝不走标签页缓存（直接返回 null）", async () => {
    let called = false
    const deps = {
      pageUrl: PAGE_URL,
      fetch: async () => {
        called = true
        return new Response(PNG)
      }
    }
    expect(
      await readCachedImageFromTab(
        "https://wiki.domain.com/download/thumbnails/46583618/a.png",
        "a.png",
        deps
      )
    ).toBeNull()
    expect(
      await readCachedImageFromTab(
        "https://cdn.example.com/pic/a.png",
        "a.png",
        deps
      )
    ).toBeNull()
    expect(called).toBe(false)
  })

  it("缓存里非图片或超限 SVG 返回 null，不误传脏数据", async () => {
    expect(
      await readCachedImageFromTab(ORIG_PNG, "a.png", {
        pageUrl: PAGE_URL,
        fetch: async () =>
          new Response("<html>login</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" }
          })
      })
    ).toBeNull()

    expect(
      await readCachedImageFromTab(ORIG_SVG, "a.svg", {
        pageUrl: PAGE_URL,
        fetch: async () =>
          new Response("<svg/>", {
            status: 200,
            headers: {
              "Content-Type": "image/svg+xml",
              "Content-Length": String(MAX_SVG_BYTES + 1)
            }
          })
      })
    ).toBeNull()
  })

  it("only-if-cached 未命中时（如 no-store），GIF/SVG 不走 canvas 兜底，返回 null 回退原站下载", async () => {
    const doc = new DOMParser().parseFromString(
      `<!doctype html><html><body><img src="/download/attachments/46583618/anim.gif"></body></html>`,
      "text/html"
    )
    const result = await readCachedImageFromTab(
      "https://wiki.domain.com/download/attachments/46583618/anim.gif",
      "anim.gif",
      {
        pageUrl: PAGE_URL,
        doc,
        fetch: async () => {
          throw new TypeError("Failed to fetch")
        }
      }
    )
    expect(result).toBeNull()
  })
})
