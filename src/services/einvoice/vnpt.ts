// VNPT Hoá đơn điện tử khởi tạo từ MÁY TÍNH TIỀN (HĐĐT-MTT) — bộ "API SAAS RELEASE"
//
// Nguồn sự thật: Postman "API SAAS RELEASE.postman_collection.json" (bộ đúng,
// thay cho bộ biên lai ereceipt cũ — bộ cũ trả "Dải ký hiệu biên lai không tồn
// tại" vì dải C26MNH nằm bên hệ hoá đơn MTT, không phải hệ biên lai).
//
// Kiến trúc SAAS: một gốc API + nhiều service con theo path:
//   {root}/admin-api   — quản trị + đăng nhập
//   {root}/invoice-api — hoá đơn điện tử thường
//   {root}/pos-api     — hoá đơn khởi tạo từ máy tính tiền (MTT) ← dùng cái này
//
// Luồng phát hành MTT (không ký số hoặc Eseal/HSM):
//   1. POST {root}/admin-api/api/v1/saas/auth  {username,password}
//      → { err_code:"0", data:{ access_token, clientId } }
//   2. POST {root}/pos-api/api/v1/saas/posinvoice/create-and-publish
//      headers: Authorization: <access_token> (KHÔNG "Bearer"), Client-Id: <clientId>
//      body: { [type_cert, serial_number,] KHMSHDon, KHHDon, HDons:[…] }
//
// Cấu hình (EInvoiceProviderConfig): apiUrl = gốc API; apiKey = username;
// apiSecret = password; templateId = KHMSHDon ("2" hoặc "2/001" → lấy phần
// trước "/"); serialNo = KHHDon (ví dụ "C26MNH", GIỮ NGUYÊN chữ C).
// extra JSON tuỳ chọn: { saasBase, typeCert ("HSM"/"ESEAL"/"SMARTCA"),
//                        serialNumber (số serial chứng thư), sellerEmail }.
//
// Gốc API: collection dùng https://api-hst-dev.vnpt-invoice.com.vn (dev).
// Config cũ đang lưu https://gateway-hst.vnpt-invoice.com.vn (host bộ cũ) —
// provider tự thử lần lượt các ứng viên gốc và nhớ gốc nào đăng nhập được.

import { createHash } from 'node:crypto'
import { IEInvoiceProvider, EInvoiceProviderConfig, EInvoiceData, IssueResult, CancelResult, ConnectionTestResult } from './types'
import { AN_HAN_MS, coHan, laLoiQuaHan } from '../../lib/coHan'
import { moTaLoi } from '../../lib/gomLoi'
import { doiNamKyHieu, loiKyHieuSaiNam, namTrongKyHieu, namVN, type DaiKyHieu } from '../../lib/kyHieuHoaDon'

// dd/MM/yyyy theo giờ VN (NLap của MTT nhận chuỗi ngày kiểu này, vd "25/3/2025")
function ddMMyyyy(d = new Date()): string {
    const vn = new Date(d.getTime() + 7 * 3600_000) // UTC+7
    const dd = String(vn.getUTCDate()).padStart(2, '0')
    const mm = String(vn.getUTCMonth() + 1).padStart(2, '0')
    return `${dd}/${mm}/${vn.getUTCFullYear()}`
}

function parseExtra(extra?: string): Record<string, any> {
    try { return extra ? JSON.parse(extra) : {} } catch { return {} }
}

interface SaasSession { root: string; token: string; clientId: string }

/**
 * HẠN GIỜ MỌI LỜI GỌI VNPT (18/12/2026). Trước đây không lời gọi nào có hạn: VNPT không trả lời thì lượt tự xuất 20:30 đứng im
 * ở đúng phiếu đó — hạn mặc định của fetch (300 giây) đếm bằng nhịp của tiến trình, mà Cloud Run cắt CPU ban đêm nên thực tế
 * kéo thành nhiều giờ. Rộng tay hơn hẳn lúc thường (1–3 giây) vì máy ban đêm chỉ tỉnh chừng một giây mỗi phút.
 * Đối tượng (không phải hằng rời) để bộ soát scripts/check-luot-dem-ket.ts thu nhỏ được.
 */
export const HAN_VNPT = {
    dangNhapMs: 45_000,
    goiMs: 60_000,
    /** Phát hành / điều chỉnh / thay thế: VNPT còn ký HSM. Quá hạn ≠ chưa phát hành — xem phatHanh(). */
    phatHanhMs: 120_000,
    /** Xem lại tờ vừa gửi, hoặc soát lại tờ đã ghi sổ: chỉ đọc, hỏng thì còn lượt sau nên không chờ lâu. */
    traLaiMs: 20_000,
    /** Nghỉ giữa hai lần xem lại một tờ VNPT còn đang làm dở. */
    choTraLaiMs: 2_000,
    anHanMs: AN_HAN_MS,
}

/** Lỗi do VNPT KHÔNG TRẢ LỜI trong hạn (khác VNPT từ chối) — lượt đêm đếm để dừng sớm khi VNPT chết. */
const laQuaHan = (e: any): boolean => laLoiQuaHan(e) || e?.quaHan === true

/** Fkey gửi VNPT: chỉ chữ+số, tối đa 36 ký tự — PHẢI cùng công thức ở mọi chỗ
 * (phát hành đặt Fkey theo transactionId; thay thế/tải file phải tính ra đúng
 * Fkey đó để trỏ về hoá đơn gốc). */
export function vnptFkey(src: string): string {
    return String(src || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 36)
}

const dauKhoaDieuChinh = (idGoc: string): string => `${vnptFkey(idGoc).slice(0, 27)}A`

/**
 * Fkey của tờ ĐIỀU CHỈNH: mỗi việc một khoá riêng, bấm lại cùng việc thì ra đúng khoá cũ. `viec` = phiếu trả nào, hoặc lần thứ mấy khi không theo phiếu trả.
 *
 * Trước 29/12/2026 mọi lần điều chỉnh của một hoá đơn dùng chung '<id gốc>A'. Khách trả lần hai thì VNPT báo trùng Fkey, máy tra ra tờ LẦN ĐẦU rồi ghi thêm
 * một bản ghi mang số của tờ đó: tờ thứ hai không hề được phát hành mà sổ ghi là có.
 */
export function khoaDieuChinh(idGoc: string, viec: string): string {
    return `${dauKhoaDieuChinh(idGoc)}${createHash('sha256').update(viec).digest('hex').slice(0, 8)}`
}

/**
 * Fkey bên VNPT của một bản ghi hoá đơn, để tra số, tải tệp, điều chỉnh, ghi bù.
 *  - bán hàng: mã phiếu bán;
 *  - thay thế: '<id hoá đơn bị thay>R';
 *  - điều chỉnh: chính là id của bản ghi (xem khoaDieuChinh). Tờ lập trước 29/12/2026 mang id thường ⇒ '<id hoá đơn gốc>A'.
 */
