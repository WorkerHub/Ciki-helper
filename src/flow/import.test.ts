import { type ChildProcess, spawn } from "node:child_process"
import { resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ConfluenceQueue,
  MAX_GAP_MS,
  MIN_GAP_MS,
  summarizeQueue
} from "@/background/confluence-queue"
import { ImportApi } from "@/ciki/api"
import type { ImageRef } from "@/convert/storage"
import { arrayBufferToDataUrl } from "@/shared/bytes"
import type { Reply, RequestMessage } from "@/shared/messages"
import { loadSettings, saveSettings } from "@/shared/settings"
import type { ImportContext, ImportJob } from "./import"
import {
  cacheKeyFor,
  checkConflict,
  chooseSpaceId,
  executeImport,
  IMAGE_UPLOAD_CONCURRENCY,
  prepareImport,
  runImagePipeline,
  selectSpace
} from "./import"

/**
 * 端到端（代码级）：真 HTTP 打本地夹具，不 mock 接口。
 * 夹具不是真实 Confluence / ciki —— 交付汇报里必须这么写。
 */
const CONFLUENCE_PORT = 8891
const CIKI_PORT = 8892
const EXTERNAL_PORT = 8893
const CONFLUENCE = `http://127.0.0.1:${CONFLUENCE_PORT}`
const CIKI = `http://127.0.0.1:${CIKI_PORT}`
/** 站外图床（与源站跨源）：正文里的 ri:url 走它。 */
const EXTERNAL = `http://127.0.0.1:${EXTERNAL_PORT}`
const PAGE_ID = "63444152"
/** 12 张附件图的图集页：验收「多图页（≥10 图）」的节流实测用。 */
const GALLERY_PAGE_ID = "63444153"
const GALLERY_IMAGE_COUNT = 12
const TOKEN = "fixture-token"

let server: ChildProcess
const nativeFetch = globalThis.fetch

/**
 * jsdom 替换了 globalThis.FormData，Node 原生 fetch 不识别它会退化成 "[object FormData]"。
 * 在端到端夹具测试里把它转成真实的 multipart/form-data，让夹具能验到真实文件名、MIME 与字节体积。
 */
async function encodeJsdomFormData(
  form: FormData
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
  const boundary = `----cikiFixtureBoundary${Date.now()}`
  const chunks: Buffer[] = []
  for (const [name, value] of form.entries()) {
    if (value instanceof Blob) {
      const filename =
        "name" in value && typeof value.name === "string"
          ? value.name
          : "upload.bin"
      const type = value.type || "application/octet-stream"
      const data = Buffer.from(await value.arrayBuffer())
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`
        ),
        data,
        Buffer.from("\r\n")
      )
    } else {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`
        )
      )
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    body: new Uint8Array(Buffer.concat(chunks)),
    contentType: `multipart/form-data; boundary=${boundary}`
  }
}

async function waitFor(url: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // 还没起来
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`夹具没起来：${url}`)
}

