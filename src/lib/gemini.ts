// Gemini API ラッパー（サーバー専用）
//
// クライアントからも参照する型・選択肢・モデル定数は lib/gemini-shared.ts にある。
// このファイルはNode専用処理（PDFテキスト抽出など）を含むため、
// クライアントコンポーネントから直接importしないこと。
import { GoogleGenerativeAI } from "@google/generative-ai"
import { extractPdfText, isVendorSupportedByText } from "@/lib/pdf-text"
import {
  DEFAULT_GEMINI_MODEL,
  PAYMENT_METHODS,
  VENDOR_UNRESOLVED_WARNING,
  type BankInfo,
  type OcrItem,
  type OcrResult,
  type PayEasyEntry,
  type PaymentMethod,
  type SplitPayment,
  type VendorIdentifiers,
} from "@/lib/gemini-shared"
import type { ResolvedVendor } from "@/lib/vendor-identity"
import {
  CURRENCY_UNCONVERTED_WARNING_PREFIX,
  convertToJpy,
  decideCurrency,
  extractStatedRate,
  formatOriginalAmount,
  isPlausibleJpyRate,
  type ConversionMethod,
  type ForeignCurrencyInfo,
} from "@/lib/currency"

export * from "@/lib/gemini-shared"

/**
 * 思考を抑えたい用途（小さな固定JSONを返させる処理など）に使う thinkingConfig。
 *
 * Gemini Helium の対応値は MINIMAL / LOW / MEDIUM / HIGH / XHIGH（既定 HIGH）。
 * レイテンシ・コスト重視の用途は LOW を使う。
 * MINIMAL も使えるが、読み取りの精度が落ちる用途があるため既定では使わない。
 * なお thinking_budget は Helium では指定するとエラーになるため、使わないこと。
 * （@google/generative-ai の型に thinkingConfig が無いため、呼び出し側で any 経由の generationConfig に載せる）
 */
export const LOW_THINKING_CONFIG = { thinkingLevel: "LOW" } as const

/** 売上・振込書類の解析で判定に使う書類種別リスト */
export const SALES_ANALYSIS_DOCUMENT_TYPES = ["売上記録", "領収書", "請求書"] as const

/**
 * 売上・振込書類向けの追加抽出指示（extraHint）。
 * 新規売上登録（sales/route.ts）と再解析（reanalyze）で同一のものを使う。
 */
export const SALES_ANALYSIS_EXTRA_HINT = `
この書類は売上・振込に関する書類です。以下の情報を最優先で正確に抽出してください：
- vendor_name: 振込元の会社名・法人名（個人名でなく法人名を優先）
- amount: 振込金額のトータル合計（税込み総額）。明細の個別金額ではなく合計額
- issue_date: 振込日または売上日（YYYY-MM-DD形式）
- transfer_from: 振込元会社名（vendor_nameと同じ値でよい）
- transfer_date: 振込日（YYYY-MM-DD形式、issue_dateと同じ値でよい）
- transfer_total: 振込金額トータル（amountと同じ値でよい）
- description: 取引内容・サービス名の説明
金額が複数ある場合は最も大きい合計金額を採用してください。
金額はカンマ・通貨記号（¥/￥/$）・「円」を除いた半角数字のみで返すこと（例: 1200）。
PDFが複数ページの場合は全ページを確認し、振込金額の合計（トータル）を返すこと。
`

/**
 * スタッフ立替領収書向けの追加抽出指示（extraHint）。
 * 管理画面のスタッフ返金取込（staff-refund/analyze）と LINE Bot の画像解析で同一のものを使う。
 * 1ファイルに複数の領収証が含まれる場合の分割候補（payments）の判定を領収書向けに具体化する。
 */
export const STAFF_RECEIPT_ANALYSIS_EXTRA_HINT = `
これはスタッフが立て替えた領収書です。発行店名(vendor_name)、合計金額(amount)、日付(issue_date YYYY-MM-DD)を必ず抽出してください。

【日付の年（重要）】
- 年は**画像に書かれている場合のみ**使うこと。
- 和暦（令和・R）の場合は西暦に直すこと（令和8年＝2026年）。
- 画像のどこにも年が無い場合は、年の部分を 0000 として "0000-MM-DD" の形で返すこと。
- 今年・去年などを推測で補ってはならない。知識や一般的な年を当ててはならない。
  誤った年で登録されると、会計士さんへの提出と支給の対象月が狂う。

【複数の領収証が含まれる場合（payments の判定・重要）】
- 1つのファイルに「独立した領収証・領収書」が複数含まれる場合（1枚の写真に複数枚の領収証が写っている、
  複数ページのPDFの各ページが別々の領収証、など）は、payments に各領収証を1件ずつ返すこと。
- 独立した領収証とは、金額・日付・但し書きが別々のものを指す。
- 各件の issue_date は、その領収証自身に記載された領収日・決済日・支払日を採用すること。
  送付状・案内状の発行日や作成日、書類全体の日付で代用してはならない。
- 送付状・案内状・挨拶状のページは支払いではないため payments に含めない。
- 1枚の領収証の中の内訳明細（品目の行）は分割しない。迷う場合は分割しない（payments は空配列）。
`

/**
 * 交通系ICカードの利用履歴向けの追加抽出指示（extraHint）。
 *
 * 履歴の画面は「1枚に何件もの移動が並ぶ」点が領収書と違う。
 * 1行＝1件の移動として payments に入れてもらい、本人に選んでもらう。
 *
 * チャージ・残高・物販を交通費に混ぜると支給額が過大になるため、
 * 除外する対象を具体的に指示する。
 */
export const TRANSIT_HISTORY_ANALYSIS_EXTRA_HINT = `
これは交通系ICカード（ICOCA・PiTaPa・Suica・PASMOなど）の利用履歴の画面、
または切符・乗車券の画像です。

【payments に入れるもの（1行＝1件の移動）】
- 鉄道・バスの乗車1回ごとに payments を1件返すこと。
- vendor_name には「乗車駅 → 降車駅」を入れること。
  書式は 〔乗車駅名〕 + 半角スペース + → + 半角スペース + 〔降車駅名〕 とする。
  駅名は**画像に書かれている文字をそのまま**使うこと。
  駅名が無い場合（バスなど）は事業者名を入れること。
- **重要**：この指示に書かれている駅名・事業者名を、画像に無いのに
  使ってはならない。読み取れない駅名は推測で埋めず、空欄のままにすること。
  実在の駅名であっても、画像に写っていなければ使ってはならない。
- amount にはその乗車の運賃（引かれた金額）を入れること。残高は入れないこと。
- issue_date にはその乗車の日付（YYYY-MM-DD）を入れること。
  年が画像に写っている場合のみ、その年を使うこと。
  画像のどこにも年が無い場合は、年の部分を 0000 として "0000-MM-DD" の形で返すこと。
  今年・去年などを推測で補ってはならない（支給の対象月が変わってしまうため）。
- description には「鉄道」「バス」などの種別を入れること。

【payments に入れてはならないもの（重要）】
- チャージ（入金・積増・オートチャージ）の行
- 残高・繰越残高の表示
- 物販・コンビニ・自販機など買い物の行（「物販」「現金併用」等）
- 定期券の購入・継続の行
- 合計欄・ヘッダー・ページ番号

【全体の値】
- vendor_name には「交通系ICカード利用履歴」と入れること。
- amount には上記 payments（移動のみ）の合計を入れること。
  チャージ・物販・残高は合計に含めてはならない。
- issue_date には履歴のうち最も新しい移動の日付を入れること。
- 1件も移動が読み取れない場合は payments を空配列にし、amount は null にすること。
  読み取れない値を推測で埋めてはならない。
`

