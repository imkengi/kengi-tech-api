/**
 * TRỪ LẠI TỒN BÁN ĐƯỢC ĐÃ CỘNG NHẦM CHO HÀNG HOÀN KHÔNG NGUYÊN VẸN (05/12/2026). Luật thuần: lib/truTonHoanKhongNguyenVen.ts.
 * Gọi từ POST /admin/tru-ton-hoan-khong-nguyen-ven — MẶC ĐỊNH CHẠY THỬ, không ghi gì. Bộ kiểm: scripts/check-tru-ton-hoan-hong.ts.
 *
 * Một VỤ = một đơn sàn (gom mọi phiếu trả cùng sàn của đơn). Vụ được xét khi trạm quay đã ghi hàng về KHÔNG nguyên vẹn (hoặc
 * hàng đã vào Kho Hư Hỏng) VÀ thẻ kho của đơn có dòng cộng LY_DO_HOAN_KHO — dấu vết đường đảo cũ đã cộng tồn bán được lúc sàn
 * hoàn tiền. Chỉ vụ có phiếu trả 'refunded' mới trừ (phạm vi chủ shop duyệt); vụ khác chỉ báo.
 *
 * Ghi thật (apply, sau khi chủ shop duyệt bản chạy thử), mỗi (đơn, mặt hàng) MỘT giao dịch DB:
 *   khoá hàng (FOR UPDATE) → đọc lại ghi chú phiếu trả + đơn (trạm quay vừa ghi nguyên vẹn / vừa vào kho hư ⇒ thôi) → đọc lại
 *   thẻ cộng + thẻ trừ lại ⇒ phần còn phải trừ → thẻ kho xuất LY_DO_TRU_LAI_HOAN (ref ONLINE-<mã>) → adjustSellableStock(−sl)
 *   (Product.stock + kho chính cùng một lượng) → AuditLog tồn trước/sau.
 * Giá vốn (chủ shop chọn ghiGiaVon): Nợ 632 / Có 156 đúng phần REV-COGS- đã đảo lúc hoàn ứng với phần đã trừ, ref
 * GVHONG-ONLINE-<mã> (unique ⇒ chạy lại vô hại), ngày hôm nay giờ VN, chặn khi kỳ đã khoá sổ. Chỉ ghi khi vụ đã trừ ĐỦ.
 * Chạy lại sau khi ghi phải ra 0 việc (hội tụ).
 * KHÔNG đụng Kho Hư Hỏng, phiếu bán, phiếu trả, OnlineOrder, hoá đơn điện tử.
 */
import { hangVeTuGhiChu, maDonTuPhieuTra, LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN, TIEN_TO_GIA_VON } from '../lib/donHoanTienSan'
import { lanNhanCuoi } from '../lib/nhanHangHoan'
import {
    cacLanNhan, docKhoHu, phanConPhaiTru, quyetDinhVu, giaVonGhiLai, TIEN_TO_GIA_VON_HONG,
    type DongNhanHang, type HanhDongTru,
} from '../lib/truTonHoanKhongNguyenVen'
import { adjustSellableStock } from '../lib/warehouseHelper'
import { ngayButToan } from '../lib/vnTime'
import { moTaLoi } from '../lib/gomLoi'
import { docNgayKhoaSo } from './daoPhieuDonHoanTien'

type Sp = any
type ChinhKho = typeof adjustSellableStock

const SAN = {
    tiktok: { tienToTra: 'RTN-TT-', ten: 'TikTok' },
    shopee: { tienToTra: 'RTN-SH-', ten: 'Shopee' },
} as const
export type SanTru = keyof typeof SAN

export interface DongTru {
    productId: string
    sku: string
    ten: string
    /** Σ thẻ cộng lúc hoàn / Σ thẻ trừ lại đã có / phần đã trừ lúc vào kho hư / số món trên phiếu trả */
    cong: number
    daTruLai: number
    daTruKhoHu: number
    slTra: number | null
    seTru: number
    /** phần cộng VƯỢT số món trên phiếu trả (hàng không về) — chỉ báo */
    congVuotPhieuTra: number
    tonHienTai: number | null
    /** Σ WarehouseStock mọi kho chính */
    khoChinh: number | null
    giaVon: number | null
    boQua?: string
    daLam?: { tru: number; tonTruoc?: number; tonSau?: number; loi?: string }
}

