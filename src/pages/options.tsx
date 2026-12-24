import "@/index.css"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { ImportApi } from "@/ciki/api"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { describeImportError } from "@/shared/errors"
import { sendMessage } from "@/shared/messages"
import {
  EMPTY_SETTINGS,
  loadSettings,
  normalizeHttpUrl,
  normalizeReadMode,
  normalizeUploadConcurrency,
  notifySettingsChanged,
  permissionPattern,
  type Settings,
  saveSettings
} from "@/shared/settings"

type Tone = "ok" | "error" | "info"

interface StatusLine {
  tone: Tone
  text: string
}

export function Options() {
  const [form, setForm] = useState<Settings>(EMPTY_SETTINGS)
  const [status, setStatus] = useState<StatusLine | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void loadSettings().then(setForm)
  }, [])

  const update = (patch: Partial<Settings>) =>
    setForm((current) => ({ ...current, ...patch }))

  /** 校验 + 申请域名的可选权限（必须是点击后的第一次 await）。 */
  const persist = async (): Promise<Settings | null> => {
    const confluence = normalizeHttpUrl(form.confluenceUrl)
    const ciki = normalizeHttpUrl(form.cikiUrl)
    if (!confluence) {
      setStatus({
        tone: "error",
        text: "源站地址要是完整的 http(s) 地址"
      })
      return null
    }
    if (!ciki) {
      setStatus({ tone: "error", text: "ciki 地址要是完整的 http(s) 地址" })
      return null
    }
    // 两个地址同源时（本地测试、同域反代）pattern 会重复，Chrome 对重复 origin 会报错。
    const origins = Array.from(
      new Set(
        [permissionPattern(confluence), permissionPattern(ciki)].filter(
          (value): value is string => Boolean(value)
        )
      )
    )
    let granted = false
    try {
      granted = await chrome.permissions.request({ origins })
    } catch (error) {
      setStatus({ tone: "error", text: describeImportError(error) })
      return null
    }
    if (!granted) {
      setStatus({
        tone: "error",
        text: "没有域名权限：插件读不到源站，也无法写 ciki。请重新保存并点「允许」。"
      })
      return null
    }
    const previous = await loadSettings()
    const patch: Partial<Settings> = {
      confluenceUrl: confluence,
      cikiUrl: ciki,
      importToken: form.importToken.trim(),
      sourceReadMode: normalizeReadMode(form.sourceReadMode),
      uploadConcurrency: normalizeUploadConcurrency(form.uploadConcurrency)
    }
    if (previous.confluenceUrl !== confluence) {
      patch.confluenceBase = ""
    }
    if (previous.cikiUrl !== ciki) {
      patch.defaultSpaceId = ""
      patch.defaultSpaceName = ""
      patch.defaultParentId = null
      patch.defaultParentTitle = ""
    }
    const saved = await saveSettings(patch)
    setForm(saved)
    await notifySettingsChanged()
    return saved
  }

  const save = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const saved = await persist()
      if (saved) setStatus({ tone: "ok", text: "已保存，域名权限已授权" })
    } finally {
      setBusy(false)
    }
  }

  const saveAndTest = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const saved = await persist()
      if (!saved) return
      if (saved.sourceReadMode === "rest") {
        const confluence = await sendMessage<{ json: unknown }>({
          type: "confluence:json",
          url: `${saved.confluenceUrl}/rest/api/content?limit=1`
        })
        if (!confluence.ok) {
          setStatus({
            tone: "error",
            text: `源站：${confluence.message}${
              confluence.hint ? `（${confluence.hint}）` : ""
            }`
          })
          return
        }
      }
      let spaceCount = 0
      try {
        const spaces = await new ImportApi(
          saved.cikiUrl,
          saved.importToken
        ).spaces()
        spaceCount = spaces.length
      } catch (error) {
        setStatus({
          tone: "error",
          text: `ciki：${describeImportError(error)}`
        })
        return
      }
      if (spaceCount === 0) {
        setStatus({
          tone: "error",
          text: "导入令牌有效，但你在 ciki 里没有可写入（editor 及以上）的空间：让空间管理员给你加权限后再剪藏。"
        })
        return
      }
      setStatus({
        tone: "ok",
        text:
          saved.sourceReadMode === "rest"
            ? `都通了：源站 REST 接口 200，ciki 读到 ${spaceCount} 个可写空间`
            : `已连通：ciki 读到 ${spaceCount} 个可写空间；源站采用页面 DOM 读取（不请求 REST API）`
      })
    } catch (error) {
      setStatus({ tone: "error", text: describeImportError(error) })
    } finally {
      setBusy(false)
    }
  }

  const clearDefaultSpace = async () => {
    const saved = await saveSettings({
      defaultSpaceId: "",
      defaultSpaceName: ""
    })
    setForm(saved)
    setStatus({ tone: "info", text: "已清掉记住的默认空间" })
  }

  const clearDefaultParent = async () => {
    const saved = await saveSettings({
      defaultParentId: null,
      defaultParentTitle: ""
    })
    setForm(saved)
    setStatus({ tone: "info", text: "已清掉记住的默认父级" })
  }

  return (
    <div className="mx-auto w-full max-w-[720px] p-6">
      <header className="mb-4">
        <h1 className="text-lg font-semibold">Ciki助手 · 设置</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          两个地址都由你填写，插件里没有任何写死的域名；保存时只为这两个域名申请访问权限，
          随时可以在 Chrome 的扩展详情里撤销。
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">连接</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="confluence">源站地址</Label>
            <Input
              id="confluence"
              value={form.confluenceUrl}
              placeholder="https://wiki.example.com"
              onChange={(event) =>
                update({ confluenceUrl: event.target.value })
              }
            />
            <p className="text-xs text-muted-foreground">
              填站点根地址；带 /wiki 的站点填到 /wiki。
              填错会在「测试」里报出来。
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ciki">ciki 地址</Label>
            <Input
              id="ciki"
              value={form.cikiUrl}
              placeholder="https://ciki.example.com"
              onChange={(event) => update({ cikiUrl: event.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="token">导入令牌</Label>
            <Input
              id="token"
              type="password"
              autoComplete="off"
              value={form.importToken}
              placeholder="在 ciki 设置页生成后粘贴到这里"
              onChange={(event) => update({ importToken: event.target.value })}
            />
            <p className="text-xs text-muted-foreground">
              只存在本机浏览器（chrome.storage.local），不会随同步上传；令牌等同你本人的导入权限，
              泄了就回 ciki 重置。
            </p>
          </div>

          <div className="space-y-1.5">
            <Label>源站正文读取方式</Label>
            <Select
              value={form.sourceReadMode}
              onValueChange={(value) =>
                update({ sourceReadMode: normalizeReadMode(value) })
              }
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="dom">
                  页面 DOM 读取（默认，不请求源站 REST API）
                </SelectItem>
                <SelectItem value="rest">
                  REST API 读取（/rest/api/content）
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              页面 DOM
              读取直接从当前已打开页面提取正文，只按图片原址下载附件原图；
              如需按 storage 源码读取，可切回 REST API。
            </p>
          </div>

          <div className="space-y-1.5">
            <Label>图片上传并发数</Label>
            <Select
              value={String(form.uploadConcurrency)}
              onValueChange={(value) =>
                update({
                  uploadConcurrency: normalizeUploadConcurrency(value)
                })
              }
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="1">1（逐张串行，最稳）</SelectItem>
                <SelectItem value="2">2</SelectItem>
                <SelectItem value="3">3</SelectItem>
                <SelectItem value="4">4（默认推荐）</SelectItem>
                <SelectItem value="5">5</SelectItem>
                <SelectItem value="6">6</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              控制同时上传到 ciki 的图片数量（源站回源下载始终严格串行）。
              如遇代理或网络建连异常，可调成 1 或 2 排查。
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Button disabled={busy} onClick={() => void saveAndTest()}>
              {busy ? <Loader2 className="animate-spin" /> : null}
              保存并测试
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void save()}
            >
              仅保存
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-sm">默认空间</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center justify-between gap-3">
          <div className="text-sm">
            {form.defaultSpaceName ? (
              <>
                记住的默认空间：
                <span className="font-medium">{form.defaultSpaceName}</span>
              </>
            ) : (
              <span className="text-muted-foreground">
                还没有——下次剪藏确认时选的空间会被记住
              </span>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={!form.defaultSpaceName}
            onClick={() => void clearDefaultSpace()}
          >
            清除
          </Button>
        </CardContent>
      </Card>

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-sm">默认父级</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center justify-between gap-3">
          <div className="text-sm">
            {form.defaultParentTitle ? (
              <>
                记住的默认父级：
                <span className="font-medium">{form.defaultParentTitle}</span>
              </>
            ) : (
              <span className="text-muted-foreground">
                还没有——下次剪藏确认时选的父级会被记住
              </span>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={!form.defaultParentTitle}
            onClick={() => void clearDefaultParent()}
          >
            清除
          </Button>
        </CardContent>
      </Card>

      {status ? (
        <Alert
          className="mt-4"
          variant={status.tone === "error" ? "destructive" : "default"}
        >
          <AlertTitle>
            {status.tone === "ok"
              ? "成功"
              : status.tone === "error"
                ? "没成功"
                : "提示"}
          </AlertTitle>
          <AlertDescription>{status.text}</AlertDescription>
        </Alert>
      ) : null}

      <p className="mt-4 text-xs text-muted-foreground">
        权限说明：插件只要 activeTab / scripting / storage
        三项，加上你这两个域名的按需授权； 不读取、不存储、不外传源站的 cookie
        与凭据，请求只带浏览器当前登录态。
      </p>
    </div>
  )
}

createRoot(document.getElementById("root") as HTMLElement).render(<Options />)
