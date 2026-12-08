// ═══════════════════════════════════════════════════════════════════════════════
//  AI AGENT RUNNER — vòng lặp gọi Gemini + chạy tool, dùng chung cho:
//    1. Trợ lý trong dashboard (/api/mcp-agent/chat) — người hỏi, agent trả lời
//    2. Trợ lý TỰ ĐỘNG theo lịch (cron/aiAgentCron) — không có người ngồi xem
//
//  Vì (2) chạy khi không ai giám sát, mặc định ở đây là AN TOÀN:
//  không truyền allowWrite thì agent CHỈ gọi được tool đọc.
// ═══════════════════════════════════════════════════════════════════════════════

import { TOOLS } from '../routes/mcp'
import { Tool, ToolCtx, ToolError } from '../lib/mcpTypes'
import { toGeminiSchema } from '../lib/geminiSchema'
import { goiDeepSeek } from './aiDeepSeek'

/* Model theo thứ tự ưu tiên (bảng model ổn định của Google, 30/09/2026). Không viết cứng
 * MỘT model vì hai kiểu hỏng đã gặp trong CÙNG một ngày:
 *   · 404 "no longer available to new users" — Google khoá model cũ với KEY MỚI
 *   · 503 "experiencing high demand" — model quá tải tạm thời
 * 404 ⇒ model đó không bao giờ dùng được với key này: nhớ lại, lượt sau bỏ qua.
 * 503/5xx/mất mạng ⇒ tạm thời: chờ ngắn thử lại CÙNG model một lần, rồi sang model kế.
 * 429 ⇒ hết hạn mức — hạn mức miễn phí tính RIÊNG từng model nên sang model kế ngay.
 * Quá tải thì KHÔNG nhớ lại: không vì vài phút quá tải mà hạ cấp model mãi mãi. */
const DS_MODEL = [...new Set([
    process.env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash',
].filter(Boolean) as string[])]
const GEMINI_URL = (m: string) => `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`
/** Model trả 404 cho từng key — bỏ qua ở các lượt sau (tới khi khởi động lại). */
const khongDungChoKey = new Map<string, Set<string>>()
const MA_TAM_THOI = new Set([500, 502, 503, 504])
const ngu = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Mọi model đều đang quá tải / hết hạn mức / mất mạng — THỬ LẠI SAU là đúng, không phải
 *  lỗi cấu hình. Cron dựa vào lớp lỗi này để hẹn chạy lại thay vì bỏ lỡ cả ngày. */
export class LoiGeminiTamThoi extends Error {
    readonly tamThoi = true
}

/** Key Gemini HẾT TIỀN — HTTP 402 hết tín dụng trả trước (key KENGISTORE 24/10/2026). Kế thừa LoiGeminiTamThoi để chayAgent
 *  chuyển sang DeepSeek y như hết hạn mức ("hết hạn mức thì đổi qua DeepSeek"), nhưng KHÔNG tự khỏi: chờ / thử lại vô ích,
 *  phải nạp tiền hoặc đổi key ⇒ cron không hẹn chạy lại, chỗ hiện lỗi phải xét lớp này TRƯỚC LoiGeminiTamThoi. */
export class LoiGeminiHetTien extends LoiGeminiTamThoi {
    /** Câu cho người dùng, không kèm chi tiết kỹ thuật. Key DeepSeek chỉ nhập được ở Marketing Studio (tab Trợ lý AI của
     *  trang Cài đặt chỉ có ô Gemini). */
    static readonly CAU = 'Key Gemini của cửa hàng đã HẾT TIỀN (Google báo hết tín dụng trả trước) — nạp thêm ở AI Studio (ai.studio/projects), đổi key Gemini khác ở Cài đặt › Trợ lý AI, hoặc thêm key DeepSeek dự phòng ở mục AI & MCP (Marketing Studio)'
    constructor(chiTiet: string) { super(`${LoiGeminiHetTien.CAU}. (${chiTiet})`) }
}
/* Google báo hết tiền / chưa bật thanh toán. Thường là HTTP 402 ("Your prepayment credits are depleted…"); dò thêm chữ cho
 * trường hợp mang mã khác (403 "requires billing to be enabled"…). KHÔNG dò chữ "billing" trần: câu 429 thường ngày của
 * Google ("…please check your plan and billing details") là hết hạn mức — chờ được, không phải hết tiền. */