export function fkeyCuaBanGhi(h: { id: string; transactionId?: string | null; invoiceType?: string | null; adjustsInvoiceId?: string | null; replacesInvoiceId?: string | null }): string {
    if (h.invoiceType === 'ADJUSTMENT' && h.adjustsInvoiceId) {
        return vnptFkey(h.id.startsWith(dauKhoaDieuChinh(h.adjustsInvoiceId)) ? h.id : `${h.adjustsInvoiceId}A`)
    }
    if (h.invoiceType === 'REPLACEMENT' && h.replacesInvoiceId) return vnptFkey(`${h.replacesInvoiceId}R`)
    return vnptFkey(h.transactionId || h.id)
}

/**
 * Ký hiệu của một tờ ĐÃ phát hành, tra về theo Fkey: VNPT trả gì ghi nấy. VNPT không trả thì lấy ký hiệu đang cấu hình, nhưng năm theo mã cơ quan thuế
 * («M2-26-…» = cấp năm 2026): tờ phát hành 31/12 mà sang năm mới, đã đổi ký hiệu rồi, mới ghi được vào sổ.
 */
function kyHieuCuaTo(vnptTra: string, maCqt: string, dangCauHinh: string): string {
    if (namTrongKyHieu(vnptTra) !== null) return vnptTra
    const nam = /^M\d-(\d{2})-/i.exec(maCqt)?.[1]
    return nam ? doiNamKyHieu(dangCauHinh, 2000 + Number(nam)) : dangCauHinh
}

/** Ô chữ đầu tiên đọc ra ký hiệu, tìm cả trong các khối lồng (VNPT hay gói tên trong `{ id, code, name }`). */
function timKyHieu(r: any, sau = 2): string {
    const gt = r && typeof r === 'object' ? Object.values(r) : []
    const thay = gt.find(v => typeof v === 'string' && namTrongKyHieu(v) !== null)
    if (thay) return String(thay).trim()
    if (sau > 0) for (const v of gt) { const t = v && typeof v === 'object' ? timKyHieu(v, sau - 1) : ''; if (t) return t }
    return ''
}

/** Một dòng của symbol/gets ⇒ một dải. Tài liệu VNPT không kèm phản hồi mẫu nên dò các tên trường có thể có, cuối cùng là ô chữ nào đọc ra ký hiệu. */
function docDai(r: any): DaiKyHieu | null {
    const lay = (...ten: string[]): string => { for (const t of ten) if (r?.[t] != null && typeof r[t] !== 'object' && String(r[t]).trim()) return String(r[t]).trim(); return '' }
    const kyHieu = lay('symbol', 'khhdon', 'KHHDon', 'kHHDon') || timKyHieu(r)
    if (!kyHieu) return null
    const mo = lay('active', 'actived').toLowerCase()
    return { mauSo: lay('pattern', 'khmshdon', 'KHMSHDon', 'kHMSHDon', 'invoiceTemplateOrgKhms', 'typeInv'), kyHieu, dangDung: ['1', 'true'].includes(mo) ? true : ['0', 'false'].includes(mo) ? false : null }
}

/** Một tờ tra được bên VNPT (hoặc lý do không tra được). */
export interface ToVnpt {
    found: boolean
    /** KHÔNG HỎI ĐƯỢC (đứt mạng, đăng nhập hỏng), khác hẳn «VNPT không có tờ này»: nơi sắp phát hành phải dừng, đừng coi là chưa có. */
    loi?: string
    /** Kèm `loi`: không hỏi được vì VNPT không trả lời trong hạn. */
    quaHan?: boolean
    invoiceNumber?: string
    invoiceSymbol?: string
    /** Kèm `invoiceSymbol`: VNPT không trả ký hiệu, đây là Kengi suy ra từ ô Cấu hình và mã của cơ quan thuế. */
    kyHieuSuyRa?: boolean
    /** Mã của cơ quan thuế. */
    lookupCode?: string
    messageCode?: string
    /** Đã phát hành xong: có số, có mã của cơ quan thuế, VNPT không báo lỗi. */
    sent?: boolean
    /** Có = VNPT có tờ này mà CHƯA dùng được. Câu nói thẳng với người dùng. */
    chuaXong?: string
    /** Kèm `chuaXong`: tờ đã có người huỷ trên cổng VNPT. */
    daHuy?: boolean
    raw?: any
}

/** Số hoá đơn bỏ số 0 đệm đầu ("0000NNNN" → "NNNN") cho khớp cách lưu của hệ thống. Toàn số 0 = VNPT chưa cấp số. */
const soSach = (raw: unknown): string => String(raw ?? '').trim().replace(/^0+/, '')

/** Việc người dùng phải làm với tờ chưa phát hành xong, đứng cuối câu viSaoChuaXong. */
export const CACH_GO_TO_CHUA_XONG = ' Vào cổng VNPT, lọc «Phát hành lỗi», phát hành lại đúng tờ này. Xong bấm «Thử lại», hoặc để lượt tối Kengi tự ghi nhận.'

/**
 * Tờ này đã phát hành xong chưa? '' = xong, không thì là câu nói với người dùng.
 *
 * `status` theo chính cổng VNPT (đọc 02/01/2027): 0 tạo mới, 1 phát hành, 2 phát hành lỗi, 3 bị thay thế, 5 huỷ.
 * Có SỐ chưa phải là xong: VNPT cấp số trước, xin mã và ký sau. Hỏng ở giữa thì tờ nằm lại bên họ ở «Phát hành lỗi», khách không dùng được.
 * Có cả MÃ cũng chưa chắc: có tờ được cấp mã rồi mới hỏng ở bước ký. Bản trước nhận tờ nào có mã hoặc `statusSend` = 1 là đã gửi cơ quan thuế,
 * mà 1 ở ô đó nghĩa là «chờ kết quả».
 */
