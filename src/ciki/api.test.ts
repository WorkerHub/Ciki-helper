import { afterEach, describe, expect, it, vi } from "vitest"
import { cikiPageUrl, ImportApi } from "./api"

const CIKI = "https://ciki.example.com"

interface Call {
  url: string
  init?: RequestInit
}

/** 把 fetch 换成固定响应，同时记下每次请求的地址与 body。 */
function stubFetch(make: () => Response): Call[] {
  const calls: Call[] = []
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return make()
  })
  return calls
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  })
}

function bodyOf(call: Call): Record<string, unknown> {
  return JSON.parse(String(call.init?.body ?? "{}"))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("ciki 页面地址补全", () => {
  const ciki = "https://ciki.example.com"

  it("后端回的根相对路径拼到 ciki 地址上", () => {
    expect(cikiPageUrl(ciki, "/p/abc")).toBe("https://ciki.example.com/p/abc")
  })

  it("ciki 地址带尾斜杠也不出现双斜杠", () => {
    expect(cikiPageUrl("https://ciki.example.com/", "/p/abc")).toBe(
      "https://ciki.example.com/p/abc"
    )
  })

  it("没有前导斜杠的相对路径也能拼", () => {
    expect(cikiPageUrl(ciki, "p/abc")).toBe("https://ciki.example.com/p/abc")
  })

  it("绝对地址原样返回（夹具与自建反代可能回全地址）", () => {
    expect(cikiPageUrl(ciki, "http://127.0.0.1:8812/p/abc")).toBe(
      "http://127.0.0.1:8812/p/abc"
    )
  })

  it("接口没给 url 时按 pageId 兜底", () => {
    expect(cikiPageUrl(ciki, "", "abc")).toBe("https://ciki.example.com/p/abc")
    expect(cikiPageUrl(ciki, undefined, "abc")).toBe(
      "https://ciki.example.com/p/abc"
    )
  })

  it("既没 url 也没 pageId 时给空串，不造无效链接", () => {
    expect(cikiPageUrl(ciki, "", "")).toBe("")
  })
})

describe("导入接口的空间参数（契约：space_id）", () => {
  it("整数 id（ciki 升级后）读成十进制字符串，一条都不丢", async () => {
    stubFetch(() =>
      jsonResponse([
        { id: 1, slug: "default", name: "默认空间" },
        { id: 2, slug: "dev", name: "研发空间" },
        { id: 3, slug: "bare" }
      ])
    )
    const spaces = await new ImportApi(CIKI, "t").spaces()
    expect(spaces).toEqual([
      { id: "1", name: "默认空间" },
      { id: "2", name: "研发空间" },
      { id: "3", name: "3" }
    ])
  })

  it("字符串 id（老版本 ciki）仍然照旧，name 缺失时用 id 兜底", async () => {
    stubFetch(() =>
      jsonResponse([
        { id: "space-default", name: "默认空间" },
        { id: "space-dev", name: "研发空间" },
        { id: "space-bare" }
      ])
    )
    const spaces = await new ImportApi(CIKI, "t").spaces()
    expect(spaces).toEqual([
      { id: "space-default", name: "默认空间" },
      { id: "space-dev", name: "研发空间" },
      { id: "space-bare", name: "space-bare" }
    ])
  })

  it("有条目的 id 读不出来时报结构不符，不静默丢成空列表", async () => {
    stubFetch(() =>
      jsonResponse([{ id: 1, name: "默认空间" }, { name: "没有 id" }])
    )
    await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
      code: "BAD_RESPONSE",
      message: "/api/import/spaces 里有条目的 id 读不出来"
    })
  })

  it("0 / 负数 / 对象形式的 id 也不算数", async () => {
    for (const id of [0, -3, { value: 1 }, ""]) {
      stubFetch(() => jsonResponse([{ id, name: "坏条目" }]))
      await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
        code: "BAD_RESPONSE"
      })
    }
  })

  it("parents() 把整数 id 与整数 parentId 都读成字符串，根页仍是 null", async () => {
    stubFetch(() =>
      jsonResponse([
        { id: 12, title: "团队知识库", parentId: null },
        { id: 13, title: "后端", parentId: 12 }
      ])
    )
    const parents = await new ImportApi(CIKI, "t").parents("1")
    expect(parents).toEqual([
      { id: "12", title: "团队知识库", parentId: null },
      { id: "13", title: "后端", parentId: "12" }
    ])
  })

  it("parents() 带空间时拼查询参数，不带时保持老地址", async () => {
    const calls = stubFetch(() => jsonResponse([]))
    const api = new ImportApi(`${CIKI}/`, "t")
    await api.parents("space-dev")
    await api.parents()
    expect(calls[0].url).toBe(`${CIKI}/api/import/parents?space_id=space-dev`)
    expect(calls[1].url).toBe(`${CIKI}/api/import/parents`)
    expect(calls[0].init?.credentials).toBe("omit")
  })

  it("check() 与 createPage() 的请求体都带 space_id", async () => {
    const calls = stubFetch(() => jsonResponse({ exists: false }))
    const api = new ImportApi(CIKI, "t")
    await api.check("标题", null, "space-dev")
    expect(calls[0].url).toBe(`${CIKI}/api/import/check`)
    expect(bodyOf(calls[0])).toEqual({
      title: "标题",
      parentId: null,
      space_id: "space-dev"
    })

    const created = stubFetch(() => jsonResponse({ pageId: "p1" }))
    await api.createPage({
      title: "标题",
      spaceId: "space-dev",
      parentId: "p-root",
      contentJson: "{}",
      conflict: "create_copy"
    })
    expect(bodyOf(created[0])).toMatchObject({
      space_id: "space-dev",
      parentId: "p-root",
      conflict: "create_copy"
    })
  })

  it("整数 id 透传：服务端回的数字 parentId 解析后原样发回去，仍是十进制字符串", async () => {
    // 先按服务端口径收一份父级（id 与 parentId 都是 JSON 数字）
    const parentsCalls = stubFetch(() =>
      jsonResponse([
        { id: 12, title: "团队知识库", parentId: null },
        { id: 13, title: "后端", parentId: 12 }
      ])
    )
    const parents = await new ImportApi(CIKI, "t").parents("1")
    expect(parentsCalls[0].url).toBe(`${CIKI}/api/import/parents?space_id=1`)
    expect(parents.map((item) => [item.id, item.parentId])).toEqual([
      ["12", null],
      ["13", "12"]
    ])

    // 把从接口收到的数字 parentId 发回去：body 里是 "12" 而不是数字
    const calls = stubFetch(() => jsonResponse({ exists: false }))
    const parentId = parents.at(1)?.parentId ?? null
    expect(parentId).toBe("12")
    await new ImportApi(CIKI, "t").check("标题", parentId, "1")
    expect(bodyOf(calls[0])).toEqual({
      title: "标题",
      parentId: "12",
      space_id: "1"
    })
  })

  it("check() 把整数 pageId 读成字符串，否则同名页识别失效", async () => {
    stubFetch(() => jsonResponse({ exists: true, pageId: 42 }))
    await expect(
      new ImportApi(CIKI, "t").check("标题", null, "1")
    ).resolves.toEqual({ exists: true, pageId: "42" })
  })

  it("createPage() 把整数 pageId/url 读成字符串（服务端已写入，不能报错再去重试）", async () => {
    stubFetch(() => jsonResponse({ pageId: 7, url: "/p/7" }, 201))
    await expect(
      new ImportApi(CIKI, "t").createPage({
        title: "标题",
        spaceId: "1",
        parentId: null,
        contentJson: "{}",
        conflict: "create_copy"
      })
    ).resolves.toEqual({ pageId: "7", url: "/p/7" })
  })

  it("createPage() 真没回 pageId 时才算结构不符", async () => {
    stubFetch(() => jsonResponse({ url: "/p/7" }, 201))
    await expect(
      new ImportApi(CIKI, "t").createPage({
        title: "标题",
        spaceId: "1",
        parentId: null,
        contentJson: "{}",
        conflict: "create_copy"
      })
    ).rejects.toMatchObject({ code: "BAD_RESPONSE" })
  })

  it("403 SPACE_FORBIDDEN 走空间错误码与可操作文案", async () => {
    stubFetch(() =>
      jsonResponse({ error: "Space forbidden", code: "SPACE_FORBIDDEN" }, 403)
    )
    await expect(
      new ImportApi(CIKI, "t").check("标题", null, "space-secret")
    ).rejects.toMatchObject({
      code: "SPACE_FORBIDDEN",
      status: 403,
      title: "没有这个空间的写入权限"
    })
  })

  it("409 SPACE_MISMATCH 归到空间不一致错误", async () => {
    stubFetch(() =>
      jsonResponse({ error: "Space mismatch", code: "SPACE_MISMATCH" }, 409)
    )
    await expect(
      new ImportApi(CIKI, "t").createPage({
        title: "标题",
        spaceId: "space-dev",
        parentId: "p-root",
        contentJson: "{}",
        conflict: "create_copy"
      })
    ).rejects.toMatchObject({
      code: "SPACE_MISMATCH",
      status: 409,
      title: "父页不在所选空间",
      hint: "关掉弹窗重新剪藏一次，让空间与父级重新读一遍。"
    })
  })

  it("409 DEFAULT_SPACE_MISSING 提示先升级数据库", async () => {
    stubFetch(() =>
      jsonResponse(
        { error: "Default space missing", code: "DEFAULT_SPACE_MISSING" },
        409
      )
    )
    await expect(
      new ImportApi(CIKI, "t").createPage({
        title: "标题",
        spaceId: "space-default",
        parentId: null,
        contentJson: "{}",
        conflict: "create_copy"
      })
    ).rejects.toMatchObject({
      code: "DEFAULT_SPACE_MISSING",
      title: "ciki 还没完成数据库升级"
    })
  })

  it("老版本 ciki 没有 /api/import/spaces 时给升级提示，不报结构不符", async () => {
    stubFetch(() => jsonResponse({ error: "Not found" }, 404))
    await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
      code: "HTTP",
      status: 404,
      title: "ciki 还没有空间接口"
    })
  })

  it("ciki 网络异常 / 限流 / 500 报错标题明确归属 ciki，不误导为源站", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("Failed to fetch")
    })
    await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
      code: "NETWORK",
      title: "连不上 ciki"
    })

    stubFetch(() => jsonResponse({ error: "Too many requests" }, 429))
    await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
      code: "RATE_LIMITED",
      title: "ciki 正在限流"
    })

    stubFetch(() => jsonResponse({ error: "Internal error" }, 500))
    await expect(new ImportApi(CIKI, "t").spaces()).rejects.toMatchObject({
      code: "HTTP",
      status: 500,
      title: "ciki 接口返回异常"
    })
  })

  it("upload() 按 multipart 字段名 file 上传 SVG 并保留文件名与 MIME", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        {
          key: "imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.svg",
          url: "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.svg",
          contentType: "image/svg+xml",
          size: 6
        },
        201
      )
    )
    const uploaded = await new ImportApi(CIKI, "t").upload(
      new Blob(["<svg/>"], { type: "image/svg+xml" }),
      "arch.svg"
    )
    expect(uploaded.url).toBe(
      "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.svg"
    )
    const body = calls[0].init?.body
    expect(body).toBeInstanceOf(FormData)
    const file = (body as FormData).get("file") as File
    expect(file.name).toBe("arch.svg")
    expect(file.type).toBe("image/svg+xml")
  })

  it("upload() 遇 429 按响应体 retryAfter（秒）等待后重试成功", async () => {
    const waits: number[] = []
    let attempt = 0
    vi.stubGlobal("fetch", async () => {
      attempt += 1
      if (attempt === 1) {
        return jsonResponse({ error: "Too many requests", retryAfter: 2 }, 429)
      }
      return jsonResponse(
        {
          url: "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.png"
        },
        201
      )
    })
    const api = new ImportApi(CIKI, "t", {
      sleep: async (ms) => {
        waits.push(ms)
      }
    })
    const uploaded = await api.upload(
      new Blob(["x"], { type: "image/png" }),
      "a.png"
    )
    expect(uploaded.url).toContain("/api/files/imports/")
    expect(attempt).toBe(2)
    expect(waits).toEqual([2000])
  })

  it("upload() 遇网络抖动与 5xx 按有限指数退避重试，400/413/401 不重试", async () => {
    const waits: number[] = []
    let attempt = 0
    vi.stubGlobal("fetch", async () => {
      attempt += 1
      if (attempt === 1) throw new Error("network reset")
      if (attempt === 2) return jsonResponse({ error: "D1 busy" }, 503)
      return jsonResponse(
        {
          url: "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.png"
        },
        201
      )
    })
    const api = new ImportApi(CIKI, "t", {
      backoffBaseMs: 500,
      sleep: async (ms) => {
        waits.push(ms)
      }
    })
    const uploaded = await api.upload(
      new Blob(["x"], { type: "image/png" }),
      "a.png"
    )
    expect(uploaded.url).toContain("/api/files/imports/")
    expect(attempt).toBe(3)
    expect(waits).toEqual([500, 1000])

    for (const status of [400, 401, 413]) {
      let calls = 0
      vi.stubGlobal("fetch", async () => {
        calls += 1
        return jsonResponse({ error: "rejected" }, status)
      })
      await expect(
        api.upload(new Blob(["x"], { type: "image/png" }), "bad.png")
      ).rejects.toBeDefined()
      expect(calls).toBe(1)
    }
  })

  it("上传超限返回 413 FILE_TOO_LARGE 时给出可读的体积上限提示", async () => {
    stubFetch(() =>
      jsonResponse(
        {
          error: "SVG exceeds 2MB",
          code: "FILE_TOO_LARGE",
          limitBytes: 2_097_152
        },
        413
      )
    )
    await expect(
      new ImportApi(CIKI, "t").upload(
        new Blob(["<svg/>"], { type: "image/svg+xml" }),
        "huge.svg"
      )
    ).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      status: 413,
      title: "文件超出 ciki 大小上限",
      message: "SVG exceeds 2MB"
    })
  })

  it("ciki 请求超时会中止并报超时错误", async () => {
    vi.stubGlobal(
      "fetch",
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          )
        })
    )
    await expect(new ImportApi(CIKI, "t", 20).spaces()).rejects.toMatchObject({
      code: "NETWORK",
      title: "请求 ciki 超时"
    })
  })

  it("upload() 完整超时不连续重试 3 次，避免断连时卡死小窗", async () => {
    let calls = 0
    vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
      calls += 1
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        )
      })
    })
    await expect(
      new ImportApi(CIKI, "t", {
        timeoutMs: 20,
        sleep: async () => undefined
      }).upload(new Blob(["x"], { type: "image/png" }), "a.png")
    ).rejects.toMatchObject({
      code: "NETWORK",
      title: "请求 ciki 超时"
    })
    expect(calls).toBe(1)
  })
})
