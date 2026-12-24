import { describe, expect, it } from "vitest"
import {
  baseMimeType,
  isAcceptedImageType,
  MAX_IMAGE_BYTES,
  MAX_SVG_BYTES,
  maxImageBytesFor,
  normalizeImageType
} from "./image-type"

describe("图片 MIME 归一", () => {
  it("剥掉 ;charset= 之类的参数（含 svg）", () => {
    expect(normalizeImageType("image/png;charset=UTF-8")).toBe("image/png")
    expect(normalizeImageType("IMAGE/PNG; charset=utf-8")).toBe("image/png")
    expect(normalizeImageType("image/svg+xml; charset=utf-8")).toBe(
      "image/svg+xml"
    )
  })

  it("非标准别名归到标准 MIME（image/jpg、image/svg）", () => {
    expect(normalizeImageType("image/jpg")).toBe("image/jpeg")
    expect(normalizeImageType("image/svg")).toBe("image/svg+xml")
  })

  it("ciki 不收的格式归一为空（bmp 不进图床）", () => {
    expect(normalizeImageType("image/bmp")).toBe("")
  })

  it("缺头或缺省类型时按扩展名兜底（含 .svg）", () => {
    expect(normalizeImageType("", "diagram.png")).toBe("image/png")
    expect(normalizeImageType("application/octet-stream", "photo.JPG")).toBe(
      "image/jpeg"
    )
    expect(normalizeImageType(null, "动画.webp")).toBe("image/webp")
    expect(normalizeImageType("application/octet-stream", "arch.SVG")).toBe(
      "image/svg+xml"
    )
  })

  it("头与扩展名都认不出来就给空串，让调用方自己决定", () => {
    expect(normalizeImageType("application/octet-stream", "attachment")).toBe(
      ""
    )
    expect(normalizeImageType(undefined, "notes.txt")).toBe("")
  })

  it("baseMimeType 只做去参数与转小写", () => {
    expect(baseMimeType("Application/Octet-Stream; foo=bar")).toBe(
      "application/octet-stream"
    )
    expect(baseMimeType("")).toBe("")
  })

  it("isAcceptedImageType 只认 ciki 白名单里的五个", () => {
    expect(isAcceptedImageType("image/png")).toBe(true)
    expect(isAcceptedImageType("image/webp")).toBe(true)
    expect(isAcceptedImageType("image/svg+xml")).toBe(true)
    expect(isAcceptedImageType("image/jpg")).toBe(false)
    expect(isAcceptedImageType("image/svg")).toBe(false)
    expect(isAcceptedImageType("image/png;charset=UTF-8")).toBe(false)
  })

  it("SVG 体积上限为 2 MiB，其余栅格图为 20 MiB", () => {
    expect(maxImageBytesFor("image/svg+xml")).toBe(MAX_SVG_BYTES)
    expect(MAX_SVG_BYTES).toBe(2_097_152)
    expect(maxImageBytesFor("image/png")).toBe(MAX_IMAGE_BYTES)
  })
})
