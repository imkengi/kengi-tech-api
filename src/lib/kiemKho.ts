/**
 * KIỂM KHO NHIỀU MÃ (27/12/2026) — đếm hàng thật, chốt một lần cho cả phiếu. Route: routes/kiemKho.ts.
 *
 * Dùng bảng InventoryCount / InventoryCountItem (type 'goods', warehouseId null = kho bán được của chi nhánh).
 *
 * Vì sao chốt bằng CHÊNH LỆCH, không ghi đè tồn bằng số đếm: đếm cả buổi, trong lúc đó quầy vẫn bán và đơn sàn vẫn trừ kho.
 * Máy chụp tồn của mã đó NGAY LÚC nhập số đếm (systemQty); chốt chỉ cộng / trừ phần lệch (đếm − tồn lúc đếm) vào tồn hiện tại
 * ⇒ hàng bán sau khi đếm vẫn bị trừ đúng. Bản cũ ở routes/tax.ts ghi đè số đếm vào tồn, mất hết phần bán ở giữa.
 *
 *   - Sửa số vừa gõ (gõ nhầm) giữ nguyên mốc tồn lúc đếm; đếm lại từ đầu ⇒ đưa về «chưa đếm» (soDem null) rồi nhập lại.
 *   - Mã chưa đếm: bỏ qua khi chốt, không coi là 0.
 *   - Chốt đi qua adjustSellableStock (Product.stock + kho chính cùng đổi) + dòng Thẻ kho 'adjustment'; bút toán chênh lệch
 *     ADJ-<id> (thiếu Nợ 1381 / Có 156, thừa Nợ 156 / Có 3381) ghi NGAY SAU giao dịch — hỏng thì Đối chiếu sổ «Ghi bù» được.
 *   - Mỗi thao tác khoá dòng phiếu trước ⇒ hai người đếm chung một phiếu, hay bấm chốt hai lần, không chen nhau.
 *   - Cửa hàng còn để KiotViet GHI ĐÈ tồn: cho đếm, KHÔNG cho chốt (lượt đồng bộ đêm xoá mất số vừa chốt mà bút toán ở lại).
 */
import { adjustSellableStock, getOrCreateDefaultWarehouse } from './warehouseHelper'
import { postStockAdjustJournal } from './autoJournalPurchase'
import { tonTaiChiNhanh, type ChiNhanhGon, type NguoiLam } from './chuyenChiNhanh'
import { demChiNhanhHoatDong } from './daChiNhanh'
import { ngayVN } from './vnTime'

/** Trần số mã một phiếu — nhiều hơn thì chia phiếu theo nhóm hàng (giao dịch chốt phải xong trong thời hạn yêu cầu). */
export const TRAN_MA = 2000
export const LOAI_THAM_CHIEU_KIEM_KHO = 'kiem_kho'
/** Chốt vài trăm mã lệch × vài câu mỗi mã — 5 giây mặc định của Prisma không đủ. */
export const GIAO_DICH_KIEM_KHO = { timeout: 120_000, maxWait: 15_000 }

export class LoiKiemKho extends Error {
    constructor(public http: number, message: string) { super(message) }
}

/** Phiếu do màn Kiểm kho quản lý (không phải kiểm kê tài sản cố định / kho riêng của phần thuế). */
export const DK_PHIEU = { type: 'goods', warehouseId: null }

/** Mã phiếu KK-YYYYMMDD-NNN, chung dãy với kiểm kê ở phần thuế. */
export async function maPhieuMoi(client: any, ngay: string): Promise<string> {
    const dau = `KK-${ngay.replace(/-/g, '')}-`
    const ds: any[] = await client.inventoryCount.findMany({ where: { code: { startsWith: dau } }, select: { code: true } })
    const max = ds.reduce((m, c) => Math.max(m, parseInt(String(c.code).slice(dau.length), 10) || 0), 0)
    return `${dau}${String(max + 1).padStart(3, '0')}`
}