export interface VuTru {
    maDon: string
    phieuTra: Array<{ code: string; status: string; hoanTienLuc: string | null }>
    nhanHang: DongNhanHang[]
    /** lần nhận cuối ghi TRƯỚC lúc sàn hoàn tiền? (null = không đọc được giờ) */
    nhanTruocHoan: boolean | null
    khoHu: string[]
    theCong: Array<{ sku: string; sl: number; luc: string; ghiChu: string | null }>
    /** thẻ XUẤT lúc bán của đơn (rỗng = lúc bán có thể chưa trừ tồn — lệch riêng, công cụ này không sửa phần đó) */
    theXuatBan: Array<{ sku: string; sl: number; lyDo: string }>
    phieuBan: string | null
    chinhSauDo: string[]
    hanhDong: HanhDongTru
    lyDo: string
    dong: DongTru[]
    giaVon: { cogs: number | null; revCogs: number | null; daGhiLai: number | null; neuGhi: number; seGhi: number; lyDo?: string }
    daLam?: { tru: number; giaVon: number; loi?: string[] }
}

export interface TheoMa { productId: string; sku: string; ten: string; seTru: number; tonHienTai: number | null; tonSau: number | null; khoChinh: number | null; lechKhoChinh: number | null }

export interface KetQuaTruTon {
    cheDo: 'CHẠY THỬ' | 'GHI THẬT'
    san: SanTru
    ghiGiaVon: boolean
    dungKhoMe: boolean | null
    tong: {
        phieuTraSan: number
        vuKhongNguyenVen: number
        vuKhongTheCong: number
        vuDaCong: number
        vuSeTru: number
        caiSeTru: number
        vuBoQua: number
        vuXong: number
        giaVonNeuGhi: number
        giaVonSeGhi: number
        daTru?: number
        daGhiGiaVon?: number
        loi?: number
    }
    theoMa: TheoMa[]
    vu: VuTru[]
}

const iso = (d: any) => (d ? new Date(d).toISOString() : null)
/** Cộng số thực sinh đuôi 0,0000001 — làm tròn 2 chữ số cho TỔNG báo cáo (từng bút toán giữ nguyên số). */
const tron = (n: number) => Math.round(n * 100) / 100

async function trongTungLo<T>(ds: string[], co: number, f: (lo: string[]) => Promise<T[]>): Promise<T[]> {
    const ra: T[] = []
    for (let i = 0; i < ds.length; i += co) ra.push(...(await f(ds.slice(i, i + co))))
    return ra
}

/** Cửa hàng mượn tồn kho mẹ (lib/khoMe, StoreSettings.khoMeMa) ⇒ không tự trừ. Đọc hỏng ⇒ null (người gọi quyết). */
async function docKhoMe(sp: Sp): Promise<boolean | null> {
    try {
        const cai = await sp.storeSettings.findFirst({ select: { khoMeMa: true } })
        return !!String(cai?.khoMeMa || '').trim()
    } catch {
        return null
    }
}