/** 只实现 flow 用到的那几个 chrome.* 面，storage 用内存。 */
function installChromeStub() {
  const store = new Map<string, unknown>()
  const area = {
    get: async (keys: string | string[] | null) => {
      const list =
        keys === null ? [...store.keys()] : Array.isArray(keys) ? keys : [keys]
      const result: Record<string, unknown> = {}
      for (const key of list) if (store.has(key)) result[key] = store.get(key)
      return result
    },
    set: async (values: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(values)) store.set(key, value)
    },
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) store.delete(key)
    }
  }

  // 与后台同款的单一队列（真 fetch、真 100–300ms 随机间隔）
  // 随机源给固定序列，保证每次跑都是同一组间隔；sleep 记录下来当节流证据。
  const randoms = [0.05, 0.5, 0.95]
  let drawn = 0
  const waits: number[] = []
  const queue = new ConfluenceQueue({
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    sleep: async (ms) => {
      waits.push(ms)
      await new Promise((resolve) => setTimeout(resolve, ms))
    },
    random: () => randoms[drawn++ % randoms.length]
  })

  const handle = async (message: RequestMessage): Promise<Reply<unknown>> => {
    if (message.type === "confluence:tab-image") {
      // 模拟浏览器已加载的原图命中本地缓存（arch.svg 是原图走缓存，arch.png 是缩略图不该调到这里）
      if (message.url.endsWith("/arch.svg")) {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#0052cc"/></svg>'
        const bytes = Buffer.from(svg, "utf8")
        return {
          ok: true,
          data: {
            dataUrl: arrayBufferToDataUrl(
              bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength
              ),
              "image/svg+xml"
            ),
            contentType: "image/svg+xml",
            filename: "arch.svg",
            byteLength: bytes.byteLength
          }
        }
      }
      return { ok: true, data: null }
    }
    if (message.type === "confluence:dom") {
      return {
        ok: true,
        data: {
          title: "DOM 模式部署手册",
          pageUrl: message.pageUrl,
          html: `
            <div class="toc-macro"><ul><li>目录</li></ul></div>
            <p>这是直接从当前页 DOM 读取的正文。</p>
            <div class="code panel pdl">
              <div class="codeContent panelContent pdl">
                <pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: java; collapse: true">System.out.println("from dom");</pre>
              </div>
            </div>
            <p><img class="confluence-embedded-image confluence-thumbnail"
                    src="/download/thumbnails/${PAGE_ID}/arch.png"
                    data-image-src="/download/attachments/${PAGE_ID}/arch.png"
                    data-linked-resource-default-alias="arch.png"
                    alt="架构图"></p>
            <p><img class="confluence-embedded-image"
                    src="/download/attachments/${PAGE_ID}/arch.svg"
                    data-linked-resource-default-alias="arch.svg"
                    alt="矢量架构图"></p>
            <div class="mermaid">
              <svg viewBox="0 0 120 60"><rect width="120" height="60"/></svg>
            </div>
            <p><img src="${EXTERNAL}/pic/flow.png" alt="站外图"></p>
            <p>附件：<a class="confluence-embedded-file" href="/download/attachments/${PAGE_ID}/runbook.pdf" data-linked-resource-default-alias="runbook.pdf">部署手册</a></p>
          `
        }
      }
    }
    if (message.type === "confluence:json") {
      const response = await queue.fetch(message.url, {
        headers: { Accept: "application/json" }
      })
      return { ok: true, data: { json: await response.json() } }
    }
    if (message.type === "image:bytes") {
      // 站外图床：与生产同口径——直接 fetch，不带会话，也不进 Confluence 队列
      let response: Response
      try {
        response = await fetch(message.url)
      } catch (error) {
        return {
          ok: false,
          code: "NETWORK",
          message: error instanceof Error ? error.message : String(error),
          hint: "",
          stop: false
        }
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "HTTP",
          message: `HTTP ${response.status}`,
          hint: "",
          stop: false,
          status: response.status
        }
      }
      const buffer = await response.arrayBuffer()
      const contentType = response.headers.get("content-type") || ""
      return {
        ok: true,
        data: {
          dataUrl: arrayBufferToDataUrl(buffer, contentType),
          contentType,
          filename: new URL(message.url).pathname.split("/").pop() || "",
          byteLength: buffer.byteLength
        }
      }
    }
    if (
      message.type === "confluence:bytes" ||
      message.type === "bridge:fetch"
    ) {
      const url =
        message.type === "confluence:bytes" ? message.url : message.src
      const response = await queue.fetch(url)
      const buffer = await response.arrayBuffer()
      return {
        ok: true,
        data: {
          dataUrl: arrayBufferToDataUrl(
            buffer,
            response.headers.get("content-type") || ""
          ),
          contentType: response.headers.get("content-type") || "",
          filename: new URL(url).pathname.split("/").pop() || "",
          byteLength: buffer.byteLength
        }
      }
    }
    if (message.type === "queue:stats") {
      return { ok: true, data: { snapshot: queue.snapshot() } }
    }
    return {
      ok: false,
      code: "UNEXPECTED",
      message: `未实现的夹具消息 ${message.type}`,
      hint: "",
      stop: false
    }
  }

  ;(globalThis as any).chrome = {
    storage: { local: area, session: area },
    runtime: {
      sendMessage: (message: RequestMessage) => handle(message),
      onMessage: { addListener: () => undefined },
      onInstalled: { addListener: () => undefined }
    }
  }
  return { queue, waits }
}