const HET_TIEN = /prepayment|credits? (?:are |is |have been )?(?:depleted|exhausted)|(?:enable|requires?) billing|billing account[^.]{0,60}\b(?:disabled|closed|suspended)/i

/**
 * Tool ĐẨY RA NGOÀI cho người lạ thấy hoặc động vào tiền/kho.
 * Job tự động muốn dùng phải khai TÊN CỤ THỂ trong allowedTools — bật allowWrite
 * chung chung là chưa đủ. Mục đích: một job "quét bình luận" lỡ hiểu sai chỉ thị
 * cũng không thể tự lên đơn hay đăng bài lên fanpage.
 */
export const TOOL_NHAY_CAM = new Set([
    // Marketing Studio 05/09/2026: soan bai va len lich deu la thao tac
    // co the dan toi noi dung xuat hien tren trang khach hang.
    'mkt_soan_noi_dung',
    'mkt_len_lich_dang',
    // 30/09: AI tự duyệt — CHỈ chạy được khi thương hiệu bật công tắc, vẫn phải gọi đích danh
    'mkt_duyet_noi_dung',
    'create_sale',
    'record_debt_payment',
    'fanpage_create_post',
    'fanpage_reply_comment',
    'fanpage_hide_comment',
    'fanpage_manage_scheduled_post',
    // Thêm 2026-08-15: sửa/xoá công khai + tiêu tiền quảng cáo
    'fanpage_edit_post',
    'fanpage_delete_post',
    'fanpage_delete_comment',
    'fanpage_like_comment',
    'fanpage_ads_set_campaign_status',
    'fanpage_boost_post',
    'fanpage_send_message',
    // 31/10/2026: AI tự quản gian Shopee — đăng sản phẩm / đổi giá / ẩn-hiện là thao tác công khai trên sàn
    'shopee_create_listing',
    'shopee_update_price',
    'shopee_toggle_listing',
    // 08/12/2026: trợ lý AI quản giá gian Lazada (qua Lazada Pilot) — đổi giá là thao tác công khai trên sàn
    'lazada_update_price',
])

export type KetQuaChay = {
    reply: string
    toolCalls: { name: string; args: any; ok: boolean; error?: string }[]
    steps: number
    chamTran: boolean
    /** Lượt này (từ một bước nào đó) chạy bằng DeepSeek vì Gemini hết hạn mức / quá tải — lý do kèm theo. */
    doiSangDeepSeek?: string
    /** …và lý do là key Gemini HẾT TIỀN (LoiGeminiHetTien) — không tự khỏi như quá tải, phải báo nạp tiền / đổi key. */
    geminiHetTien?: boolean
}

export type ThamSoChay = {
    apiKey: string
    /** Key DeepSeek DỰ PHÒNG: Gemini hết hạn mức / quá tải ở mọi model thì chạy tiếp bằng DeepSeek. */
    deepseekKey?: string
    systemPrompt: string
    ctx: ToolCtx
    /** Lời người dùng hỏi, hoặc chỉ thị của job tự động */
    message: string
    /** Lịch sử hội thoại (chỉ dùng cho chat) */
    history?: any[]
    maxSteps?: number
    /** Cho phép tool ghi. Mặc định FALSE — job tự động phải bật có chủ đích. */
    allowWrite?: boolean
    /** Chỉ cho phép đúng các tool này (tên). Rỗng/không truyền = mọi tool hợp lệ. */
    allowedTools?: string[]
    /**
     * CÓ NGƯỜI ĐANG NGỒI XEM (luồng chat dashboard).
     * Khi true, tool nhạy cảm không cần khai đích danh — người dùng thấy ngay
     * agent định làm gì và chặn được. Job tự động PHẢI để false (mặc định).
     */
    giamSat?: boolean
    /**
     * Công cụ NGƯỜI HỎI không có quyền dùng (01/12/2026 — lib/quyenToolAi: thuế / sổ sách / lương theo quyền của trang web).
     * Loại khỏi bộ TRƯỚC mọi luật khác, kể cả khi allowedTools có khai tên: model không thấy, có gọi bừa cũng không chạy.
     */
    boTool?: string[]
    /** Ghi log từng bước (job tự động dùng để soi lại) */
    onStep?: (info: { step: number; calls: string[] }) => void
    /**
     * BỘ CÔNG CỤ RIÊNG thay cho bộ MCP (20/10/2026 — chatbot trả lời KHÁCH, routes/chatbot.ts): có thì agent CHỈ thấy
     * đúng các công cụ này, bỏ qua allowWrite / allowedTools / giamSat. Bộ MCP có công cụ trả giá vốn, khách hàng, doanh
     * thu ⇒ không bao giờ được lọt vào hội thoại với người lạ.
     */
    tools?: Tool[]
}

