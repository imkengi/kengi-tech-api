/**
 * DỜI NGÀY BÚT TOÁN CŨ VỀ NGÀY VIỆT NAM CỦA CHỨNG TỪ (04/12/2026) — lõi của POST /api/admin/doi-ngay-but-toan-cu.
 *
 * Từ bản 04/12/2026 mọi nơi ghi / so ngày bút toán dùng một luật (lib/vnTime.ngayButToan, autoJournal.ngayButToanPhieuBan).
 * Sổ CŨ thì vẫn còn bút toán mang ngày sai. Công cụ này đo và — CHỈ KHI chủ shop đồng ý — dời chúng về đúng ngày.
 *
 * MẶC ĐỊNH CHẠY THỬ: chỉ đọc, trả số bút toán sẽ đổi theo kỳ và theo nguyên nhân. Ghi cần `apply` + liệt kê rõ `loai`.
 *
 * Bốn nhóm bút toán có NGÀY ĐÚNG suy ra chắc chắn từ chứng từ gốc:
 *   ban   SALE- / VAT- / DISC- / COGS- / ADJ-SALE- / ADJ-COGS- / COLLECT-<số phiếu> (thu tại quầy) ⇐ Transaction
 *         ngày đúng = ngày VN của ngày bán thật (transactionDate), không có thì lúc tạo; phiếu SỬA ⇒ lúc tạo (ngày sửa)
 *   nhap  IMP- / IMPVAT- / IMPPAY- ⇐ ImportReceipt, ngày VN của COALESCE(transactionDate, createdAt)
 *   chi   EXP- / EXPVAT- ⇐ Expense, ngày VN của Expense.date
 *   dao   VOID-* và REV-* của đường huỷ/hoàn đơn sàn — luôn ghi «hôm nay» lúc bấm ⇒ ngày VN của chính lúc ghi bút toán
 * KHÔNG đụng: thu nợ (COLLECT-CR-/-DEBT-/-CUST-/<số>-<thanh toán>: ngày do người thu chọn), trả hàng, kiểm kê, lương,
 * khấu hao, bút toán tay, REV- của công cụ sửa đơn (ngày do công cụ chọn) — ngày của chúng không suy ra chắc từ chứng từ.
 *
 * Nguyên nhân lệch (phanLoaiLech) — chỉ dời khi NHẬN RA ĐÚNG cách tính sai của bản cũ; còn lại là «khac», KHÔNG BAO GIỜ dời:
 *   hong      cột ngày không phải ngày ('Wed Sep 02') ⇒ bút toán nằm ngoài mọi kỳ báo cáo
 *   utc       ngày = ngày UTC của chính mốc đúng (bản cũ `toISOString().slice(0, 10)`: 00:00–06:59 sáng VN lùi một ngày)
 *   ngayTao   chứng từ có ngày bán / ngày chi riêng mà bút toán lại mang ngày TẠO phiếu (ghi bù, đồng bộ cũ)
 *   phieuSua  phiếu SỬA mà bút toán mang ngày bán GỐC ⇒ kỳ gốc ôm cả phiếu cũ lẫn phiếu mới (bút toán đảo phiếu cũ ở ngày sửa)
 *
 * Bỏ qua mọi bút toán có ngày cũ HOẶC ngày mới rơi vào kỳ đã khoá sổ (cùng luật getCurrentLock: khoá toàn cửa hàng hoặc
 * cùng chi nhánh; bút toán không chi nhánh thì mọi khoá đang hiệu lực đều tính). Khoá sổ đọc không được ⇒ không ghi gì.
 */

export type HoBut = 'ban' | 'nhap' | 'chi' | 'dao'
export type LoaiLech = 'hong' | 'utc' | 'ngayTao' | 'phieuSua' | 'khac'

export const HO_BUT: HoBut[] = ['ban', 'nhap', 'chi', 'dao']
/** Các nguyên nhân công cụ được phép dời — «khac» không có trong danh sách này, cố ý. */
export const LOAI_DOI_DUOC: Exclude<LoaiLech, 'khac'>[] = ['hong', 'utc', 'ngayTao', 'phieuSua']

/** Một bút toán đang mang ngày KHÁC ngày đúng. Các ngày là chuỗi 'YYYY-MM-DD'. */
export interface DongLech {
    id: string
    ref: string
    ho: HoBut
    /** ngày đang ghi trong sổ */
    cu: string
    /** ngày đúng — ngày VN của mốc gốc */
    dung: string
    /** ngày UTC của CÙNG mốc gốc (nhận ra bản cũ cắt UTC) */
    utcGoc: string | null
    /** ngày VN / UTC lúc TẠO chứng từ — chỉ có khi mốc gốc KHÁC lúc tạo */
    vnTao?: string | null
    utcTao?: string | null
    /** ngày VN / UTC của ngày bán GỐC — chỉ có ở phiếu sửa */
    vnBan?: string | null
    utcBan?: string | null
    amount: number
    branchId: string | null
}

