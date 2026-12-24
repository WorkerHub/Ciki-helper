import { describe, expect, it } from "vitest"
import { cleanConfluenceHtml } from "./cleaner"
import {
  capturePageDom,
  normalizeConfluenceImageUrl,
  parseDomHtml,
  renderDom
} from "./dom"
import { htmlToTiptapDoc } from "./schema"
import type { ImageOutcome } from "./storage"
import { applyColWidthsFromColgroup } from "./table-columns"

const CONFLUENCE = "https://wiki.domain.com"
const PAGE_URL = "https://wiki.domain.com/pages/viewpage.action?pageId=46583618"
const UPLOADED = "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.png"

/** 模拟 Confluence 7.2.0 Server/DC 渲染页 DOM。 */
const CONFLUENCE_7_2_HTML = `
<div class="toc-macro client-side-toc-macro"><ul><li>目录项</li></ul><img src="/download/attachments/46583618/toc-hidden.png"></div>
<p>概述：<span style="color: rgb(222, 53, 11);">红字重点</span> <img class="emoticon emoticon-tick" data-emoticon-name="tick" src="/s/abc/_/images/icons/emoticons/check.png" alt="(tick)"></p>
<div class="code panel pdl">
  <div class="codeHeader panelHeader pdl">
    <span class="collapse-source expand-control"><span class="expand-control-icon icon">&nbsp;</span><span class="expand-control-text">展开源码</span></span>
  </div>
  <div class="codeContent panelContent pdl">
    <pre class="syntaxhighlighter-pre" data-syntaxhighlighter-params="brush: java; gutter: true; theme: Confluence; collapse: true">public class Demo {
  // a &lt; b &amp;&amp; b &gt; 0
}</pre>
  </div>
</div>
<div class="code panel pdl">
  <div class="codeContent panelContent pdl">
    <div class="syntaxhighlighter sql collapsed">
      <table><tbody><tr>
        <td class="gutter"><div class="line number1">1</div></td>
        <td class="code"><div class="line"><code class="sql keyword">SELECT</code> 1;</div></td>
      </tr></tbody></table>
    </div>
  </div>
</div>
<div class="expand-container">
  <div class="expand-control"><span class="expand-control-icon icon"></span><span class="expand-control-text">回滚步骤</span></div>
  <div class="expand-content expand-hidden"><p>先摘流量再回退版本。</p></div>
</div>
<div class="confluence-information-macro confluence-information-macro-warning">
  <span class="aui-icon aui-icon-small aui-iconfont-error confluence-information-macro-icon"></span>
  <div class="confluence-information-macro-body"><p>变更需双人复核。</p></div>
</div>
<ul class="inline-task-list">
  <li data-inline-task-id="1" class="checked">已完成备份</li>
  <li data-inline-task-id="2">待通知值班</li>
</ul>
<p>
  <span class="confluence-embedded-file-wrapper">
    <img class="confluence-embedded-image confluence-thumbnail"
         src="/download/thumbnails/46583618/arch.png?version=1&amp;api=v2"
         data-image-src="/download/attachments/46583618/arch.png?version=1&amp;api=v2"
         data-linked-resource-default-alias="arch.png"
         alt="架构图">
  </span>
</p>
<p>
  <img class="confluence-embedded-image confluence-thumbnail"
       src="/download/thumbnails/46583618/thumb-only.jpg?version=2"
       alt="仅缩略图">
</p>
<p><img src="https://cdn.example.com/pic/flow.png" alt="站外图"></p>
<p><img src="/s/abc/_/images/icons/bullet_blue.gif" alt="icon"></p>
<p>参考 <a href="/pages/viewpage.action?pageId=100">上一篇</a> 与附件 <a class="confluence-embedded-file" href="/download/attachments/46583618/runbook.pdf" data-linked-resource-default-alias="runbook.pdf">部署手册</a>。</p>
`

function convertDom(html: string, outcomes: [number, ImageOutcome][] = []) {
  const prepared = parseDomHtml(html, PAGE_URL, CONFLUENCE)
  const rendered = renderDom(prepared, new Map(outcomes))
  const cleaned = applyColWidthsFromColgroup(cleanConfluenceHtml(rendered.html))
  return {
    prepared,
    rendered,
    cleaned,
    doc: htmlToTiptapDoc(cleaned)
  }
}