/**
 * 429 của Gemini nói rõ hết hạn mức gì: QuotaFailure.violations[].quotaId (…PerMinute… /
 * …PerDay…) và RetryInfo.retryDelay ("38s"). Hết theo PHÚT thì chờ vài chục giây là chạy
 * tiếp được; hết theo NGÀY thì tới khoảng 14:00 giờ VN (nửa đêm giờ Mỹ) mới làm mới.
 */
export function doc429(data: any): { theoNgay: boolean; choMs: number | null } {
    const ds: any[] = Array.isArray(data?.error?.details) ? data.error.details : []
    const quota = ds.flatMap(d => (Array.isArray(d?.violations) ? d.violations : []).map((v: any) => `${v?.quotaId || ''} ${v?.quotaMetric || ''}`))
    const tre = ds.find(d => String(d?.['@type'] || '').includes('RetryInfo'))?.retryDelay
    const giay = parseFloat(String(tre ?? ''))
    return { theoNgay: quota.some(q => /PerDay/i.test(q)), choMs: Number.isFinite(giay) ? Math.ceil(giay * 1000) : null }
}

/** `choHetPhut`: hết hạn mức theo phút thì CHỜ rồi thử lại cùng model (chỉ khi không có
 *  nhà cung cấp dự phòng — có DeepSeek thì chuyển luôn, khỏi bắt tác vụ đứng chờ). */