const NGAY_CHUAN = /^\d{4}-\d{2}-\d{2}$/
/** Tháng của một ngày bút toán; ngày hỏng thì không thuộc tháng nào. */
const thangCua = (ngay: string) => (NGAY_CHUAN.test(ngay) ? ngay.slice(0, 7) : 'ngay-hong')

/**
 * Nguyên nhân lệch. «hong»: cột ngày KHÔNG phải ngày ('Wed Sep 02' — bản sửa giá TikTok cũ 06/09/2026 ghi
 * `String(Date).slice(0, 10)`, gốc đã sửa 13/10 nhưng sổ cũ còn nguyên) ⇒ bút toán nằm ngoài MỌI báo cáo lọc theo ngày.
 */
export function phanLoaiLech(d: DongLech): LoaiLech {
    if (!NGAY_CHUAN.test(d.cu)) return 'hong'
    if (d.utcGoc && d.cu === d.utcGoc) return 'utc'
    if ((d.vnTao && d.cu === d.vnTao) || (d.utcTao && d.cu === d.utcTao)) return 'ngayTao'
    if ((d.vnBan && d.cu === d.vnBan) || (d.utcBan && d.cu === d.utcBan)) return 'phieuSua'
    return 'khac'
}

export interface KhoaSo { lockDate: string; branchId: string | null }

/** Ngày khoá đang áp cho một chi nhánh — cùng luật periodLock.getCurrentLock (lấy ngày khoá muộn nhất). */
export function ngayKhoaApDung(khoa: KhoaSo[], branchId: string | null): string | null {
    const apDung = branchId ? khoa.filter(k => k.branchId === branchId || !k.branchId) : khoa
    let max: string | null = null
    for (const k of apDung) if (k.lockDate && (!max || k.lockDate > max)) max = k.lockDate
    return max
}

/** Bút toán "chính" để đọc tiền cho dễ hiểu: doanh thu (SALE-/ADJ-SALE-), giá trị hàng nhập (IMP-), chi phí (EXP-). */
export const laButChinh = (ref: string) => /^(SALE-|ADJ-SALE-|IMP-|EXP-)/.test(ref)

export interface ThongKeLoai { so: number; doiThang: number; tienChinh: number; tienChinhDoiThang: number }
export interface DongKy { tu: string; den: string; loai: LoaiLech; so: number; tienChinh: number }
export interface MotDoi { id: string; cu: string; dung: string; loai: LoaiLech }

export interface KeHoachDoi {
    tongLech: number
    /** mọi bút toán lệch theo nguyên nhân — kể cả bút toán vướng khoá sổ */
    theoLoai: Record<LoaiLech, ThongKeLoai>
    theoHo: Record<HoBut, Record<LoaiLech, number>>
    /** bỏ qua vì ngày cũ hoặc ngày mới nằm trong kỳ đã khoá */
    vuongKhoa: Record<LoaiLech, number>
    /** tháng cũ → tháng mới, chỉ các bút toán DỜI ĐƯỢC (loại ≠ khac, không vướng khoá) */
    theoKy: DongKy[]
    /** vài mẫu loại «khac» (không dời) để soi nguyên nhân */
    mauKhac: Array<{ ref: string; ho: HoBut; cu: string; dung: string }>
    /** danh sách dời được (không vướng khoá, loại ≠ khac) */
    doi: MotDoi[]
}

const rongLoai = (): Record<LoaiLech, ThongKeLoai> => ({
    hong: { so: 0, doiThang: 0, tienChinh: 0, tienChinhDoiThang: 0 },
    utc: { so: 0, doiThang: 0, tienChinh: 0, tienChinhDoiThang: 0 },
    ngayTao: { so: 0, doiThang: 0, tienChinh: 0, tienChinhDoiThang: 0 },
    phieuSua: { so: 0, doiThang: 0, tienChinh: 0, tienChinhDoiThang: 0 },
    khac: { so: 0, doiThang: 0, tienChinh: 0, tienChinhDoiThang: 0 },
})
const demLoai = (): Record<LoaiLech, number> => ({ hong: 0, utc: 0, ngayTao: 0, phieuSua: 0, khac: 0 })