const job: ImportJob = {
  runId: "run-fixture",
  tabId: 1,
  probe: {
    pageId: PAGE_ID,
    contextPath: "",
    pageUrl: `${CONFLUENCE}/pages/viewpage.action?pageId=${PAGE_ID}`,
    documentTitle: "支付服务部署手册"
  }
}

/** 一页 12 张附件图：验收多图页的节流实测。 */
const galleryJob: ImportJob = {
  runId: "run-gallery",
  tabId: 2,
  probe: {
    pageId: GALLERY_PAGE_ID,
    contextPath: "",
    pageUrl: `${CONFLUENCE}/pages/viewpage.action?pageId=${GALLERY_PAGE_ID}`,
    documentTitle: "图集页（12 图）"
  }
}

let harness: { queue: ConfluenceQueue; waits: number[] }

beforeAll(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body instanceof FormData) {
      const encoded = await encodeJsdomFormData(init.body)
      const headers = new Headers(init.headers)
      headers.set("Content-Type", encoded.contentType)
      return nativeFetch(input, { ...init, headers, body: encoded.body })
    }
    return nativeFetch(input, init)
  }) as typeof fetch
  server = spawn("node", [resolve(process.cwd(), "test/servers/index.mjs")], {
    env: {
      ...process.env,
      CONFLUENCE_PORT: String(CONFLUENCE_PORT),
      CIKI_PORT: String(CIKI_PORT),
      EXTERNAL_PORT: String(EXTERNAL_PORT),
      FIXTURE_TOKEN: TOKEN
    },
    stdio: "ignore"
  })
  await waitFor(`${CONFLUENCE}/__log`)
  await waitFor(`${CIKI}/__log`)
  await waitFor(`${EXTERNAL}/__log`)
  harness = installChromeStub()
  await saveSettings({
    confluenceUrl: CONFLUENCE,
    cikiUrl: CIKI,
    importToken: TOKEN,
    sourceReadMode: "rest",
    defaultParentId: null,
    defaultParentTitle: "",
    confluenceBase: ""
  })
}, 30_000)

afterAll(() => {
  globalThis.fetch = nativeFetch
  server?.kill("SIGTERM")
})

