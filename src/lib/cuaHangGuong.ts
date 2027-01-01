/**
 * CỬA HÀNG GƯƠNG — cửa hàng không bán hàng trên Kengi, chỉ giữ sổ MISA đổ thành chứng từ thật
 * (đơn bán MISA-…, phiếu nhập MISA-…, phiếu thu/chi MISA-…). Các route đổ ở routes/misa.ts.
 *
 * Tách ra đây 23/12/2026 sau lần đổ trọn một năm, khi ba chỗ lộ sai:
 *   1. `canDoiTonDauKyGuong` cộng cả dòng "MISA đồng bộ tồn" lẫn chứng từ ⇒ một lần nhập đếm hai lần, tồn đầu kỳ
 *      bị ép ÂM để bù (tồn cuối vẫn đúng nên bất biến tổng không bắt được).
 *   2. Khớp phiếu thu ↔ đơn phụ thuộc thứ tự dòng CSDL trả về ⇒ chạy lại ra số khác.
 *   3. Đổ lại cả năm chỉ THÊM và SỬA: chứng từ MISA đã xoá/đánh số lại vẫn nằm lại, không có đường gỡ.
 *
 * KHÔNG dùng cho cửa hàng bán thật: mọi hàm ghi đều đứng sau rào "chỉ có chứng từ MISA-".
 */
import { refsOfImport } from './autoJournalPurchase'
import { khoaSoChan } from './periodLock'
import { namVN } from './kyHieuHoaDon'

export const TIEN_TO_MISA = 'MISA-'
export const laChungTuMisa = (ma: string | null | undefined) => String(ma || '').startsWith(TIEN_TO_MISA)

/* ─────────────────────────── 1. KHỚP PHIẾU THU ↔ ĐƠN ─────────────────────────── */
export interface DonCanKhop { soChungTu: string; soHoaDon?: string | null; ngay: Date; tien: number }
export interface PhieuThuKhop { reference: string | null; amount: number; date: Date; description?: string | null }
export interface KetQuaKhop { bangChung: PhieuThuKhop[]; daThu: number }

const RE_SO = /\b(BH\d{4,}|PT\d{4,}|\d{5,8})\b/g
const boSo0 = (s: string) => s.replace(/^0+/, '')
const soSanh = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const khoaNgayTien = (d: Date, tien: number) => `${d.toISOString().slice(0, 10)}|${Math.round(tien)}`

/**
 * Đơn CHỈ được ghi đã thu bằng phần phiếu thu khớp được (chủ shop 26/08/2026: "có phiếu thu mới tính"). Ba tầng,
 * chặt trước lỏng sau, và mỗi tầng chạy HẾT mọi đơn rồi mới sang tầng dưới — làm cả ba tầng cho từng đơn thì một
 * đơn đứng trước lấy mất (qua số nhắc trong diễn giải) phiếu thu trùng đúng số chứng từ của đơn đứng sau:
 *   1. trùng số chứng từ;
 *   2. diễn giải phiếu thu nhắc số hoá đơn / số chứng từ;
 *   3. cùng ngày + cùng số tiền, và cặp đó DUY NHẤT ở cả hai phía.
 * Sắp cố định cả hai phía trước khi khớp: cùng dữ liệu ⇒ cùng kết quả, dù CSDL trả dòng theo thứ tự nào.
 */
