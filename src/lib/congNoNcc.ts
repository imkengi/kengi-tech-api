/**
 * CÔNG NỢ PHẢI TRẢ NHÀ CUNG CẤP — MỘT CÔNG THỨC CHO MỌI MÀN HÌNH (18/08/2026)
 *
 * App định nghĩa (routes/suppliers.ts, debt-history):
 *     công nợ hiển thị = Supplier.payable (SỐ DƯ ĐẦU KỲ) + Σ phiếu nhập chưa trả + Σ PO chưa nhận
 *
 * Bẫy đã dính (HUTI, đo 18/08/2026): đồng bộ KiotViet ghi `payable = kv.debt` — là TỔNG NỢ
 * HIỆN TẠI của KV, vốn đã gồm các PO đã đồng bộ thành phiếu nhập — rồi trang danh sách cộng
 * thêm Σ phiếu chưa trả ⇒ ĐẾM ĐÔI: hiện 40,49 tỷ = 20,15 tỷ (Σ payable) + 20,34 tỷ (tổng
 * giá trị nhập), khớp đến từng đồng, trong khi KiotViet nói 20,15 tỷ. Con số "40 tỷ" từng
 * được báo là đọc từ chỗ đếm đôi này.
 *
 * Luật: với NCC đồng bộ KiotViet, `payable` phải là PHẦN DƯ = kv.debt − Σ phiếu chưa trả
 * (số dư đầu kỳ đúng nghĩa), để payable + Σ phiếu = kv.debt. Phần dư có thể ÂM (KV nói nợ
 * ít hơn Σ phiếu ⇒ có khoản đã trả nhưng chưa gắn vào phiếu — như "phiếu treo ≠ nợ" bên
 * khách hàng); màn hình kẹp ≥ 0 khi hiển thị, nhưng khi ĐỐI CHIẾU với KV phải so số chưa kẹp.
 */

/** Phiếu nhập còn nợ bao nhiêu — cùng luật với GET /suppliers: 'paid' = đã trả đủ dù paidAmount 0
 *  (phiếu cũ trước khi có theo dõi thanh toán). */
export function conLaiPhieu(r: { totalCost?: number | null; paidAmount?: number | null; paymentStatus?: string | null }): number {
    const tong = Number(r?.totalCost) || 0
    if (r?.paymentStatus === 'paid') return 0
    const daTra = Math.min(tong, Number(r?.paidAmount) || 0)
    return Math.max(0, tong - daTra)
}

/** Số dư đầu kỳ suy từ KV: phần KV nói nợ mà phiếu Kengi không giải thích được (có thể âm). */
export function soDuDauKyTuKV(kvDebt: number, tongPhieuChuaTra: number): number {
    return Math.round((Number(kvDebt) || 0) - (Number(tongPhieuChuaTra) || 0))
}

/** Công nợ hiển thị (chưa kẹp) = số dư đầu kỳ + Σ phiếu chưa trả (+ PO chưa nhận nếu có). */
export function congNoChuaKep(payable: number, tongPhieuChuaTra: number, poChuaNhan = 0): number {
    return Math.round((Number(payable) || 0) + (Number(tongPhieuChuaTra) || 0) + (Number(poChuaNhan) || 0))
}

/** Công nợ hiển thị trên màn hình — kẹp ≥ 0 như trang danh sách NCC. */
export function congNoHienThi(payable: number, tongPhieuChuaTra: number, poChuaNhan = 0): number {
    return Math.max(0, congNoChuaKep(payable, tongPhieuChuaTra, poChuaNhan))
}

/** Σ phiếu chưa trả theo NCC — đọc DB một lượt. Trạng thái lọc `notIn ['cancelled','draft']`
 *  y hệt GET /suppliers để hai màn hình cùng một số.
 *  ⚠ NÉM LỖI khi không đọc được (rà soát độc lập 19/08/2026): bản đầu `.catch(() => [])` biến "không đọc
 *  được" thành Σ = 0 ⇒ payable = kv.debt trọn ⇒ đếm đôi 40 tỷ tái phát ngay trong cron apply với log "đã sửa".
 *  Bên GHI payable phải bắt lỗi và KHÔNG ghi; bên ĐỌC cứ để 500 còn hơn số sai. */
