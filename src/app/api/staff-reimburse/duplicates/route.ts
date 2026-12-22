import { NextResponse } from "next/server"
import { createClient as createSupabaseClient } from "@supabase/supabase-js"
import { createClient as createAuthClient } from "@/lib/supabase/server"
import { parseAiRawObject } from "@/lib/staff-receipt-split"
import { calcStoredSubsidy } from "@/lib/subsidy-rules"
import { fetchAllRows } from "@/lib/supabase/fetch-all"
import type { Database } from "@/types/database"

/**
 * 同じ経費が二重に登録されていないかを調べ、担当が片方を取り消せるようにする。
 *
 * ■ なぜ必要か
 * 取り消したあとの出し直しや、重複の案内で「それでも登録する」を選んだ場合に、
 * 同じ経費が2件残ることがある。画面では2件とも同じに見え、どちらを処理すれば
 * よいか分からなかった。残っている間は支給額も二重に数えられる。
 *
 * ■ 重複とみなす条件
 * 同じスタッフ・同じ金額で、支払日が同じか3日以内。
 * 日付が違っても同じ買い物のことがあるため、幅を持たせて候補として出す。
 * 取り消し済みは候補にしない。
 *
 * GET  … 候補を返す（変更しない）
 * POST … { cancelId, keepId } で片方を「重複による取消」にする
 */

export const maxDuration = 60

function createServiceClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error("Supabaseの接続情報が設定されていません")
  return createSupabaseClient<Database>(url, key)
}

interface TxRow {
  id: string
  staff_member_id: string | null
  staff_receipt_id: string | null
  amount: number
  transaction_date: string | null
  created_at: string
  expense_detail: string | null
  expense_item: string | null
  subsidy_category: string | null
  excess_amount: number | null
  approved_excess: number | null
  hold_reason: string | null
  payroll_refund_status: string | null
}

export interface DuplicateEntry {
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
  /** 本人が重複の案内を越えて登録したもの */
  duplicateOverride: boolean
}

/** 同じ経費とみなす支払日のずれ（日） */
const DATE_WINDOW_DAYS = 3