/**
 * スタッフ立替の写真を**種類を指定せずに**読み取るときの指示。
 *
 * スタッフはアルバムから何枚も続けて送るため、送るたびに
 * 「領収書」「ICカードの利用履歴」を選ばせるのは現実的でない。
 * 送られた画像がどちらなのかを**先に見分けて**から、
 * それぞれの読み方で読み取ってもらう。
 *
 * 見分けた結果は type に入れてもらい、アプリ側で流れを振り分ける。
 */
export const STAFF_RECEIPT_AUTO_ANALYSIS_EXTRA_HINT = `
これはスタッフが立て替えた支払いの画像です。
まず、次のどちらかを**必ず**判定してください。

(A) 交通系ICカード（ICOCA・PiTaPa・Suica・PASMOなど）の**利用履歴**の画面
    … 1枚に「日付・入出場駅・金額・残高」などの行が**何件も並んでいる**のが特徴。
      アプリの履歴画面、券売機の利用明細、履歴の印字などを含む。
(B) それ以外（領収書・レシート・切符・乗車券・チケット・予約画面など）

【(A) と判定した場合】
- type に「交通系ICカード利用履歴」と**そのまま**入れること。
- そのうえで、次の「利用履歴の読み方」に従って payments を返すこと。

【(B) と判定した場合】
- type には書類の種類（領収書・レシート・乗車券など）を入れること。
- そのうえで、次の「領収書の読み方」に従うこと。

迷う場合は、金額の行が3件以上並んでいれば (A)、そうでなければ (B) としてください。

────────────────
■ 利用履歴の読み方（(A) のとき）
${TRANSIT_HISTORY_ANALYSIS_EXTRA_HINT}
────────────────
■ 領収書の読み方（(B) のとき）
${STAFF_RECEIPT_ANALYSIS_EXTRA_HINT}
`

/** 発行元の補助情報のJSON項目（プロンプトのJSONテンプレートに差し込む） */
const VENDOR_IDENTIFIER_JSON_FIELDS = `  "vendor_registration_number": "発行元の適格請求書発行事業者の登録番号（T+13桁。例: T9010701000537。無ければ空文字）",
  "vendor_address": "発行元の住所（無ければ空文字）",
  "vendor_phone": "発行元の電話番号（無ければ空文字）",`

/** 発行元の補助情報の抽出ルール（プロンプト末尾に差し込む） */
const VENDOR_IDENTIFIER_RULES = `【発行元の補助情報（vendor_registration_number / vendor_address / vendor_phone）】
社名が印影で隠れている等で読めない場合でも、これらが取れていれば後から取引先を特定できる。
社名を読めなかったときこそ、これらは必ず拾うこと。
- いずれも「発行元（請求元・支払先）」のものを返す。宛先（御中と書かれている側＝当院）のものを返してはならない。
- vendor_registration_number は "T" と数字13桁をそのまま返す（ハイフン・空白は入れない）。
- vendor_phone は書類の表記のまま返してよい（例: 03-6858-0311）。FAX番号は使わない。
- 読み取れないものは空文字 "" を返す。ここも推測してはならない。`

/** 通貨・円換算のJSON項目（プロンプトのJSONテンプレートに差し込む） */
const CURRENCY_JSON_FIELDS = `  "currency": "金額の通貨コード（ISO 4217。円なら JPY、$ や USD 表記なら USD、€ なら EUR）",
  "exchange_rate": 書類に記載された円への換算レート（例: "conversion rate of 158.17" → 158.17。記載が無ければnull）,
  "total_amount_jpy": 書類に記載された円建ての合計額（数値。記載が無ければnull）,
  "tax_amount_original": 消費税額（書類の通貨のまま。無ければnull）,
  "tax_amount_jpy": 書類に記載された円建ての消費税額（例: "JCT amount in JPY ¥3,163" → 3163。記載が無ければnull）,`

/** 通貨の判定ルール（プロンプト末尾に差し込む） */
const CURRENCY_RULES = `【通貨（currency）— 重要】
- 金額の通貨記号・通貨コードを必ず確認する。$・US$・USD → USD、€・EUR → EUR、£・GBP → GBP、¥・円・JPY → JPY。
- amount・items・payments の金額は書類に書かれた通貨のまま返す（$220.00 なら 220）。自分で円に換算してはならない。
- 円建ての記載（"JCT amount in JPY" など）は total_amount_jpy / tax_amount_jpy にだけ入れ、amount には入れない。
- exchange_rate は書類に換算レートが書かれている場合だけ返す。書かれていなければ null（推測で入れない）。`

/** 支払方法・振込先のJSON項目（プロンプトのJSONテンプレートに差し込む） */
const PAYMENT_JSON_FIELDS = `  "payment_method": "支払方法（bank_transfer=振込が必要/auto_debit=口座振替・自動引落し/credit_card=カード払い/unknown=判別不能）",
  "bank_info": {
    "bank_name": "銀行名（無ければ空文字）",
    "branch_name": "支店名",
    "account_type": "口座種別（普通/当座 など）",
    "account_number": "口座番号",
    "account_holder": "口座名義"
  },`

/** 複数支払い分割候補のJSON項目（プロンプトのJSONテンプレートに差し込む） */
const MULTI_PAYMENT_JSON_FIELD = `  "payments": [
    {
      "vendor_name": "この支払いの払込先・納付先",
      "amount": この支払いの個別金額（数値）,
      "issue_date": "発行日（YYYY-MM-DD形式。無ければnull）",
      "due_date": "支払期日・納期限・有効期限（YYYY-MM-DD形式。無ければnull）",
      "description": "この支払いの内容（払込内容・摘要）",
      "tax_category": "この支払いの税区分（課税10%/課税8%（軽減）/非課税/免税/不課税/未判定のいずれか）",
      "account_title": "この支払いの勘定科目（判定基準参照）"
    }
  ],`

/** Pay-easy（ペイジー）納付番号のJSON項目（プロンプトのJSONテンプレートに差し込む） */
const PAYEASY_JSON_FIELD = `  "payeasy": [
    {
      "kind": "何の納付か（例: 税金分／手数料分）",
      "institution_code": "収納機関番号・収納機関コード（5桁の数字のみ）",
      "customer_number": "お客様番号・納付番号（数字のみ。ハイフンや空白は除く）",
      "confirmation_number": "確認番号（6桁の数字のみ）",
      "amount": 納付金額（数値。円）,
      "due_date": "納期限・MPN有効期限（YYYY-MM-DD形式。無ければnull）",
      "declaration_number": "輸入申告番号・申告番号（無ければnull）",
      "note": "受入科目名・払込内容など内容が分かる文字列（無ければnull）"
    }
  ],`