export async function tongPhieuChuaTraTheoNcc(sp: any, supplierIds?: string[]): Promise<Map<string, { tong: number; so: number }>> {
    const where: any = { status: { notIn: ['cancelled', 'draft'] }, supplierId: { not: null } }
    if (supplierIds && supplierIds.length) where.supplierId = { in: supplierIds }
    /* TRẦN 50.000: đủ cho mọi cửa hàng hiện nay, nhưng nếu có ngày chạm trần thì Σ phiếu bị HỤT —
     * mà con số này còn được GHI vào Supplier.payable, tức là sai số sẽ đóng cứng vào sổ. Cùng lý do
     * với việc bỏ `.catch(() => [])`: thà 500 còn hơn số sai. Chạm trần ⇒ ném lỗi có tên rõ ràng
     * để bên ghi payable bỏ qua lượt đó (20/08/2026 — họ hàng của Dạng 16 "cắt ngầm"). */
    const TRAN = 50000
    const rows: any[] = await sp.importReceipt.findMany({
        where, select: { supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true }, take: TRAN,
    })   // không .catch — lỗi đọc phiếu phải chặn ghi payable
    if (rows.length >= TRAN) {
        throw new Error(`tongPhieuChuaTraTheoNcc: chạm trần ${TRAN} phiếu nhập — Σ sẽ thiếu, không được dùng để ghi payable. Cần đọc theo trang trước khi bỏ trần.`)
    }
    const out = new Map<string, { tong: number; so: number }>()
    for (const r of rows) {
        const cl = conLaiPhieu(r)
        if (cl <= 0) continue
        const cur = out.get(r.supplierId) || { tong: 0, so: 0 }
        cur.tong += cl; cur.so += 1
        out.set(r.supplierId, cur)
    }
    return out
}

/* ─────────────────────────────────────────────────────────────────────────────
 * NỢ THẬT TỪNG PHIẾU — FIFO NEO TỔNG NỢ NCC (12/12/2026)
 *
 * Chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu». Trả NCC là trả vào NỢ CHUNG: KiotViet ghi phiếu
 * chi cho NCC không gắn đơn nhập, kế toán MISA ghi «Trả tiền NCC (không theo HĐ)». Nên phiếu nhập đồng bộ về
 * Kengi cứ «chưa trả» mãi dù NCC đã nhận tiền — y bệnh «phiếu treo ≠ nợ» bên khách (18/08/2026). Dấu vết: payable
 * ÂM (KV nói nợ ÍT hơn Σ phiếu). Đo 12/12 ở một cửa hàng: hơn nửa số NCC còn phiếu bị vậy; trang Hạn thanh toán
 * vẫn tô đỏ «quá hạn» cả chục phiếu của NCC mà nợ thật bằng 0.
 *
 * Luật (cùng quy ước lib/tuoiNoFifo và sức khoẻ khách): tiền trả cover nợ CŨ trước ⇒ nợ còn lại nằm ở các phiếu
 * MỚI NHẤT. Tổng nợ NCC (payable + Σ phiếu, chưa kẹp) là nguồn sự thật; đi từ phiếu mới nhất lùi về, mỗi phiếu nhận
 * min(còn lại, nợ trên phiếu) tới khi cạn — phiếu cũ hơn mốc = ĐÃ TRẢ CHUNG (0). payable ≥ 0 ⇒ phiếu giữ nguyên
 * (phần dương là nợ ngoài phiếu, cũ hơn mọi phiếu — không làm phiếu nào nhẹ đi).
 * Chỉ TÍNH khi đọc, không ghi lại paidAmount: số trên phiếu vẫn là số thật đã gắn, và đối chiếu KiotViet vẫn chạy
 * trên đó (payable = kv.debt − Σ phiếu).
 * ─────────────────────────────────────────────────────────────────────────────*/