/** Hàm THUẦN: phân loại, lọc khoá sổ, gom theo kỳ. Không đọc / ghi gì. */
export function lapKeHoach(dong: DongLech[], khoa: KhoaSo[], o: { soMau?: number } = {}): KeHoachDoi {
    const theoLoai = rongLoai()
    const theoHo = Object.fromEntries(HO_BUT.map(h => [h, demLoai()])) as Record<HoBut, Record<LoaiLech, number>>
    const vuongKhoa = demLoai()
    const ky = new Map<string, DongKy>()
    const mauKhac: KeHoachDoi['mauKhac'] = []
    const doi: MotDoi[] = []
    const soMau = o.soMau ?? 8
    let tongLech = 0

    for (const d of dong) {
        if (!d.cu || !d.dung || d.cu === d.dung) continue
        tongLech++
        const loai = phanLoaiLech(d)
        const doiThang = thangCua(d.cu) !== thangCua(d.dung)
        const tien = laButChinh(d.ref) ? Math.round(Number(d.amount) || 0) : 0
        const tk = theoLoai[loai]
        tk.so++
        tk.tienChinh += tien
        if (doiThang) { tk.doiThang++; tk.tienChinhDoiThang += tien }
        theoHo[d.ho][loai]++

        if (loai === 'khac') {
            if (mauKhac.length < soMau) mauKhac.push({ ref: d.ref, ho: d.ho, cu: d.cu, dung: d.dung })
            continue
        }
        const k = ngayKhoaApDung(khoa, d.branchId)
        if (k && (d.cu <= k || d.dung <= k)) { vuongKhoa[loai]++; continue }

        doi.push({ id: d.id, cu: d.cu, dung: d.dung, loai })
        const khoaKy = `${thangCua(d.cu)}>${thangCua(d.dung)}>${loai}`
        const dk = ky.get(khoaKy) ?? { tu: thangCua(d.cu), den: thangCua(d.dung), loai, so: 0, tienChinh: 0 }
        dk.so++
        dk.tienChinh += tien
        ky.set(khoaKy, dk)
    }
    const theoKy = [...ky.values()].sort((a, b) => a.tu.localeCompare(b.tu) || a.den.localeCompare(b.den) || a.loai.localeCompare(b.loai))
    return { tongLech, theoLoai, theoHo, vuongKhoa, theoKy, mauKhac, doi }
}

/* ─── Đọc CSDL (chỉ đọc) ──────────────────────────────────────────────────────────────────────────────────────── */

const VN = (c: string) => `to_char(${c} + interval '7 hours', 'YYYY-MM-DD')`

/* Mỗi câu trả về: id, ref, cu, amount, branchId, dung, utcGoc (+ vnTao/utcTao/vnBan/utcBan tuỳ nhóm), CHỈ các dòng lệch.
 * Ngày UTC (`to_char(<mốc>, 'YYYY-MM-DD')` không cộng giờ) chỉ dùng để NHẬN RA bút toán bản cũ, không ghi đi đâu. */
