/**
 * GOM LỖI "THIẾU TỒN KHO THUẾ" THÀNH DANH SÁCH MÃ HÀNG.
 *
 * Cron xuất hoá đơn báo `xuất 60, lỗi 59` rồi kèm ĐÚNG BA ví dụ (`errors.length
 * < 3`), và giới hạn đó áp cho cả thông báo chủ shop nhận. Chủ shop biết có 59
 * hoá đơn hỏng nhưng KHÔNG biết phải nhập chứng từ đầu vào cho mã nào — mà đó
 * mới là việc cần làm.
 *
 * Đo KENGISTORE tối 16/08/2026: 119 phiếu đủ điều kiện, xuất được 60, hỏng 59.
 * Mỗi lỗi có dạng:
 *
 *   Thiếu TỒN KHO THUẾ (SP000199 thiếu 1, SHD7346 thiếu 1) → nhập phiếu nhập…
 *
 * Cùng một mã thường lặp lại ở hàng chục phiếu, nên gộp lại thì 59 dòng rối rắm
 * co về vài mã cần mua chứng từ — việc làm được ngay.
 *
 * NGUỒN CHÍNH (17/12/2026): danh sách thiếu CÓ CẤU TRÚC — `{ thieu: [{ sku, thieu }] }` cho mỗi phiếu bị
 * chặn, lấy thẳng từ chốt tồn (lượt đêm xét trước, issueInvoiceForTransaction trả `thieu`). Không còn
 * phải đoán mã từ câu chữ: bản tách chữ cũ bắt mã bằng `([^\s,]+)` nên mã có dấu cách «AB12 Pro» chỉ còn
 * «Pro», và mọi mã cùng chữ cuối dồn thành MỘT dòng trong tin tổng kết đêm.
 *
 * ⚠ ĐƯỜNG DỰ PHÒNG vẫn ĐỌC THÔNG BÁO LỖI DẠNG CHỮ (lỗi không kèm danh sách). Đổi câu chữ ở chỗ sinh lỗi
 * thì phải sửa cả đây; `soKhongDoc` được trả ra chính là để phát hiện chuyện đó — thấy nó vọt lên bằng
 * tổng số lỗi nghĩa là mẫu chữ đã đổi và bộ gộp đang mù.
 */

export interface ThieuTheoSku {
    sku: string
    /** Tổng số lượng còn thiếu, cộng qua mọi phiếu. */
    thieu: number
    /** Số phiếu bị chặn vì mã này. */
    soPhieu: number
}

export interface KetQuaGomThieu {
    theoSku: ThieuTheoSku[]
    /** Số lỗi KHÔNG phải "thiếu tồn kho thuế" — đừng gộp im lặng vào nhóm trên. */
    loiKhac: number
    /** Số lỗi đúng là thiếu tồn kho nhưng KHÔNG tách được mã (mẫu chữ đã đổi?). */
    soKhongDoc: number
    /** Số mã câu lỗi dạng chữ KHÔNG nêu tên (đuôi "+N mã khác" — câu lỗi chỉ kể 3 mã đầu). */
    soMaKhongTen: number
}

/** Một phiếu bị chặn, kèm danh sách mã thiếu có cấu trúc (đúng dạng chốt tồn trả). */
export interface PhieuThieuTon {
    thieu: { sku: string; thieu: number }[]
}

/** Bỏ dấu để so khớp không phụ thuộc cách gõ. */
function boDau(s: string): string {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase()
}

/**
 * Gom theo mã. Mỗi phần tử là MỘT phiếu: hoặc danh sách thiếu có cấu trúc (nguồn chính), hoặc câu lỗi
 * dạng chữ (dự phòng + mọi lỗi khác, để đếm `loiKhac`). Cùng mã khác hoa/thường hay dấu cách hai đầu
 * gộp một dòng — y như chốt tồn so mã (`LOWER(TRIM(sku))`); dòng hiện mã như lần đầu gặp.
 */