/** Pay-easy（ペイジー）納付番号の抽出ルール（プロンプト末尾に差し込む） */
const PAYEASY_RULES = `【payeasy（Pay-easy納付番号）の抽出 — 重要】
銀行のPay-easy画面で入力する番号を抜き出す。入力を代わりに済ませるための項目なので、
1文字でも違うと納付できない。読み取れない項目は推測せず空文字にすること。

- 次の表題がある書類は、必ず payeasy を返すこと。
  「納付番号通知情報」「輸入申告代行手数料納付番号通知情報」
  「納付書」「払込票」など、収納機関番号と確認番号が印字されている書類も対象。
- 項目の呼び名は書類によって違うが、同じものとして扱うこと。
    収納機関番号 ＝ 収納機関コード      → institution_code
    お客様番号   ＝ 納付番号            → customer_number
    確認番号                            → confirmation_number
- **1つのファイルに2組ある場合は2件返すこと**（税金分と手数料分で1回ずつ納付するため）。
  ページごと・表題ごとに1件とする。
    表題に「手数料」が含まれる     → kind は「手数料分」
    それ以外の納付番号通知情報     → kind は「税金分」
- institution_code・customer_number・confirmation_number は**数字だけ**を返すこと
  （ハイフン・空白・全角数字は半角の数字に直す）。先頭の0も省略しないこと。
- due_date には「納期限」を入れる。空欄なら「MPN有効期限」を使う。どちらも無ければ null。
- declaration_number には「輸入申告番号」または「申告番号」を入れる。
  2枚の納付書を1件に紐づけるために使うので、両方の組に同じ番号を入れること。
- note には「受入科目名」（例: 消費・地方消費税）や「払込内容」（例: 輸入申告代行手数料）を入れる。
- Pay-easyの納付書でなければ payeasy は空配列 [] を返すこと。
- この payeasy の判定は【追加指示】の有無にかかわらず必ず行うこと。`

/** 複数支払いの分割判定ルール（プロンプト末尾に差し込む） */
const MULTI_PAYMENT_RULES = `【payments（複数支払いの分割候補）の判定基準 — 重要】
1つのファイルに「独立した支払い」が複数含まれる場合のみ、payments に各支払いを配列で返す。

- 分割する（payments に2件以上を返す）:
  払込先・収納機関・納付番号が異なる、独立した納付書・請求書・払込票が複数含まれている場合。
  例: 1ページ目が輸入申告代行手数料の払込票（払込先: 日本郵便株式会社）、2ページ目が消費・地方消費税の納付書（収納機関: 国税）
  → 手数料（支払手数料）と税金（租税公課）の2件に分割。
- 分割しない（payments は空配列 [] を返す）:
  1つの請求書・領収書の中に内訳明細（品目やサービスの行）が複数あるだけの場合。通常の請求書はこちら。
- 迷った場合は必ず空配列 [] を返すこと（安全側に倒す。誤った分割は通常の請求書を細切れにしてしまうため）。
- 分割する場合、各 amount はその支払い固有の個別金額とし、合計金額は使わない。
- 分割する場合も、vendor_name / amount などのトップレベル項目は従来どおり書類全体の代表値（合計金額など）を返す。
- 納付書の勘定科目: 消費税・法人税などの税金の納付 → 租税公課（選択肢に無ければそのまま「租税公課」と返してよい）。
- この payments の判定は【追加指示】の有無にかかわらず必ず行うこと。`

/**
 * 推測禁止ルール（プロンプト冒頭に差し込む）。
 * 書類から日本語が読み取れないPDF（非埋め込みCIDフォント等）で、
 * モデルが"それらしい会社名"を creative に埋めてしまう事故への歯止め。
 */
const NO_GUESS_RULES = `【厳守・最優先 — 推測の禁止】
- 書類に実際に書かれている文字だけを使うこと。書類に無い会社名・人名・品目名を創作してはならない。
- vendor_name は、書類に印字されている発行元の名称をそのまま写すこと。
- 「それらしい値」で埋めることを禁止する。読み取れない項目は推測せず、
  null（文字列項目は ""）を返すこと。空欄で返すほうが、間違った値を入れるより常に良い。
- 社名の一部しか読めない場合（例: 先頭の「ア」だけ読める）、残りを推測して社名を組み立ててはならない。
  読み切れないなら vendor_name は "" とすること。
- 赤い社印・角印・スタンプが文字に重なっている場合は、重なった部分を推測で補完しないこと。
  印影の下の文字が判別できるときだけ採用し、判別できなければ "" とする。
- 文字がかすれている・文字化けしている・そもそも文字が見当たらない場合は、
  無理に補完せず confidence を 0.5 未満にすること。
- 日付の**年**は、画像に書かれている場合のみ使うこと。和暦（令和・R）は西暦に直す。
  年が書かれていない場合は、年の部分を 0000 として "0000-MM-DD" の形で返すこと。
  知識や一般的な年を当ててはならない。誤った年は会計処理の誤りに直結する。`

/** 支払方法・振込先の判定ルール（プロンプト末尾に差し込む） */
const PAYMENT_EXTRACTION_RULES = `【支払方法（payment_method）の判定基準】
判定は必ず次の優先順位で行うこと（上から順に確認し、最初に該当したものを採用する）。

1) 口座振替・自動引落し（auto_debit）を最優先で確認する
   次のような記載が1つでもあれば auto_debit とする。
   「口座振替」「口座振替のご案内」「預金口座振替」「自動振替」「自動引落」「自動引落し」「自動引き落とし」
   「口座引落」「口座より引き落とし」「口座から引き落とし」「ご指定口座から引き落とし」
   「引落日」「引落し日」「引き落とし日」「振替日」「振替予定日」「口座振替日」
   「振替不能」「口座振替でお支払いいただいております」「今回は口座振替となります」
   「本請求書での振込は不要です」「お振込みは不要です」
   ※ 会社側の振込先口座が併記されていても、上記の記載があれば auto_debit を優先する
     （振替不能時の予備口座として併記されているだけのことが多いため）。

2) カード払い（credit_card）
   「クレジットカード」「カード払い」「カード決済」「〇〇カードでお支払い」などの記載 → credit_card

3) 都度振込（bank_transfer）
   上記1)2)に該当せず、「お振込先」「振込先」「振込口座」「お振込みください」「下記口座へお振込」など、
   こちらが能動的に振り込む必要がある記載がある → bank_transfer

4) いずれも判別できない場合 → unknown
   ※ 根拠のない推測はせず、素直に unknown を返すこと（後から人が仕分けするため）。

【振込先情報（bank_info）の抽出ルール】
- 振込先（銀行名・支店名・口座種別・口座番号・口座名義）が記載されていれば bank_info に抽出する
- 振込先の記載が一切無ければ bank_info は null を返す
- 各項目が部分的に欠ける場合、見つかった項目のみ埋め、無い項目は空文字にする`

/** フォールバック値 */
/** AI側が混み合って読み取れなかったことを示す印（warnings に入れる） */
export const OCR_BUSY_WARNING = "OCR_BUSY"

const FALLBACK_RESULT: OcrResult = {
  vendor_name: "",
  amount: null,
  issue_date: null,
  due_date: null,
  description: null,
  type: null,
  confidence: 0,
  tax_category: null,
  account_title: null,
  payment_method: "unknown",
  bank_info: null,
  items: [],
  payments: [],
  warnings: [],
  vendor_registration_number: "",
  vendor_address: "",
  vendor_phone: "",
  vendor_resolved_by: null,
  foreign_currency: null,
}