export function khopPhieuThu(don: DonCanKhop[], phieuThu: PhieuThuKhop[]): Map<string, KetQuaKhop> {
    const dsDon = [...don].sort((a, b) => a.ngay.getTime() - b.ngay.getTime() || soSanh(a.soChungTu, b.soChungTu))
    const dsThu = [...phieuThu].sort((a, b) =>
        new Date(a.date).getTime() - new Date(b.date).getTime() || soSanh(String(a.reference || ''), String(b.reference || '')))

    const daDung = new Set<PhieuThuKhop>()
    const theoRef = new Map<string, PhieuThuKhop[]>()
    const theoSo = new Map<string, PhieuThuKhop[]>()
    const theoNgayTien = new Map<string, PhieuThuKhop[]>()
    const them = (m: Map<string, PhieuThuKhop[]>, k: string, t: PhieuThuKhop) => { const l = m.get(k); if (l) l.push(t); else m.set(k, [t]) }
    for (const t of dsThu) {
        them(theoRef, String(t.reference || ''), t)
        for (const so of new Set((String(t.description || '').match(RE_SO) || []).map(boSo0))) them(theoSo, so, t)
        them(theoNgayTien, khoaNgayTien(new Date(t.date), Number(t.amount) || 0), t)
    }
    const demDonNgayTien = new Map<string, number>()
    for (const d of dsDon) { const k = khoaNgayTien(d.ngay, d.tien); demDonNgayTien.set(k, (demDonNgayTien.get(k) || 0) + 1) }

    const bangChung = new Map<string, PhieuThuKhop[]>(dsDon.map(d => [d.soChungTu, []]))
    const lay = (d: DonCanKhop, t: PhieuThuKhop) => { if (!daDung.has(t)) { daDung.add(t); bangChung.get(d.soChungTu)!.push(t) } }

    for (const d of dsDon) for (const t of theoRef.get(TIEN_TO_MISA + d.soChungTu) || []) lay(d, t)
    /* Số hoá đơn đếm lại từ 1 mỗi năm: hai năm cùng có số đó thì phiếu thu thuộc tờ lập gần nhất trước ngày thu, không phải tờ cũ nhất */
    const donTheoSo = new Map<string, DonCanKhop[]>()
    for (const d of dsDon) { const so = boSo0(String(d.soHoaDon || '')); donTheoSo.set(so, [...(donTheoSo.get(so) || []), d]) }
    const dungNam = (so: string, d: DonCanKhop, t: PhieuThuKhop): boolean => {
        const cung = donTheoSo.get(so) || [d]
        const gan = cung.filter(x => x.ngay.getTime() <= new Date(t.date).getTime()).pop() || cung[0]!
        return namVN(gan.ngay) === namVN(d.ngay)
    }
    for (const d of dsDon) {
        for (const so of [boSo0(String(d.soHoaDon || '')), d.soChungTu]) if (so) for (const t of theoSo.get(so) || []) if (dungNam(so, d, t)) lay(d, t)
    }
    for (const d of dsDon) {
        if (bangChung.get(d.soChungTu)!.length) continue
        const k = khoaNgayTien(d.ngay, d.tien)
        const con = (theoNgayTien.get(k) || []).filter(t => !daDung.has(t))
        if (con.length === 1 && demDonNgayTien.get(k) === 1) lay(d, con[0]!)
    }

    return new Map(dsDon.map(d => {
        const bc = bangChung.get(d.soChungTu)!
        return [d.soChungTu, { bangChung: bc, daThu: Math.min(d.tien, bc.reduce((a, t) => a + (Number(t.amount) || 0), 0)) }]
    }))
}

/* ─────────────────────────── 2. TỒN ĐẦU KỲ ─────────────────────────── */
/**
 * CÂN ĐỐI TỒN ĐẦU KỲ (26/08/2026, chủ shop: "khi có phiếu bán hàng thì tồn kho phải trừ vào").
 *
 * Product.stock của cửa hàng gương là ẢNH CHỤP tồn từ đồng bộ MISA (thẩm quyền) và chứng từ đang đổ ĐÃ NẰM TRONG ảnh
 * chụp đó, nên không cộng/trừ vào stock. Mỗi sản phẩm một dòng "Tồn đầu kỳ" = stock − Σ(biến động chứng từ) ⇒ thẻ kho
 * đọc thành: đầu kỳ + nhập − bán = đúng tồn hiện tại; đổ thêm tháng cũ thì dòng đầu kỳ tự co lại.
 *
 * Dòng 'misa' (điều chỉnh của lượt đồng bộ tồn) là chênh lệch ảnh chụp, KHÔNG phải biến động hàng: chứng từ sinh ra
 * chênh lệch ấy cũng nằm trên thẻ kho rồi. Để cả hai là đếm đôi, và dòng đầu kỳ phải âm mới cân được. Vì vậy lượt cân
 * đối GỘP chúng vào tồn đầu kỳ: đặt số lượng về 0, ghi số cũ vào lý do (giữ vết, không xoá dòng nào).
 */