export function gomThieuTonThue(loi: (string | PhieuThieuTon | null | undefined)[]): KetQuaGomThieu {
    const bang = new Map<string, ThieuTheoSku>()
    let loiKhac = 0
    let soKhongDoc = 0
    let soMaKhongTen = 0

    /** Cộng các cặp mã/số của MỘT phiếu — mỗi mã tính một phiếu dù lặp trong cùng phiếu. */
    const congPhieu = (cap: { sku: string; thieu: number }[]) => {
        const trongPhieu = new Set<string>()
        for (const c of cap) {
            const sku = String(c.sku ?? '').trim()
            const khoa = sku.toLowerCase()
            if (!khoa) continue
            const n = Number(c.thieu) || 0
            const cu = bang.get(khoa)
            if (!cu) bang.set(khoa, { sku, thieu: n, soPhieu: 1 })
            else {
                cu.thieu += n
                if (!trongPhieu.has(khoa)) cu.soPhieu++
            }
            trongPhieu.add(khoa)
        }
    }

    for (const raw of loi || []) {
        if (raw && typeof raw === 'object') {
            // Danh sách có cấu trúc — không đoán gì từ câu chữ.
            const cap = Array.isArray(raw.thieu) ? raw.thieu.filter(c => String(c?.sku ?? '').trim()) : []
            if (!cap.length) { soKhongDoc++; continue }
            congPhieu(cap)
            continue
        }
        const s = String(raw || '')
        if (!/thieu ton kho thue/.test(boDau(s))) { loiKhac++; continue }

        /* HAI ĐỊNH DẠNG, cùng một thông tin — phải đọc được cả hai:
         *   cron   : `Thiếu TỒN KHO THUẾ (SHB212KT thiếu 1) → nhập chứng từ…`
         *   drawer : `THIẾU TỒN KHO THUẾ: SHB212KT thiếu 1 — nhập chứng từ…`
         * (`warnings` của GET /einvoice/queue/receipt/:txId dùng dạng hai chấm)
         *
         * Cắt phần đuôi hướng dẫn ở `→` / `—` trước khi tách, nếu không câu
         * hướng dẫn cũng bị quét tìm cặp mã/số. Trong ngoặc lấy tới dấu `)` CUỐI:
         * mã có ngoặc như «AB12 (Pro)» không được cắt giữa chừng. */
        const viTri = boDau(s).indexOf('thieu ton kho thue')
        let sau = s.slice(viTri).split(/[→—]/)[0]
        const trongNgoac = sau.match(/\((.*)\)/)
        if (trongNgoac) sau = trongNgoac[1]
        else if (sau.includes(':')) sau = sau.slice(sau.indexOf(':') + 1)
        else { soKhongDoc++; continue }

        /* "TEST-A1 thiếu 1, AB12 Pro thiếu 2 +3 mã khác" — tách theo DẤU PHẨY rồi mới bắt cặp: mã được
         * chứa dấu cách. Bản cũ bắt `([^\s,]+)` ⇒ «AB12 Pro» còn «Pro» (17/12/2026). Đuôi "+N mã khác" là
         * mã có thật nhưng câu chữ không nêu tên ⇒ đếm vào soMaKhongTen, đừng im lặng bỏ. */
        const cap: { sku: string; thieu: number }[] = []
        for (const phan of sau.split(',')) {
            const m = phan.match(/^\s*(.+?)\s+thi[eế]u\s+([\d.]+)(?:\s*\+\s*(\d+)\s+m[aã]\s+kh[aá]c)?\s*$/i)
            if (!m) continue
            cap.push({ sku: m[1], thieu: Number(m[2]) || 0 })
            if (m[3]) soMaKhongTen += Number(m[3]) || 0
        }
        if (!cap.length) { soKhongDoc++; continue }
        congPhieu(cap)
    }

    // Mã chặn nhiều phiếu nhất lên đầu — đó là việc nên làm trước.
    const theoSku = [...bang.values()].sort((a, b) => b.soPhieu - a.soPhieu || b.thieu - a.thieu)
    return { theoSku, loiKhac, soKhongDoc, soMaKhongTen }
}

/** Một dòng tóm tắt gọn để nhét vào log và thông báo. */
export function moTaThieuTonThue(kq: KetQuaGomThieu, toiDa = 8): string {
    if (!kq.theoSku.length && !kq.loiKhac && !kq.soKhongDoc && !kq.soMaKhongTen) return ''
    const phan: string[] = []
    if (kq.theoSku.length) {
        /* Đếm phần còn lại từ CHÍNH SỐ MỤC đã cắt, đừng suy ngược từ chuỗi đã
         * ghép: bản đầu tôi viết `dau.split('), ').length`, đúng số nhưng phụ
         * thuộc dấu ngoặc trong câu chữ — đổi cách hiển thị là con số "…và N mã
         * nữa" sai âm thầm mà không ca kiểm nào chạm tới. */
        const hienThi = kq.theoSku.slice(0, toiDa)
        const dau = hienThi.map(x => `${x.sku} (thiếu ${x.thieu}, chặn ${x.soPhieu} phiếu)`).join(', ')
        const con = kq.theoSku.length - hienThi.length
        phan.push(`Thiếu chứng từ đầu vào ${kq.theoSku.length} mã: ${dau}${con > 0 ? ` …và ${con} mã nữa` : ''}`)
    }
    if (kq.soMaKhongTen) phan.push(`thêm ${kq.soMaKhongTen} lượt mã thiếu mà câu lỗi không nêu tên`)
    if (kq.soKhongDoc) phan.push(`${kq.soKhongDoc} lỗi thiếu tồn nhưng không đọc được mã`)
    if (kq.loiKhac) phan.push(`${kq.loiKhac} lỗi khác`)
    return phan.join(' | ')
}