/** Chi nhánh của phiếu: id gửi vào, không có thì chi nhánh chính. Cửa hàng một chi nhánh ⇒ tồn = Product.stock. */
export async function chiNhanhKiem(client: any, id: string | null | undefined): Promise<ChiNhanhGon | null> {
    const b = id
        ? await client.branch.findUnique({ where: { id }, select: { id: true, name: true, isMainBranch: true } })
        : await client.branch.findFirst({ where: { isMainBranch: true }, select: { id: true, name: true, isMainBranch: true } })
    if (!b) {
        if (id) throw new LoiKiemKho(404, 'Không tìm thấy chi nhánh')
        return null
    }
    return { id: b.id, name: b.name, laChiNhanhChinh: b.isMainBranch === true || (await demChiNhanhHoatDong(client)) < 2 }
}

/** Tồn máy đang ghi của chi nhánh. Mã không còn trong danh mục ⇒ không có trong Map. */
export async function tonMay(client: any, cn: ChiNhanhGon | null, ids: string[]): Promise<Map<string, number>> {
    return tonTaiChiNhanh(client, cn || { id: '', name: '', laChiNhanhChinh: true }, ids)
}

export async function taoPhieu(client: any, p: { cn: ChiNhanhGon | null; ghiChu?: string | null; nguoi: NguoiLam }): Promise<any> {
    const ngay = ngayVN()
    for (let lan = 0; ; lan++) {
        try {
            return await client.inventoryCount.create({
                data: {
                    code: await maPhieuMoi(client, ngay), countDate: ngay, ...DK_PHIEU, status: 'draft',
                    notes: String(p.ghiChu || '').trim().slice(0, 1000) || null, branchId: p.cn?.id || null, createdBy: p.nguoi.id,
                },
            })
        } catch (e: any) {
            if (e?.code !== 'P2002' || lan >= 5) throw e // trùng mã vì hai người tạo cùng lúc ⇒ lấy số kế tiếp
        }
    }
}

/** Giữ dòng phiếu tới hết giao dịch và chắc chắn phiếu còn nháp. */
async function giuPhieuNhap(tx: any, id: string) {
    const r = await tx.inventoryCount.updateMany({ where: { id, ...DK_PHIEU, status: 'draft' }, data: { updatedAt: new Date() } })
    if (r.count !== 1) throw new LoiKiemKho(409, 'Phiếu kiểm kho đã chốt hoặc đã huỷ — tải lại trang')
}

const DK_HANG = { mergedIntoId: null, NOT: { productType: 'service' } }

/** Thêm mã vào phiếu; mã đã có thì bỏ qua. Bỏ hàng dịch vụ và mã đã gộp. */
export async function themHang(tx: any, p: {
    phieuId: string; cn: ChiNhanhGon | null; productIds?: string[]; danhMuc?: string[]; chiConTon?: boolean
}): Promise<{ them: number; daCo: number }> {
    await giuPhieuNhap(tx, p.phieuId)
    const loc = p.productIds?.length ? { id: { in: p.productIds } } : p.danhMuc?.length ? { categoryId: { in: p.danhMuc } } : null
    if (!loc) throw new LoiKiemKho(400, 'Chọn ít nhất một mã hàng hoặc một nhóm hàng')
    let sp: any[] = await tx.product.findMany({
        where: { ...loc, ...DK_HANG }, select: { id: true, sku: true, name: true, baseUnit: true, costPrice: true }, orderBy: { name: 'asc' },
    })
    if (p.chiConTon && sp.length) {
        const ton = await tonMay(tx, p.cn, sp.map(x => x.id))
        sp = sp.filter(x => (ton.get(x.id) || 0) !== 0)
    }
    if (!sp.length) throw new LoiKiemKho(404, 'Không có mã hàng nào để thêm (hàng dịch vụ và mã đã gộp không kiểm kho)')
    const cu: any[] = await tx.inventoryCountItem.findMany({ where: { countId: p.phieuId }, select: { refId: true } })
    const coRoi = new Set(cu.map(x => x.refId))
    const moi = sp.filter(x => !coRoi.has(x.id))
    if (cu.length + moi.length > TRAN_MA) {
        throw new LoiKiemKho(400, `Một phiếu tối đa ${TRAN_MA} mã (đang có ${cu.length}, thêm ${moi.length}) — chia thành nhiều phiếu theo nhóm hàng`)
    }
    if (moi.length) {
        await tx.inventoryCountItem.createMany({
            data: moi.map(x => ({ countId: p.phieuId, refId: x.id, refCode: x.sku, name: x.name, unit: x.baseUnit || null, unitCost: Number(x.costPrice) || 0 })),
        })
        await tx.inventoryCount.update({ where: { id: p.phieuId }, data: { totalItems: cu.length + moi.length } })
    }
    return { them: moi.length, daCo: sp.length - moi.length }
}