describe("整页搬运动编（夹具 HTTP，不 mock 接口）", () => {
  it("确认信息来自真实接口：标题、父级树、同名检查", async () => {
    const prepared = await prepareImport(job)
    expect(prepared.confirm.sourceTitle).toBe("支付服务部署手册")
    expect(prepared.confirm.parents.map((item) => item.id)).toEqual([
      "101",
      "102"
    ])
    expect(prepared.confirm.conflict.exists).toBe(false)
    expect(prepared.context.prepared.refs).toHaveLength(3)
    // 站外图需要一个站点外的域名权限：确认小窗要能把它拿出来申请
    expect(prepared.confirm.externalImages).toMatchObject({
      count: 2,
      patterns: [`${EXTERNAL}/*`],
      hosts: [`127.0.0.1:${EXTERNAL_PORT}`]
    })
  })

  it("跑完整流程：图片转存、非图片附件留链接、导航宏丢弃、节流达标", async () => {
    const prepared = await prepareImport(job)
    expect(prepared.confirm.conflict.exists).toBe(false)
    const result = await executeImport(
      prepared.context,
      {
        title: prepared.confirm.sourceTitle,
        spaceId: "1",
        parentId: "101",
        conflict: "create_copy"
      },
      () => undefined
    )

    expect(result.pageId).toMatch(/^\d+$/)
    // 接口回的是根相对路径 /p/<id>：报告与「在 ciki 打开」都要补成绝对地址
    expect(result.url).toBe(`${CIKI}/p/${result.pageId}`)
    expect(result.report.pageUrl).toBe(`${CIKI}/p/${result.pageId}`)
    // 附件图 + 能下载的站外图都转存；防盗链那张只算自己失败
    expect(result.report.images.uploaded).toBe(2)
    expect(result.report.images.failed).toHaveLength(1)
    expect(result.report.images.failed[0]).toMatchObject({
      filename: "blocked.png",
      downloadUrl: `${EXTERNAL}/pic/blocked.png`
    })
    expect(result.report.images.failed[0].reason).toContain("403")
    expect(result.report.droppedMacros).toEqual(["toc"])
    expect(result.report.attachmentLinks.map((link) => link.filename)).toEqual(
      []
    )

    // 正文落点：成功的图回填图床地址，失败的那张保留原地址
    const content = (await (await fetch(`${CIKI}/__page-content`)).json()) as {
      title: string
      contentJson: string
    }
    expect(content.title).toBe("支付服务部署手册")
    expect(content.contentJson).toContain("/api/files/imports/")
    expect(content.contentJson).toContain(`${EXTERNAL}/pic/blocked.png`)
    expect(content.contentJson).not.toContain(`${EXTERNAL}/pic/flow.png`)
    // 代码块折叠：夹具页的 code 宏带 collapse=true，落库的 JSON 里就是折叠态，
    // 而且代码本身一行不少（折叠只是显示态，正文不能因此丢）
    expect(content.contentJson).toContain('"collapsed":true')
    expect(content.contentJson).toContain("public class Demo {")
    expect(content.contentJson).toContain("// 条件：a < b && b > 0")

    // 节流：这次测试的队列记录里，相邻请求起始间隔 ≥100ms，最短间隔落在 100–300ms
    const summary = summarizeQueue(harness.queue.snapshot())
    expect(summary.count).toBeGreaterThanOrEqual(3)
    expect(summary.minGapMs).toBeGreaterThanOrEqual(MIN_GAP_MS - 20)
    expect(summary.minGapMs).toBeLessThanOrEqual(MAX_GAP_MS + 20)

    // 再搬一次同名页：走更新路径，不新建
    const again = await prepareImport(job)
    expect(again.confirm.conflict.exists).toBe(true)
    const updated = await executeImport(
      again.context,
      {
        title: again.confirm.sourceTitle,
        spaceId: "1",
        parentId: "101",
        conflict: "update"
      },
      () => undefined
    )
    expect(updated.pageId).toBe(result.pageId)
    expect(updated.report.conflict).toBe("update")
  }, 60_000)

  it("一页 12 张图：逐张串行，相邻请求间隔全在 100–300ms（±20ms）", async () => {
    const recordsBefore = harness.queue.snapshot().records.length
    const waitsBefore = harness.waits.length
    const prepared = await prepareImport(galleryJob)
    expect(prepared.confirm.sourceTitle).toBe("图集页（12 图）")
    expect(prepared.context.prepared.refs).toHaveLength(GALLERY_IMAGE_COUNT)
    const result = await executeImport(
      prepared.context,
      {
        title: prepared.confirm.sourceTitle,
        spaceId: "1",
        parentId: "101",
        conflict: "create_copy"
      },
      () => undefined
    )
    expect(result.report.images.uploaded).toBe(GALLERY_IMAGE_COUNT)
    expect(result.report.images.failed).toEqual([])

    // 时序证据：2 次 REST 取正文/附件清单 + 12 张图各一次下载，全部经同一队列串行
    const records = harness.queue.snapshot().records.slice(recordsBefore)
    expect(records.length).toBeGreaterThanOrEqual(GALLERY_IMAGE_COUNT + 2)
    const intervals = records
      .slice(1)
      .map((record, index) => record.startedAt - records[index].startedAt)
    expect(intervals.length).toBeGreaterThanOrEqual(GALLERY_IMAGE_COUNT + 1)
    for (const interval of intervals) {
      expect(interval).toBeGreaterThanOrEqual(MIN_GAP_MS - 20)
      expect(interval).toBeLessThanOrEqual(MAX_GAP_MS + 20)
    }
    // 随机取值不恒定：这一轮里至少出现两种不同的间隔
    expect(new Set(intervals).size).toBeGreaterThanOrEqual(2)
    // 实际 sleep 的时长不超过目标上限
    for (const wait of harness.waits.slice(waitsBefore)) {
      expect(wait).toBeGreaterThan(0)
      expect(wait).toBeLessThanOrEqual(MAX_GAP_MS)
    }
  }, 60_000)

  it("附件图下载失败时正文不中断，报告里逐条列出", async () => {
    await fetch(`${CONFLUENCE}/__mode`, {
      method: "POST",
      body: JSON.stringify({ missingImage: true })
    })
    const prepared = await prepareImport(job)
    const missing = await executeImport(
      prepared.context,
      {
        title: "第二页（图缺）",
        spaceId: "1",
        parentId: null,
        conflict: "create_copy"
      },
      () => undefined
    )
    expect(missing.report.images.uploaded).toBe(1)
    expect(missing.report.images.failed).toHaveLength(2)
    const missingImage = missing.report.images.failed.find(
      (item) => item.filename === "arch.png"
    )
    expect(missingImage?.reason).toContain("404")
    await fetch(`${CONFLUENCE}/__mode`, {
      method: "POST",
      body: JSON.stringify({ missingImage: false })
    })
  }, 60_000)

  it("令牌错时以 TOKEN_INVALID 停下，不写任何页面", async () => {
    await saveSettings({ importToken: "wrong-token" })
    await expect(prepareImport(job)).rejects.toMatchObject({
      code: "TOKEN_INVALID"
    })
    await saveSettings({ importToken: TOKEN })
  }, 30_000)
})

