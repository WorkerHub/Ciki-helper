/**
 * 后台的附件字节出口：真发一次 HTTP，验两件在真实实例上会翻车的事——
 * 响应头带参数（`image/png;charset=UTF-8`）与反代回 `image/jpg` 时，
 * 交给 ciki 的 contentType 与 data URL 必须是白名单里的标准写法。
 */
import { createServer, type Server } from "node:http"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { MAX_IMAGE_BYTES, MAX_SVG_BYTES } from "@/shared/image-type"
import { EMPTY_SETTINGS, saveSettings } from "@/shared/settings"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
)

let server: Server
let base = ""

function area() {
  const map = new Map<string, unknown>()
  return {
    get: async (key: string) => (map.has(key) ? { [key]: map.get(key) } : {}),
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) map.set(key, value)
    },
    remove: async (key: string) => {
      map.delete(key)
    }
  }
}

const listener = { addListener: () => undefined }

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url?.includes("html-page")) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      response.end("<html><body>secret confluence page</body></html>")
      return
    }
    if (request.url?.includes("api-json")) {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end('{"user":"secret"}')
      return
    }
    if (request.url?.includes("svg-charset")) {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="10"/></svg>'
      response.writeHead(200, {
        "Content-Type": "image/svg+xml; charset=utf-8"
      })
      response.end(svg)
      return
    }
    if (request.url?.includes("svg-too-large")) {
      response.writeHead(200, {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Content-Length": String(MAX_SVG_BYTES + 1)
      })
      response.end("<svg/>")
      return
    }
    if (request.url?.includes("too-large")) {
      response.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": String(MAX_IMAGE_BYTES + 1)
      })
      response.end(PNG)
      return
    }
    // 三个路径分别模拟：带参数的头、非标准 image/jpg、反代的 octet-stream
    const type = request.url?.includes("nonstandard")
      ? "image/jpg"
      : request.url?.includes("binary")
        ? "application/octet-stream"
        : "image/png;charset=UTF-8"
    response.writeHead(200, { "Content-Type": type })
    response.end(PNG)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`

  const storage = area()
  ;(globalThis as any).chrome = {
    storage: { local: storage, session: storage },
    runtime: {
      id: "test-extension-id",
      getURL: (path: string) => `chrome-extension://test-extension-id/${path}`,
      onInstalled: listener,
      onStartup: listener,
      onMessage: listener
    },
    permissions: {
      contains: async () => true,
      onAdded: listener,
      onRemoved: listener
    },
    scripting: { getRegisteredContentScripts: async () => [] }
  }
})

afterAll(() => {
  server?.close()
})

beforeEach(async () => {
  await saveSettings({
    confluenceUrl: base,
    cikiUrl: "http://127.0.0.1:1",
    importToken: "t",
    defaultParentId: null,
    defaultParentTitle: "",
    confluenceBase: ""
  })
})

async function fetchBytesOf(path: string) {
  const { fetchBytes } = await import("./index")
  return fetchBytes(`${base}${path}`)
}

describe("附件字节下载", () => {
  it("带 charset 的响应头被归一成 image/png", async () => {
    const result = await fetchBytesOf("/download/attachments/1/diagram.png")
    expect(result.contentType).toBe("image/png")
    expect(result.dataUrl.startsWith("data:image/png;base64,")).toBe(true)
    expect(result.filename).toBe("diagram.png")
    expect(result.byteLength).toBe(PNG.byteLength)
  }, 20_000)

  it("image/jpg 归到 image/jpeg（ciki 只认后者）", async () => {
    const result = await fetchBytesOf("/download/nonstandard/photo.jpg")
    expect(result.contentType).toBe("image/jpeg")
    expect(result.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true)
  }, 20_000)

  it("octet-stream 时按扩展名兜底", async () => {
    const result = await fetchBytesOf("/download/binary/shot.webp")
    expect(result.contentType).toBe("image/webp")
    expect(result.dataUrl.startsWith("data:image/webp;base64,")).toBe(true)
  }, 20_000)

  it("不属于实例的地址拒绝下载（绝不拿用户会话去取任意 URL）", async () => {
    const { fetchBytes } = await import("./index")
    await expect(fetchBytes("https://evil.example.com/a.png")).rejects.toThrow(
      /不属于已配置的源站/
    )
  }, 20_000)

  it("补抓模式（requireImage）拒绝把 HTML / JSON 当图片交回页面", async () => {
    const { fetchBytes } = await import("./index")
    await expect(
      fetchBytes(`${base}/html-page/fake.png`, { requireImage: true })
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" })
    await expect(
      fetchBytes(`${base}/api-json/user.png`, { requireImage: true })
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" })
  }, 20_000)

  it("补抓模式（requireImage）放行带 charset 的 SVG 并输出 base64 dataUrl", async () => {
    const { fetchBytes } = await import("./index")
    const result = await fetchBytes(
      `${base}/download/svg-charset/arch.svg?version=1`,
      { requireImage: true }
    )
    expect(result.contentType).toBe("image/svg+xml")
    expect(result.filename).toBe("arch.svg")
    expect(result.dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true)
  }, 20_000)

  it("SVG 超过 2 MB 上限时直接拒绝", async () => {
    const { fetchBytes } = await import("./index")
    await expect(
      fetchBytes(`${base}/download/svg-too-large/huge.svg`, {
        requireImage: true
      })
    ).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      message: expect.stringContaining("2 MB")
    })
  }, 20_000)

  it("fetchBridgeBytes 对站外 SVG 走无会话下载并输出 base64 dataUrl", async () => {
    await saveSettings({
      confluenceUrl: "https://other-wiki.example.com"
    })
    const { fetchBridgeBytes } = await import("./index")
    const result = await fetchBridgeBytes(
      `${base}/download/svg-charset/external.svg`
    )
    expect(result.contentType).toBe("image/svg+xml")
    expect(result.filename).toBe("external.svg")
    expect(result.dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true)
  }, 20_000)

  it("声明体积超过上限时直接拒绝下载", async () => {
    const { fetchBytes } = await import("./index")
    await expect(fetchBytes(`${base}/too-large.png`)).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE"
    })
  }, 20_000)
})