const SQL_HO: Record<HoBut, string> = {
    ban: `
        WITH b AS (
            SELECT j.id, j.reference, j.date, j.amount, j."branchId",
                CASE
                    WHEN j.reference LIKE 'ADJ-SALE-%' OR j.reference LIKE 'ADJ-COGS-%' THEN substr(j.reference, 10)
                    WHEN j.reference LIKE 'SALE-%' OR j.reference LIKE 'DISC-%' OR j.reference LIKE 'COGS-%' THEN substr(j.reference, 6)
                    WHEN j.reference LIKE 'VAT-%' THEN substr(j.reference, 5)
                    ELSE substr(j.reference, 9)
                END AS rn
            FROM "JournalEntry" j
            WHERE j.reference LIKE 'SALE-%' OR j.reference LIKE 'VAT-%' OR j.reference LIKE 'DISC-%' OR j.reference LIKE 'COGS-%'
               OR j.reference LIKE 'ADJ-SALE-%' OR j.reference LIKE 'ADJ-COGS-%' OR j.reference LIKE 'COLLECT-%'
        ), x AS (
            SELECT b.*, t."revisionOfId" IS NOT NULL AS sua, t."transactionDate" AS td, t."createdAt" AS ca,
                CASE WHEN t."revisionOfId" IS NOT NULL THEN t."createdAt" ELSE COALESCE(t."transactionDate", t."createdAt") END AS goc
            FROM b JOIN "Transaction" t ON t."receiptNumber" = b.rn
        )
        SELECT id, reference AS ref, date AS cu, amount, "branchId", ${VN('goc')} AS dung,
            -- mui-gio-co-y: ngày UTC chỉ để nhận ra bút toán bản cũ đã cắt UTC
            to_char(goc, 'YYYY-MM-DD') AS "utcGoc",
            CASE WHEN NOT sua AND td IS NOT NULL THEN ${VN('ca')} END AS "vnTao",
            -- mui-gio-co-y: như trên
            CASE WHEN NOT sua AND td IS NOT NULL THEN to_char(ca, 'YYYY-MM-DD') END AS "utcTao",
            CASE WHEN sua AND td IS NOT NULL THEN ${VN('td')} END AS "vnBan",
            -- mui-gio-co-y: như trên
            CASE WHEN sua AND td IS NOT NULL THEN to_char(td, 'YYYY-MM-DD') END AS "utcBan"
        FROM x
        WHERE date IS DISTINCT FROM ${VN('goc')}`,
    nhap: `
        WITH b AS (
            SELECT j.id, j.reference, j.date, j.amount, j."branchId",
                CASE
                    WHEN j.reference LIKE 'IMPVAT-%' OR j.reference LIKE 'IMPPAY-%' THEN substr(j.reference, 8)
                    WHEN j.reference LIKE 'IMP-%' THEN substr(j.reference, 5)
                END AS ma
            FROM "JournalEntry" j
            WHERE j.reference LIKE 'IMP-%' OR j.reference LIKE 'IMPVAT-%' OR j.reference LIKE 'IMPPAY-%'
        ), x AS (
            SELECT b.*, r."transactionDate" AS td, r."createdAt" AS ca, COALESCE(r."transactionDate", r."createdAt") AS goc
            FROM b JOIN "ImportReceipt" r ON r.code = b.ma
        )
        SELECT id, reference AS ref, date AS cu, amount, "branchId", ${VN('goc')} AS dung,
            -- mui-gio-co-y: ngày UTC chỉ để nhận ra bút toán bản cũ đã cắt UTC
            to_char(goc, 'YYYY-MM-DD') AS "utcGoc",
            CASE WHEN td IS NOT NULL THEN ${VN('ca')} END AS "vnTao",
            -- mui-gio-co-y: như trên
            CASE WHEN td IS NOT NULL THEN to_char(ca, 'YYYY-MM-DD') END AS "utcTao"
        FROM x
        WHERE date IS DISTINCT FROM ${VN('goc')}`,
    chi: `
        WITH b AS (
            SELECT j.id, j.reference, j.date, j.amount, j."branchId",
                CASE WHEN j.reference LIKE 'EXPVAT-%' THEN substr(j.reference, 8) ELSE substr(j.reference, 5) END AS ma
            FROM "JournalEntry" j
            WHERE j.reference LIKE 'EXP-%' OR j.reference LIKE 'EXPVAT-%'
        ), x AS (
            SELECT b.*, e.date AS goc, e."createdAt" AS ca
            FROM b JOIN "Expense" e ON e.id = b.ma
        )
        SELECT id, reference AS ref, date AS cu, amount, "branchId", ${VN('goc')} AS dung,
            -- mui-gio-co-y: ngày UTC chỉ để nhận ra bút toán bản cũ đã cắt UTC
            to_char(goc, 'YYYY-MM-DD') AS "utcGoc",
            ${VN('ca')} AS "vnTao",
            -- mui-gio-co-y: như trên
            to_char(ca, 'YYYY-MM-DD') AS "utcTao"
        FROM x
        WHERE date IS DISTINCT FROM ${VN('goc')}`,
    dao: `
        SELECT j.id, j.reference AS ref, j.date AS cu, j.amount, j."branchId", ${VN('j."createdAt"')} AS dung,
            -- mui-gio-co-y: ngày UTC chỉ để nhận ra bút toán bản cũ đã cắt UTC
            to_char(j."createdAt", 'YYYY-MM-DD') AS "utcGoc"
        FROM "JournalEntry" j
        WHERE (j.reference LIKE 'VOID-%' OR (j.reference LIKE 'REV-%' AND j.description LIKE 'Đảo bút toán do hủy/hoàn đơn %'))
          AND j.date IS DISTINCT FROM ${VN('j."createdAt"')}`,
}

const chuoi = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v))

export async function docDongLech(sp: any, ho: HoBut): Promise<DongLech[]> {
    const rows: any[] = await sp.$queryRawUnsafe(SQL_HO[ho])
    return (rows || []).map(r => ({
        id: String(r.id), ref: String(r.ref || ''), ho,
        cu: String(r.cu || ''), dung: String(r.dung || ''),
        utcGoc: chuoi(r.utcGoc), vnTao: chuoi(r.vnTao), utcTao: chuoi(r.utcTao), vnBan: chuoi(r.vnBan), utcBan: chuoi(r.utcBan),
        amount: Number(r.amount) || 0, branchId: chuoi(r.branchId),
    }))
}

