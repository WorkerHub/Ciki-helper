/**
 * 本地夹具实例 —— 只给手测与联调用，**不是**真实 Confluence / ciki。
 *
 * 三个服务：
 * - :8811 假 Confluence：内容页（带 meta ajs-page-id）、REST 正文、附件清单、附件原图；
 * - :8812 假 ciki：五个导入接口（Bearer 令牌）、图床回读、补抓桥的测试页。
 *   `/api/import/spaces` 固定回两项：默认空间在前的 `1` 与 `2`（**整数 id**，与 ciki
 *   升级后的真实契约一致），其它空间 id 一律 403 SPACE_FORBIDDEN；`/__imports` 把
 *   收到的导入调用攒着给测试核对落点，`/__page-content` 给最后一次写入页的 contentJson
 *   （核对正文里图片的落点）。
 * - :8813 假图床（与源站跨源）：正文里的站外图从这里取，验「按原地址下载 → 转存」，
 *   以及防盗链 403、回登录页、慢响应这几类单张失败。
 *
 * 所有请求都带时间戳记在内存里，`GET /__log` 取出来就能核对「串行 + 间隔 100–300ms」。
 * 报告与 README 里必须写清楚：这组数字来自夹具，真实例由 QA 在真页上验。
 */

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"

const CONFLUENCE_PORT = Number(process.env.CONFLUENCE_PORT || 8811)
const CIKI_PORT = Number(process.env.CIKI_PORT || 8812)
const EXTERNAL_PORT = Number(process.env.EXTERNAL_PORT || 8813)
const TOKEN = process.env.FIXTURE_TOKEN || "fixture-token"
const PAGE_ID = "63444152"
/** 多图页（12 张附件图）：给「相邻间隔 100–300ms」的验收当被测页。 */
const GALLERY_PAGE_ID = "63444153"
const GALLERY_IMAGES = Array.from(
  { length: 12 },
  (_, index) => `gallery-${String(index + 1).padStart(2, "0")}.png`
)
/** 站外图床的 origin：端口不同就是跨源，正文里的 `ri:url` 走它。 */
const EXTERNAL_ORIGIN = `http://127.0.0.1:${EXTERNAL_PORT}`

const ICON = readFileSync(
  new URL("../../public/icons/icon-48.png", import.meta.url)
)

const STORAGE = `<h1>支付服务部署手册</h1>
<p>本文说明 <strong>支付服务</strong> 的部署步骤，行内代码 <code>payment start</code>。</p>
<h2>1. 环境准备</h2>
<ac:structured-macro ac:name="code">
  <ac:parameter ac:name="language">java</ac:parameter>
  <ac:parameter ac:name="collapse">true</ac:parameter>
  <ac:plain-text-body><![CDATA[public class Demo {
  // 条件：a < b && b > 0
  public static void main(String[] args) {
    System.out.println("hi");
  }
}]]></ac:plain-text-body>
</ac:structured-macro>
<h2>2. 配置表</h2>
<table>
  <colgroup><col style="width: 40%;" /><col style="width: 120px;" /><col /></colgroup>
  <tbody>
    <tr><th colspan="3">2026 年度配置总览</th></tr>
    <tr><th>环境</th><th>配置项</th><th>值</th></tr>
    <tr><td rowspan="2">生产</td><td>超时时间</td><td><code>3000ms</code></td></tr>
    <tr><td>重试策略</td><td>最多 3 次</td></tr>
  </tbody>
</table>
<ac:task-list>
  <ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>已完成数据库备份</ac:task-body></ac:task>
  <ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>待通知值班同学</ac:task-body></ac:task>
</ac:task-list>
<ac:structured-macro ac:name="warning"><ac:rich-text-body><p>生产部署必须双人复核。</p></ac:rich-text-body></ac:structured-macro>
<ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">3</ac:parameter></ac:structured-macro>
<p><ac:image ac:alt="架构图"><ri:attachment ri:filename="arch.png" /></ac:image></p>
<p><ac:image ac:alt="外链图"><ri:url ri:value="${EXTERNAL_ORIGIN}/pic/flow.png" /></ac:image></p>
<p><ac:image ac:alt="防盗链图"><ri:url ri:value="${EXTERNAL_ORIGIN}/pic/blocked.png" /></ac:image></p>
<p>参考资料：<ac:link><ri:page ri:content-id="1" /><ac:plain-text-link-body><![CDATA[支付服务概览]]></ac:plain-text-link-body></ac:link></p>
`