/** Một phiếu còn nợ đưa vào neo. `conLai` = conLaiPhieu (nợ trên phiếu). */
export interface PhieuNeo {
    id: string
    code?: string | null
    supplierId?: string | null
    /** Ngày chứng từ (transactionDate, thiếu thì createdAt) */
    ngay: Date | string | null | undefined
    createdAt?: Date | string | null
    conLai: number
}

const msCua = (d: unknown): number => {
    if (!d) return 0
    const t = new Date(d as any).getTime()
    return Number.isFinite(t) ? t : 0
}

/** Phiếu MỚI trước: ngày chứng từ, rồi lúc tạo, rồi mã — hai lần chạy cùng một thứ tự. */
export function soPhieuMoiTruoc(a: PhieuNeo, b: PhieuNeo): number {
    return (msCua(b.ngay) - msCua(a.ngay))
        || (msCua(b.createdAt) - msCua(a.createdAt))
        || String(b.code || b.id).localeCompare(String(a.code || a.id))
}

/**
 * Nợ thật của từng phiếu sau khi neo vào tổng nợ NCC. HÀM THUẦN.
 * @param phieu           MỌI phiếu còn nợ của các NCC cần neo — thiếu phiếu MỚI thì phần nợ của nó dồn oan sang phiếu cũ.
 * @param payableTheoNcc  Supplier.payable từng NCC; NCC vắng mặt ⇒ coi 0 (phiếu giữ nguyên).
 * @returns id phiếu → nợ thật (0..conLai). Phiếu không gắn NCC giữ nguyên nợ trên phiếu.
 */
export function neoNoTheoTongNcc(phieu: PhieuNeo[], payableTheoNcc: Map<string, number>): Map<string, number> {
    const out = new Map<string, number>()
    const theoNcc = new Map<string, PhieuNeo[]>()
    for (const p of phieu) {
        const cl = Math.max(0, Math.round(Number(p.conLai) || 0))
        out.set(p.id, cl)
        if (!p.supplierId || cl <= 0) continue
        const ds = theoNcc.get(p.supplierId) || []
        ds.push(p)
        theoNcc.set(p.supplierId, ds)
    }
    for (const [ncc, ds] of theoNcc) {
        const payable = Math.round(Number(payableTheoNcc.get(ncc)) || 0)
        if (payable >= 0) continue
        let con = Math.max(0, payable + ds.reduce((s, p) => s + (out.get(p.id) || 0), 0))
        for (const p of [...ds].sort(soPhieuMoiTruoc)) {
            const giu = Math.min(con, out.get(p.id) || 0)
            out.set(p.id, giu)
            con -= giu
        }
    }
    return out
}

/** Nợ một NCC theo cách nhìn «trả chung»: payable + Σ phiếu = tổng (chưa kẹp); daTraChung = phần phiếu đã được trả chung. */
export interface NoThatNcc {
    payable: number
    /** Σ nợ TRÊN PHIẾU (conLaiPhieu) — đúng số tongPhieuChuaTraTheoNcc */
    phieuChuaTra: number
    soPhieu: number
    /** Số phiếu còn NỢ THẬT > 0 (đúng số dòng trang Hạn thanh toán hiện cho NCC này) */
    soPhieuNoThat: number
    /** payable + phieuChuaTra, CHƯA kẹp (âm = trả trước) */
    tongNo: number
    /** Phiếu bị neo về thấp hơn số trên phiếu: số phiếu + số tiền đã trả chung (không gắn phiếu) */
    daTraChung: { so: number; tien: number }
}

export interface KetQuaNoThat {
    /** id phiếu → nợ thật */
    theoPhieu: Map<string, number>
    /** mã phiếu → nợ thật (màn hình chỉ chọn code) */
    theoMa: Map<string, number>
    theoNcc: Map<string, NoThatNcc>
}