export interface DongDem {
    productId: string
    /** số đếm được; null = đưa về «chưa đếm» */
    soDem?: number | null
    /** cộng dồn (mỗi lần quét mã vạch = 1) — máy chủ cộng, hai người quét cùng mã không mất lượt */
    cong?: number
    ghiChu?: string | null
}

/** Đọc dòng gửi lên. Tồn kho là số nguyên theo đơn vị gốc ⇒ số đếm phải nguyên. */
export function docDongDem(ds: any): DongDem[] {
    if (!Array.isArray(ds) || !ds.length) throw new LoiKiemKho(400, 'Chưa có dòng nào để lưu')
    if (ds.length > TRAN_MA) throw new LoiKiemKho(400, `Mỗi lần lưu tối đa ${TRAN_MA} dòng`)
    return ds.map((d: any) => {
        const productId = String(d?.productId || '').trim()
        if (!productId) throw new LoiKiemKho(400, 'Dòng thiếu mã hàng')
        const kq: DongDem = { productId }
        if (d.ghiChu !== undefined) kq.ghiChu = String(d.ghiChu || '').trim().slice(0, 500) || null
        if (d.cong !== undefined) {
            if (!Number.isInteger(d.cong) || d.cong === 0 || Math.abs(d.cong) > 1e6) throw new LoiKiemKho(400, 'Số cộng thêm phải là số nguyên')
            kq.cong = d.cong
        } else if (d.soDem === null) kq.soDem = null
        else if (d.soDem !== undefined) {
            if (typeof d.soDem !== 'number' || !Number.isInteger(d.soDem) || d.soDem < 0 || d.soDem > 1e9) {
                throw new LoiKiemKho(400, 'Số đếm phải là số nguyên từ 0 trở lên')
            }
            kq.soDem = d.soDem
        }
        return kq
    })
}

/** Ghi số đếm. Lần đầu có số ⇒ chụp tồn máy lúc này làm mốc; sửa số sau giữ mốc cũ. Trả các dòng sau khi ghi. */
export async function ghiSoDem(tx: any, p: { phieuId: string; cn: ChiNhanhGon | null; dong: DongDem[] }): Promise<any[]> {
    await giuPhieuNhap(tx, p.phieuId)
    const ids = Array.from(new Set(p.dong.map(d => d.productId)))
    const ds: any[] = await tx.inventoryCountItem.findMany({ where: { countId: p.phieuId, refId: { in: ids } } })
    const theoMa = new Map<string, any>(ds.map(x => [x.refId, x]))
    if (ids.some(id => !theoMa.has(id))) throw new LoiKiemKho(404, 'Có mã không còn trong phiếu — tải lại trang')
    const ton = await tonMay(tx, p.cn, ids.filter(id => theoMa.get(id).countedQty == null))
    for (const d of p.dong) {
        const cu = theoMa.get(d.productId)
        const data: any = {}
        if (d.ghiChu !== undefined) data.notes = d.ghiChu
        const so = d.cong !== undefined ? (cu.countedQty ?? 0) + d.cong : d.soDem
        if (so === null) Object.assign(data, { countedQty: null, systemQty: 0, variance: 0 })
        else if (so !== undefined) {
            if (so < 0) throw new LoiKiemKho(400, `«${cu.name}»: số đếm không thể nhỏ hơn 0`)
            const lanDau = cu.countedQty == null
            if (lanDau && !ton.has(d.productId)) throw new LoiKiemKho(409, `«${cu.name}» không còn trong danh mục hàng — bỏ khỏi phiếu`)
            const moc = lanDau ? ton.get(d.productId)! : Number(cu.systemQty) || 0
            Object.assign(data, { countedQty: so, systemQty: moc, variance: so - moc })
        }
        theoMa.set(d.productId, await tx.inventoryCountItem.update({ where: { id: cu.id }, data }))
    }
    return ids.map(id => theoMa.get(id))
}