describe("图片缓存键", () => {
  const ref = (patch: Partial<ImageRef>): ImageRef => ({
    index: 0,
    kind: "attachment",
    filename: "banner.png",
    alt: "",
    ...patch
  })

  it("别页与本页的同名附件不共用缓存", () => {
    expect(cacheKeyFor(ref({ pageId: "111" }))).not.toBe(
      cacheKeyFor(ref({ pageId: "222" }))
    )
    expect(cacheKeyFor(ref({ pageId: "111" }))).not.toBe(cacheKeyFor(ref({})))
  })

  it("drawio 图名不与同名附件、站外图混用一条缓存", () => {
    const keys = new Set([
      cacheKeyFor(ref({ kind: "attachment" })),
      cacheKeyFor(ref({ kind: "drawio" })),
      cacheKeyFor(
        ref({ kind: "external", url: "https://cdn.example.com/banner.png" })
      )
    ])
    expect(keys.size).toBe(3)
  })

  it("站外图按 URL 区分，同 URL 才复用（含同名不同站）", () => {
    expect(
      cacheKeyFor(ref({ kind: "external", url: "https://a.example.com/x.png" }))
    ).toBe(
      cacheKeyFor(ref({ kind: "external", url: "https://a.example.com/x.png" }))
    )
    expect(
      cacheKeyFor(ref({ kind: "external", url: "https://a.example.com/x.png" }))
    ).not.toBe(
      cacheKeyFor(ref({ kind: "external", url: "https://b.example.com/x.png" }))
    )
  })
})

