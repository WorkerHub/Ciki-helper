/**
 * 图片 MIME 归一 —— ciki 认五种写法：image/png、image/jpeg、image/gif、image/webp、image/svg+xml。
 *
 * Confluence 实例与前置反代常回带参数的响应头（`image/png;charset=UTF-8`、
 * `image/svg+xml; charset=utf-8`）、非标准别名（`image/jpg`、`image/svg`），
 * 或干脆回 `application/octet-stream`；原样塞进 data URL 与 contentType 会被
 * ciki 的校验判非法，图就白抓了。
 */

export const ACCEPTED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml"
] as const

/** 单张栅格图片字节上限（20 MiB）：避免超大文件拖垮 MV3 Service Worker 或撑爆消息通道。 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** SVG 单文件字节上限（2 MiB，与 ciki 服务端 limitBytes: 2097152 对齐）。 */
export const MAX_SVG_BYTES = 2 * 1024 * 1024

export type AcceptedImageType = (typeof ACCEPTED_IMAGE_TYPES)[number]

const BY_EXTENSION: Record<string, AcceptedImageType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml"
}

export function isAcceptedImageType(value: string): boolean {
  return (ACCEPTED_IMAGE_TYPES as readonly string[]).includes(value)
}

/** 按图片类型返回允许的最大字节数（SVG 2 MiB，其余栅格图 20 MiB）。 */
export function maxImageBytesFor(contentType: string): number {
  return contentType === "image/svg+xml" ? MAX_SVG_BYTES : MAX_IMAGE_BYTES
}

/**
 * 归一成 ciki 认的 MIME；认不出来就按文件扩展名兜底，都认不出返回 ""。
 * @param raw 响应头或附件元数据里的原始写法
 * @param filename 原始文件名（兜底推断用）
 */
export function normalizeImageType(
  raw: string | null | undefined,
  filename = ""
): string {
  const base = (raw ?? "").split(";")[0].trim().toLowerCase()
  // image/jpg、image/svg 不是标准写法，但不少实例/反代真的这么回
  const canonical =
    base === "image/jpg"
      ? "image/jpeg"
      : base === "image/svg"
        ? "image/svg+xml"
        : base
  if (isAcceptedImageType(canonical)) return canonical
  const extension = /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase()
  return extension ? (BY_EXTENSION[extension] ?? "") : ""
}

/** 归一不出来时退而求其次：至少剥掉参数，别把 `;charset=` 带进 data URL。 */
export function baseMimeType(raw: string | null | undefined): string {
  return (raw ?? "").split(";")[0].trim().toLowerCase()
}

/**
 * 按响应头严格解析图片 MIME：
 * 只有响应头缺省或声明为通用二进制流（octet-stream）时才按扩展名兜底；
 * 明确声明了 text/html、application/json、image/bmp 等非白名单类型时绝不按扩展名伪装成图片。
 */
export function resolveImageContentType(
  raw: string | null | undefined,
  filename = ""
): { declared: string; contentType: string } {
  const declared = baseMimeType(raw)
  const generic =
    !declared ||
    declared === "application/octet-stream" ||
    declared === "binary/octet-stream"
  const contentType = generic
    ? normalizeImageType(declared, filename)
    : normalizeImageType(declared, "")
  return { declared, contentType }
}

/** 类型不是 ciki 收的那五种时，说清楚拿回来的是什么。 */
export function describeRejectedImageType(declared: string): string {
  if (declared.startsWith("image/")) {
    return `图片格式 ciki 不收（${declared}，只收 png/jpg/gif/webp/svg）`
  }
  return `下载回来的不是图片（${declared || "没有 content-type"}）`
}

/** 超出体积上限时的可读文案（区分 SVG 2 MB 与普通图 20 MB）。 */
export function describeImageTooLarge(contentType: string): string {
  const limitMb = Math.round(maxImageBytesFor(contentType) / 1024 / 1024)
  return contentType === "image/svg+xml"
    ? `SVG 图片体积超过 ${limitMb} MB 上限`
    : `图片体积过大（超过 ${limitMb} MB 上限）`
}