/** Cùng tập phiếu với tongPhieuChuaTraTheoNcc: chưa huỷ, không nháp, có NCC; 'paid' = hết nợ nên lọc luôn ở CSDL. */
const WHERE_PHIEU_CON_NO_NCC = { status: { notIn: ['cancelled', 'draft'] }, supplierId: { not: null }, paymentStatus: { not: 'paid' } }

/**
 * Đọc MỘT lượt mọi phiếu còn nợ (+ payable) của các NCC rồi neo. Dùng cho mọi màn hình liệt kê phiếu phải trả
 * (Hạn thanh toán, lịch gửi NCC, tin Zalo, lịch dòng tiền, MCP) — một luật, khỏi mỗi nơi một số.
 * ⚠ NÉM khi đọc hỏng / chạm trần (như tongPhieuChuaTraTheoNcc): nợ trên phiếu báo THỪA, lặng lẽ dùng nó là nói sai.
 */
export async function docNoThatTheoPhieu(sp: any, supplierIds?: string[]): Promise<KetQuaNoThat> {
    const where: any = { ...WHERE_PHIEU_CON_NO_NCC }
    if (supplierIds) {
        if (!supplierIds.length) return { theoPhieu: new Map(), theoMa: new Map(), theoNcc: new Map() }
        where.supplierId = { in: supplierIds }
    }
    const TRAN = 50000
    const rows: any[] = await sp.importReceipt.findMany({
        where,
        select: { id: true, code: true, supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true, transactionDate: true, createdAt: true },
        take: TRAN,
    })   // không .catch — đọc hỏng phải nói ra
    if (rows.length >= TRAN) throw new Error(`docNoThatTheoPhieu: chạm trần ${TRAN} phiếu nhập còn nợ — không neo được, cần đọc theo trang.`)
    const ids = Array.from(new Set(rows.map(r => String(r.supplierId))))
    const nccs: any[] = ids.length ? await sp.supplier.findMany({ where: { id: { in: ids } }, select: { id: true, payable: true } }) : []
    const payableTheoNcc = new Map<string, number>(nccs.map(n => [String(n.id), Math.round(Number(n.payable) || 0)]))
    /* Khoá theo id; dòng thiếu id (không xảy ra với Prisma thật — đã select id) nhận khoá riêng `#<thứ tự>` để hai
     * phiếu không bao giờ dùng chung một ô nợ (khoá undefined chung ⇒ phiếu này lấy nợ của phiếu kia). */
    const phieu: PhieuNeo[] = rows.map((r, i) => ({ id: r.id ? String(r.id) : `#${i}`, code: r.code, supplierId: r.supplierId, ngay: r.transactionDate || r.createdAt, createdAt: r.createdAt, conLai: conLaiPhieu(r) }))
    const theoPhieu = neoNoTheoTongNcc(phieu, payableTheoNcc)
    const theoMa = new Map<string, number>()
    const theoNcc = new Map<string, NoThatNcc>()
    for (const p of phieu) {
        const that = theoPhieu.get(p.id) ?? 0
        if (p.code) theoMa.set(String(p.code), that)
        const k = String(p.supplierId)
        const cur = theoNcc.get(k) || { payable: payableTheoNcc.get(k) ?? 0, phieuChuaTra: 0, soPhieu: 0, soPhieuNoThat: 0, tongNo: 0, daTraChung: { so: 0, tien: 0 } }
        const tren = Math.max(0, Math.round(p.conLai))
        if (tren > 0) { cur.phieuChuaTra += tren; cur.soPhieu += 1 }
        if (that > 0) cur.soPhieuNoThat += 1
        if (that < tren) { cur.daTraChung.so += 1; cur.daTraChung.tien += tren - that }
        theoNcc.set(k, cur)
    }
    for (const v of theoNcc.values()) v.tongNo = v.payable + v.phieuChuaTra
    return { theoPhieu, theoMa, theoNcc }
}