/** analyzeDocument のオプション */
interface AnalyzeOptions {
  /** 使用するGeminiモデルID */
  modelId?: string
  /** 判定に使用する書類種別リスト */
  documentTypes?: string[]
  /** 追加プロンプト指示（書類種別ごとに優先抽出項目を伝えるなど） */
  extraHint?: string
  /**
   * 取引先名が「過去に取引実績のある名前」かを判定する関数（任意）。
   * 社名がロゴ画像にしか無い書類（テキストレイヤーに社名が出てこない）で
   * 毎回警告が出るのを防ぐため、既知の取引先なら警告を出さない。
   */
  isKnownVendor?: (vendorName: string) => Promise<boolean>
  /**
   * 社名を読み取れなかった場合に、補助情報（登録番号・電話番号・住所）から
   * 過去の取引先を特定する関数（任意）。
   */
  resolveVendorByIdentifiers?: (identifiers: VendorIdentifiers) => Promise<ResolvedVendor | null>
}

/**
 * Gemini AIで書類画像を解析し、経理情報を抽出する
 * @param base64Data Base64エンコードされた画像/PDFデータ
 * @param mimeType ファイルのMIMEタイプ
 * @param options モデルIDや書類種別リスト
 * @returns 解析結果と使用モデル名
 */
export async function analyzeDocument(
  base64Data: string,
  mimeType: string,
  options?: AnalyzeOptions
): Promise<OcrResult & { model_used: string }> {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    console.error("GEMINI_API_KEY が設定されていません")
    return { ...FALLBACK_RESULT, model_used: "" }
  }

  const modelId = options?.modelId || DEFAULT_GEMINI_MODEL

  const genAI = new GoogleGenerativeAI(apiKey)
  const model = genAI.getGenerativeModel({ model: modelId })

  // 書類種別リストをプロンプトに動的に組み込む
  const typeList = options?.documentTypes?.length
    ? options.documentTypes.join("/")
    : "請求書/領収書/契約書"

  // 追加ヒント（呼び出し元から渡される書類別の優先抽出指示など）
  const extraHintBlock = options?.extraHint?.trim()
    ? `\n\n【追加指示】\n${options.extraHint.trim()}\n`
    : ""

  // PDFはテキストレイヤーを先に抽出してプロンプトに添える。
  // 日本語フォントが非埋め込みのPDFはGeminiが日本語を全く読めないため、
  // これを渡さないと取引先名などが推測で埋められてしまう（詳細は lib/pdf-text.ts）。
  const pdfText = mimeType === "application/pdf" ? await extractPdfText(Buffer.from(base64Data, "base64")) : null

  const sourceTextBlock = pdfText?.hasMeaningfulText
    ? `\n\n【書類のテキストデータ（PDFから機械的に抽出した正確な文字情報）】
以下は同じ書類から抽出した文字データです。画像の見え方と食い違う場合は必ずこちらを正としてください。
会社名・人名・品目名は、下記テキストに実在する表記だけを使うこと（レイアウトが崩れていても文字自体は正確です）。
--- テキストここから ---
${pdfText.text}
--- テキストここまで ---\n`
    : ""

  const prompt = `この画像は経理書類（${typeList}など）です。以下の情報をJSON形式で抽出してください。

${NO_GUESS_RULES}${sourceTextBlock}${extraHintBlock}

必ず以下のJSON形式のみで回答してください。余計なテキストは含めないでください。

{
  "vendor_name": "取引先名（会社名・店舗名）。読み取れない場合は空文字",
${VENDOR_IDENTIFIER_JSON_FIELDS}
  "amount": 金額（数値、税込。書類に記載の通貨のまま。見つからない場合はnull）,
${CURRENCY_JSON_FIELDS}
  "issue_date": "発行日（YYYY-MM-DD形式。見つからない場合はnull）",
  "due_date": "支払期日（YYYY-MM-DD形式。見つからない場合はnull）",
  "description": "摘要・品目の要約",
  "type": "書類種別（${typeList}のいずれか。判別できない場合はnull）",
  "confidence": 解析の確信度（0.0〜1.0）,
  "tax_category": "税区分（課税10%/課税8%（軽減）/非課税/免税/不課税/未判定のいずれか）",
  "account_title": "勘定科目（下記参照）",
${PAYMENT_JSON_FIELDS}
${MULTI_PAYMENT_JSON_FIELD}
${PAYEASY_JSON_FIELD}
  "items": [
    {
      "item_name": "品目名",
      "quantity": 数量（数値）,
      "unit_price": 単価（数値）,
      "amount": 金額（数値）,
      "category": "カテゴリ（商品代/手数料/輸送費/関税/消費税/値引き/その他）",
      "tax_rate": "税区分（課税10%/課税8%（軽減）/非課税/未判定）"
    }
  ]
}

【items（明細行）の抽出ルール】
- 書類に明細行がある場合、各行を個別に抽出する
- 明細がない書類（領収書など）は、書類全体を1行として items に含める
- 送料・手数料・代引手数料なども個別の行として抽出する
- カテゴリの分類: 商品代, 手数料, 輸送費, 関税, 消費税, 値引き, その他

【税区分の判定基準】
- 食品・飲料 → 課税8%（軽減）
- 医薬品 → 非課税の場合が多い（医薬品仕入は課税10%）
- 一般的な事務用品・サービス → 課税10%
- 判定できない場合 → 未判定

【勘定科目の判定基準（医療クリニック・皮膚科向け）】
- 医薬品・医療材料 → 仕入高
- 事務用品・日用品 → 消耗品費
- 電話・インターネット → 通信費
- 電気・ガス・水道 → 水道光熱費
- テナント賃料 → 地代家賃
- 医療機器リース → リース料
- 振込手数料・代行手数料 → 支払手数料
- 広告・ホームページ → 広告宣伝費
- 設備修理 → 修繕費
- 社会保険・損害保険 → 保険料
- スタッフ関連（食事補助等） → 福利厚生費
- その他 → 雑費

${VENDOR_IDENTIFIER_RULES}

${CURRENCY_RULES}

${PAYMENT_EXTRACTION_RULES}

${MULTI_PAYMENT_RULES}

${PAYEASY_RULES}`

  // 429（レート制限）対策: 最大4回まで指数バックオフでリトライ（5秒・10秒・20秒・40秒）
  const maxRetries = 4
  const backoffMs = [5000, 10000, 20000, 40000]
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const result = await model.generateContent([
        prompt,
        {
          inlineData: {
            data: base64Data,
            mimeType,
          },
        },
      ])

      const responseText = result.response.text()
      const parsed = parseOcrResponse(responseText)
      const verified = await resolveVendorName(parsed, pdfText, options)
      const converted = await applyCurrencyConversion(verified, responseText, pdfText?.text ?? "")
      return { ...converted, model_used: modelId }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      const is429 = errMsg.includes("429") || errMsg.toLowerCase().includes("too many requests") || errMsg.toLowerCase().includes("resource exhausted")

      // 429エラーで、リトライ余地があれば指数バックオフ（5秒・10秒・20秒・40秒）
      if (is429 && attempt < maxRetries) {
        const waitMs = backoffMs[attempt] ?? 40000
        console.warn(`Gemini429 リトライ${attempt + 1}/${maxRetries}（${waitMs}ms待機）`)
        await new Promise((resolve) => setTimeout(resolve, waitMs))
        continue
      }

      // 読み取れなかった理由を warnings に残す。
      // 「画像が不鮮明」と「AI側が混み合っていた」では案内が変わるため
      console.error("Gemini API エラー:", error)
      return {
        ...FALLBACK_RESULT,
        warnings: [is429 ? OCR_BUSY_WARNING : "OCR_FAILED"],
        model_used: modelId,
      }
    }
  }

  return { ...FALLBACK_RESULT, model_used: modelId }
}

