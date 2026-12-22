"use client"

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Check, Copy, Loader2, RefreshCw } from "lucide-react"

/**
 * 同じ経費が二重に登録されていないかを並べて見せ、片方を取り消す画面。
 *
 * 取り消したあとの出し直しや、重複の案内で「それでも登録する」を選んだ場合に
 * 同じ経費が2件残る。画面では2件とも同じに見え、どちらを処理すればよいか
 * 分からなかった。残っている間は支給額も二重に数えられる。
 */

interface DuplicateEntry {
  id: string
  staffName: string
  amount: number
  subsidy: number
  label: string
  storeName: string | null
  paymentDate: string | null
  submittedAt: string
  receiptId: string | null
  fileName: string | null
  holdReason: string | null
  alreadyRefunded: boolean
  duplicateOverride: boolean
}

const yen = (v: number) => `¥${v.toLocaleString("ja-JP")}`

const jpDate = (value?: string | null) => {
  const m = (value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return "未確認"
  return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日`
}

const jst = (iso: string) =>
  new Date(iso).toLocaleString("ja-JP", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })

export function DuplicatePanel({
  onChanged,
  onOpenReceipt,
}: {
  onChanged?: () => void
  onOpenReceipt?: (receiptId: string, fileName: string | null, title: string) => void
}) {
  const [groups, setGroups] = useState<DuplicateEntry[][] | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch("/api/staff-reimburse/duplicates?days=90")
      const json = (await res.json().catch(() => ({}))) as {
        groups?: DuplicateEntry[][]
        error?: string
      }
      if (!res.ok) throw new Error(json.error || "調べられませんでした")
      setGroups(json.groups ?? [])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "調べられませんでした")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  /** どちらも正しい別の経費だった組を、一覧から外す */
  async function clearGroup(group: DuplicateEntry[], gi: number) {
    if (
      !confirm(
        `${group[0]?.staffName}さんの ${yen(group[0]?.amount ?? 0)} の${group.length}件を、\n` +
          "「どちらも正しい別の経費」として一覧から外します。\n\n" +
          "支給額と会計士さんへの提出は変わりません。\n\nよろしいですか？"
      )
    )
      return
    setBusy(`clear-${gi}`)
    try {
      const res = await fetch("/api/staff-reimburse/duplicates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearIds: group.map((e) => e.id) }),
      })
      const json = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(json.error || "処理できませんでした")
      toast.success("一覧から外しました")
      load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "処理できませんでした")
    } finally {
      setBusy(null)
    }
  }

  async function cancelOne(cancel: DuplicateEntry, keep: DuplicateEntry) {
    if (
      !confirm(
        `${cancel.staffName}さんの「${cancel.label}」${yen(cancel.amount)}（${jpDate(cancel.paymentDate)}）を、\n` +
          "重複として取り消します。\n\n" +
          `残すのは ${jpDate(keep.paymentDate)} 申請の方です。\n\n` +
          "記録は残りますが、支給・要対応・合計・会計士さんへの提出から外れます。\n\n" +
          "よろしいですか？"
      )
    )
      return
    setBusy(cancel.id)
    try {
      const res = await fetch("/api/staff-reimburse/duplicates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cancelId: cancel.id, keepId: keep.id }),
      })
      const json = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(json.error || "取り消せませんでした")
      toast.success("重複として取り消しました")
      load()
      onChanged?.()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "取り消せませんでした")
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Copy className="size-4" />
          二重申請の確認
          {groups && groups.length > 0 && (
            <Badge variant="outline" className="border-red-500 text-red-700 dark:text-red-400">
              {groups.length}組
            </Badge>
          )}
          <Button variant="ghost" size="sm" className="ml-auto" onClick={load} disabled={loading}>
            {loading ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            調べ直す
          </Button>
        </CardTitle>
        <CardDescription>
          同じスタッフ・同じ金額で、支払日が3日以内の申請を並べます。
          内容を見比べて、<strong>残す方を決めてから</strong>もう片方を取り消してください。
          取り消した分は記録に残りますが、支給と会計士さんへの提出から外れます。
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-4">
        {loading && !groups && (
          <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            調べています…
          </div>
        )}

        {groups && groups.length === 0 && (
          <p className="py-2 text-sm text-muted-foreground">
            二重申請の候補はありません。
          </p>
        )}

        {groups?.map((group, gi) => (
          <div key={gi} className="rounded-lg border p-3">
            <p className="mb-2 text-sm font-medium">
              {group[0]?.staffName}さん／{yen(group[0]?.amount ?? 0)}／{group.length}件
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {group.map((e) => (
                <div key={e.id} className="rounded-md border p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{e.label}</span>
                    {e.alreadyRefunded && (
                      <Badge
                        variant="outline"
                        className="border-amber-500 text-amber-700 dark:text-amber-400"
                      >
                        給与で返金済み
                      </Badge>
                    )}
                    {e.duplicateOverride && (
                      <Badge variant="outline">「それでも登録する」で申請</Badge>
                    )}
                    {e.holdReason && <Badge variant="outline">担当の確認待ち</Badge>}
                  </div>
                  <ul className="mt-1.5 space-y-0.5 text-xs">
                    <li>支払日：{jpDate(e.paymentDate)}</li>
                    <li>支払先：{e.storeName || "不明"}</li>
                    <li>立替額：{yen(e.amount)}／支給額：{yen(e.subsidy)}</li>
                    <li className="text-muted-foreground">申請 {jst(e.submittedAt)}</li>
                  </ul>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {e.receiptId && onOpenReceipt && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          onOpenReceipt!(
                            e.receiptId!,
                            e.fileName,
                            `${e.staffName}／${e.storeName || "支払先不明"}`
                          )
                        }
                      >
                        領収書を見る
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy === e.id || e.alreadyRefunded}
                      onClick={() => {
                        const keep = group.find((o) => o.id !== e.id)
                        if (keep) cancelOne(e, keep)
                      }}
                    >
                      {busy === e.id ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : null}
                      こちらを重複として取り消す
                    </Button>
                  </div>
                  {e.alreadyRefunded && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      給与で返金済みのため取り消せません。先に「給与返金待ち」で返金済みを解除してください。
                    </p>
                  )}
                </div>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {/* 中身を見て別の経費と分かった組は、以後出さない。
                  同じ組が毎回出続けると、本当の二重申請が埋もれるため */}
              <Button
                size="sm"
                variant="outline"
                disabled={busy === `clear-${gi}`}
                onClick={() => clearGroup(group, gi)}
              >
                {busy === `clear-${gi}` ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Check className="size-3.5" />
                )}
                どちらも正しい別の経費（この組を消す）
              </Button>
              <span className="text-xs text-muted-foreground">
                支給額や会計士さんへの提出は変わりません。一覧から外れるだけです。
              </span>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