export async function canDoiTonDauKyGuong(sp: any): Promise<{ taoMoi: number; capNhat: number; gopDongBo: number; dauKyAm: number }> {
    const kq = { taoMoi: 0, capNhat: 0, gopDongBo: 0, dauKyAm: 0 }
    kq.gopDongBo = Number(await sp.$executeRawUnsafe(
        `UPDATE "InventoryTransaction"
            SET reason = COALESCE(reason, '') || ' — đã gộp vào tồn đầu kỳ (trước ghi ' || quantity::text || ')', quantity = 0
          WHERE "referenceType" = 'misa' AND quantity <> 0`)) || 0

    // Tuần tự — PROD PRISMA_POOL_SIZE=1
    const products = await sp.product.findMany({ select: { id: true, sku: true, name: true, stock: true } })
    // Đọc hỏng thì để lỗi bay lên: coi như "không có biến động" là ghi đè mọi dòng đầu kỳ bằng tồn hiện tại
    const sums = await sp.inventoryTransaction.groupBy({
        by: ['productId'], _sum: { quantity: true },
        where: { referenceType: { not: 'misa_opening' } },
    })
    const dauKyCu = await sp.inventoryTransaction.findMany({
        where: { referenceType: 'misa_opening' },
        select: { id: true, productId: true, quantity: true, createdAt: true },
    })
    const minRow = await sp.inventoryTransaction.findFirst({
        where: { referenceType: { notIn: ['misa_opening', 'misa'] } },
        orderBy: { createdAt: 'asc' }, select: { createdAt: true },
    })
    const mapSum = new Map<string, number>((sums as any[]).map((x: any) => [String(x.productId), Number(x._sum?.quantity) || 0]))
    const mapCu = new Map<string, { id: string; quantity: number; createdAt: Date }>(dauKyCu.map((x: any) => [String(x.productId), x]))
    // Mốc: một ngày trước chứng từ sớm nhất — luỹ kế thẻ kho mở màn bằng tồn đầu kỳ
    const mocTDK = minRow ? new Date(new Date(minRow.createdAt).getTime() - 86400000) : new Date()

    for (const p of products) {
        const mong = (Number(p.stock) || 0) - (mapSum.get(p.id) ?? 0)
        if (mong < 0) kq.dauKyAm++
        const cu = mapCu.get(p.id)
        if (!cu) {
            if (mong === 0) continue
            await sp.inventoryTransaction.create({
                data: {
                    type: 'adjustment', productId: p.id, productName: p.name, productSku: p.sku,
                    quantity: mong, reason: 'Tồn đầu kỳ (cân đối với tồn MISA)',
                    referenceId: 'MISA-TDK', referenceType: 'misa_opening',
                    userName: 'Sổ MISA', createdAt: mocTDK,
                },
            })
            kq.taoMoi++
        } else if (Number(cu.quantity) !== mong || (minRow && new Date(cu.createdAt).getTime() !== mocTDK.getTime())) {
            // Ngày cũng phải theo: đổ thêm tháng cũ mà số không đổi thì dòng đầu kỳ từng nằm SAU chứng từ sớm nhất
            await sp.inventoryTransaction.update({
                where: { id: cu.id }, data: { quantity: mong, createdAt: mocTDK },
            })
            kq.capNhat++
        }
    }
    return kq
}

/* ─────────────────────────── 3. GỠ CHỨNG TỪ MISA KHÔNG CÒN ─────────────────────────── */
export class LoiGoChungTu extends Error { }
/** Chứng từ được lượt đổ gần nhất chạm tới (cách bản ghi mới nhất dưới mốc này) là MISA CÒN ⇒ không cho gỡ. */
const CUNG_LUOT_DO_MS = 24 * 3600_000