function nodesOfType(node: unknown, type: string): any[] {
  const found: any[] = []
  const visit = (current: any) => {
    if (!current || typeof current !== "object") return
    if (current.type === type) found.push(current)
    for (const child of current.content ?? []) visit(child)
  }
  visit(node)
  return found
}

describe("Confluence 7.2 渲染页 DOM 提取", () => {
  it("capturePageDom 提取标题与 #main-content 正文，剥离插件按钮", () => {
    const doc = new DOMParser().parseFromString(
      `<!doctype html><html><head><title>fallback</title></head><body>
        <h1 id="title-text">发布说明<button id="ciki-import-button">Ciki</button></h1>
        <div id="main-content" class="wiki-content"><p>正文段落</p></div>
      </body></html>`,
      "text/html"
    )
    const captured = capturePageDom(doc, PAGE_URL)
    expect(captured).toMatchObject({
      title: "发布说明",
      pageUrl: PAGE_URL
    })
    expect(captured?.html).toContain("正文段落")
    expect(captured?.html).not.toContain("ciki-import-button")
  })

  it("缩略图地址自动归一为原图 /download/attachments/ 路径", () => {
    expect(
      normalizeConfluenceImageUrl(
        "https://wiki.domain.com/download/thumbnails/46583618/a.png?v=1",
        CONFLUENCE
      )
    ).toBe("https://wiki.domain.com/download/attachments/46583618/a.png?v=1")
    expect(
      normalizeConfluenceImageUrl(
        "https://cdn.example.com/download/thumbnails/1/a.png",
        CONFLUENCE
      )
    ).toBe("https://cdn.example.com/download/thumbnails/1/a.png")
  })

  it("丢弃导航宏且不收集其中的图片，表情转文字、忽略 UI 图标", () => {
    const { prepared, doc } = convertDom(CONFLUENCE_7_2_HTML, [
      [0, { status: "uploaded", url: UPLOADED, filename: "arch.png" }],
      [1, { status: "uploaded", url: UPLOADED, filename: "thumb-only.jpg" }],
      [
        2,
        {
          status: "failed",
          filename: "flow.png",
          downloadUrl: "https://cdn.example.com/pic/flow.png",
          reason: "HTTP 403"
        }
      ]
    ])

    expect(prepared.droppedMacros).toEqual(["toc"])
    expect(prepared.refs).toEqual([
      {
        index: 0,
        kind: "attachment",
        filename: "arch.png",
        url: "https://wiki.domain.com/download/attachments/46583618/arch.png?version=1&api=v2",
        alt: "架构图"
      },
      {
        index: 1,
        kind: "attachment",
        filename: "thumb-only.jpg",
        url: "https://wiki.domain.com/download/attachments/46583618/thumb-only.jpg?version=2",
        alt: "仅缩略图"
      },
      {
        index: 2,
        kind: "external",
        filename: "flow.png",
        url: "https://cdn.example.com/pic/flow.png",
        alt: "站外图"
      }
    ])

    const json = JSON.stringify(doc)
    expect(json).toContain("✅")
    expect(json).not.toContain("目录项")
    expect(json).not.toContain("bullet_blue")
    expect(json).not.toContain("展开源码")
  })

  it("代码块保留折叠态与语言（含 pre 与 SyntaxHighlighter 表格两种形态）", () => {
    const { doc } = convertDom(CONFLUENCE_7_2_HTML)
    const blocks = nodesOfType(doc, "codeBlock")
    expect(blocks).toHaveLength(2)
    expect(blocks[0].attrs).toEqual({ language: "java", collapsed: true })
    expect(blocks[1].attrs).toEqual({ language: "sql", collapsed: true })
  })

  it("expand 宏平铺标题与隐藏正文，面板、任务、颜色、链接与非图片附件均保留", () => {
    const { doc, rendered } = convertDom(CONFLUENCE_7_2_HTML)
    const json = JSON.stringify(doc)
    expect(json).toContain("回滚步骤")
    expect(json).toContain("先摘流量再回退版本。")
    expect(json).toContain("变更需双人复核。")
    expect(json).toContain("#de350b")
    expect(json).toContain(
      "https://wiki.domain.com/pages/viewpage.action?pageId=100"
    )
    expect(
      nodesOfType(doc, "taskItem").map((item) => item.attrs.checked)
    ).toEqual([true, false])
    expect(rendered.attachmentLinks).toEqual([
      {
        filename: "runbook.pdf",
        url: "https://wiki.domain.com/download/attachments/46583618/runbook.pdf"
      }
    ])
  })

  it("支持独立内联 <svg> 图表与 data:image/svg+xml <img> 归一为 base64 待上传，忽略小 UI 图标", () => {
    const html = `
      <p><button><svg width="16" height="16"><path d="M0 0"/></svg></button></p>
      <div class="mermaid">
        <svg viewBox="0 0 200 100"><title>架构流程</title><rect width="200" height="100"/></svg>
      </div>
      <p><img src="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Ccircle%20r%3D%225%22%2F%3E%3C%2Fsvg%3E" alt="内联矢量图"></p>
    `
    const uploadedSvg =
      "/api/files/imports/0f3c1a2b-4d5e-4f60-8a9b-0c1d2e3f4a5b.svg"
    const { prepared, doc } = convertDom(html, [
      [
        0,
        { status: "uploaded", url: uploadedSvg, filename: "inline-svg-1.svg" }
      ],
      [1, { status: "uploaded", url: uploadedSvg, filename: "diagram-2.svg" }]
    ])

    expect(prepared.refs).toHaveLength(2)
    expect(prepared.refs[0].inlineData?.contentType).toBe("image/svg+xml")
    expect(
      prepared.refs[0].inlineData?.dataUrl.startsWith(
        "data:image/svg+xml;base64,"
      )
    ).toBe(true)
    expect(prepared.refs[1].alt).toBe("架构流程")
    expect(prepared.refs[1].inlineData?.contentType).toBe("image/svg+xml")
    expect(
      prepared.refs[1].inlineData?.dataUrl.startsWith(
        "data:image/svg+xml;base64,"
      )
    ).toBe(true)

    const images = nodesOfType(doc, "image")
    expect(images).toHaveLength(2)
    expect(images[0].attrs.src).toBe(uploadedSvg)
    expect(images[1].attrs.src).toBe(uploadedSvg)
  })

  it("DOM 模式下 SyntaxHighlighter 带 sh-confluence 与 .toolbar > ? 时正确识别语言且不残留 ?", () => {
    const html = `
      <div class="code panel pdl">
        <div class="codeContent panelContent pdl">
          <div class="syntaxhighlighter nogutter sh-confluence java">
            <div class="toolbar"><span><a class="toolbar_item command_help help">?</a></span></div>
            <table><tbody><tr>
              <td class="code"><div class="line"><code class="java keyword">System.out.println("ok");</code></div></td>
            </tr></tbody></table>
          </div>
        </div>
      </div>
    `
    const { doc, cleaned } = convertDom(html)
    const blocks = nodesOfType(doc, "codeBlock")
    expect(blocks).toHaveLength(1)
    expect(blocks[0].attrs).toEqual({ language: "java", collapsed: false })
    expect(cleaned).not.toContain("?")
    expect(JSON.stringify(doc)).not.toContain("sh-confluence")
    expect(JSON.stringify(doc)).not.toContain('"text":"?"')
  })

  it("区分原图与缩略图：原图标 preferCache=true，缩略图不走缓存而归一为原图下载地址", () => {
    const html = `
      <p><img class="confluence-embedded-image"
              src="/download/attachments/46583618/original.png?version=1"
              data-image-src="/download/attachments/46583618/original.png?version=1"
              data-linked-resource-default-alias="original.png"
              alt="原图"></p>
      <p><img class="confluence-embedded-image confluence-thumbnail"
              src="/download/thumbnails/46583618/thumb.png?version=1"
              data-image-src="/download/attachments/46583618/thumb.png?version=1"
              data-linked-resource-default-alias="thumb.png"
              alt="缩略图"></p>
    `
    const { prepared } = convertDom(html)
    expect(prepared.refs).toEqual([
      {
        index: 0,
        kind: "attachment",
        filename: "original.png",
        url: "https://wiki.domain.com/download/attachments/46583618/original.png?version=1",
        loadedUrl:
          "https://wiki.domain.com/download/attachments/46583618/original.png?version=1",
        preferCache: true,
        alt: "原图"
      },
      {
        index: 1,
        kind: "attachment",
        filename: "thumb.png",
        url: "https://wiki.domain.com/download/attachments/46583618/thumb.png?version=1",
        alt: "缩略图"
      }
    ])
  })
})