/**
 * 取引先名を確定する。
 *
 * AIが返した社名をそのまま信じてよいかを順に確かめ、裏づけが取れない場合は
 * 補助情報（登録番号・電話番号・住所）から過去の取引先を特定する。
 * それも出来なければ取引先名を空欄にし、警告を付けて人の確認に回す。
 * 「読めない箇所を推測で埋めた社名」をそのまま登録しないことが目的。
 */
async function resolveVendorName(
  result: OcrResult,
  pdfText: { text: string; hasMeaningfulText: boolean } | null,
  options?: AnalyzeOptions
): Promise<OcrResult> {
  const guessed = result.vendor_name.trim()

  if (guessed) {
    // テキストレイヤーが無いPDF・画像は照合しようがないので、そのまま採用する
    if (!pdfText?.hasMeaningfulText) return result

    // 書類の文字として実在すれば確定
    if (isVendorSupportedByText(guessed, pdfText.text) !== false) return result

    // 社名がロゴ画像にしか無い書類（スズケン・ZO Skin Health等の定期請求書）は
    // テキストに社名が出てこないため、過去に取引実績があれば正しい読み取りとみなす
    if (options?.isKnownVendor && (await options.isKnownVendor(guessed))) return result
  }

  // ここに到達するのは「社名が空」または「書類の文字と一致せず取引実績も無い」場合。
  // 社名以外の識別情報から過去の取引先を特定できないか試す。
  if (options?.resolveVendorByIdentifiers) {
    const resolved = await options.resolveVendorByIdentifiers(result)
    if (resolved) {
      return { ...result, vendor_name: resolved.vendor_name, vendor_resolved_by: resolved.resolved_by }
    }
  }

  // 特定できなかった。推測値を登録してしまわないよう空欄にして人に確認してもらう
  return {
    ...result,
    vendor_name: "",
    // 人が必ず確認するよう、確信度を要確認の閾値未満まで落とす
    confidence: Math.min(result.confidence, 0.5),
    warnings: [
      ...result.warnings,
      guessed
        ? `${VENDOR_UNRESOLVED_WARNING}（AIの読み取り候補「${guessed}」は書類の文字と一致しないため採用していません）`
        : VENDOR_UNRESOLVED_WARNING,
    ],
  }
}

/** AI応答から読む通貨関連の項目 */
interface CurrencyHints {
  currency: unknown
  exchange_rate: number | null
  total_amount_jpy: number | null
  tax_amount_original: number | null
  tax_amount_jpy: number | null
}

/** AI応答のJSONから通貨関連の項目だけを取り出す（パース失敗時は全て空） */
function parseCurrencyHints(responseText: string): CurrencyHints {
  try {
    const cleaned = responseText.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim()
    const o = JSON.parse(cleaned) as Record<string, unknown>
    return {
      currency: o.currency,
      exchange_rate: normalizeAmount(o.exchange_rate),
      total_amount_jpy: normalizeAmount(o.total_amount_jpy),
      tax_amount_original: normalizeAmount(o.tax_amount_original),
      tax_amount_jpy: normalizeAmount(o.tax_amount_jpy),
    }
  } catch {
    return { currency: null, exchange_rate: null, total_amount_jpy: null, tax_amount_original: null, tax_amount_jpy: null }
  }
}

/**
 * 市場レート（ECB参照レート・Frankfurter API）を取得する。
 * 書類に換算レートの記載が無いときの代替。取得できなければ null（＝手動入力を求める）。
 * @param date 基準日 YYYY-MM-DD（未来日・不正値は最新レート）
 */
async function fetchMarketRate(currency: string, date: string | null): Promise<{ rate: number; date: string } | null> {
  const today = new Date().toISOString().slice(0, 10)
  const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today ? date : "latest"
  try {
    const res = await fetch(
      `https://api.frankfurter.dev/v1/${day}?base=${encodeURIComponent(currency)}&symbols=JPY`,
      { signal: AbortSignal.timeout(5000), cache: "no-store" }
    )
    if (!res.ok) return null
    const json = (await res.json()) as { date?: unknown; rates?: { JPY?: unknown } }
    const rate = json.rates?.JPY
    if (!isPlausibleJpyRate(rate)) return null
    return { rate, date: typeof json.date === "string" ? json.date : day }
  } catch (error) {
    console.warn("市場レートの取得に失敗:", error)
    return null
  }
}

/**
 * 外貨建て書類の金額を円に換算する。円建ての書類は何も変えずに返す。
 *
 * レートの優先順位:
 *   1. 請求書に記載の換算レート（テキストから正規表現で取得 → 無ければAIの読み取り）
 *   2. 請求書の円建て記載（合計額 or 消費税額）から逆算
 *   3. 発行日（無ければ当日）の市場レート
 *   4. いずれも無ければ換算せず、金額を空欄にして警告（推測の円額を入れない）
 *
 * 換算後は amount が円額、原通貨額・レート・方法は foreign_currency に残る。
 */