async function callGemini(contents: any[], apiKey: string, systemPrompt: string, tools: any[], choHetPhut = true): Promise<any> {
    const bo = khongDungChoKey.get(apiKey) || new Set<string>()
    const conLai = DS_MODEL.filter(m => !bo.has(m))
    const thu = conLai.length ? conLai : DS_MODEL   // mọi model từng 404 ⇒ thử lại hết (key có thể đã được mở)
    const vet: string[] = []
    let coTamThoi = false
    let hetNgay = 0, hetKhac = 0

    for (const model of thu) {
        const body = JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            tools,
            /* Dòng Gemini 3: Google KHUYẾN CÁO giữ temperature mặc định 1.0 — hạ thấp có thể
             * làm model LẶP VÒNG (với agent nhiều bước là đốt hết số bước). 0.2 chỉ cho 2.x. */
            ...(/^gemini-2\./.test(model) ? { generationConfig: { temperature: 0.2 } } : {}),
        })
        for (let lan = 0; lan < 2; lan++) {
            let res: Response
            try {
                res = await fetch(`${GEMINI_URL(model)}?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                    signal: AbortSignal.timeout(90_000),
                })
            } catch {
                coTamThoi = true
                vet.push(`${model}: không nhận được phản hồi`)
                if (lan === 0) { await ngu(2_000); continue }
                break
            }
            const text = await res.text()
            let data: any = null
            try { data = JSON.parse(text) } catch { /* 5xx của Google có khi là trang HTML */ }
            if (res.ok) {
                if (!data) throw new Error(`Gemini trả về non-JSON (HTTP ${res.status}, ${model}): ${text.slice(0, 300)}`)
                return data
            }
            const loi = data?.error?.message || text.slice(0, 200)
            /* Hết tiền: thanh toán tính theo PROJECT của key ⇒ đổi model hay thử lại đều vô ích — báo ngay. Không nhớ vào
             * khongDungChoKey: nạp tiền xong là lượt sau chạy lại được ngay. */
            if (res.status === 402 || HET_TIEN.test(loi)) throw new LoiGeminiHetTien(`${model}: HTTP ${res.status} — ${String(loi).slice(0, 200)}`)
            if (res.status === 404) {
                bo.add(model); khongDungChoKey.set(apiKey, bo)
                vet.push(`${model}: không dùng được với key này`)
                console.warn(`[AiAgent] ${model} → 404 với key này, bỏ qua từ giờ: ${loi}`)
                break
            }
            if (res.status === 429) {
                coTamThoi = true
                const q = doc429(data)
                if (q.theoNgay) { hetNgay++; vet.push(`${model}: hết hạn mức NGÀY (429)`); break }
                hetKhac++
                vet.push(`${model}: hết hạn mức theo phút (429${q.choMs ? `, chờ ${Math.ceil(q.choMs / 1000)}s` : ''})`)
                if (choHetPhut && lan === 0 && q.choMs !== null && q.choMs <= 65_000) { await ngu(q.choMs + 500); continue }
                break
            }
            if (MA_TAM_THOI.has(res.status)) {
                coTamThoi = true
                vet.push(`${model}: ${res.status} ${/demand|overload/i.test(loi) ? 'quá tải' : 'lỗi tạm thời'}`)
                if (lan === 0) {
                    const cho = Number(res.headers.get('retry-after'))
                    await ngu(Math.min(8_000, cho > 0 ? cho * 1000 : 2_500))
                    continue
                }
                break
            }
            /* Lỗi thật (key sai, yêu cầu sai, nội dung bị chặn…): đổi model cũng vô ích — báo ngay. */
            throw new Error(`Gemini lỗi HTTP ${res.status} (${model}): ${loi}`)
        }
    }
    const chiTiet = vet.slice(-8).join('; ')
    if (hetNgay && !hetKhac)
        throw new LoiGeminiTamThoi(`Key Gemini đã dùng hết hạn mức NGÀY (gói miễn phí) — Google làm mới khoảng 14:00 giờ VN. Thêm key DeepSeek dự phòng (mục AI & MCP) để tác vụ vẫn chạy, hoặc bật thanh toán cho key Gemini. (${chiTiet})`)
    if (coTamThoi) throw new LoiGeminiTamThoi(`Gemini đang quá tải hoặc hết hạn mức ở mọi model đã thử — lỗi TẠM THỜI, thử lại sau ít phút. (${chiTiet})`)
    throw new Error(`Không model Gemini nào dùng được với key này. (${chiTiet})`)
}

/** Lọc bộ tool theo quyền + allowlist, rồi bọc thành function declarations Gemini. */
export function chonTool(allowWrite: boolean, allowedTools?: string[], giamSat = false, boTool?: string[]) {
    const chiDinh = allowedTools && allowedTools.length ? new Set(allowedTools) : null
    const bo = new Set(boTool || [])
    const dung = TOOLS.filter(t => {
        // Người hỏi không có quyền (lib/quyenToolAi) ⇒ loại trước mọi luật khác
        if (bo.has(t.name)) return false
        if (chiDinh && !chiDinh.has(t.name)) return false
        if (t.write && !allowWrite) return false
        // Tool nhạy cảm BẮT BUỘC được gọi tên trong allowlist, không nhận "cho hết".
        // Ngoại lệ: luồng CÓ NGƯỜI GIÁM SÁT (chat) — người dùng thấy agent định làm
        // gì và chặn được ngay, nên không cần khai trước từng tool.
        if (TOOL_NHAY_CAM.has(t.name) && !chiDinh && !giamSat) return false
        return true
    })
    return {
        dung,
        declarations: [{
            functionDeclarations: dung.map(t => ({
                name: t.name,
                description: t.description,
                parameters: toGeminiSchema(t.inputSchema),
            })),
        }],
    }
}

/** Bọc bộ công cụ riêng (ThamSoChay.tools) thành function declarations Gemini */
function bocTool(ds: Tool[]) {
    return {
        dung: ds,
        declarations: [{
            functionDeclarations: ds.map(t => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.inputSchema) })),
        }],
    }
}

/**
 * Chạy một lượt agent tới khi model thôi gọi tool hoặc chạm trần bước.
 * KHÔNG ném lỗi tool ra ngoài — lỗi nghiệp vụ được đưa lại cho model để nó tự
 * xoay (vd hết tồn thì báo lại chủ shop), giống hệt luồng chat.
 */
export async function chayAgent(p: ThamSoChay): Promise<KetQuaChay> {
    const maxSteps = Math.min(Math.max(p.maxSteps ?? 8, 1), 20)
    const allowWrite = !!p.allowWrite
    const { dung, declarations } = p.tools ? bocTool(p.tools) : chonTool(allowWrite, p.allowedTools, !!p.giamSat, p.boTool)
    if (!dung.length) throw new Error('Không có tool nào khả dụng với cấu hình quyền hiện tại')

    const contents: any[] = [...(p.history || []), { role: 'user', parts: [{ text: p.message }] }]
    const toolCalls: KetQuaChay['toolCalls'] = []
    /* Không có key Gemini mà có DeepSeek ⇒ chạy DeepSeek luôn. Đã chuyển sang DeepSeek thì GIỮ
     * tới hết lượt: không quay lại Gemini giữa chừng (Gemini 3 cần "thought signature" của
     * chính nó ở các lượt gọi tool trước). */
    let doiSangDeepSeek: string | undefined = !p.apiKey && p.deepseekKey ? 'Chưa có key Gemini — chạy bằng DeepSeek.' : undefined
    let geminiHetTien: boolean | undefined

    for (let step = 0; step < maxSteps; step++) {
        let data: any
        try {
            if (doiSangDeepSeek) data = await goiDeepSeek(contents, p.deepseekKey!, p.systemPrompt, dung)
            else {
                try {
                    data = await callGemini(contents, p.apiKey, p.systemPrompt, declarations, !p.deepseekKey)
                } catch (e: any) {
                    /* "Hết hạn mức thì đổi qua DeepSeek" (chủ shop, 30/09): Gemini quá tải / hết hạn
                     * mức ở MỌI model thì chạy tiếp bằng DeepSeek từ đúng bước này — không bỏ dở
                     * lượt (bài đã lưu mà chưa duyệt). */
                    if (!(e instanceof LoiGeminiTamThoi) || !p.deepseekKey) throw e
                    doiSangDeepSeek = e.message.slice(0, 400)
                    if (e instanceof LoiGeminiHetTien) geminiHetTien = true
                    console.warn(`[AiAgent] Gemini không dùng được ở bước ${step + 1} → chuyển sang DeepSeek: ${doiSangDeepSeek}`)
                    data = await goiDeepSeek(contents, p.deepseekKey, p.systemPrompt, dung)
                }
            }
        } catch (e: any) {
            /* Hỏng GIỮA CHỪNG thì những tool đã chạy (có thể đã soạn/đăng bài) phải còn dấu
             * vết: người đọc cần biết lượt này đã làm gì, và cron dựa vào đó để KHÔNG chạy lại
             * một lượt đã ghi dữ liệu (chạy lại là soạn trùng bài). */
            e.toolCalls = toolCalls
            e.steps = step
            throw e
        }
        const parts: any[] = data?.candidates?.[0]?.content?.parts || []
        const calls = parts.filter(x => x.functionCall).map(x => x.functionCall)

        if (!calls.length) {
            const reply = parts.filter(x => x.text).map(x => x.text).join('\n').trim()
            return { reply: reply || '(không có nội dung trả lời)', toolCalls, steps: step + 1, chamTran: false, doiSangDeepSeek, geminiHetTien }
        }

        p.onStep?.({ step: step + 1, calls: calls.map((c: any) => c.name) })
        contents.push({ role: 'model', parts })

        const responseParts: any[] = []
        for (const fc of calls) {
            const tool = dung.find(t => t.name === fc.name)
            let payload: any
            let ok = true
            let loi: string | undefined
            if (!tool) {
                // Model gọi tool ngoài allowlist → nói rõ để nó không thử lại
                loi = `Tool "${fc.name}" không nằm trong danh sách được phép của tác vụ này.`
                payload = { error: loi }; ok = false
            } else {
                try {
                    payload = await tool.run(fc.args || {}, p.ctx)
                } catch (e: any) {
                    loi = e instanceof ToolError ? e.message : `Lỗi hệ thống: ${e?.message || e}`
                    payload = { error: loi }; ok = false
                }
            }
            toolCalls.push({ name: fc.name, args: fc.args || {}, ok, error: loi })
            responseParts.push({ functionResponse: { name: fc.name, response: { result: payload } } })
        }
        contents.push({ role: 'user', parts: responseParts })
    }

    return {
        reply: 'Đã đạt giới hạn số bước xử lý.',
        toolCalls,
        steps: maxSteps,
        chamTran: true,
        doiSangDeepSeek,
        geminiHetTien,
    }
}