export async function boHang(tx: any, phieuId: string, productIds: string[]): Promise<number> {
    await giuPhieuNhap(tx, phieuId)
    const r = await tx.inventoryCountItem.deleteMany({ where: { countId: phieuId, refId: { in: productIds } } })
    await tx.inventoryCount.update({ where: { id: phieuId }, data: { totalItems: await tx.inventoryCountItem.count({ where: { countId: phieuId } }) } })
    return r.count
}

export async function huyPhieuKiem(client: any, id: string) {
    const r = await client.inventoryCount.updateMany({ where: { id, ...DK_PHIEU, status: 'draft' }, data: { status: 'cancelled' } })
    if (r.count !== 1) throw new LoiKiemKho(409, 'Phiếu kiểm kho đã chốt hoặc đã huỷ — tải lại trang')
}

/** Lý do cửa hàng CHƯA chốt được kiểm kho trên Kengi; null = chốt được. Chỉ ĐỌC cấu hình KiotViet. */
export async function lyDoChanChot(client: any): Promise<string | null> {
    let c: any = null
    try {
        c = await client.kiotVietConfig.findUnique({ where: { id: 'default' }, select: { enabled: true, overwriteStock: true } })
    } catch (e: any) {
        if (e?.code !== 'P2021' && e?.code !== 'P2022') throw e // cửa hàng cũ chưa có bảng = không dùng KiotViet
    }
    if (!c?.enabled || !c?.overwriteStock) return null
    return 'Tồn kho của cửa hàng đang lấy theo KiotViet: chốt ở đây thì đêm KiotViet ghi đè lại. Đếm và xuất Excel ở đây, còn số chênh lệch thì sửa bên KiotViet.'
}

export interface KetQuaChot {
    phieu: any
    soDem: number; chuaDem: number; khop: number; thua: number; thieu: number
    giaTriThua: number; giaTriThieu: number
    /** số dòng có giá trị nhưng chưa ghi được bút toán (Đối chiếu sổ ghi bù) */
    chuaVaoSo: number
}