function viSaoChuaXong(d: any, so: string, maCqt: string): string {
    const tt = String(d?.status ?? '').trim()
    const to = `Hoá đơn${so ? ` số ${so}` : ''}`
    if (tt === '5') return `${to} của phiếu này đã huỷ bên VNPT. Xem lại tờ đó trên cổng VNPT trước khi làm tiếp.`
    if (so && maCqt && tt !== '0' && tt !== '2') return ''
    const vi = !so ? 'VNPT chưa cấp số' : !maCqt ? 'chưa có mã của cơ quan thuế' : tt === '2' ? 'có mã của cơ quan thuế nhưng VNPT báo phát hành lỗi' : 'mới tạo, chưa phát hành'
    const vnptNoi = [d?.errorCode, d?.errorValue].map(x => String(x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 200)
    return `${to} chưa phát hành xong: ${vi}${vnptNoi ? ` (${vnptNoi})` : ''}.${CACH_GO_TO_CHUA_XONG}`
}

/** Tờ tra được ⇒ kết quả phát hành. Chưa xong thì vẫn trả số, ký hiệu, mã để sổ giữ lại mà theo dõi, nhưng KHÔNG phải thành công. */
export function ketQuaTuTo(t: ToVnpt): IssueResult {
    const to = { invoiceNumber: t.invoiceNumber, invoiceSymbol: t.invoiceSymbol, lookupCode: t.lookupCode || '', pdfUrl: '' }
    return t.chuaXong ? { success: false, chuaPhatHanhXong: true, errorMessage: t.chuaXong, ...to } : { success: true, ...to }
}

// Nhớ gốc API đăng nhập được theo apiUrl cấu hình (đỡ dò lại mỗi lần phát hành)
const rootCache = new Map<string, string>()
// Nhớ chứng thư số của đơn vị theo gốc API (ca-config đổi rất hiếm)
const certCache = new Map<string, { type: string; serial: string }>()

export class VnptProvider implements IEInvoiceProvider {
    name = 'vnpt'

    /** MỌI lời gọi VNPT đi qua đây: có hạn cả lúc chờ phản hồi lẫn lúc đọc thân, và hết hạn thì cắt luôn ổ cắm. */
    private goi(viec: string, url: string, init: RequestInit, hanMs: number): Promise<{ status: number; ok: boolean; raw: string }> {
        return coHan(`VNPT ${viec}`, hanMs, async tinHieu => {
            const res = await fetch(url, { ...init, signal: tinHieu })
            return { status: res.status, ok: res.ok, raw: await res.text() }
        }, { anHanMs: HAN_VNPT.anHanMs })
    }

    /** Danh sách ứng viên gốc API SAAS, ưu tiên extra.saasBase. */
    private candidateRoots(config: EInvoiceProviderConfig): string[] {
        const ex = parseExtra(config.extra)
        const cfgUrl = String(config.apiUrl || '').replace(/\/+$/, '')
            .replace(/\/(admin-api|invoice-api|pos-api)$/, '')
        const list: string[] = []
        if (ex.saasBase) list.push(String(ex.saasBase).replace(/\/+$/, ''))
        const cached = rootCache.get(config.apiUrl || '')
        if (cached) list.push(cached)
        // host bộ cũ gateway-hst → host bộ SAAS api-hst (cùng môi trường HST)
        if (/gateway-hst\./.test(cfgUrl)) list.push(cfgUrl.replace('gateway-hst.', 'api-hst.'))
        if (cfgUrl) list.push(cfgUrl)
        list.push('https://api-hst.vnpt-invoice.com.vn')
        return [...new Set(list)]
    }

    /** Đăng nhập SAAS: thử từng gốc, trả về gốc + token + clientId. */
    async login(config: EInvoiceProviderConfig): Promise<SaasSession> {
        const errors: string[] = []
        // Hệ SAAS chê username dạng "…_admin" (tài khoản cổng quản trị) — tài khoản
        // tích hợp là MST trần. Thử cả hai dạng cho cấu hình cũ khỏi phải sửa tay.
        const usernames = [...new Set([
            String(config.apiKey || ''),
            String(config.apiKey || '').replace(/_admin$/i, ''),
        ])].filter(Boolean)
        let quaHan = false
        for (const root of this.candidateRoots(config)) {
            for (const username of usernames) {
            try {
                const res = await this.goi('đăng nhập', `${root}/admin-api/api/v1/saas/auth`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username, password: config.apiSecret }),
                }, HAN_VNPT.dangNhapMs)
                const text = res.raw
                let data: any = {}
                try { data = JSON.parse(text) } catch { }
                const token = data?.data?.access_token || data?.access_token || ''
                const clientId = data?.data?.clientId || data?.clientId || ''
                if (res.ok && String(data?.err_code ?? '0') === '0' && token) {
                    rootCache.set(config.apiUrl || '', root)
                    return { root, token, clientId }
                }
                errors.push(`${root} (${username}): HTTP ${res.status} ${String(data?.message || text).slice(0, 120)}`)
            } catch (e: any) {
                errors.push(`${root} (${username}): ${e?.message}`)
                // Gốc này không trả lời thì tên đăng nhập khác cũng vậy — sang gốc sau, đừng chờ thêm một hạn nữa
                if (laLoiQuaHan(e)) { quaHan = true; break }
            }
            }
        }
        throw Object.assign(new Error(`Đăng nhập VNPT SAAS thất bại. ${errors.join(' | ')}`.slice(0, 600)), { quaHan })
    }

    private authHeaders(s: SaasSession) {
        return { 'Content-Type': 'application/json', Authorization: s.token, 'Client-Id': s.clientId }
    }

    /** Gọi POST tới pos-api, trả {status, json, raw}. */
    private async posApi(s: SaasSession, path: string, body: any, hanMs = HAN_VNPT.goiMs): Promise<{ status: number; json: any; raw: string }> {
        const res = await this.goi(path, `${s.root}/pos-api/api/v1/saas/${path}`, {
            method: 'POST',
            headers: this.authHeaders(s),
            body: JSON.stringify(body),
        }, hanMs)
        let json: any = null
        try { json = JSON.parse(res.raw) } catch { }
        return { status: res.status, json, raw: res.raw }
    }

    /**
     * Lời gọi PHÁT HÀNH hoá đơn BÁN. Hỏng giữa chừng — quá hạn, đứt mạng — thì KHÔNG biết VNPT đã phát hành hay chưa, nên tra
     * lại theo Fkey (chỉ đọc) trước khi báo hỏng: đã có số thì theo đúng tình trạng tờ đó, đừng để hoá đơn thật nằm ngoài sổ tới lượt sau.
     * Tra chưa thấy thì ném lỗi gốc; chạy lại vẫn an toàn vì VNPT chống trùng theo Fkey.
     * CHỈ dùng cho hoá đơn bán. Điều chỉnh tự tra lại ở POST /einvoice/:id/adjust, theo khoá riêng của từng lần (khoaDieuChinh).
     */
    private async phatHanh(s: SaasSession, body: any, fkey: string): Promise<
        { r: { status: number; json: any; raw: string }; daCo?: undefined } | { daCo: IssueResult; r?: undefined }> {
        try {
            return { r: await this.posApi(s, 'posinvoice/create-and-publish', body, HAN_VNPT.phatHanhMs) }
        } catch (e: any) {
            const tra = await this.traFkey(s, fkey, body.KHHDon).catch(() => null)
            console.warn(`[VNPT] phát hành hỏng giữa chừng (${moTaLoi(e)}) — tra theo Fkey: ${tra?.found && tra.invoiceNumber ? (tra.chuaXong ? 'có tờ nhưng chưa phát hành xong' : 'đã phát hành, ghi nhận') : 'chưa thấy hoá đơn'}`)
            if (tra?.found && tra.invoiceNumber) {
                const daCo = ketQuaTuTo(tra)
                return { daCo: daCo.success ? daCo : { ...daCo, quaHan: laQuaHan(e) } }
            }
            throw Object.assign(new Error(`${e?.message || e} — chưa rõ VNPT đã phát hành hay chưa (tra theo Fkey chưa thấy); xuất lại là an toàn, VNPT chống trùng theo Fkey`),
                { quaHan: laQuaHan(e) })
        }
    }

    /**
     * VNPT trả lời «không được» mà tờ vẫn có thể đã nằm bên đó, số đã cấp: máy chủ của họ hỏng giữa chừng (HTTP 5xx), hoặc không xin được mã.
     * null = không có tờ nào, cứ báo nguyên câu của VNPT. Bị từ chối vì lý do khác (chứng thư, tờ khai…) thì không tốn lượt hỏi.
     */
    private async toKetLai(s: SaasSession, fkey: string, kyHieu: string, status: number, cau: string): Promise<IssueResult | null> {
        if (status < 500 && !/cấp được số|mã của cơ quan thuế/i.test(cau)) return null
        const tra = await this.traFkey(s, fkey, kyHieu, HAN_VNPT.traLaiMs).catch(() => null)
        if (!tra?.found || !tra.invoiceNumber) return null
        console.warn(`[VNPT] phát hành bị từ chối (HTTP ${status}) nhưng VNPT có tờ: ${tra.chuaXong ? 'chưa phát hành xong' : 'đã phát hành xong'}`)
        return ketQuaTuTo(tra)
    }

    /**
     * VNPT vừa trả lời «thành công»: xem lại chính tờ đó rồi mới tin, vì lời đáp có trước khi họ ký và gửi xong.
     * Tờ còn đang làm dở thì nghỉ rồi xem lại, tối đa ba lần. Không xem được mà lời đáp đã kèm mã của cơ quan thuế thì nhận theo lời đáp
     * (lượt đêm còn soát lại các tờ mới ghi, xem cron/einvoiceQueue); không kèm mã thì chưa được coi là xong.
     */
    private async soatLai(s: SaasSession, fkey: string, kyHieu: string, duLieu: any): Promise<IssueResult> {
        let tra: ToVnpt | null = null
        // data có thể là mảng kết quả từng hoá đơn hoặc object — đọc phòng thủ
        const dap = (Array.isArray(duLieu) ? duLieu[0] : Array.isArray(duLieu?.content) ? duLieu.content[0] : duLieu) || {}
        const so = soSach(dap.SHDon ?? dap.shdon ?? dap.no ?? dap.invoiceNo), ma = String(dap.MCCQT ?? dap.mccqt ?? '').trim()
        for (let lan = 0; lan < 3; lan++) {
            if (lan) await new Promise(r => setTimeout(r, HAN_VNPT.choTraLaiMs))
            tra = await this.traFkey(s, fkey, kyHieu, HAN_VNPT.traLaiMs).catch(e => { console.warn(`[VNPT] không xem lại được tờ vừa phát hành: ${moTaLoi(e)}`); return null })
            const dangLamDo = tra && (tra.found ? !!tra.chuaXong && !['2', '5'].includes(String(tra.raw?.status ?? '')) : !(so && ma))
            if (!dangLamDo) break
        }
        if (tra?.found) return { ...ketQuaTuTo(tra), invoiceSymbol: kyHieu }
        const to = { invoiceNumber: so, invoiceSymbol: kyHieu, lookupCode: ma, pdfUrl: dap.pdfUrl || '' }
        if (so && ma) return { success: true, ...to }
        return {
            success: false, chuaPhatHanhXong: true, ...to,
            errorMessage: `VNPT báo đã nhận hoá đơn${so ? ` số ${so}` : ''} nhưng chưa xem lại được tờ này, chưa rõ đã có mã của cơ quan thuế hay chưa. Bấm «Thử lại», hoặc để lượt tối Kengi tự hỏi lại.`,
        }
    }

    async testConnection(config: EInvoiceProviderConfig): Promise<ConnectionTestResult> {
        try {
            const s = await this.login(config)
            // Tra dải ký hiệu MTT để xác nhận tài khoản thấy dải cấu hình
            const sym = await this.posApi(s, 'symbol/gets?page=0&size=20', {})
            const d = sym.json?.data
            // Danh sách nằm ở `data.datas`, tổng ở `data.total` (đo trên phản hồi thật 01/01/2027); `content` là khuôn phân trang chung, để phòng
            const rows: any[] | null = [d?.datas, d?.content, d].find(Array.isArray) ?? null
            const dai = (rows || []).map(docDai).filter((x): x is DaiKyHieu => !!x)
            // Có dòng mà không đọc ra ký hiệu nào = Kengi không hiểu phản hồi, đừng nói thành «chưa mở dải nào»
            const docDuoc = !!rows && (!rows.length || dai.length > 0)
            return {
                success: true,
                message: 'Kết nối VNPT SAAS (hoá đơn MTT) thành công!',
                providerInfo: `Gốc: ${s.root} — Dải: ${dai.map(x => `${x.mauSo}/${x.kyHieu}`).join(', ') || '(không liệt kê được)'}`,
                daiKyHieu: docDuoc ? dai : null,
                daiChuaHet: docDuoc && (Number(d?.total ?? d?.totalElements) > rows!.length || Number(d?.totalPages) > 1) || undefined,
            }
        } catch (err: any) {
            return { success: false, message: `Lỗi kết nối VNPT: ${err.message}` }
        }
    }

    /** EInvoiceData → 1 phần tử HDons của posinvoice/create-and-publish. */
    /**
     * [giamTru] = hoá đơn ĐIỀU CHỈNH GIẢM → mọi giá trị TIỀN ghi SỐ ÂM (thành
     * tiền, tiền thuế, các dòng tổng). Đây là cách ghi chuẩn của hoá đơn điều
     * chỉnh giảm: kỳ kê khai cộng dồn thẳng là ra doanh thu/thuế đã trừ, không
     * phải diễn giải bằng lời. Số lượng và đơn giá GIỮ DƯƠNG (hàng vẫn là 1 cái,
     * giá vẫn là giá đó — chỉ chiều tiền là âm).
     */
    private buildHDon(config: EInvoiceProviderConfig, data: EInvoiceData, giamTru = false, luc = new Date()): any {
        const ex = parseExtra(config.extra)
        const taxed = Number(data.vatRate) > 0
        const dau = giamTru ? -1 : 1
        const tien = (n: number) => dau * Math.abs(Math.round(Number(n) || 0))
        const items = (data.items || []).map((it, idx) => {
            const line: any = {
                STT: idx + 1,
                TChat: '1',
                MHHDVu: '',
                THHDVu: it.name,
                DVTinh: it.unit || 'Cái',
                // Điều chỉnh giảm: SỐ LƯỢNG ghi ÂM (−1), ĐƠN GIÁ giữ nguyên dương
                // → số lượng âm × đơn giá dương = thành tiền âm, nhất quán và
                // đọc đúng nghĩa "trả lại 1 cái với giá đã bán".
                SLuong: dau * Math.abs(Number(it.quantity) || 0),
                DGia: Math.abs(Number(it.unitPrice) || 0),
                TLCKhau: 0,
                STCKhau: tien(it.discount || 0),
                ThTien: tien(it.amount),
                ExtTGTKCThue: 0,
                GThue: false,
                ExtTGThue: 0,
            }
            // Hoá đơn bán hàng HKD (KHMSHDon=2): không kê thuế trên dòng — file XML
            // mẫu chính thức của chính dải C26MNH không có TSuat/TThue.
            if (taxed) {
                const rate = Number(it.vatRate ?? data.vatRate)
                line.TSuat = String(rate)
                line.TThue = tien(it.vatAmount || (Math.abs(it.amount) * rate) / 100)
                line.ExtThTienSThue = line.ThTien + line.TThue
            } else {
                line.ExtThTienSThue = line.ThTien
            }
            return line
        })

        const tToan: any = {
            TTCKTMai: 0,
            TgTCThue: tien(data.subtotal || data.total),
            ExtTgTienPhi: 0,
            TgTThue: tien(data.vatAmount || 0),
            TgTTTBSo: tien(data.total),
            TgTTTBChu: data.totalInWords || '',
            TGTKCThue: 0,
            TGTKhac: 0,
            TgTGThue: 0,
            TLGThue: 0,
            NQSo: null,
            QDoiTgTTTBSo: 0,
        }
        if (taxed) tToan.TSuat = String(data.vatRate)

        const hdon: any = {
            NLap: ddMMyyyy(luc),
            // Fkey do mình đặt = khoá idempotent theo giao dịch: bấm "Xuất lại" sau
            // lỗi mạng sẽ không tạo trùng hoá đơn bên VNPT.
            Fkey: vnptFkey(data.transactionId),
            NMua: {
                HVTNMHang: data.buyerName || '',
                // Có MST = mua theo DANH NGHĨA CÔNG TY → VNPT bắt buộc "Tên đơn vị"
                // (Ten); để trống là ValidationException "Tên đơn vị mua hàng không
                // được bỏ trống" dù HVTNMHang đã có tên. Không MST thì giữ rỗng như
                // cũ — khách lẻ chỉ cần họ tên người mua.
                // Hồ sơ khách có TÊN ĐƠN VỊ riêng (09/10/2026) thì `Ten` = tên đơn vị, HVTNMHang =
                // người mua; không có thì như cũ (cả hai cùng buyerName).
                Ten: String(data.buyerTaxCode || '').trim() ? (data.buyerCompanyName || data.buyerName || '') : '',
                // MST người mua: chỉ gửi khi có; TUYỆT ĐỐI không cắt gọt cho vừa khuôn
                MST: String(data.buyerTaxCode || '').trim(),
                MDVQHNSach: null,
                HHNKBTThu: false,
                DDVCHDen: null,
                TGVCHDTu: null,
                TGVCHDDen: null,
                DChi: data.buyerAddress || '',
                // CCCD người mua (HĐ cá nhân, TT78 khuyến nghị) — Shopee VN cấp qua national_id.
                // Ghép lại từ bản đang chạy trên prod 21/08; cây này ra đời trước nên thiếu.
                CCCDan: String(data.buyerIdNo || '').trim(),
                MKHang: '',
                SDThoai: data.buyerPhone || '',
                DCTDTu: data.buyerEmail || ex.sellerEmail || '',
                STKNHang: '',
                HTTToan: data.paymentMethod || 'TM',
                TNHang: '',
                DVTTe: data.currencyCode || 'VND',
                TGia: 1,
                HDDCKPTQuan: false,
                HVTNNHang: null,
                CMND: null,
            },
            HHDVu: items,
            TToan: tToan,
        }
        if (taxed) {
            // Tổng hợp theo từng thuế suất (chỉ hoá đơn có kê thuế mới cần)
            const byRate = new Map<string, { ThTien: number; TThue: number }>()
            for (const it of items) {
                const key = String(it.TSuat ?? data.vatRate)
                const cur = byRate.get(key) || { ThTien: 0, TThue: 0 }
                cur.ThTien += it.ThTien
                cur.TThue += it.TThue || 0
                byRate.set(key, cur)
            }
            hdon.THTTLTSuat = [...byRate.entries()].map(([TSuat, v]) => ({ TSuat, ...v }))
        }
        return hdon
    }

    /** Chứng thư số của đơn vị (VNPT cấp kèm gói HKD) — create-and-publish BẮT
     * BUỘC type_cert (HSM/ESEAL/SMARTCA) + serial_number; không có giá trị
     * "không ký số" (đã dò hết: mọi giá trị khác đều "type_cert không hợp lệ"). */
    private async fetchCert(s: SaasSession): Promise<{ type: string; serial: string } | null> {
        const cached = certCache.get(s.root)
        if (cached) return cached
        const res = await this.goi('đọc chứng thư số', `${s.root}/admin-api/api/v1/saas/ca-config/findAll?page=0&size=10`, {
            method: 'POST', headers: this.authHeaders(s), body: JSON.stringify({}),
        }, HAN_VNPT.dangNhapMs)
        let json: any = null
        try { json = JSON.parse(res.raw) } catch { }
        const rows: any[] = json?.data?.datas || []
        const now = Date.now()
        const pick = rows.find((r) => r.actived === 1 && r.flag_valid === 1
            && (!r.expiration_date || Date.parse(r.expiration_date) > now)) || rows[0]
        if (!pick?.serial) return null
        const cert = { type: String(pick.type || 'HSM'), serial: String(pick.serial) }
        certCache.set(s.root, cert)
        return cert
    }

    async issueInvoice(config: EInvoiceProviderConfig, data: EInvoiceData): Promise<IssueResult> {
        // MỘT mốc giờ cho cả bước soát năm lẫn ngày lập gửi đi: qua giao thừa giữa chừng thì hai thứ vẫn khớp nhau
        const luc = new Date(), kyHieu = String(config.serialNo || data.serialNo || '').trim()
        const saiNam = loiKyHieuSaiNam(kyHieu, luc, 'vnpt')
        if (saiNam) return { success: false, kyHieuSaiNam: true, errorMessage: saiNam }
        try {
            const s = await this.login(config)
            const daGui = await this.daGuiNamTruoc(s, data, luc, kyHieu)
            if (daGui) return daGui
            const ex = parseExtra(config.extra)
            const body: any = {
                // Mẫu số: "2" hoặc "2/001" → số 2. Ký hiệu: GIỮ NGUYÊN (C26MNH).
                KHMSHDon: Number(String(config.templateId || data.templateId || '').split('/')[0]) || 2,
                KHHDon: kyHieu,
                HDons: [this.buildHDon(config, data, false, luc)],
            }
            // Chứng thư: extra khai tay thì ưu tiên, không thì tự lấy từ ca-config
            let typeCert = ex.typeCert || ''
            let serialNumber = ex.serialNumber || ''
            if (!typeCert || !serialNumber) {
                const cert = await this.fetchCert(s)
                if (cert) { typeCert = cert.type; serialNumber = cert.serial }
            }
            if (!typeCert || !serialNumber) {
                return { success: false, errorMessage: 'Đơn vị chưa có chứng thư số nào bên VNPT (ca-config trống) — cần VNPT cấp HSM/Eseal trước khi phát hành.' }
            }
            body.type_cert = typeCert
            body.serial_number = serialNumber
            const fkey = vnptFkey(data.transactionId)
            const { r, daCo: daPhatHanh } = await this.phatHanh(s, body, fkey)
            if (daPhatHanh) return daPhatHanh
            const ok = r.status < 300 && String(r.json?.err_code ?? '1') === '0'
            if (!ok) {
                const msg = r.json?.message || r.json?.data?.message || r.raw.slice(0, 250)

                /* "Fkey đã được sử dụng" KHÔNG PHẢI LỖI — nó là VNPT nói rằng ĐÃ CÓ
                 * TỜ CỦA PHIẾU NÀY. Fkey là khoá chống trùng theo giao dịch, nên
                 * trùng Fkey nghĩa là lần gửi trước đã tới đích (chỉ phản hồi về
                 * không tới, hoặc lưu DB hỏng giữa chừng).
                 *
                 * Đã có tờ chưa chắc tờ đó xong: lần gửi trước VNPT cấp số rồi mà
                 * không xin được mã thì cũng báo trùng (02/01/2027, trước đó Kengi
                 * ghi luôn «Đã gửi CQT»). Nên xét theo tình trạng của tờ tra được.
                 *
                 * Ghi ERROR ở đây là sai kép: hoá đơn có thật bên cơ quan thuế mà
                 * hệ thống coi như chưa có, mọi báo cáo đều thiếu tờ đó, và bấm
                 * "Xuất lại" sẽ hỏng mãi mãi vì Fkey vẫn trùng.
                 *
                 * Đo trên dữ liệu thật 14/08/2026 (KENGISTORE): 66 tờ kẹt kiểu
                 * này, riêng nửa đầu tháng 8 đã 26 tờ — nhiều nhất trong mọi
                 * nguyên nhân hỏng.
                 *
                 * findByFkey đã có sẵn và viết đúng cho tình huống này; chỉ thiếu
                 * mỗi việc gọi nó ở đây. */
                if (/fkey/i.test(String(msg)) && /đã được sử dụng|da duoc su dung|already/i.test(String(msg))) {
                    const daCo = await this.findByFkey(config, fkey)
                    if (daCo.found && (daCo.invoiceNumber || daCo.chuaXong)) return ketQuaTuTo(daCo)
                    /* Tra không ra thì phải nói đúng bản chất, đừng để nguyên câu
                     * của VNPT — người đọc sẽ tưởng lỗi dữ liệu và sửa nhầm chỗ. */
                    return {
                        success: false,
                        errorMessage: 'Hoá đơn này đã phát hành trước đó bên VNPT (trùng Fkey) nhưng tra lại không lấy được số. Dùng chức năng tra theo Fkey để ghi bù, KHÔNG phát hành lại — phát hành lại sẽ hỏng tiếp.',
                    }
                }

                return await this.toKetLai(s, fkey, kyHieu, r.status, String(msg))
                    ?? { success: false, errorMessage: `Phát hành HĐ MTT lỗi (HTTP ${r.status}): ${String(msg).slice(0, 300)}` }
            }
            return await this.soatLai(s, fkey, kyHieu, r.json?.data)
        } catch (err: any) {
            return { success: false, quaHan: laQuaHan(err), errorMessage: `VNPT SAAS lỗi: ${err.message}` }
        }
    }

    /** Tải hoá đơn đã phát hành từ cổng VNPT theo Fkey. typeDownload chưa có tài
     * liệu — dò 2→1→3 và nhận diện nội dung theo chữ ký base64 (JVBER=PDF,
     * PD94=XML, UEsDB=ZIP). */
    async downloadInvoice(config: EInvoiceProviderConfig, fkey: string): Promise<{ kind: string; base64?: string; raw?: string }> {
        const s = await this.login(config)
        let last = ''
        for (const t of [2, 1, 3]) {
            const r = await this.posApi(s, 'portal/download-by-fkeys', { typeDownload: t, lstFkey: [fkey] })
            last = r.raw.slice(0, 400)
            const d = r.json?.data
            const item = Array.isArray(d) ? d[0] : (Array.isArray(d?.datas) ? d.datas[0] : d)
            const b64 = typeof item === 'string' ? item
                : String(item?.data || item?.base64 || item?.file || item?.pdf || item?.content || '')
            if (b64 && b64.length > 100) {
                if (b64.startsWith('JVBER')) return { kind: 'pdf', base64: b64 }
                if (b64.startsWith('PD9')) return { kind: 'xml', base64: b64 }
                if (b64.startsWith('UEsDB')) return { kind: 'zip', base64: b64 }
                if (b64.startsWith('<')) return { kind: 'html', raw: b64 }
            }
            // CHỈ nhận url khi là object có field chuỗi — item là string thì
            // item.link trúng String.prototype.link (hàm native) → url rởm.
            const url = (item && typeof item === 'object')
                ? [item.url, item.link, item.pdfUrl].find((u: any) => typeof u === 'string' && u.startsWith('http'))
                : undefined
            if (url) return { kind: 'url', raw: url }
        }
        return { kind: 'unknown', raw: last }
    }

    /**
     * Tờ này đã gửi từ NĂM TRƯỚC (ký hiệu năm trước) mà sổ chưa ghi được? Gửi lại bằng ký hiệu mới thì VNPT còn nhận ra trùng Fkey hay không, tài liệu
     * không nói; không nhận ra là thành hai tờ thật. Nên phiếu có từ năm trước thì hỏi trước khi gửi. Hỏi không được thì NÉM, tức là chưa gửi.
     */
    private async daGuiNamTruoc(s: SaasSession, data: EInvoiceData, luc: Date, kyHieu: string): Promise<IssueResult | null> {
        if (!data.coTuLuc || namVN(new Date(data.coTuLuc)) >= namVN(luc)) return null
        const tra = await this.traFkey(s, vnptFkey(data.transactionId), kyHieu)
        return tra.found && (tra.invoiceNumber || tra.chuaXong) ? ketQuaTuTo(tra) : null
    }

    /** Thay thế hoá đơn ĐÃ PHÁT HÀNH theo Fkey gốc (invoice-adjustment
     * save-and-publish, TCHDon=1) — ký HSM y như phát hành. data.transactionId
     * phải là khoá MỚI (khác giao dịch gốc) để Fkey hoá đơn thay thế không trùng. */
    async replaceInvoice(config: EInvoiceProviderConfig, originalFkey: string, data: EInvoiceData): Promise<IssueResult> {
        return this.adjustmentPublish(config, originalFkey, data, 1)
    }

    /** Hoá đơn ĐIỀU CHỈNH (TCHDon=2): hoá đơn gốc VẪN CÓ HIỆU LỰC, bản điều chỉnh
     * ghi phần chênh (điều chỉnh giảm cho trả hàng một phần). Khác thay thế
     * (TCHDon=1) — thay thế vô hiệu hoá đơn gốc. */
    async adjustInvoice(config: EInvoiceProviderConfig, originalFkey: string, data: EInvoiceData): Promise<IssueResult> {
        return this.adjustmentPublish(config, originalFkey, data, 2)
    }

    private async adjustmentPublish(config: EInvoiceProviderConfig, originalFkey: string, data: EInvoiceData, tchd: 1 | 2): Promise<IssueResult> {
        const nhan = tchd === 1 ? 'Thay thế' : 'Điều chỉnh'
        // Tờ điều chỉnh / thay thế mang ký hiệu của năm lập CHÍNH NÓ, không phải năm của hoá đơn gốc
        const luc = new Date(), kyHieu = String(config.serialNo || '').trim()
        const saiNam = loiKyHieuSaiNam(kyHieu, luc, 'vnpt')
        if (saiNam) return { success: false, kyHieuSaiNam: true, errorMessage: saiNam }
        try {
            const s = await this.login(config)
            const daGui = await this.daGuiNamTruoc(s, data, luc, kyHieu)
            // Tờ thay thế: lần này người lập có thể đã sửa nội dung khác tờ đã gửi, nên không tự ghi nhận, báo để xem lại
            if (daGui && tchd === 1) {
                const so = daGui.invoiceNumber ? ` số ${daGui.invoiceNumber} (${daGui.invoiceSymbol})` : ''
                return { success: false, errorMessage: `VNPT đã có hoá đơn thay thế${so} cho hoá đơn này từ lần lập trước mà sổ chưa ghi được. Xem tờ đó trên cổng VNPT, chưa lập thêm tờ nào.${daGui.success ? '' : ` ${daGui.errorMessage}`}` }
            }
            if (daGui) return daGui
            const ex = parseExtra(config.extra)
            let typeCert = ex.typeCert || ''
            let serialNumber = ex.serialNumber || ''
            if (!typeCert || !serialNumber) {
                const cert = await this.fetchCert(s)
                if (cert) { typeCert = cert.type; serialNumber = cert.serial }
            }
            if (!typeCert || !serialNumber) {
                return { success: false, errorMessage: `Đơn vị chưa có chứng thư số bên VNPT — không ${nhan.toLowerCase()} được.` }
            }
            const body: any = {
                type_cert: typeCert,
                serial_number: serialNumber,
                TCHDon: tchd, // 1 = thay thế, 2 = điều chỉnh
                Fkey: originalFkey,
                KHMSHDon: Number(String(config.templateId || '').split('/')[0]) || 2,
                KHHDon: kyHieu,
                // TCHDon=2 (điều chỉnh) trong hệ này LUÔN là điều chỉnh GIẢM
                // (phát sinh từ trả hàng/hoàn tiền) → ghi tiền âm.
                // Thay thế (TCHDon=1) là hoá đơn mới thay hẳn HĐ cũ nên vẫn dương.
                HDon: this.buildHDon(config, data, tchd === 2, luc),
            }
            const fkey = vnptFkey(data.transactionId)
            const r = await this.posApi(s, 'invoice-adjustment/save-and-publish', body, HAN_VNPT.phatHanhMs)
            const ok = r.status < 300 && String(r.json?.err_code ?? '1') === '0'
            if (!ok) {
                const msg = r.json?.message || r.json?.data?.message || r.raw.slice(0, 250)
                return await this.toKetLai(s, fkey, kyHieu, r.status, String(msg))
                    ?? { success: false, errorMessage: `${nhan} HĐ lỗi (HTTP ${r.status}): ${String(msg).slice(0, 300)}` }
            }
            return await this.soatLai(s, fkey, kyHieu, r.json?.data)
        } catch (err: any) {
            return {
                success: false, quaHan: laQuaHan(err),
                errorMessage: `VNPT ${nhan.toLowerCase()} lỗi: ${err.message}`
                    + (laLoiQuaHan(err) ? ' — chưa rõ VNPT đã phát hành hay chưa, xem trên cổng VNPT trước khi làm lại' : ''),
            }
        }
    }

    /**
     * Tra tờ của VNPT theo Fkey.
     * Dùng để cứu trường hợp phát hành sang VNPT xong nhưng lưu DB hỏng: hoá đơn
     * có thật bên thuế mà hệ thống trắng thông tin, phát hành lại thì VNPT chặn
     * vì trùng Fkey → tra về rồi ghi bản ghi cho khớp.
     * Có tờ chưa phải là xong, xem `chuaXong`. `loi` có = KHÔNG HỎI ĐƯỢC, xem ToVnpt.
     */
    async findByFkey(config: EInvoiceProviderConfig, fkey: string): Promise<ToVnpt> {
        try {
            return await this.traFkey(await this.login(config), fkey, config.serialNo)
        } catch (e: any) {
            return { found: false, loi: moTaLoi(e), quaHan: laQuaHan(e) }
        }
    }

    /**
     * Hỏi lại NHIỀU tờ trên một phiên đăng nhập, bốn tờ một lúc. Chỉ đọc. Đăng nhập hỏng thì ném.
     * `tiep` được hỏi trước mỗi tờ: trả false là dừng. Năm tờ liền không hỏi được cũng dừng. Tờ chưa hỏi tới thì không có trong kết quả.
     */
    async traNhieu(config: EInvoiceProviderConfig, fkeys: string[], tiep: () => boolean = () => true): Promise<Map<string, ToVnpt>> {
        const kq = new Map<string, ToVnpt>()
        if (!fkeys.length) return kq
        const s = await this.login(config)
        let i = 0, hongLien = 0
        const chay = async (): Promise<void> => {
            while (i < fkeys.length && hongLien < 5 && tiep()) {
                const k = fkeys[i++]
                try {
                    kq.set(k, await this.traFkey(s, k, config.serialNo, HAN_VNPT.traLaiMs))
                    hongLien = 0
                } catch (e: any) {
                    kq.set(k, { found: false, loi: moTaLoi(e), quaHan: laQuaHan(e) })
                    hongLien++
                }
            }
        }
        await Promise.all([chay(), chay(), chay(), chay()])
        return kq
    }

    /** Tra lần lượt nhiều Fkey trên MỘT phiên đăng nhập, dừng ở tờ ĐẦU TIÊN có thật (`fkey` = khoá của tờ đó; tờ đã huỷ ở cổng thì bỏ qua). `loi` như findByFkey. */
    async timTrongCacFkey(config: EInvoiceProviderConfig, fkeys: string[]): Promise<ToVnpt & { fkey?: string }> {
        if (!fkeys.length) return { found: false }
        try {
            const s = await this.login(config)
            for (const fkey of fkeys) {
                const kq = await this.traFkey(s, fkey, config.serialNo)
                if (kq.found && !kq.daHuy) return { ...kq, fkey }
            }
            return { found: false }
        } catch (e: any) {
            return { found: false, loi: moTaLoi(e) }
        }
    }

    /** Phần tra của findByFkey trên phiên ĐÃ đăng nhập (phatHanh dùng lại phiên đang có). Gọi hỏng thì NÉM. */
    private async traFkey(s: SaasSession, fkey: string, kyHieuCauHinh?: string, hanMs = HAN_VNPT.goiMs): Promise<ToVnpt> {
        const det = await this.posApi(s, 'portal/get-pos-by-fkey', { fkey }, hanMs)
        const d = det.json?.data
        if (!d || (!d.id && !d.shdon && !d.SHDon)) {
            // Máy chủ của họ hỏng, hết phiên, trả về thứ không đọc được: chưa biết có tờ hay không. Câu «không tìm thấy» thì là không có thật
            const cau = String(det.json?.message || '').trim()
            const khongRo = (det.status >= 500 || det.status === 401 || det.status === 403 || !det.json) && !/không (tìm thấy|tồn tại|có dữ liệu)|not found/i.test(cau)
            return { found: false, ...(khongRo ? { loi: `VNPT trả lời HTTP ${det.status}${cau ? `: ${cau.slice(0, 200)}` : ''}` } : {}) }
        }
        // Tên trường số hoá đơn/mã CQT khác nhau tuỳ endpoint của VNPT —
        // quét mọi biến thể đã gặp thay vì đoán một cái (bản ghi bù từng
        // lưu số RỖNG vì chỉ dò SHDon/shdon/no).
        const lay = (...keys: string[]) => {
            for (const k of keys) {
                const v = (d as any)[k]
                if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
            }
            return ''
        }
        // Tên trường THẬT của portal/get-pos-by-fkey (soi từ prod 06/08/2026):
        //   sHDon = "0000NNNN"  ← chữ s thường, dò 'SHDon' hoa là trượt
        //   mCCQT = "M2-26-…-001000NNNN" (mã cơ quan thuế đã cấp)
        //   mTDiep = mã thông điệp gửi thuế · statusSend: 1 chờ kết quả, 2 hợp lệ, 3 không hợp lệ
        //   status = tình trạng phát hành · errorCode, errorValue = lỗi cổng VNPT hiện ra (xem viSaoChuaXong)
        const so = soSach(lay('sHDon', 'SHDon', 'shdon', 'no', 'invoiceNo', 'invoice_no', 'soHoaDon', 'number'))
        const maCqt = lay('mCCQT', 'MCCQT', 'mccqt', 'maCQT', 'ma_cqt'), kyHieu = lay('kHHDon', 'KHHDon', 'khhdon', 'khhDon', 'symbol')
        const chuaXong = viSaoChuaXong(d, so, maCqt), daHuy = String((d as any).status ?? '') === '5'
        return {
            found: true,
            // Tờ đã huỷ: không trả số, kẻo sổ giữ chỗ cho một tờ không còn dùng (số có trong câu `chuaXong`)
            invoiceNumber: daHuy ? '' : so,
            invoiceSymbol: kyHieuCuaTo(kyHieu, maCqt, String(kyHieuCauHinh || '').trim()),
            ...(namTrongKyHieu(kyHieu) === null ? { kyHieuSuyRa: true } : {}),
            lookupCode: maCqt,
            messageCode: lay('mTDiep', 'MTDiep', 'mtdiep'),
            sent: !chuaXong,
            ...(chuaXong ? { chuaXong, daHuy } : {}),
            raw: d,
        }
    }

    /** Gửi email hoá đơn cho khách qua VNPT: tra id hoá đơn theo Fkey rồi gọi
     * posinvoice/send-email. Lỗi email KHÔNG được làm hỏng luồng phát hành —
     * caller tự catch/log. */
    async sendInvoiceEmail(config: EInvoiceProviderConfig, fkey: string, sendTo: string): Promise<{ success: boolean; errorMessage?: string }> {
        try {
            const s = await this.login(config)
            const det = await this.posApi(s, 'portal/get-pos-by-fkey', { fkey })
            const vid = det.json?.data?.id
            if (!vid) return { success: false, errorMessage: `Không tìm thấy hoá đơn theo Fkey (${det.raw.slice(0, 120)})` }
            const r = await this.posApi(s, 'posinvoice/send-email', { id: vid, sendTo })
            const ok = r.status < 300 && String(r.json?.err_code ?? '1') === '0'
            return ok ? { success: true } : { success: false, errorMessage: String(r.json?.message || r.raw).slice(0, 200) }
        } catch (err: any) {
            return { success: false, errorMessage: err?.message }
        }
    }

    /** Hoá đơn MTT đã phát hành không huỷ trực tiếp — phải đi nghiệp vụ sai sót:
     * thông báo sai sót (posinvoice-notice) hoặc thay thế/điều chỉnh
     * (invoice-adjustment). Trả hướng dẫn thay vì giả vờ huỷ được. */
    async cancelInvoice(_config: EInvoiceProviderConfig, invoiceNumber: string, _reason: string): Promise<CancelResult> {
        return {
            success: false,
            errorMessage: `Hoá đơn MTT ${invoiceNumber} đã phát hành không huỷ trực tiếp được — cần lập Thông báo sai sót hoặc hoá đơn Thay thế/Điều chỉnh trên hệ VNPT.`,
        }
    }
}