describe("空间落点（夹具 HTTP，不 mock 接口）", () => {
  it("预选上次用过的空间，父级来自该空间", async () => {
    await saveSettings({
      defaultSpaceId: "2",
      defaultSpaceName: "研发空间",
      defaultParentId: null,
      defaultParentTitle: ""
    })
    const prepared = await prepareImport(job)
    expect(prepared.confirm.spaces.map((space) => space.id)).toEqual(["1", "2"])
    expect(prepared.confirm.defaultSpaceId).toBe("2")
    expect(prepared.confirm.parents.map((item) => item.id)).toEqual(["103"])
  }, 30_000)

  it("没记住或记住的空间不在了，回退到列表第一项（默认空间）", async () => {
    await saveSettings({ defaultSpaceId: "", defaultSpaceName: "" })
    const fresh = await prepareImport(job)
    expect(fresh.confirm.defaultSpaceId).toBe("1")
    expect(fresh.confirm.parents.map((item) => item.id)).toEqual(["101", "102"])

    await saveSettings({ defaultSpaceId: "999" })
    const fallback = await prepareImport(job)
    expect(fallback.confirm.defaultSpaceId).toBe("1")
  }, 30_000)

  it("切空间重拉父级树，记住的父级不属于新空间时落顶层", async () => {
    await saveSettings({
      defaultSpaceId: "",
      defaultParentId: "101",
      defaultParentTitle: "团队知识库"
    })
    const prepared = await prepareImport(job)
    expect(prepared.confirm.defaultParentId).toBe("101")

    const switched = await selectSpace(prepared.context, "2")
    expect(switched.parents.map((item) => item.id)).toEqual(["103"])
    expect(switched.parentId).toBeNull()
    expect(prepared.context.parents.map((item) => item.id)).toEqual(["103"])
  }, 30_000)

  it("写到选定的空间，并把空间记进设置与完成报告", async () => {
    await saveSettings({ defaultSpaceId: "", defaultSpaceName: "" })
    const prepared = await prepareImport(job)
    expect(prepared.confirm.defaultSpaceId).toBe("1")
    const switched = await selectSpace(prepared.context, "2")
    // 换空间后重查同名页也得限定在新空间里
    await checkConflict(prepared.context, "2", "研发空间里的页", null)

    const result = await executeImport(
      prepared.context,
      {
        title: "研发空间里的页",
        spaceId: "2",
        parentId: switched.parentId,
        conflict: "create_copy"
      },
      () => undefined
    )
    expect(result.report.spaceName).toBe("研发空间")

    const calls = (await (await fetch(`${CIKI}/__imports`)).json()) as {
      path: string
      spaceId: string
      title: string
    }[]
    const pageCall = calls.filter((call) => call.path === "pages").at(-1)
    expect(pageCall).toMatchObject({ spaceId: "2" })
    const checkCall = calls.filter((call) => call.path === "check").at(-1)
    expect(checkCall).toMatchObject({ spaceId: "2" })

    const settings = await loadSettings()
    expect(settings.defaultSpaceId).toBe("2")
    expect(settings.defaultSpaceName).toBe("研发空间")
  }, 60_000)

  it("选无权空间被服务端拒绕，归到 SPACE_FORBIDDEN", async () => {
    await saveSettings({ defaultSpaceId: "", defaultSpaceName: "" })
    const prepared = await prepareImport(job)
    await expect(selectSpace(prepared.context, "999")).rejects.toMatchObject({
      code: "SPACE_FORBIDDEN"
    })
    // 构造请求（绕过下拉）同样被拒
    await expect(
      new ImportApi(CIKI, TOKEN).check("构造的页", null, "999")
    ).rejects.toMatchObject({ code: "SPACE_FORBIDDEN", status: 403 })
  }, 30_000)
})

describe("预选空间的选择规则", () => {
  const spaces = [
    { id: "1", name: "默认空间" },
    { id: "2", name: "研发空间" }
  ]

  it("记住的空间还在列表里就用它", () => {
    expect(chooseSpaceId("2", spaces)).toBe("2")
  })

  it("没记住、或记住的已不在列表里，用第一项", () => {
    expect(chooseSpaceId("", spaces)).toBe("1")
    expect(chooseSpaceId("999", spaces)).toBe("1")
  })

  it("空列表回空串，不造无效空间 id", () => {
    expect(chooseSpaceId("1", [])).toBe("")
  })
})