/** CHỐT phiếu: cộng / trừ chênh lệch vào tồn hiện tại. `client` là prisma gốc (hàm tự mở giao dịch). */
export async function chotPhieu(client: any, p: { phieuId: string; cn: ChiNhanhGon | null; nguoi: NguoiLam }): Promise<KetQuaChot> {
    const chan = await lyDoChanChot(client)
    if (chan) throw new LoiKiemKho(409, chan)
    const branchId = p.cn?.id || null
    await getOrCreateDefaultWarehouse(client, branchId) // dựng kho chính (nếu thiếu) NGOÀI giao dịch — đụng mã trong giao dịch là hỏng cả lượt

    const { phieu, dieuChinh, tk } = await client.$transaction(async (tx: any) => {
        const giu = await tx.inventoryCount.updateMany({
            where: { id: p.phieuId, ...DK_PHIEU, status: 'draft' },
            data: { status: 'finalized', finalizedAt: new Date(), finalizedBy: p.nguoi.id },
        })
        if (giu.count !== 1) throw new LoiKiemKho(409, 'Phiếu kiểm kho đã chốt hoặc đã huỷ — tải lại trang')
        // xếp theo mã: hai phiếu chốt cùng lúc khoá hàng theo cùng thứ tự, không kẹt nhau
        const tatCa: any[] = await tx.inventoryCountItem.findMany({ where: { countId: p.phieuId }, orderBy: { refId: 'asc' } })
        const daDem = tatCa.filter(i => i.countedQty != null)
        if (!daDem.length) throw new LoiKiemKho(400, 'Chưa đếm mã nào — nhập số đếm trước khi chốt')
        const { code } = await tx.inventoryCount.findUnique({ where: { id: p.phieuId }, select: { code: true } })

        const lech = daDem.filter(i => i.variance !== 0)
        const sp: any[] = lech.length ? await tx.product.findMany({
            where: { id: { in: lech.map(i => i.refId) }, ...DK_HANG }, select: { id: true, name: true, sku: true, costPrice: true },
        }) : []
        const spTheoMa = new Map<string, any>(sp.map(x => [x.id, x]))
        const mat = lech.filter(i => !spTheoMa.has(i.refId))
        if (mat.length) {
            throw new LoiKiemKho(409, `${mat.length} mã đã bị xoá hoặc gộp sang mã khác: ${mat.slice(0, 5).map(i => i.refCode || i.name).join(', ')}${mat.length > 5 ? '…' : ''} — bỏ khỏi phiếu rồi chốt lại`)
        }

        const dieuChinh: any[] = []
        const tk = { soDem: daDem.length, chuaDem: tatCa.length - daDem.length, khop: daDem.length - lech.length, thua: 0, thieu: 0, giaTriThua: 0, giaTriThieu: 0 }
        for (const i of lech) {
            const x = spTheoMa.get(i.refId)
            const giaVon = Number(x.costPrice) || 0
            await adjustSellableStock(tx, x.id, branchId, i.variance, 'stocktake')
            const t = await tx.inventoryTransaction.create({
                data: {
                    type: 'adjustment', productId: x.id, productName: x.name, productSku: x.sku, quantity: i.variance,
                    reason: `Kiểm kho ${code}`, note: `Đếm ${i.countedQty}, máy ${i.systemQty}${i.notes ? ` — ${i.notes}` : ''}`,
                    referenceId: code, referenceType: LOAI_THAM_CHIEU_KIEM_KHO, unitPrice: giaVon, costPriceAfter: giaVon,
                    branchId, userId: p.nguoi.id, userName: p.nguoi.ten, transactionDate: new Date(),
                },
            })
            await tx.inventoryCountItem.update({ where: { id: i.id }, data: { unitCost: giaVon } })
            /* Phiếu nháp KHÁC cùng chi nhánh đã đếm mã này trước lượt chốt: mốc của nó là tồn chưa sửa ⇒ dời theo, không thì chốt
             * phiếu kia sẽ trừ cùng một phần lệch lần nữa. */
            await tx.inventoryCountItem.updateMany({
                where: { refId: x.id, countedQty: { not: null }, count: { ...DK_PHIEU, status: 'draft', branchId } },
                data: { systemQty: { increment: i.variance }, variance: { decrement: i.variance } },
            })
            dieuChinh.push({ id: t.id, productName: x.name, quantity: i.variance, costPrice: giaVon, reason: `Kiểm kho ${code}`, branchId, date: t.createdAt })
            const tien = Math.abs(i.variance) * giaVon
            if (i.variance > 0) { tk.thua++; tk.giaTriThua += tien } else { tk.thieu++; tk.giaTriThieu += tien }
        }
        const phieu = await tx.inventoryCount.update({
            where: { id: p.phieuId },
            data: { surplusCount: tk.thua, shortageCount: tk.thieu, surplusValue: tk.giaTriThua, shortageValue: tk.giaTriThieu },
        })
        return { phieu, dieuChinh, tk }
    }, GIAO_DICH_KIEM_KHO)

    let chuaVaoSo = 0
    for (const d of dieuChinh) {
        if (Math.round(Math.abs(d.quantity) * d.costPrice) <= 0) continue // hàng không có giá vốn: không có giá trị để ghi sổ
        try {
            const r = await postStockAdjustJournal(client, d, { branchId, userId: p.nguoi.id })
            if (!r.created.length) chuaVaoSo++
        } catch (e: any) {
            chuaVaoSo++
            console.error(`[kiem-kho] ${phieu.code}: chưa ghi được bút toán ADJ-${d.id}:`, e?.message || e)
        }
    }
    return { phieu, ...tk, chuaVaoSo }
}