describe("后台消息发送方边界校验", () => {
  const settings = {
    ...EMPTY_SETTINGS,
    confluenceUrl: "https://wiki.example.com/wiki",
    cikiUrl: "https://ciki.example.com"
  }

  it("内部消息允许 popup / options 标签页 / confirm 弹窗，拒绝普通网页标签页", async () => {
    const { assertMessageSender } = await import("./index")
    const fromPopup = {
      id: "test-extension-id",
      url: "chrome-extension://test-extension-id/popup.html"
    } as chrome.runtime.MessageSender
    const fromOptionsTab = {
      id: "test-extension-id",
      url: "chrome-extension://test-extension-id/options.html",
      tab: { id: 10, url: "chrome-extension://test-extension-id/options.html" }
    } as chrome.runtime.MessageSender
    const fromConfirmWindow = {
      id: "test-extension-id",
      url: "chrome-extension://test-extension-id/confirm.html?run=abc",
      tab: {
        id: 11,
        url: "chrome-extension://test-extension-id/confirm.html?run=abc"
      }
    } as chrome.runtime.MessageSender
    const fromWebTab = {
      id: "test-extension-id",
      url: "https://wiki.example.com/wiki/pages/1",
      tab: { id: 1, url: "https://wiki.example.com/wiki/pages/1" }
    } as chrome.runtime.MessageSender

    for (const sender of [fromPopup, fromOptionsTab, fromConfirmWindow]) {
      expect(() =>
        assertMessageSender(
          { type: "confluence:json", url: "https://wiki.example.com/rest/api" },
          sender,
          settings
        )
      ).not.toThrow()
    }
    expect(() =>
      assertMessageSender(
        { type: "confluence:json", url: "https://wiki.example.com/rest/api" },
        fromWebTab,
        settings
      )
    ).toThrow(/拒绝来自网页标签页/)
  })

  it("补抓桥消息只允许来自已配置的 ciki 标签页", async () => {
    const { assertMessageSender } = await import("./index")
    const fromCiki = {
      tab: { id: 2, url: "https://ciki.example.com/p/1" }
    } as chrome.runtime.MessageSender
    const fromOther = {
      tab: { id: 3, url: "https://evil.example.com/" }
    } as chrome.runtime.MessageSender

    expect(() =>
      assertMessageSender(
        { type: "bridge:fetch", src: "https://wiki.example.com/a.png" },
        fromCiki,
        settings
      )
    ).not.toThrow()
    expect(() =>
      assertMessageSender(
        { type: "bridge:fetch", src: "https://wiki.example.com/a.png" },
        fromOther,
        settings
      )
    ).toThrow(/拒绝非 ciki 页面/)
  })

  it("run:prepare 拒绝非源站网页标签页", async () => {
    const { assertMessageSender } = await import("./index")
    const fromWiki = {
      tab: { id: 1, url: "https://wiki.example.com/wiki/pages/1" }
    } as chrome.runtime.MessageSender
    const fromEvil = {
      tab: { id: 4, url: "https://evil.example.com/" }
    } as chrome.runtime.MessageSender

    expect(() =>
      assertMessageSender({ type: "run:prepare" }, fromWiki, settings)
    ).not.toThrow()
    expect(() =>
      assertMessageSender({ type: "run:prepare" }, fromEvil, settings)
    ).toThrow(/拒绝非源站页面/)
  })
})