export interface YeuCauGo {
    /** Số chứng từ mua (không kèm MISA-) */
    mua: string[]
    /** Số phiếu thu (không kèm MISA-) */
    thu: string[]
    /** Người gọi phải khai đúng tổng của những gì định gỡ — khai sai là đang nhìn nhầm dữ liệu */
    kyVong: { tienMua: number; thueMua: number; tienThu: number }
    apply: boolean
}

/**
 * Gỡ chứng từ của lần đổ cũ mà MISA không còn (đã xoá / đánh số lại): phiếu nhập kèm dòng hàng, thẻ kho, bút toán, bản
 * sổ mua; phiếu thu. KHÔNG tự dò rồi xoá — chỉ gỡ đúng danh sách được đưa, sau bốn lần chặn: cửa hàng gương · tìm thấy
 * đủ · khớp tổng tiền khai · không phải chứng từ của lượt đổ gần nhất. Mặc định chỉ xem trước.
 */
export async function goChungTuMisa(sp: any, yc: YeuCauGo) {
    const mua = [...new Set(yc.mua.map(s => String(s).trim()).filter(Boolean))]
    const thu = [...new Set(yc.thu.map(s => String(s).trim()).filter(Boolean))]
    if (!mua.length && !thu.length) throw new LoiGoChungTu('Chưa nêu chứng từ nào.')
    if (mua.length + thu.length > 100) throw new LoiGoChungTu('Tối đa 100 chứng từ mỗi lần.')

    const ngoai = await sp.transaction.count({ where: { NOT: { receiptNumber: { startsWith: TIEN_TO_MISA } } } })
        + await sp.importReceipt.count({ where: { NOT: { code: { startsWith: TIEN_TO_MISA } } } })
    if (ngoai > 0) throw new LoiGoChungTu(`Cửa hàng có ${ngoai} chứng từ không phải từ MISA — chỉ gỡ trên cửa hàng gương.`)

    const codes = mua.map(s => TIEN_TO_MISA + s), refsThu = thu.map(s => TIEN_TO_MISA + s)
    const docs: any[] = mua.length ? await sp.misaPurchaseDoc.findMany({ where: { soChungTu: { in: mua } }, include: { lines: true } }) : []
    const phieu: any[] = mua.length ? await sp.importReceipt.findMany({ where: { code: { in: codes } }, include: { items: true } }) : []
    const pt: any[] = thu.length ? await sp.cashReceipt.findMany({ where: { reference: { in: refsThu } } }) : []
    const thieu = [
        ...mua.filter(s => !docs.some(d => d.soChungTu === s) || !phieu.some(p => p.code === TIEN_TO_MISA + s)),
        ...thu.filter(s => pt.filter(p => p.reference === TIEN_TO_MISA + s).length !== 1),
    ]
    if (thieu.length) throw new LoiGoChungTu(`Không tìm thấy đúng một bản ghi cho: ${thieu.join(', ')}.`)

    const cong = (ds: any[], k: string) => ds.reduce((a, x) => a + (Number(x[k]) || 0), 0)
    const thuc = { tienMua: Math.round(cong(phieu, 'totalCost')), thueMua: Math.round(cong(phieu, 'vatAmount')), tienThu: Math.round(cong(pt, 'amount')) }
    for (const k of ['tienMua', 'thueMua', 'tienThu'] as const) {
        if (thuc[k] !== Math.round(Number(yc.kyVong?.[k]))) throw new LoiGoChungTu(`Tổng ${k} khai ${yc.kyVong?.[k]} nhưng dữ liệu là ${thuc[k]} — chưa gỡ gì.`)
    }

    const moiNhatMua = mua.length ? await sp.misaPurchaseDoc.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }) : null
    const moiNhatThu = thu.length ? await sp.cashReceipt.findFirst({ where: { reference: { startsWith: TIEN_TO_MISA } }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }) : null
    const conSong = [
        ...docs.filter(d => new Date(moiNhatMua.updatedAt).getTime() - new Date(d.updatedAt).getTime() < CUNG_LUOT_DO_MS).map(d => d.soChungTu),
        ...pt.filter(p => new Date(moiNhatThu.updatedAt).getTime() - new Date(p.updatedAt).getTime() < CUNG_LUOT_DO_MS).map(p => p.reference),
    ]
    if (conSong.length) throw new LoiGoChungTu(`Lượt đổ gần nhất vẫn có: ${conSong.join(', ')} — MISA còn chứng từ này, không gỡ.`)

    // Phiếu thu đang là bằng chứng "đã thu" của một đơn thì gỡ xong đơn đó vẫn ghi đã thu ⇒ phải đổ lại đơn trước
    for (const s of thu) {
        const don = await sp.transaction.findFirst({ where: { OR: [{ receiptNumber: TIEN_TO_MISA + s }, { notes: { contains: s } }] }, select: { receiptNumber: true } })
        if (don) throw new LoiGoChungTu(`Phiếu thu ${s} đang nối với đơn ${don.receiptNumber} — chưa gỡ gì.`)
    }
    for (const c of [...phieu.map(p => ({ ma: p.code, ngay: p.transactionDate || p.createdAt, cn: p.branchId })), ...pt.map(p => ({ ma: p.reference, ngay: p.date, cn: p.branchId }))]) {
        if (await khoaSoChan(sp, c.cn ?? null, c.ngay)) throw new LoiGoChungTu(`${c.ma} nằm trong kỳ đã khoá sổ — chưa gỡ gì.`)
    }

    const refs = codes.flatMap(c => refsOfImport(c)).flatMap(r => [r, `VOID-${r}`])
    const locTheKho = { referenceId: { in: codes }, referenceType: 'import_receipt' }
    const chiTiet = {
        phieuNhap: phieu.map(p => ({ code: p.code, hoaDon: p.vatInvoiceNo, tien: p.totalCost, thue: p.vatAmount, dong: p.items.length })),
        phieuThu: pt.map(p => ({ ma: p.reference, tien: p.amount })),
        ...thuc,
        dongTheKho: mua.length ? await sp.inventoryTransaction.count({ where: locTheKho }) : 0,
        butToan: mua.length ? await sp.journalEntry.count({ where: { reference: { in: refs } } }) : 0,
    }
    if (!yc.apply) return { apply: false, ...chiTiet }

    await sp.$transaction(async (tx: any) => {
        const dem = async (ten: string, p: Promise<{ count: number }>, mong: number) => {
            const { count } = await p
            if (count !== mong) throw new LoiGoChungTu(`${ten}: định gỡ ${mong} mà CSDL gỡ ${count} — đã hoàn lại, chưa gỡ gì.`)
        }
        if (mua.length) {
            await dem('Bút toán', tx.journalEntry.deleteMany({ where: { reference: { in: refs } } }), chiTiet.butToan)
            await dem('Thẻ kho', tx.inventoryTransaction.deleteMany({ where: locTheKho }), chiTiet.dongTheKho)
            await dem('Phiếu nhập', tx.importReceipt.deleteMany({ where: { id: { in: phieu.map(p => p.id) } } }), phieu.length)
            await dem('Sổ mua', tx.misaPurchaseDoc.deleteMany({ where: { id: { in: docs.map(d => d.id) } } }), docs.length)
        }
        if (thu.length) await dem('Phiếu thu', tx.cashReceipt.deleteMany({ where: { id: { in: pt.map(p => p.id) } } }), pt.length)
        await tx.misaSyncLog.create({
            data: {
                entity: 'goChungTu', mode: 'manual', dryRun: false, status: 'success',
                fetched: mua.length + thu.length, created: 0, updated: 0, skipped: 0, failed: 0,
                details: JSON.stringify(chiTiet).slice(0, 8000), startedAt: new Date(), finishedAt: new Date(),
            },
        })
    }, { timeout: 60_000, maxWait: 15_000 })
    return { apply: true, ...chiTiet, tonDauKy: mua.length ? await canDoiTonDauKyGuong(sp) : null }
}