const GALLERY_STORAGE = `<h1>图集页（12 图）</h1>
${GALLERY_IMAGES.map(
  (filename) =>
    `<p><ac:image ac:alt="${filename}"><ri:attachment ri:filename="${filename}" /></ac:image></p>`
).join("\n")}
`

function createLog() {
  const entries = []
  return {
    push(port, path) {
      entries.push({ port, path, at: Date.now() })
    },
    json() {
      return JSON.stringify({ entries })
    },
    reset() {
      entries.length = 0
    }
  }
}

const log = createLog()
/** 断图演练开关：POST /__mode {missingImage:true} 后附件图变 404。 */
const mode = { missingImage: false }

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks)))
  })
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  })
  res.end(body)
}

function sendHtml(res, html) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store"
  })
  res.end(html)
}

/* ------------------------------- 假 Confluence ------------------------------ */

const confluence = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${CONFLUENCE_PORT}`)
  log.push("confluence", url.pathname)
  const origin = `http://127.0.0.1:${CONFLUENCE_PORT}`

  if (url.pathname === "/__log")
    return sendJson(res, 200, JSON.parse(log.json()))
  if (url.pathname === "/__reset") {
    log.reset()
    mode.missingImage = false
    return sendJson(res, 200, { ok: true })
  }
  if (url.pathname === "/__mode" && req.method === "POST") {
    const body = JSON.parse((await readBody(req)).toString() || "{}")
    Object.assign(mode, body)
    return sendJson(res, 200, mode)
  }

  if (url.pathname === "/") {
    return sendHtml(
      res,
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
       <meta name="ajs-page-id" content="${PAGE_ID}">
       <meta name="ajs-context-path" content="">
       <title>支付服务部署手册</title></head>
       <body><div id="main-content"><h1 id="title-text">支付服务部署手册</h1>
       <p>夹具页：仅供插件手测。</p></div></body></html>`
    )
  }

  if (url.pathname === `/rest/api/content/${GALLERY_PAGE_ID}`) {
    return sendJson(res, 200, {
      id: GALLERY_PAGE_ID,
      title: "图集页（12 图）",
      body: {
        storage: { value: GALLERY_STORAGE, representation: "storage" }
      },
      version: { number: 1 },
      _links: {
        base: origin,
        webui: `/pages/viewpage.action?pageId=${GALLERY_PAGE_ID}`
      }
    })
  }

  if (url.pathname === `/rest/api/content/${PAGE_ID}`) {
    return sendJson(res, 200, {
      id: PAGE_ID,
      title: "支付服务部署手册",
      body: { storage: { value: STORAGE, representation: "storage" } },
      version: { number: 3 },
      _links: {
        base: origin,
        webui: `/pages/viewpage.action?pageId=${PAGE_ID}`
      }
    })
  }

  if (
    url.pathname === `/rest/api/content/${GALLERY_PAGE_ID}/child/attachment`
  ) {
    return sendJson(res, 200, {
      results: GALLERY_IMAGES.map((title) => ({
        title,
        metadata: { mediaType: "image/png" },
        _links: {
          base: origin,
          download: `/download/attachments/${GALLERY_PAGE_ID}/${title}`
        }
      })),
      _links: { base: origin }
    })
  }

  if (url.pathname === `/rest/api/content/${PAGE_ID}/child/attachment`) {
    return sendJson(res, 200, {
      results: [
        {
          title: "arch.png",
          metadata: { mediaType: "image/png" },
          _links: {
            base: origin,
            download: `/download/attachments/${PAGE_ID}/arch.png`
          }
        },
        {
          title: "runbook.pdf",
          metadata: { mediaType: "application/pdf" },
          _links: {
            base: origin,
            download: `/download/attachments/${PAGE_ID}/runbook.pdf`
          }
        }
      ],
      _links: { base: origin }
    })
  }

  if (url.pathname === "/rest/api/content") {
    return sendJson(res, 200, { results: [], size: 0 })
  }

  if (
    GALLERY_IMAGES.some(
      (filename) =>
        url.pathname === `/download/attachments/${GALLERY_PAGE_ID}/${filename}`
    )
  ) {
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": ICON.length
    })
    return res.end(ICON)
  }

  if (url.pathname === `/download/attachments/${PAGE_ID}/arch.png`) {
    if (mode.missingImage) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      return res.end("missing")
    }
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": ICON.length
    })
    return res.end(ICON)
  }

  if (url.pathname === `/download/attachments/${PAGE_ID}/arch.svg`) {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#0052cc"/></svg>'
    res.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Length": Buffer.byteLength(svg)
    })
    return res.end(svg)
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
  res.end("not found")
})

/* --------------------------------- 假 ciki --------------------------------- */

const pages = new Map()
const files = new Map()

// 空间替身：默认空间在前（真实接口也这么排序），第二项用来验「换空间后父级跟着换」。
// id 是整数（ciki 升级后的真实契约）：插件把数字当不透明值透传成十进制字符串。
const SPACES = [
  { id: 1, slug: "default", name: "默认空间" },
  { id: 2, slug: "dev", name: "研发空间" }
]
const DEFAULT_SPACE_ID = 1
const PARENTS_BY_SPACE = {
  1: [
    { id: 101, title: "团队知识库", parentId: null },
    { id: 102, title: "后端", parentId: 101 }
  ],
  2: [{ id: 103, title: "研发文档", parentId: null }]
}
/** 页面 id 也照真实契约自增（整数），不再用 UUID。 */
let nextPageId = 1001
/** 本次进程里收到的导入调用（供测试核对落点，不透出 contentJson）。 */
const imports = []
/** 最后一次写入页的标题与 contentJson（供测试核对图片落点）。 */
let lastPage = null

/** 缺省与空串都落默认空间（与后端契约一致）；不认识的空间一律拒绝。 */
function resolveSpace(value) {
  const raw =
    typeof value === "number"
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : ""
  const candidate = raw || String(DEFAULT_SPACE_ID)
  const hit = SPACES.find((space) => String(space.id) === candidate)
  return hit ? String(hit.id) : null
}

function recordImport(path, spaceId, title) {
  imports.push({ path, spaceId, title: title || "" })
}

const bridgeTestHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>补抓桥测试页（夹具）</title></head><body>
<h1>补抓桥测试页（夹具）</h1>
<p>页面扮演 ciki 编辑页：发 hello{preselectSources}，收 captured 并记在下面。</p>
<pre id="log" data-state="waiting"></pre>
<script>
  const log = document.getElementById("log");
  const lines = [];
  const render = (state) => { log.textContent = lines.join("\\n"); log.dataset.state = state; };
  render("waiting");
  window.addEventListener("ciki:image-bridge:captured", (event) => {
    const detail = event.detail || {};
    lines.push("captured " + (detail.src || "") + " " + (detail.filename || "") + " " + String(detail.dataUrl || "").slice(0, 30) + "…");
    render("captured");
    fetch("/__captured", { method: "POST", body: JSON.stringify({ ...detail, dataUrlLength: String(detail.dataUrl || "").length }) });
  });
  window.addEventListener("ciki:image-bridge:plugin-hello", () => {
    lines.push("plugin-hello");
    const sources = new URLSearchParams(location.search).getAll("src");
    if (sources.length) {
      window.dispatchEvent(new CustomEvent("ciki:image-bridge:hello", { detail: { sources } }));
    }
    render("hello-sent");
  });
</script>
</body></html>`

const ciki = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${CIKI_PORT}`)
  log.push("ciki", url.pathname)

  if (url.pathname === "/__log")
    return sendJson(res, 200, JSON.parse(log.json()))
  if (url.pathname === "/__imports") return sendJson(res, 200, imports)
  if (url.pathname === "/__page-content")
    return sendJson(res, 200, lastPage ?? {})
  if (url.pathname === "/__reset") {
    log.reset()
    pages.clear()
    imports.length = 0
    lastPage = null
    return sendJson(res, 200, { ok: true })
  }
  if (url.pathname === "/__captured") {
    const body = await readBody(req)
    console.log("[fixture] captured:", String(body).slice(0, 400))
    return sendJson(res, 200, { ok: true })
  }
  if (url.pathname === "/bridge-test") return sendHtml(res, bridgeTestHtml)

  if (url.pathname.startsWith("/api/import/")) {
    const auth = req.headers.authorization || ""
    if (auth !== `Bearer ${TOKEN}`) {
      return sendJson(res, 401, { error: "Unauthorized" })
    }
  }

  if (url.pathname === "/api/import/spaces") {
    return sendJson(res, 200, SPACES)
  }

  if (url.pathname === "/api/import/parents") {
    const spaceId = resolveSpace(url.searchParams.get("space_id"))
    recordImport("parents", spaceId || "", "")
    if (!spaceId) {
      return sendJson(res, 403, {
        error: "Space forbidden",
        code: "SPACE_FORBIDDEN"
      })
    }
    return sendJson(res, 200, PARENTS_BY_SPACE[spaceId])
  }

  if (url.pathname === "/api/import/check" && req.method === "POST") {
    const body = JSON.parse((await readBody(req)).toString() || "{}")
    const spaceId = resolveSpace(body.space_id)
    recordImport("check", spaceId || "", body.title)
    if (!spaceId) {
      return sendJson(res, 403, {
        error: "Space forbidden",
        code: "SPACE_FORBIDDEN"
      })
    }
    const key = `${spaceId}::${body.parentId ?? "root"}::${body.title}`
    const hit = pages.get(key)
    return sendJson(
      res,
      200,
      hit ? { exists: true, pageId: hit.id } : { exists: false }
    )
  }

  if (url.pathname === "/api/import/files" && req.method === "POST") {
    const bytes = await readBody(req)
    if (!bytes.length) return sendJson(res, 400, { error: "empty" })
    const rawHead = bytes.subarray(0, 512).toString("utf8")
    const isSvg =
      /Content-Type:\s*image\/svg\+xml/i.test(rawHead) ||
      /filename="[^"]+\.svg"/i.test(rawHead)
    const SVG_LIMIT = 2 * 1024 * 1024
    if (isSvg && bytes.length > SVG_LIMIT) {
      return sendJson(res, 413, {
        error: "SVG file exceeds 2MB limit",
        code: "FILE_TOO_LARGE",
        limitBytes: SVG_LIMIT
      })
    }
    const id = randomUUID()
    const ext = isSvg ? "svg" : "png"
    const contentType = isSvg ? "image/svg+xml" : "image/png"
    const key = `imports/${id}.${ext}`
    const fileUrl = `/api/files/${key}`
    files.set(id, { bytes, contentType })
    return sendJson(res, 201, {
      key,
      url: fileUrl,
      contentType,
      size: bytes.length
    })
  }

  if (url.pathname === "/api/import/pages" && req.method === "POST") {
    const body = JSON.parse((await readBody(req)).toString() || "{}")
    if (!body.title || !body.contentJson) {
      return sendJson(res, 400, { error: "title/contentJson required" })
    }
    const spaceId = resolveSpace(body.space_id)
    recordImport("pages", spaceId || "", body.title)
    if (!spaceId) {
      return sendJson(res, 403, {
        error: "Space forbidden",
        code: "SPACE_FORBIDDEN"
      })
    }
    const key = `${spaceId}::${body.parentId ?? "root"}::${body.title}`
    const existing = pages.get(key)
    const id =
      existing && body.conflict === "update" ? existing.id : nextPageId++
    pages.set(key, { id, body })
    lastPage = {
      pageId: id,
      title: body.title,
      contentJson: body.contentJson
    }
    console.log(
      `[fixture] import/pages space=${spaceId} conflict=${body.conflict} bytes=${body.contentJson.length} pageId=${id}`
    )
    // 真实后端回的是根相对路径（/p/<id>），夹具也照这个口径，别把前端的补全掩盖掉
    return sendJson(res, existing && body.conflict === "update" ? 200 : 201, {
      pageId: id,
      url: `/p/${id}`
    })
  }

  if (url.pathname.startsWith("/api/files/")) {
    // 平铺（存量）与 `<pages|imports>/<uuid>.<png|svg>`（新前缀）两种形态都收
    const id = url.pathname
      .replace("/api/files/", "")
      .replace(/^(?:pages|imports)\//, "")
      .replace(/\.(?:png|svg)$/, "")
    const entry = files.get(id)
    if (!entry) return sendJson(res, 404, { error: "not found" })
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Content-Length": entry.bytes.length
    })
    return res.end(entry.bytes)
  }

  if (url.pathname === `/download/attachments/${PAGE_ID}/arch.svg`) {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#0052cc"/></svg>'
    res.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Length": Buffer.byteLength(svg)
    })
    return res.end(svg)
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
  res.end("not found")
})

/* --------------------------------- 假图床 --------------------------------- */

const external = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${EXTERNAL_PORT}`)
  log.push("external", url.pathname)

  if (url.pathname === "/__log")
    return sendJson(res, 200, JSON.parse(log.json()))

  // 可以正常转存的一张
  if (url.pathname === "/pic/flow.png") {
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": ICON.length
    })
    return res.end(ICON)
  }

  // 防盗链：403 时插件应只算这张失败、正文保留原地址
  if (url.pathname === "/pic/blocked.png") {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" })
    return res.end("hotlink blocked")
  }

  // 登录失效：200 但回的是登录页（不是图片）
  if (url.pathname === "/pic/login.png") {
    return sendHtml(
      res,
      '<!doctype html><html><body><form id="login">请先登录</form></body></html>'
    )
  }

  // 慢响应：给超时分支的手测用（测试里用短 timeoutMs 验）
  if (url.pathname === "/pic/slow.png") {
    setTimeout(() => {
      if (res.writableEnded) return
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": ICON.length
      })
      res.end(ICON)
    }, 3000)
    return
  }

  if (url.pathname === `/download/attachments/${PAGE_ID}/arch.svg`) {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#0052cc"/></svg>'
    res.writeHead(200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Length": Buffer.byteLength(svg)
    })
    return res.end(svg)
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
  res.end("not found")
})

confluence.listen(CONFLUENCE_PORT, "127.0.0.1", () => {
  console.log(`[fixture] 假 Confluence: http://127.0.0.1:${CONFLUENCE_PORT}/`)
})
ciki.listen(CIKI_PORT, "127.0.0.1", () => {
  console.log(`[fixture] 假 ciki: http://127.0.0.1:${CIKI_PORT}/`)
  console.log(
    `[fixture] 补抓桥测试页: http://127.0.0.1:${CIKI_PORT}/bridge-test`
  )
  console.log(`[fixture] 令牌: ${TOKEN}`)
})
external.listen(EXTERNAL_PORT, "127.0.0.1", () => {
  console.log(`[fixture] 假图床（站外）: ${EXTERNAL_ORIGIN}/`)
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    confluence.close()
    ciki.close()
    external.close()
    process.exit(0)
  })
}