/** Khoá sổ đang hiệu lực. Bảng chưa có (cửa hàng chưa migrate) ⇒ không khoá; đọc HỎNG thì ném — nơi gọi không được ghi. */
export async function docKhoaSo(sp: any): Promise<KhoaSo[]> {
    const co: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"PeriodLock"')::text AS t`)
    if (!co?.[0]?.t) return []
    const rows: any[] = await sp.$queryRawUnsafe(`SELECT "lockDate", "branchId" FROM "PeriodLock" WHERE "isActive" = true`)
    return (rows || []).map(r => ({ lockDate: String(r.lockDate || ''), branchId: chuoi(r.branchId) })).filter(k => k.lockDate)
}

export interface KetQuaDoiNgay {
    chayThu: boolean
    ho: HoBut[]
    khoaSo: KhoaSo[]
    /** nhóm nào đọc hỏng — có lỗi thì KHÔNG ghi gì */
    loiDoc: Partial<Record<HoBut | 'khoaSo', string>>
    keHoach: Omit<KeHoachDoi, 'doi'> & { soDoiDuoc: number }
    /** chỉ khi ghi: các loại đã chọn, số đã dời, chi tiết (id, ngày cũ → ngày mới) để còn lần ngược */
    loaiChon?: LoaiLech[]
    daDoi?: number
    chiTietDaDoi?: Array<{ id: string; tu: string; den: string }>
}

/**
 * Đo (mặc định) hoặc dời ngày. Ghi: `apply: true` và `loai` liệt kê rõ (không có mặc định) — mỗi nhóm ngày cũ→mới một lệnh
 * updateMany có CHỐT ngày cũ (`date = <ngày cũ>`), nên chạy lại ra 0 và không đè bút toán ai đó đã sửa tay trong lúc chạy.
 */
export async function chayDoiNgayButToan(sp: any, o: { ho?: HoBut[]; apply?: boolean; loai?: LoaiLech[] } = {}): Promise<KetQuaDoiNgay> {
    const ho = (o.ho && o.ho.length ? o.ho : HO_BUT).filter(h => HO_BUT.includes(h))
    const loiDoc: KetQuaDoiNgay['loiDoc'] = {}
    let khoaSo: KhoaSo[] = []
    try { khoaSo = await docKhoaSo(sp) } catch (e: any) { loiDoc.khoaSo = String(e?.message || e).slice(0, 300) }
    const dong: DongLech[] = []
    for (const h of ho) {
        try { dong.push(...await docDongLech(sp, h)) } catch (e: any) { loiDoc[h] = String(e?.message || e).slice(0, 300) }
    }
    const { doi, ...keHoach } = lapKeHoach(dong, khoaSo)
    const kq: KetQuaDoiNgay = { chayThu: !o.apply, ho, khoaSo, loiDoc, keHoach: { ...keHoach, soDoiDuoc: doi.length } }
    if (!o.apply) return kq

    const loaiChon = (o.loai || []).filter(l => (LOAI_DOI_DUOC as LoaiLech[]).includes(l))
    if (!loaiChon.length) throw new Error(`apply cần loai: một hoặc nhiều trong ${LOAI_DOI_DUOC.join(', ')}`)
    if (Object.keys(loiDoc).length) throw new Error(`Không ghi: đọc hỏng ${Object.keys(loiDoc).join(', ')} — chạy thử lại cho sạch rồi mới ghi`)

    const nhom = new Map<string, { cu: string; dung: string; ids: string[] }>()
    for (const d of doi) {
        if (!loaiChon.includes(d.loai)) continue
        const k = `${d.cu}>${d.dung}`
        const g = nhom.get(k) ?? { cu: d.cu, dung: d.dung, ids: [] }
        g.ids.push(d.id)
        nhom.set(k, g)
    }
    let daDoi = 0
    const chiTietDaDoi: Array<{ id: string; tu: string; den: string }> = []
    for (const g of nhom.values()) {
        for (let i = 0; i < g.ids.length; i += 500) {
            const ids = g.ids.slice(i, i + 500)
            const r = await sp.journalEntry.updateMany({ where: { id: { in: ids }, date: g.cu }, data: { date: g.dung } })
            daDoi += Number(r?.count) || 0
            for (const id of ids) chiTietDaDoi.push({ id, tu: g.cu, den: g.dung })
        }
    }
    return { ...kq, loaiChon, daDoi, chiTietDaDoi }
}