export async function GET(request: Request) {
  const auth = await createAuthClient()
  const {
    data: { user },
  } = await auth.auth.getUser()
  if (!user) return NextResponse.json({ error: "認証が必要です" }, { status: 401 })

  const url = new URL(request.url)
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days") ?? 90)))
  const since = new Date(Date.now() - days * 86400000).toISOString()

  try {
    const service = createServiceClient()

    const txs = await fetchAllRows<TxRow>((from, to) =>
      service
        .from("petty_cash_transactions")
        .select(
          "id, staff_member_id, staff_receipt_id, amount, transaction_date, created_at, expense_detail, expense_item, subsidy_category, excess_amount, approved_excess, hold_reason, payroll_refund_status"
        )
        .eq("category", "staff_refund")
        .gte("created_at", since)
        .order("id", { ascending: true })
        .range(from, to) as unknown as PromiseLike<{
          data: TxRow[] | null
          error: { message: string } | null
        }>
    )

    const { data: staffRaw } = await service.from("staff_members").select("id, name, is_test")
    const staffName = new Map<string, string>()
    const testStaff = new Set<string>()
    for (const s of (staffRaw ?? []) as { id: string; name: string; is_test: boolean | null }[]) {
      staffName.set(s.id, s.name)
      if (s.is_test) testStaff.add(s.id)
    }

    // 領収書の情報（支払先・取消状況）
    const receiptIds = txs.map((t) => t.staff_receipt_id).filter((v): v is string => !!v)
    const receipts = new Map<
      string,
      {
        storeName: string | null
        fileName: string | null
        cancelledAt: string | null
        override: boolean
        cleared: boolean
      }
    >()
    const ids = [...new Set(receiptIds)]
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await service
        .from("staff_receipts")
        .select("id, store_name, file_name, ai_raw")
        .in("id", ids.slice(i, i + 200))
      for (const r of (data ?? []) as {
        id: string
        store_name: string | null
        file_name: string | null
        ai_raw: unknown
      }[]) {
        const raw = parseAiRawObject(r.ai_raw) ?? {}
        receipts.set(r.id, {
          storeName: r.store_name,
          fileName: r.file_name,
          cancelledAt: typeof raw.cancelled_at === "string" ? raw.cancelled_at : null,
          override: !!raw.duplicate_override_at,
          // 担当が「別の経費」と確認済み。以後この組は出さない
          cleared: !!raw.duplicate_cleared_at,
        })
      }
    }

    // 取り消し済み・テスト・担当が確認済みのものは候補にしない
    const live = txs.filter((t) => {
      if (!t.staff_member_id || testStaff.has(t.staff_member_id)) return false
      const info = t.staff_receipt_id ? receipts.get(t.staff_receipt_id) : undefined
      return !info?.cancelledAt && !info?.cleared
    })

    // 同じスタッフ・同じ金額でまとめ、支払日が近いものを1組にする
    const byKey = new Map<string, TxRow[]>()
    for (const t of live) {
      const key = `${t.staff_member_id}:${t.amount}`
      const list = byKey.get(key) ?? []
      list.push(t)
      byKey.set(key, list)
    }

    const groups: DuplicateEntry[][] = []
    for (const list of byKey.values()) {
      if (list.length < 2) continue
      const sorted = [...list].sort((a, b) =>
        (a.transaction_date ?? a.created_at).localeCompare(b.transaction_date ?? b.created_at)
      )
      let current: TxRow[] = []
      const flush = () => {
        if (current.length >= 2) {
          groups.push(current.map((t) => toEntry(t, staffName, receipts)))
        }
        current = []
      }
      for (const t of sorted) {
        if (current.length === 0) {
          current = [t]
          continue
        }
        const prev = current[current.length - 1]
        const a = Date.parse(`${(prev.transaction_date ?? prev.created_at).slice(0, 10)}T00:00:00+09:00`)
        const b = Date.parse(`${(t.transaction_date ?? t.created_at).slice(0, 10)}T00:00:00+09:00`)
        const near =
          !Number.isFinite(a) || !Number.isFinite(b)
            ? true
            : Math.abs(b - a) <= DATE_WINDOW_DAYS * 86400000
        if (near) current.push(t)
        else {
          flush()
          current = [t]
        }
      }
      flush()
    }

    // 新しい順
    groups.sort((x, y) => (y[0]?.submittedAt ?? "").localeCompare(x[0]?.submittedAt ?? ""))

    return NextResponse.json({ groups })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "調べられませんでした" },
      { status: 500 }
    )
  }
}

function toEntry(
  t: TxRow,
  staffName: Map<string, string>,
  receipts: Map<
    string,
    {
      storeName: string | null
      fileName: string | null
      cancelledAt: string | null
      override: boolean
      cleared: boolean
    }
  >
): DuplicateEntry {
  const info = t.staff_receipt_id ? receipts.get(t.staff_receipt_id) : undefined
  return {
    id: t.id,
    staffName: (t.staff_member_id && staffName.get(t.staff_member_id)) || "不明なスタッフ",
    amount: t.amount,
    subsidy: calcStoredSubsidy({
      amount: t.amount,
      subsidy_category: t.subsidy_category,
      expense_item: t.expense_item,
      excess_amount: t.excess_amount,
      approved_excess: t.approved_excess,
    }),
    label: t.expense_detail || t.expense_item || "その他",
    storeName: info?.storeName ?? null,
    paymentDate: t.transaction_date,
    submittedAt: t.created_at,
    receiptId: t.staff_receipt_id,
    fileName: info?.fileName ?? null,
    holdReason: t.hold_reason,
    alreadyRefunded: t.payroll_refund_status === "done",
    duplicateOverride: !!info?.override,
  }
}