async function applyCurrencyConversion(
  result: OcrResult,
  responseText: string,
  sourceText: string
): Promise<OcrResult> {
  const hints = parseCurrencyHints(responseText)
  const currency = decideCurrency(hints.currency, sourceText)
  if (currency === "JPY") return { ...result, foreign_currency: null }

  const amountOriginal = result.amount
  let rate: number | null = null
  let method: ConversionMethod | null = null
  let rateDate: string | null = null
  let evidence: string | null = null
  let amountJpy: number | null = null

  // 1. 請求書に記載の換算レート
  const stated = extractStatedRate(sourceText)
  if (stated) {
    rate = stated.rate
    method = "invoice_rate"
    evidence = stated.evidence
  } else if (isPlausibleJpyRate(hints.exchange_rate)) {
    rate = hints.exchange_rate
    method = "invoice_rate"
    evidence = "AIが書類から読み取った換算レート"
  }

  // 2. 円建ての記載から逆算（合計額があればその円額をそのまま採用する）
  if (rate === null && amountOriginal) {
    if (hints.total_amount_jpy && isPlausibleJpyRate(hints.total_amount_jpy / amountOriginal)) {
      rate = Math.round((hints.total_amount_jpy / amountOriginal) * 100) / 100
      method = "invoice_jpy_derived"
      amountJpy = Math.round(hints.total_amount_jpy)
      evidence = `書類記載の円建て合計 ¥${amountJpy.toLocaleString()}`
    } else if (
      hints.tax_amount_jpy &&
      hints.tax_amount_original &&
      isPlausibleJpyRate(hints.tax_amount_jpy / hints.tax_amount_original)
    ) {
      rate = Math.round((hints.tax_amount_jpy / hints.tax_amount_original) * 100) / 100
      method = "invoice_jpy_derived"
      evidence = `書類記載の円建て消費税 ¥${hints.tax_amount_jpy.toLocaleString()} ÷ ${formatOriginalAmount(currency, hints.tax_amount_original)}`
    }
  }

  // 3. 市場レート（発行日 → 当日）
  if (rate === null && amountOriginal) {
    const market = await fetchMarketRate(currency, result.issue_date)
    if (market) {
      rate = market.rate
      method = "market_rate"
      rateDate = market.date
      evidence = `ECB参照レート（${market.date}）`
    }
  }

  if (rate !== null && amountOriginal !== null && amountJpy === null) {
    amountJpy = convertToJpy(amountOriginal, rate)
  }

  const foreign: ForeignCurrencyInfo = {
    currency,
    amount_original: amountOriginal,
    rate,
    method,
    rate_date: rateDate,
    amount_jpy: amountJpy,
    evidence,
  }

  // 明細・分割候補の金額も円に揃える（換算できなければ0/空にして円と誤認させない）
  const toJpy = (v: number) => (rate !== null ? convertToJpy(v, rate) : 0)
  const items = result.items.map((it) => ({ ...it, unit_price: toJpy(it.unit_price), amount: toJpy(it.amount) }))
  const payments = result.payments.map((p) => ({
    ...p,
    amount: p.amount !== null && rate !== null ? convertToJpy(p.amount, rate) : null,
  }))

  if (amountJpy === null) {
    // 4. 換算できなかった。推測の円額は入れず、空欄＋警告で人に入力してもらう
    return {
      ...result,
      amount: null,
      items,
      payments,
      foreign_currency: foreign,
      confidence: Math.min(result.confidence, 0.5),
      warnings: [
        ...result.warnings,
        `${CURRENCY_UNCONVERTED_WARNING_PREFIX}（${formatOriginalAmount(currency, amountOriginal)}）。円の金額を入力してください`,
      ],
    }
  }

  return { ...result, amount: amountJpy, items, payments, foreign_currency: foreign }
}

/** 自動仕分けルールの型 */
export interface AutoClassifyRule {
  keyword: string
  document_type: string
  priority: number
  is_active: boolean
}

/**
 * AI解析結果に自動仕分けルールを適用する
 * 取引先名や摘要にキーワードが含まれていたら、そのルールの種別を自動設定する
 * AIの判定より自動仕分けルールを優先
 */
export function applyAutoClassifyRules(
  result: OcrResult,
  rules: AutoClassifyRule[]
): OcrResult {
  // 有効なルールのみ、優先度の高い順に適用
  const activeRules = rules
    .filter((r) => r.is_active)
    .sort((a, b) => b.priority - a.priority)

  const searchText = `${result.vendor_name} ${result.description ?? ""}`.toLowerCase()

  for (const rule of activeRules) {
    if (searchText.includes(rule.keyword.toLowerCase())) {
      return { ...result, type: rule.document_type }
    }
  }

  return result
}

/**
 * テキストデータからGemini AIで経理情報を抽出する（Word/Excel/CSV用）
 * @param text 抽出済みのテキストデータ
 * @param options モデルIDや書類種別リスト
 * @returns 解析結果と使用モデル名
 */
export async function analyzeDocumentFromText(
  text: string,
  options?: AnalyzeOptions
): Promise<OcrResult & { model_used: string }> {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    console.error("GEMINI_API_KEY が設定されていません")
    return { ...FALLBACK_RESULT, model_used: "" }
  }

  const modelId = options?.modelId || DEFAULT_GEMINI_MODEL

  const genAI = new GoogleGenerativeAI(apiKey)
  const model = genAI.getGenerativeModel({ model: modelId })

  const typeList = options?.documentTypes?.length
    ? options.documentTypes.join("/")
    : "請求書/領収書/契約書"

  const prompt = `以下は経理書類（${typeList}など）のテキストデータです。以下の情報をJSON形式で抽出してください。

${NO_GUESS_RULES}

必ず以下のJSON形式のみで回答してください。余計なテキストは含めないでください。

{
  "vendor_name": "取引先名（会社名・店舗名）。読み取れない場合は空文字",
${VENDOR_IDENTIFIER_JSON_FIELDS}
  "amount": 金額（数値、税込。書類に記載の通貨のまま。見つからない場合はnull）,
${CURRENCY_JSON_FIELDS}
  "issue_date": "発行日（YYYY-MM-DD形式。見つからない場合はnull）",
  "due_date": "支払期日（YYYY-MM-DD形式。見つからない場合はnull）",
  "description": "摘要・品目の要約",
  "type": "書類種別（${typeList}のいずれか。判別できない場合はnull）",
  "confidence": 解析の確信度（0.0〜1.0）,
  "tax_category": "税区分（課税10%/課税8%（軽減）/非課税/免税/不課税/未判定のいずれか）",
  "account_title": "勘定科目（下記参照）",
${PAYMENT_JSON_FIELDS}
${MULTI_PAYMENT_JSON_FIELD}
${PAYEASY_JSON_FIELD}
  "items": [
    {
      "item_name": "品目名",
      "quantity": 数量（数値）,
      "unit_price": 単価（数値）,
      "amount": 金額（数値）,
      "category": "カテゴリ（商品代/手数料/輸送費/関税/消費税/値引き/その他）",
      "tax_rate": "税区分（課税10%/課税8%（軽減）/非課税/未判定）"
    }
  ]
}

【items（明細行）の抽出ルール】
- 書類に明細行がある場合、各行を個別に抽出する
- 明細がない書類（領収書など）は、書類全体を1行として items に含める
- 送料・手数料・代引手数料なども個別の行として抽出する
- カテゴリの分類: 商品代, 手数料, 輸送費, 関税, 消費税, 値引き, その他

【税区分の判定基準】
- 食品・飲料 → 課税8%（軽減）
- 医薬品 → 非課税の場合が多い（医薬品仕入は課税10%）
- 一般的な事務用品・サービス → 課税10%
- 判定できない場合 → 未判定

【勘定科目の判定基準（医療クリニック・皮膚科向け）】
- 医薬品・医療材料 → 仕入高
- 事務用品・日用品 → 消耗品費
- 電話・インターネット → 通信費
- 電気・ガス・水道 → 水道光熱費
- テナント賃料 → 地代家賃
- 医療機器リース → リース料
- 振込手数料・代行手数料 → 支払手数料
- 広告・ホームページ → 広告宣伝費
- 設備修理 → 修繕費
- 社会保険・損害保険 → 保険料
- スタッフ関連（食事補助等） → 福利厚生費
- その他 → 雑費

${VENDOR_IDENTIFIER_RULES}

${CURRENCY_RULES}

${PAYMENT_EXTRACTION_RULES}

${MULTI_PAYMENT_RULES}

${PAYEASY_RULES}

--- テキストデータ ---
${text}`

  try {
    const result = await model.generateContent(prompt)
    const responseText = result.response.text()
    const parsed = parseOcrResponse(responseText)
    const converted = await applyCurrencyConversion(parsed, responseText, text)
    return { ...converted, model_used: modelId }
  } catch (error) {
    console.error("Gemini API エラー (テキスト解析):", error)
    return { ...FALLBACK_RESULT, model_used: modelId }
  }
}