/**
 * Gắn `noThat` vào các dòng phiếu một màn hình tự đọc (theo luật riêng: cửa sổ ngày, chỉ phiếu đã nhập kho…).
 * Neo trên MỌI phiếu còn nợ của các NCC có mặt; khớp theo id, thiếu id thì theo mã. Dòng không gắn NCC / không
 * có trong tập neo ⇒ để nguyên (bên dùng rơi về conLaiPhieu). NÉM khi đọc hỏng (như docNoThatTheoPhieu).
 */
export async function ganNoThat<T extends { id?: string | null; code?: string | null; supplierId?: string | null }>(sp: any, rows: T[]): Promise<Array<T & { noThat?: number }>> {
    const ids = Array.from(new Set(rows.map(r => r.supplierId).filter((x): x is string => !!x)))
    if (!ids.length) return rows
    const kq = await docNoThatTheoPhieu(sp, ids)
    for (const r of rows as Array<T & { noThat?: number }>) {
        if (!r.supplierId) continue
        const v = r.id ? kq.theoPhieu.get(r.id) : undefined
        const v2 = v ?? (r.code ? kq.theoMa.get(String(r.code)) : undefined)
        if (v2 !== undefined) r.noThat = v2
    }
    return rows
}

/** Nợ dùng để HIỆN / TRẢ của một phiếu: nợ thật nếu đã gắn, không thì nợ trên phiếu. */
export const noCuaPhieu = (r: { noThat?: number; totalCost?: number | null; paidAmount?: number | null; paymentStatus?: string | null }): number =>
    r.noThat !== undefined ? r.noThat : conLaiPhieu(r)

/* ─────────────────────────────────────────────────────────────────────────────
 * TRẢ TIỀN NCC KHÔNG CHỌN PHIẾU — KẾ HOẠCH GẠCH NỢ (12/12/2026). HÀM THUẦN.
 *
 * Một khoản trả vào nợ chung của NCC. Gạch vào phiếu còn NỢ THẬT (sau neo), CŨ trước — đúng thứ tự người ta trả
 * (phiếu quá hạn lâu nhất đi trước); hết phiếu mà còn tiền thì trừ nợ ngoài phiếu (payable > 0); vẫn còn ⇒ traVuot
 * (trả trước / ứng trước — người gọi quyết có cho không, cho thì payable xuống âm).
 * ─────────────────────────────────────────────────────────────────────────────*/
export interface DongGach { id: string; code: string; tra: number; noThatTruoc: number }
export interface KeHoachGach { gach: DongGach[]; truNgoaiPhieu: number; traVuot: number; tongNoTruoc: number }

export function keHoachGachNo(soTien: number, phieu: PhieuNeo[], noThat: Map<string, number>, payable: number): KeHoachGach {
    let con = Math.max(0, Math.round(Number(soTien) || 0))
    const tongPhieu = phieu.reduce((s, p) => s + Math.max(0, Math.round(Number(p.conLai) || 0)), 0)
    const tongNoTruoc = Math.round(Number(payable) || 0) + tongPhieu
    const gach: DongGach[] = []
    const cuTruoc = [...phieu].sort(soPhieuMoiTruoc).reverse()
    for (const p of cuTruoc) {
        if (con <= 0) break
        const that = Math.max(0, Math.round(noThat.get(p.id) ?? 0))
        if (that <= 0) continue
        const tra = Math.min(con, that)
        gach.push({ id: p.id, code: String(p.code || p.id), tra, noThatTruoc: that })
        con -= tra
    }
    const ngoaiPhieu = Math.max(0, Math.round(Number(payable) || 0))
    const truNgoaiPhieu = Math.min(con, ngoaiPhieu)
    con -= truNgoaiPhieu
    return { gach, truNgoaiPhieu, traVuot: con, tongNoTruoc }
}