export async function POST(request: Request) {
  const auth = await createAuthClient()
  const {
    data: { user },
  } = await auth.auth.getUser()
  if (!user) return NextResponse.json({ error: "認証が必要です" }, { status: 401 })

  const body = (await request.json().catch(() => ({}))) as {
    cancelId?: string
    keepId?: string
    /** 「別の経費なので消す」。この明細の組を以後出さない */
    clearIds?: string[]
  }

  /*
   * 担当が中身を見て「どちらも正しい別の経費」と判断した組を、一覧から外す。
   *
   * 同じ金額・近い日付でも別の経費はふつうにある（同じ店で別の日に買った等）。
   * 毎回同じ組が出続けると、本当の二重申請が埋もれる。
   * 記録は残し、支給や提出には一切触れない。
   */
  if (Array.isArray(body.clearIds) && body.clearIds.length > 0) {
    try {
      const service = createServiceClient()
      const { data } = await service
        .from("petty_cash_transactions")
        .select("id, staff_receipt_id")
        .in("id", body.clearIds.slice(0, 50))
      let cleared = 0
      for (const t of (data ?? []) as { id: string; staff_receipt_id: string | null }[]) {
        if (!t.staff_receipt_id) continue
        const { data: cur } = await service
          .from("staff_receipts")
          .select("ai_raw")
          .eq("id", t.staff_receipt_id)
          .maybeSingle()
        const raw = parseAiRawObject((cur as { ai_raw?: unknown } | null)?.ai_raw) ?? {}
        await service
          .from("staff_receipts")
          .update({
            ai_raw: JSON.parse(
              JSON.stringify({
                ...raw,
                duplicate_cleared_at: new Date().toISOString(),
                duplicate_cleared_by: user.email ?? "担当",
              })
            ),
          })
          .eq("id", t.staff_receipt_id)
        cleared++
      }
      return NextResponse.json({ ok: true, cleared })
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : "処理できませんでした" },
        { status: 500 }
      )
    }
  }

  if (!body.cancelId) {
    return NextResponse.json({ error: "取り消す申請を指定してください" }, { status: 400 })
  }
  // keepId は任意。要対応の「重複として取り消す」からは、残す方を選ばずに呼ぶ
  if (body.keepId && body.cancelId === body.keepId) {
    return NextResponse.json({ error: "同じ申請が指定されています" }, { status: 400 })
  }

  try {
    const service = createServiceClient()

    const { data: txRow } = await service
      .from("petty_cash_transactions")
      .select("id, staff_receipt_id, payroll_refund_status")
      .eq("id", body.cancelId)
      .eq("category", "staff_refund")
      .single()
    if (!txRow) {
      return NextResponse.json({ error: "対象の申請が見つかりません" }, { status: 404 })
    }
    const tx = txRow as { id: string; staff_receipt_id: string | null; payroll_refund_status: string | null }

    if (tx.payroll_refund_status === "done") {
      return NextResponse.json(
        {
          error:
            "この申請はすでに給与で返金済みです。取り消すと支払いとずれるため、先に返金済みを解除してください。",
        },
        { status: 409 }
      )
    }

    /*
     * 明細を消すのではなく、領収書に「重複による取消」の印を付ける。
     * 記録を残したまま、支給・要対応・合計・会計士さんへの提出から外すため。
     */
    if (tx.staff_receipt_id) {
      const { data: cur } = await service
        .from("staff_receipts")
        .select("ai_raw")
        .eq("id", tx.staff_receipt_id)
        .maybeSingle()
      const raw = parseAiRawObject((cur as { ai_raw?: unknown } | null)?.ai_raw) ?? {}
      await service
        .from("staff_receipts")
        .update({
          image_hash: null, // 同じ写真を出し直せるようにする
          ai_raw: JSON.parse(
            JSON.stringify({
              ...raw,
              cancelled_at: new Date().toISOString(),
              cancelled_reason: "重複による取消",
              cancelled_by: user.email ?? "担当",
              ...(body.keepId ? { duplicate_of: body.keepId } : {}),
            })
          ),
        })
        .eq("id", tx.staff_receipt_id)
    }

    // 明細は削除する（支給・合計・会計士さんへの提出から外すため）
    const { error } = await service.from("petty_cash_transactions").delete().eq("id", tx.id)
    if (error) throw error

    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "取り消せませんでした" },
      { status: 500 }
    )
  }
}