/** 名刺AI解析結果の型 */
export interface BusinessCardResult {
  company_name: string
  department: string
  name: string
  title: string
  email: string
  phone: string
  mobile: string
  address: string
  website: string
}

const BUSINESS_CARD_FALLBACK: BusinessCardResult = {
  company_name: "",
  department: "",
  name: "",
  title: "",
  email: "",
  phone: "",
  mobile: "",
  address: "",
  website: "",
}

/**
 * Gemini AIで名刺画像/PDFを解析し、連絡先情報を抽出する
 */
export async function analyzeBusinessCard(
  base64Data: string,
  mimeType: string
): Promise<BusinessCardResult> {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    console.error("GEMINI_API_KEY が設定されていません")
    return BUSINESS_CARD_FALLBACK
  }

  const genAI = new GoogleGenerativeAI(apiKey)
  const model = genAI.getGenerativeModel({ model: DEFAULT_GEMINI_MODEL })

  const prompt = `この画像は名刺です。以下の情報をJSON形式で抽出してください。
必ず以下のJSON形式のみで回答してください。余計なテキストやマークダウン記号は含めないでください。
情報が見つからない項目は空文字列("")にしてください。

{
  "company_name": "会社名・団体名",
  "department": "部署名",
  "name": "氏名（フルネーム）",
  "title": "役職・肩書き",
  "email": "メールアドレス",
  "phone": "固定電話番号",
  "mobile": "携帯電話番号",
  "address": "住所",
  "website": "ウェブサイトURL"
}

【抽出ルール】
- 電話番号は固定電話と携帯電話を区別する（090/080/070始まりは携帯）
- 複数のメールアドレスがある場合は最初の1件のみ
- 住所は郵便番号も含めて1行にまとめる
- 氏名は姓と名の間に全角スペースを入れる`

  try {
    const result = await model.generateContent([
      prompt,
      {
        inlineData: {
          data: base64Data,
          mimeType,
        },
      },
    ])

    const responseText = result.response.text()
    const cleaned = responseText
      .replace(/```json\s*/g, "")
      .replace(/```\s*/g, "")
      .trim()

    const parsed = JSON.parse(cleaned) as Record<string, unknown>
    return {
      company_name: typeof parsed.company_name === "string" ? parsed.company_name : "",
      department: typeof parsed.department === "string" ? parsed.department : "",
      name: typeof parsed.name === "string" ? parsed.name : "",
      title: typeof parsed.title === "string" ? parsed.title : "",
      email: typeof parsed.email === "string" ? parsed.email : "",
      phone: typeof parsed.phone === "string" ? parsed.phone : "",
      mobile: typeof parsed.mobile === "string" ? parsed.mobile : "",
      address: typeof parsed.address === "string" ? parsed.address : "",
      website: typeof parsed.website === "string" ? parsed.website : "",
    }
  } catch (error) {
    console.error("Gemini 名刺解析エラー:", error)
    return BUSINESS_CARD_FALLBACK
  }
}

/**
 * 金額を数値に正規化する。
 * - number ならそのまま（NaNはnull）
 * - string なら カンマ・通貨記号（¥/￥/$）・「円」・空白 を除去して数値化
 * - 数値化できない場合は null
 *
 * Geminiが金額を "1,200" / "¥1,200" / "1200円" のような文字列で返しても
 * null落ち（→0登録）にならないようにする。
 */
export function normalizeAmount(raw: unknown): number | null {
  if (typeof raw === "number") return isNaN(raw) ? null : raw
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[,，¥￥$＄円\s]/g, "")
    if (cleaned === "") return null
    const n = Number(cleaned)
    return isNaN(n) ? null : n
  }
  return null
}

/**
 * 支払方法を正規化する。許可された値以外・未指定は "unknown" にフォールバックする。
 */
export function normalizePaymentMethod(raw: unknown): PaymentMethod {
  if (typeof raw === "string" && (PAYMENT_METHODS as readonly string[]).includes(raw)) {
    return raw as PaymentMethod
  }
  return "unknown"
}

/**
 * 振込先情報を正規化する。
 * - オブジェクトなら各項目を文字列化（無い項目は空文字）
 * - すべて空なら null（＝振込先記載なし）
 * - それ以外（null・文字列など）は null
 */
export function normalizeBankInfo(raw: unknown): BankInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
  const info: BankInfo = {
    bank_name: str(o.bank_name),
    branch_name: str(o.branch_name),
    account_type: str(o.account_type),
    account_number: str(o.account_number),
    account_holder: str(o.account_holder),
  }
  // 全項目が空なら振込先記載なしとみなす
  const hasAny = Object.values(info).some((v) => v !== "")
  return hasAny ? info : null
}

/**
 * Geminiの応答テキストからJSONをパースする
 * 失敗時はフォールバック値を返す
 */
/**
 * Pay-easy（ペイジー）の納付番号を整える。
 *
 * 銀行の入力欄にそのまま貼れる形にするため、**数字だけ**にして保存する。
 * ハイフン・空白・全角数字が混ざると、コピーしても弾かれてしまう。
 *
 * 番号が揃っていない組（3項目のどれかが読めなかった組）も捨てずに残す。
 * 担当が手で補えるようにするため（捨てると書類が納付書だったことも分からなくなる）。
 */
function normalizePayEasy(value: unknown): PayEasyEntry[] {
  if (!Array.isArray(value)) return []

  /** 全角を半角に直し、数字だけを取り出す */
  const digits = (v: unknown): string =>
    typeof v === "string" || typeof v === "number"
      ? String(v)
          .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
          .replace(/\D/g, "")
      : ""
  const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "")

  const entries: PayEasyEntry[] = []
  for (const row of value) {
    if (!row || typeof row !== "object") continue
    const r = row as Record<string, unknown>
    const institution = digits(r.institution_code)
    const customer = digits(r.customer_number)
    const confirmation = digits(r.confirmation_number)
    // 3項目すべてが空なら納付書ではない
    if (!institution && !customer && !confirmation) continue

    entries.push({
      kind: text(r.kind) || (/手数料/.test(text(r.note)) ? "手数料分" : "税金分"),
      institution_code: institution,
      customer_number: customer,
      confirmation_number: confirmation,
      amount: typeof r.amount === "number" && r.amount > 0 ? r.amount : null,
      due_date: normalizeDateString(r.due_date),
      declaration_number: digits(r.declaration_number) || null,
      note: text(r.note) || null,
      paid_at: null,
    })
  }

  // 税金分を先に出す（銀行では金額の大きい税金分から納付することが多い）
  return entries.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "税金分" ? -1 : 1))
}

/** YYYY-MM-DD だけを受け取る（それ以外の書き方は null にして推測しない） */
/**
 * 日付を YYYY-MM-DD に整える。読み取れない・ありえない日付は null を返す。
 *
 * 年が印字されていない切符や利用明細では、AIが「0000-10-23」のように
 * 年を 0000 で返すことがある。そのまま保存すると20日締めの判定や
 * 会計士さんへの提出で日付として扱えなくなるため、ここで弾く。
 * null にすると、呼び出し側で申請日が使われる。
 */