export async function soatTruTonHoanKhongNguyenVen(
    sp: Sp,
    o: { san?: SanTru; apply?: boolean; ghiGiaVon?: boolean; ma?: string[] | null; duyet?: string | null; homNay?: string } = {},
    deps: { chinhKho?: ChinhKho; truocGiaoDich?: () => Promise<void> } = {},
): Promise<KetQuaTruTon> {
    const san: SanTru = o.san === 'shopee' ? 'shopee' : 'tiktok'
    const S = SAN[san]
    const apply = o.apply === true
    const ghiGiaVon = o.ghiGiaVon === true
    const homNay = o.homNay || ngayButToan(new Date())
    const chinhKho = deps.chinhKho || adjustSellableStock
    const loc = o.ma?.length ? new Set(o.ma.map(x => String(x).trim()).filter(Boolean)) : null

    const dungKhoMe = await docKhoMe(sp)
    if (apply && dungKhoMe === null) throw new Error('không đọc được cài đặt kho mẹ (StoreSettings.khoMeMa) — dừng, chưa ghi gì')

    // ── 1. Phiếu trả của sàn + đơn gốc (nếu còn) — gom theo ĐƠN ─────────────────────────────────────
    const tra: any[] = await sp.returnOrder.findMany({
        where: { code: { startsWith: S.tienToTra } },
        select: {
            id: true, code: true, originalInvoice: true, status: true, refundedAt: true, notes: true,
            items: { select: { productId: true, sku: true, productName: true, quantity: true } },
        },
    })
    const theoDon = new Map<string, any[]>()
    for (const p of tra) {
        const ma = maDonTuPhieuTra(String(p.code || ''), String(p.originalInvoice || ''))
        if (!ma) continue
        const a = theoDon.get(ma) || []
        a.push(p)
        theoDon.set(ma, a)
    }
    const donGoc: any[] = await trongTungLo([...theoDon.keys()], 500, lo => sp.onlineOrder.findMany({
        where: { orderNumber: { in: lo } }, select: { orderNumber: true, internalNote: true },
    }))
    const ghiChuDon = new Map(donGoc.map(d => [String(d.orderNumber), d.internalNote as string | null]))

    const ungVien: Array<{ ma: string; tra: any[]; ghiChu: Array<string | null> }> = []
    for (const [ma, ds] of theoDon) {
        if (loc && !loc.has(ma) && !ds.some(p => loc.has(p.code))) continue
        const ghiChu = [...ds.map(p => p.notes as string | null), ghiChuDon.get(ma) ?? null]
        const hv = hangVeTuGhiChu(ghiChu)
        if (hv === 'khac' || hv === 'kho-hu') ungVien.push({ ma, tra: ds, ghiChu })
    }

    // ── 2. Thẻ kho theo mã đơn + mã phiếu trả của các vụ ────────────────────────────────────────────
    const refs = ungVien.flatMap(v => [`ONLINE-${v.ma}`, ...v.tra.map(p => String(p.code))])
    const the: any[] = await trongTungLo(refs, 500, lo => sp.inventoryTransaction.findMany({
        where: { referenceId: { in: lo } },
        select: { referenceId: true, productId: true, productSku: true, productName: true, quantity: true, reason: true, type: true, note: true, createdAt: true },
    }))
    const theTheoRef = new Map<string, any[]>()
    for (const t of the) { const a = theTheoRef.get(t.referenceId) || []; a.push(t); theTheoRef.set(t.referenceId, a) }
    const daCong = ungVien.filter(v => (theTheoRef.get(`ONLINE-${v.ma}`) || []).some(t => t.reason === LY_DO_HOAN_KHO && Number(t.quantity) > 0))

    // ── 3. Hàng, kho chính, chỉnh tồn sau đó, bút toán, phiếu bán ──────────────────────────────────
    const idHang = [...new Set(daCong.flatMap(v => (theTheoRef.get(`ONLINE-${v.ma}`) || []).filter(t => t.reason === LY_DO_HOAN_KHO).map(t => String(t.productId))))]
    const hang: any[] = idHang.length ? await sp.product.findMany({
        where: { id: { in: idHang } }, select: { id: true, sku: true, name: true, stock: true, costPrice: true, mergedIntoId: true },
    }) : []
    const hangTheo = new Map(hang.map(h => [String(h.id), h]))
    const khoChinh: any[] = idHang.length ? await sp.warehouse.findMany({ where: { type: 'main' }, select: { id: true } }) : []
    const ws: any[] = idHang.length && khoChinh.length ? await sp.warehouseStock.findMany({
        where: { productId: { in: idHang }, warehouseId: { in: khoChinh.map(k => k.id) } }, select: { productId: true, quantity: true },
    }) : []
    const khoTheo = new Map<string, number>()
    for (const w of ws) khoTheo.set(String(w.productId), (khoTheo.get(String(w.productId)) || 0) + (Number(w.quantity) || 0))

    const mocCong = (v: { ma: string }, productId?: string) => {
        const ds = (theTheoRef.get(`ONLINE-${v.ma}`) || []).filter(t => t.reason === LY_DO_HOAN_KHO && Number(t.quantity) > 0 && (!productId || t.productId === productId))
        return ds.length ? Math.min(...ds.map(t => new Date(t.createdAt).getTime())) : Infinity
    }
    const mocSomNhat = daCong.length ? new Date(Math.min(...daCong.map(v => mocCong(v)))) : null
    // Chỉnh tồn tay sau lúc cộng: điều chỉnh / xuất hư hỏng / xuất huỷ — có thể người đã trừ món hư rồi
    const dieuChinh: any[] = mocSomNhat && idHang.length ? await sp.inventoryTransaction.findMany({
        where: { productId: { in: idHang }, type: { in: ['adjustment', 'damaged', 'dispose'] }, createdAt: { gte: mocSomNhat } },
        select: { productId: true, type: true, quantity: true, reason: true, createdAt: true },
    }) : []
    const kiemKe: any[] = mocSomNhat && idHang.length ? await sp.inventoryCount.findMany({
        where: { status: 'finalized', finalizedAt: { gte: mocSomNhat } },
        select: { code: true, finalizedAt: true, items: { where: { refId: { in: idHang } }, select: { refId: true } } },
    }) : []

    const refBt = daCong.flatMap(v => [`${TIEN_TO_GIA_VON}ONLINE-${v.ma}`, `REV-${TIEN_TO_GIA_VON}ONLINE-${v.ma}`, `${TIEN_TO_GIA_VON_HONG}ONLINE-${v.ma}`])
    const btCo: any[] = await trongTungLo(refBt, 500, lo => sp.journalEntry.findMany({ where: { reference: { in: lo } }, select: { reference: true, amount: true } }))
    const btTheo = new Map(btCo.map(b => [String(b.reference), Number(b.amount) || 0]))
    const phieuBan: any[] = await trongTungLo(daCong.map(v => `ONLINE-${v.ma}`), 500, lo => sp.transaction.findMany({
        where: { receiptNumber: { in: lo } }, select: { receiptNumber: true, status: true },
    }))
    const phieuBanTheo = new Map(phieuBan.map(t => [String(t.receiptNumber), String(t.status)]))

    // ── 4. Từng vụ ─────────────────────────────────────────────────────────────────────────────────
    const vu: VuTru[] = []
    for (const v of daCong) {
        const ref = `ONLINE-${v.ma}`
        const theDon = theTheoRef.get(ref) || []
        const kh = docKhoHu(v.ghiChu)
        const nhan = cacLanNhan(v.ghiChu)
        const hoan = v.tra.map(p => p.refundedAt ? new Date(p.refundedAt).getTime() : NaN).filter(Number.isFinite)
        const nhanCuoi = nhan.length ? nhan[nhan.length - 1] : null
        const nhanTruocHoan = nhanCuoi?.moc && hoan.length ? new Date(nhanCuoi.moc).getTime() <= Math.min(...hoan) : null

        const dong: DongTru[] = []
        for (const productId of [...new Set(theDon.filter(t => t.reason === LY_DO_HOAN_KHO).map(t => String(t.productId)))]) {
            const h = hangTheo.get(productId)
            const theHang = theDon.filter(t => String(t.productId) === productId)
            const cong = theHang.filter(t => t.reason === LY_DO_HOAN_KHO).reduce((s, t) => s + (Number(t.quantity) || 0), 0)
            const daTruLai = -theHang.filter(t => t.reason === LY_DO_TRU_LAI_HOAN).reduce((s, t) => s + (Number(t.quantity) || 0), 0)
            const sku = String(h?.sku || theHang[0]?.productSku || '')
            const daTruKhoHu = (sku && kh.tuKho.get(sku)) || 0
            // Chỉ món trên phiếu ĐÃ HOÀN TIỀN — phiếu bị từ chối / huỷ của cùng đơn không phải hàng đã trả về
            const mon = v.tra.filter(p => p.status === 'refunded').flatMap(p => p.items || [])
                .filter((i: any) => (i.productId && String(i.productId) === productId) || (!i.productId && sku && i.sku === sku))
            const slTra = mon.length ? mon.reduce((s: number, i: any) => s + (Number(i.quantity) || 0), 0) : null
            const { seTru, congVuotPhieuTra } = phanConPhaiTru({ cong, daTruLai, daTruKhoHu, slTra })
            const boQua = !h ? 'mặt hàng đã bị xoá' : h.mergedIntoId ? `mặt hàng đã gộp vào ${h.mergedIntoId}` : slTra == null ? 'món không có trên phiếu trả — không trừ' : undefined
            dong.push({
                productId, sku, ten: String(h?.name || theHang[0]?.productName || ''),
                cong, daTruLai, daTruKhoHu, slTra, seTru: boQua ? 0 : seTru, congVuotPhieuTra,
                tonHienTai: h ? Number(h.stock) : null, khoChinh: khoTheo.has(productId) ? khoTheo.get(productId)! : (h ? 0 : null),
                giaVon: h?.costPrice ?? null, ...(boQua && seTru > 0 ? { boQua } : {}),
            })
        }

        const chinhSauDo: string[] = []
        for (const d of dong) {
            const tu = mocCong(v, d.productId)
            for (const a of dieuChinh) {
                if (String(a.productId) !== d.productId || !Number(a.quantity) || new Date(a.createdAt).getTime() < tu) continue
                chinhSauDo.push(`${d.sku}: thẻ ${a.type} ${a.quantity > 0 ? '+' : ''}${a.quantity} «${String(a.reason || '').slice(0, 60)}» ${iso(a.createdAt)}`)
            }
            for (const k of kiemKe) {
                if (new Date(k.finalizedAt).getTime() < tu || !(k.items || []).some((i: any) => String(i.refId) === d.productId)) continue
                chinhSauDo.push(`${d.sku}: kiểm kê ${k.code} chốt ${iso(k.finalizedAt)}`)
            }
        }
        const theTheoPhieuTra = v.tra.map(p => String(p.code)).filter(c => (theTheoRef.get(c) || []).length > 0)
        const qd = quyetDinhVu({
            dungKhoMe: dungKhoMe !== false,
            trangThaiTra: v.tra.map(p => String(p.status || '')),
            // mọi ghi chú có dòng nhận: từng phiếu trả + ghi chú nội bộ của đơn
            nguyenVenTheoPhieu: v.ghiChu.map(n => { const l = lanNhanCuoi(n); return l ? l.nguyenVen : null }),
            khoHu: kh, theTheoPhieuTra, chinhSauDo,
            dongBoQua: dong.filter(d => d.boQua).map(d => `${d.sku || d.productId}: ${d.boQua}`),
            tongSeTru: dong.reduce((s, d) => s + d.seTru, 0),
        })
        if (qd.hanhDong !== 'tru') for (const d of dong) d.seTru = 0

        const cogs = btTheo.has(`${TIEN_TO_GIA_VON}${ref}`) ? btTheo.get(`${TIEN_TO_GIA_VON}${ref}`)! : null
        const revCogs = btTheo.has(`REV-${TIEN_TO_GIA_VON}${ref}`) ? btTheo.get(`REV-${TIEN_TO_GIA_VON}${ref}`)! : null
        const daGhiLai = btTheo.has(`${TIEN_TO_GIA_VON_HONG}${ref}`) ? btTheo.get(`${TIEN_TO_GIA_VON_HONG}${ref}`)! : null
        const neuGhi = qd.hanhDong === 'bo-qua' ? 0 : giaVonGhiLai({
            revCogs,
            daTru: dong.map(d => ({ sl: d.daTruLai + d.seTru, giaVon: d.giaVon })),
            daCong: dong.map(d => ({ sl: d.cong, giaVon: d.giaVon })),
        })
        vu.push({
            maDon: v.ma,
            phieuTra: v.tra.map(p => ({ code: String(p.code), status: String(p.status || ''), hoanTienLuc: iso(p.refundedAt) })),
            nhanHang: nhan, nhanTruocHoan, khoHu: kh.dong,
            theCong: theDon.filter(t => t.reason === LY_DO_HOAN_KHO).map(t => ({ sku: String(t.productSku || ''), sl: Number(t.quantity) || 0, luc: iso(t.createdAt)!, ghiChu: t.note ?? null })),
            theXuatBan: theDon.filter(t => t.type === 'out' && Number(t.quantity) < 0 && t.reason !== LY_DO_TRU_LAI_HOAN)
                .map(t => ({ sku: String(t.productSku || ''), sl: Number(t.quantity) || 0, lyDo: String(t.reason || '') })),
            phieuBan: phieuBanTheo.get(ref) ?? null,
            chinhSauDo, hanhDong: qd.hanhDong, lyDo: qd.lyDo, dong,
            giaVon: { cogs, revCogs, daGhiLai, neuGhi: daGhiLai == null ? neuGhi : 0, seGhi: ghiGiaVon && daGhiLai == null ? neuGhi : 0 },
        })
    }

    // ── 5. Ghi thật ────────────────────────────────────────────────────────────────────────────────
    let daTru = 0, daGhiGiaVon = 0, loi = 0
    if (apply) {
        // Chủ shop chọn ghi giá vốn mà kỳ hôm nay đã khoá sổ ⇒ DỪNG trước khi ghi gì: trừ tồn mà không ghi được giá vốn là
        // kho và sổ lệch nhau. Đọc khoá sổ hỏng cũng dừng (docNgayKhoaSo nghiêm ngặt).
        if (ghiGiaVon) {
            const khoaSo = await docNgayKhoaSo(sp, true)
            if (khoaSo && homNay <= khoaSo) throw new Error(`kỳ đã khoá sổ tới ${khoaSo} — không ghi được giá vốn ngày ${homNay}; chưa ghi gì (mở khoá, hoặc chủ shop chọn ghiGiaVon=false)`)
        }
        for (const x of vu) {
            if (x.hanhDong !== 'tru' && !(x.hanhDong === 'xong' && x.giaVon.seGhi > 0)) continue
            const v = daCong.find(d => d.ma === x.maDon)!
            const ref = `ONLINE-${x.maDon}`
            x.daLam = { tru: 0, giaVon: 0, loi: [] }
            for (const d of x.dong) {
                if (d.seTru <= 0) continue
                try {
                    if (deps.truocGiaoDich) await deps.truocGiaoDich()
                    const r = await sp.$transaction(async (tx: any) => {
                        // Khoá hàng: hai lượt chạy chồng nhau thì lượt sau chờ, đọc lại thẻ kho và thấy đã trừ
                        await tx.$queryRawUnsafe('SELECT id FROM "Product" WHERE id = $1 FOR UPDATE', d.productId)
                        const traMoi: any[] = await tx.returnOrder.findMany({ where: { id: { in: v.tra.map(p => p.id) } }, select: { notes: true } })
                        const donMoi = await tx.onlineOrder.findFirst({ where: { orderNumber: x.maDon }, select: { internalNote: true } })
                        const ghiChu = [...traMoi.map(p => p.notes as string | null), donMoi?.internalNote ?? null]
                        const hv = hangVeTuGhiChu(ghiChu)
                        if (hv !== 'khac' && hv !== 'kho-hu') return { tru: 0, loi: `trạm quay vừa ghi hàng '${hv}' — không trừ, chạy thử lại` }
                        if (ghiChu.some(n => lanNhanCuoi(n)?.nguyenVen)) return { tru: 0, loi: 'trạm quay vừa ghi một phiếu NGUYÊN VẸN — không trừ, chạy thử lại' }
                        const kh = docKhoHu(ghiChu)
                        if (kh.dangDo || kh.khongRo) return { tru: 0, loi: 'dòng [Vào kho hư hỏng] dở dang / không đọc được — không trừ, chạy thử lại' }
                        const ds: any[] = await tx.inventoryTransaction.findMany({
                            where: { referenceId: ref, productId: d.productId, reason: { in: [LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN] } },
                            select: { reason: true, quantity: true },
                        })
                        const cong = ds.filter(t => t.reason === LY_DO_HOAN_KHO).reduce((s, t) => s + (Number(t.quantity) || 0), 0)
                        const daTruLai = -ds.filter(t => t.reason === LY_DO_TRU_LAI_HOAN).reduce((s, t) => s + (Number(t.quantity) || 0), 0)
                        const { seTru } = phanConPhaiTru({ cong, daTruLai, daTruKhoHu: (d.sku && kh.tuKho.get(d.sku)) || 0, slTra: d.slTra })
                        if (seTru <= 0) return { tru: 0 }
                        const truoc = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true } })
                        const tinhTrang = lanNhanCuoi(ghiChu.filter(n => lanNhanCuoi(n)).pop() ?? null)?.tinhTrang || (hv === 'kho-hu' ? 'đã vào Kho Hư Hỏng' : 'không nguyên vẹn')
                        const ngayHoan = x.phieuTra.map(p => p.hoanTienLuc).filter(Boolean).sort()[0]
                        await tx.inventoryTransaction.create({
                            data: {
                                type: 'out', productId: d.productId, productName: d.ten, productSku: d.sku, quantity: -seTru,
                                reason: LY_DO_TRU_LAI_HOAN,
                                note: `${x.phieuTra.map(p => p.code).join(', ')}: hàng về «${tinhTrang}» — trừ phần đã cộng lúc ${S.ten} hoàn tiền${ngayHoan ? ` ${ngayButToan(new Date(ngayHoan))}` : ''}${o.duyet ? ` (${o.duyet})` : ''}`.slice(0, 250),
                                referenceId: ref, referenceType: 'sale', userName: 'Hệ thống', transactionDate: new Date(),
                            },
                        })
                        await chinhKho(tx, d.productId, null, -seTru, 'tru-lai-hoan-khong-nguyen-ven')
                        const sau = await tx.product.findUnique({ where: { id: d.productId }, select: { stock: true } })
                        await tx.auditLog.create({
                            data: {
                                userName: 'admin (sửa lỗi hệ thống)', action: 'tru-ton-hoan-khong-nguyen-ven', entity: 'Product', entityId: d.productId,
                                details: JSON.stringify({
                                    lyDo: 'trừ lại tồn bán được đã cộng lúc sàn hoàn tiền — hàng hoàn về không nguyên vẹn',
                                    maDon: x.maDon, phieuTra: x.phieuTra.map(p => p.code), sku: d.sku, tru: seTru, tinhTrang,
                                    tonTruoc: truoc?.stock ?? null, tonSau: sau?.stock ?? null, duyet: o.duyet || null,
                                }),
                            },
                        })
                        return { tru: seTru, tonTruoc: Number(truoc?.stock), tonSau: Number(sau?.stock) }
                    }, { maxWait: 10_000, timeout: 30_000 })
                    d.daLam = r
                    x.daLam.tru += r.tru
                    daTru += r.tru
                    if (r.loi) { x.daLam.loi!.push(`${d.sku}: ${r.loi}`); loi++ }
                } catch (e) {
                    d.daLam = { tru: 0, loi: moTaLoi(e).slice(0, 200) }
                    x.daLam.loi!.push(`${d.sku}: ${d.daLam.loi}`)
                    loi++
                }
            }

            // Giá vốn: chỉ khi vụ đã trừ ĐỦ (ref unique — ghi thiếu thì không bù được)
            if (!ghiGiaVon || x.giaVon.daGhiLai != null || !(x.giaVon.revCogs && x.giaVon.revCogs > 0)) continue
            if (x.dong.some(d => d.seTru > 0 && (d.daLam?.tru ?? 0) < d.seTru)) { x.giaVon.lyDo = 'vụ chưa trừ đủ — chưa ghi giá vốn, chạy lại'; continue }
            try {
                const daTruHet: any[] = await sp.inventoryTransaction.findMany({
                    where: { referenceId: ref, reason: LY_DO_TRU_LAI_HOAN }, select: { productId: true, quantity: true },
                })
                const tien = giaVonGhiLai({
                    revCogs: x.giaVon.revCogs,
                    daTru: x.dong.map(d => ({ sl: -daTruHet.filter(t => String(t.productId) === d.productId).reduce((s, t) => s + (Number(t.quantity) || 0), 0), giaVon: d.giaVon })),
                    daCong: x.dong.map(d => ({ sl: d.cong, giaVon: d.giaVon })),
                })
                if (tien <= 0) continue
                const tinhTrang = x.nhanHang.length ? x.nhanHang[x.nhanHang.length - 1].tinhTrang : 'không nguyên vẹn'
                await sp.journalEntry.create({
                    data: {
                        date: homNay,
                        description: `Giá vốn hàng hoàn không nguyên vẹn — đơn sàn ${x.maDon} (${tinhTrang}): ghi lại phần đã đảo lúc ${S.ten} hoàn tiền`.slice(0, 250),
                        debitAccount: '632', debitAccountName: 'Giá vốn hàng bán',
                        creditAccount: '156', creditAccountName: 'Hàng hóa',
                        amount: tien, reference: `${TIEN_TO_GIA_VON_HONG}${ref}`, referenceType: 'sale', branchId: null, createdBy: null,
                    },
                })
                x.daLam.giaVon = tien
                daGhiGiaVon += tien
            } catch (e: any) {
                if (e?.code !== 'P2002') { x.daLam.loi!.push(`giá vốn: ${moTaLoi(e).slice(0, 160)}`); loi++ }
            }
        }
    }

    // ── 6. Tổng + theo mã hàng ─────────────────────────────────────────────────────────────────────
    const theoMaMap = new Map<string, TheoMa>()
    for (const x of vu) for (const d of x.dong) {
        if (d.seTru <= 0) continue
        const m = theoMaMap.get(d.productId) || {
            productId: d.productId, sku: d.sku, ten: d.ten, seTru: 0, tonHienTai: d.tonHienTai, tonSau: null, khoChinh: d.khoChinh,
            lechKhoChinh: d.tonHienTai != null && d.khoChinh != null ? d.tonHienTai - d.khoChinh : null,
        }
        m.seTru += d.seTru
        m.tonSau = m.tonHienTai != null ? m.tonHienTai - m.seTru : null
        theoMaMap.set(d.productId, m)
    }
    const seTruVu = vu.filter(x => x.hanhDong === 'tru')
    return {
        cheDo: apply ? 'GHI THẬT' : 'CHẠY THỬ', san, ghiGiaVon, dungKhoMe,
        tong: {
            phieuTraSan: tra.length,
            vuKhongNguyenVen: ungVien.length,
            vuKhongTheCong: ungVien.length - daCong.length,
            vuDaCong: daCong.length,
            vuSeTru: seTruVu.length,
            caiSeTru: seTruVu.reduce((s, x) => s + x.dong.reduce((a, d) => a + d.seTru, 0), 0),
            vuBoQua: vu.filter(x => x.hanhDong === 'bo-qua').length,
            vuXong: vu.filter(x => x.hanhDong === 'xong').length,
            giaVonNeuGhi: tron(vu.reduce((s, x) => s + x.giaVon.neuGhi, 0)),
            giaVonSeGhi: tron(vu.reduce((s, x) => s + x.giaVon.seGhi, 0)),
            ...(apply ? { daTru, daGhiGiaVon: tron(daGhiGiaVon), loi } : {}),
        },
        theoMa: [...theoMaMap.values()].sort((a, b) => b.seTru - a.seTru || a.sku.localeCompare(b.sku)),
        vu,
    }
}