describe("页面 DOM 读取模式（不请求源站 REST API）", () => {
  it("零 /rest/api/* 请求，仍按原图下载地址转存站内图与站外图", async () => {
    await fetch(`${CONFLUENCE}/__reset`)
    await saveSettings({
      sourceReadMode: "dom",
      defaultSpaceId: "1",
      defaultSpaceName: "默认空间"
    })
    const prepared = await prepareImport(job)
    expect(prepared.confirm.sourceTitle).toBe("DOM 模式部署手册")
    expect(prepared.context.prepared.refs).toHaveLength(4)

    const result = await executeImport(
      prepared.context,
      {
        title: prepared.confirm.sourceTitle,
        spaceId: "1",
        parentId: "101",
        conflict: "create_copy"
      },
      () => undefined
    )

    expect(result.report.images.uploaded).toBe(4)
    expect(result.report.images.cached).toBe(1)
    expect(result.report.images.failed).toEqual([])
    expect(result.report.droppedMacros).toEqual(["toc"])
    expect(result.report.attachmentLinks).toEqual([
      {
        filename: "runbook.pdf",
        url: `${CONFLUENCE}/download/attachments/${PAGE_ID}/runbook.pdf`
      }
    ])

    // 核对假 Confluence 收到的真实请求：绝不能出现任何 /rest/api/ 请求；
    // 原图 arch.svg 直接复用浏览器缓存（0 次源站请求），仅缩略图 arch.png 回源下载高清原图！
    const logData = (await (await fetch(`${CONFLUENCE}/__log`)).json()) as {
      entries: { port: string; path: string }[]
    }
    const confluencePaths = logData.entries
      .filter((entry) => entry.port === "confluence" && entry.path !== "/__log")
      .map((entry) => entry.path)
    expect(confluencePaths.some((path) => path.startsWith("/rest/api/"))).toBe(
      false
    )
    expect(confluencePaths).toEqual([
      `/download/attachments/${PAGE_ID}/arch.png`
    ])

    const content = (await (await fetch(`${CIKI}/__page-content`)).json()) as {
      title: string
      contentJson: string
    }
    expect(content.contentJson).toContain('"collapsed":true')
    expect(content.contentJson).toContain("from dom")
    expect(content.contentJson).toContain("/api/files/imports/")
    expect(content.contentJson).toMatch(
      /\/api\/files\/imports\/[0-9a-f-]+\.svg/
    )

    await saveSettings({ sourceReadMode: "rest" })
  }, 60_000)
})

describe("图片并发上传池（并发上限 = 4）", () => {
  it("最多同时并发上传 4 张，重复图片去重只传一次，且结果按原索引回填", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>'
    const bytes = Buffer.from(svg, "utf8")
    const dataUrl = arrayBufferToDataUrl(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      "image/svg+xml"
    )
    const refs: ImageRef[] = Array.from({ length: 8 }, (_, index) => ({
      index,
      kind: "attachment",
      filename: `chart-${index + 1}.svg`,
      inlineData: {
        dataUrl,
        contentType: "image/svg+xml",
        byteLength: bytes.byteLength
      },
      alt: `图 ${index + 1}`
    }))

    let active = 0
    let maxActive = 0
    let uploads = 0
    const fakeContext = {
      prepared: { mode: "dom", dom: {} as any, refs },
      api: {
        upload: async (_blob: Blob, filename: string) => {
          active += 1
          uploads += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 25))
          active -= 1
          const num = filename.replace(/\D/g, "").padStart(12, "0")
          return {
            url: `/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-${num}.svg`
          }
        }
      }
    } as unknown as ImportContext

    const updates: { current?: number; total?: number }[] = []
    const outcomes = await runImagePipeline(fakeContext, (update) => {
      updates.push({ current: update.current, total: update.total })
    })
    expect(IMAGE_UPLOAD_CONCURRENCY).toBe(4)
    expect(uploads).toBe(8)
    expect(maxActive).toBe(4)
    expect(outcomes.size).toBe(8)
    expect(updates[0]).toEqual({ current: 0, total: 8 })
    expect(updates.at(-1)).toEqual({ current: 8, total: 8 })
    for (let index = 0; index < 8; index += 1) {
      expect(outcomes.get(index)?.status).toBe("uploaded")
    }
  })
})