function normalizeDateString(value: unknown): string | null {
  if (typeof value !== "string") return null
  const m = value.trim().match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/)
  if (!m) return null
  const [, y, mo, d] = m
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  // ありえない日付は読み取り失敗として扱う
  if (year < 2000 || year > 2100) return null
  if (month < 1 || month > 12) return null
  if (day < 1 || day > 31) return null

  /*
   * 立替の領収書としてありえない年は、読み取り失敗として扱う。
   *
   * 年が印字されていない切符や利用明細で、AIが知識から年を補ってしまい、
   * 2026年の交通費が2024年で登録され、会計士さんへの提出にそのまま出た。
   * 先の日付、または1年以上前の日付は、年を読み違えた可能性が高い。
   * ここで null にすると、本人に日付をうかがう流れに入る。
   */
  const parsed = Date.parse(`${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}T00:00:00+09:00`)
  if (Number.isFinite(parsed)) {
    const now = Date.now()
    const oneDay = 86400000
    if (parsed > now + oneDay) return null // 未来の日付
    if (parsed < now - 400 * oneDay) return null // 1年以上前
  }

  return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`
}

function parseOcrResponse(responseText: string): OcrResult {
  try {
    // マークダウンのコードブロックを除去
    const cleaned = responseText
      .replace(/```json\s*/g, "")
      .replace(/```\s*/g, "")
      .trim()

    const parsed = JSON.parse(cleaned) as Record<string, unknown>

    /** 文字列項目を安全に取り出す（未指定・型違いは空文字） */
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")

    // 明細行をパース
    const items: OcrItem[] = []
    if (Array.isArray(parsed.items)) {
      for (const item of parsed.items) {
        if (item && typeof item === "object") {
          const i = item as Record<string, unknown>
          items.push({
            item_name: typeof i.item_name === "string" ? i.item_name : "",
            quantity: typeof i.quantity === "number" ? i.quantity : 1,
            unit_price: normalizeAmount(i.unit_price) ?? 0,
            amount: normalizeAmount(i.amount) ?? 0,
            category: typeof i.category === "string" ? i.category : "その他",
            tax_rate: typeof i.tax_rate === "string" ? i.tax_rate : "未判定",
          })
        }
      }
    }

    // 複数支払いの分割候補をパース（2件以上のときのみ有効。1件以下は分割なし扱い）
    const payments: SplitPayment[] = []
    if (Array.isArray(parsed.payments)) {
      for (const p of parsed.payments) {
        if (p && typeof p === "object") {
          const o = p as Record<string, unknown>
          const vendor = typeof o.vendor_name === "string" ? o.vendor_name.trim() : ""
          const amount = normalizeAmount(o.amount)
          // 払込先と金額の両方が取れていない行は無効
          if (!vendor && amount === null) continue
          payments.push({
            vendor_name: vendor,
            amount,
            issue_date: normalizeDateString(o.issue_date),
            due_date: typeof o.due_date === "string" ? o.due_date : null,
            description: typeof o.description === "string" ? o.description : null,
            tax_category: typeof o.tax_category === "string" ? o.tax_category : null,
            account_title: typeof o.account_title === "string" ? o.account_title : null,
          })
        }
      }
    }

    return {
      vendor_name: typeof parsed.vendor_name === "string" ? parsed.vendor_name : "",
      amount: normalizeAmount(parsed.amount),
      issue_date: normalizeDateString(parsed.issue_date),
      due_date: typeof parsed.due_date === "string" ? parsed.due_date : null,
      description: typeof parsed.description === "string" ? parsed.description : null,
      type: typeof parsed.type === "string" ? parsed.type : null,
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
      tax_category: typeof parsed.tax_category === "string" ? parsed.tax_category : null,
      account_title: typeof parsed.account_title === "string" ? parsed.account_title : null,
      payment_method: normalizePaymentMethod(parsed.payment_method),
      bank_info: normalizeBankInfo(parsed.bank_info),
      items,
      payments: payments.length >= 2 ? payments : [],
      payeasy: normalizePayEasy(parsed.payeasy),
      warnings: [],
      vendor_registration_number: str(parsed.vendor_registration_number),
      vendor_address: str(parsed.vendor_address),
      vendor_phone: str(parsed.vendor_phone),
      vendor_resolved_by: null,
      foreign_currency: null,
    }
  } catch {
    console.error("Gemini応答のJSONパースに失敗:", responseText)
    return FALLBACK_RESULT
  }
}

/** 支払い内容の要約に使う入力（書類の既存データから組み立てる） */
export interface PaymentPurposeInput {
  vendor_name?: string | null
  type?: string | null
  amount?: number | null
  description?: string | null
  account_title?: string | null
  items?: Array<{ item_name?: string | null; category?: string | null }>
}

/**
 * 書類の既存データ（取引先・種別・摘要・品目など）から、支払い内容をAIで簡潔に要約する。
 * best-effort。判定不能・失敗時は空文字を返す（無理に埋めない）。
 * @returns 20〜40字目安の日本語要約（失敗・判定不能時は ""）
 */
export async function summarizePaymentPurpose(
  input: PaymentPurposeInput,
  options?: { modelId?: string }
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return ""

  // 要約の材料を組み立てる（空要素は除外）
  const itemNames = (input.items ?? [])
    .map((it) => (typeof it?.item_name === "string" ? it.item_name.trim() : ""))
    .filter((n) => n.length > 0)
  const material = [
    input.vendor_name ? `取引先: ${input.vendor_name}` : "",
    input.type ? `種別: ${input.type}` : "",
    input.account_title ? `勘定科目: ${input.account_title}` : "",
    input.amount != null ? `金額: ${input.amount}円` : "",
    input.description ? `摘要: ${input.description}` : "",
    itemNames.length ? `品目: ${itemNames.slice(0, 8).join(" / ")}` : "",
  ]
    .filter((s) => s.length > 0)
    .join("\n")

  // 材料が乏しすぎる場合はAIを呼ばず空を返す
  if (material.trim().length < 3) return ""

  const modelId = options?.modelId || DEFAULT_GEMINI_MODEL
  const genAI = new GoogleGenerativeAI(apiKey)
  const model = genAI.getGenerativeModel({ model: modelId })

  const prompt = `次の経理書類の情報から、この支払いが「何の支払いか（支払い内容）」を日本語で簡潔に要約してください。

条件:
- 20〜40字程度。区分名（例: セミナー代・講演料・薬剤代・電気料金・消防設備点検 等）が分かる表現にする。
- 品目が複数ある場合は代表品目＋「ほか」等でまとめる。
- 要約の一文のみを返す。前置き・記号・引用符・改行・説明は一切付けない。
- 判定できない場合は空文字だけを返す。

--- 書類情報 ---
${material}`

  try {
    const result = await model.generateContent(prompt)
    let text = result.response.text() ?? ""
    // 先頭行のみ・前後の引用符/空白を除去（best-effort）
    text = text.split(/\r?\n/)[0]?.trim() ?? ""
    text = text.replace(/^["「『]+/, "").replace(/["」』]+$/, "").trim()
    if (text.length > 60) text = text.slice(0, 60)
    return text
  } catch (error) {
    console.error("支払い内容の要約に失敗:", error)
    return ""
  }
}
