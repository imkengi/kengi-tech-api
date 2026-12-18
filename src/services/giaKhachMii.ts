/**
 * ĐỌC GIÁ NGƯỜI MUA TRẢ + SOÁT ĐIỀU KIỆN XUẤT HOÁ ĐƠN CỦA MỘT ĐƠN SHOPEE MII (18/12/2026).
 *
 * Nguồn của mọi đường xuất hoá đơn MII: issueInvoiceForTransaction (routes/einvoice) gọi docHoaDonMii NGAY TRONG nó, nên nút xuất
 * ở chi tiết đơn, lô tick chọn, lượt 20:30 và /admin/xuat-hd-mii đều qua cùng một chốt — không đường nào xuất theo giá trên phiếu.
 * Luật ở lib/hoaDonMii (hàm thuần). Chỉ ĐỌC; đọc hỏng ⇒ trả LÝ DO chứ không ném và không đoán: lượt đêm dừng cả cửa hàng sau 10
 * phiếu lỗi liền nhau, vài đơn MII đọc hỏng không được kéo theo đơn sàn khác.
 *
 * Tiền khách trả cả đơn nằm ở ghi chú đơn (lib/miiShopee ghiChuDonMii). Đơn nhiều món cần thêm tiền TỪNG món: tệp S-Retail có,
 * nhưng tệp chỉ giữ ~7 ngày ⇒ mỗi lượt đọc tệp lưu lại vào bảng MiiGiaKhach (tạo lười). Đơn một món không cần bảng này.
 */
import { maDonMii, maPhieuMii, NEN_TANG_MII } from '../lib/miiShopee'
import { ghepGiaKhachTheoDong, soatXuatHoaDonMii } from '../lib/hoaDonMii'
import type { GiaKhachMon, GiaKhachTra } from '../lib/hoaDonMii'
import { moTaLoi } from '../lib/gomLoi'

type SP = any

export const SQL_TAO_GIA_KHACH = `CREATE TABLE IF NOT EXISTS "MiiGiaKhach" (
    "sn"       TEXT NOT NULL,
    "modelId"  TEXT NOT NULL,
    "soLuong"  INTEGER NOT NULL,
    "khachTra" DOUBLE PRECISION NOT NULL,
    "luc"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("sn", "modelId")
)`

const DA_CO_BANG = new WeakMap<object, Set<string>>()
/** Hai bảng MII tạo lười (lượt đọc tệp đầu tiên tạo) — cửa hàng không bán MII thì không có. Đã thấy thì nhớ, chưa thấy thì lần sau
 *  hỏi lại. Đọc hỏng ⇒ NÉM: không coi là «chưa có bảng», vì như vậy là bỏ qua khiếu nại trả hàng. */
export async function coBangMiiLuoi(sp: SP, ten: 'MiiTraHang' | 'MiiGiaKhach'): Promise<boolean> {
    if (DA_CO_BANG.get(sp)?.has(ten)) return true
    const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"${ten}"') IS NOT NULL AS co`)
    if (r?.[0]?.co !== true) return false
    DA_CO_BANG.set(sp, (DA_CO_BANG.get(sp) ?? new Set<string>()).add(ten))
    return true
}

/** Khiếu nại trả hàng còn hiệu lực của đơn (người mua đã huỷ yêu cầu thì không tính). Đọc hỏng ⇒ null, KHÔNG coi là không có. */
export async function vuTraMiiConHieuLuc(sp: SP, sn: string): Promise<{ maKhieuNai: string; trangThai: string }[] | null> {
    try {
        const vu: any[] = await coBangMiiLuoi(sp, 'MiiTraHang')
            ? await sp.$queryRawUnsafe(`SELECT "maKhieuNai", "trangThai" FROM "MiiTraHang" WHERE "sn" = $1 AND "trangThai" <> 'DA_HUY'`, sn)
            : []
        const tra: any[] = await sp.returnOrder.findMany({
            where: { originalInvoice: { in: [maDonMii(sn), maPhieuMii(sn), sn] }, status: { notIn: ['rejected', 'cancelled'] } },
            select: { code: true, status: true },
        })
        return [
            ...vu.map(v => ({ maKhieuNai: String(v.maKhieuNai), trangThai: String(v.trangThai) })),
            ...tra.map(t => ({ maKhieuNai: String(t.code), trangThai: String(t.status) })),
        ]
    } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc trả hàng hỏng — ${moTaLoi(e)}`)
        return null
    }
}

/** Tiền khách trả theo từng món của đơn (bảng MiiGiaKhach); chưa có bảng / chưa lưu ⇒ []. Đọc hỏng ⇒ NÉM. */
export async function docGiaKhachMon(sp: SP, sn: string): Promise<GiaKhachMon[]> {
    if (!(await coBangMiiLuoi(sp, 'MiiGiaKhach'))) return []
    const r: any[] = await sp.$queryRawUnsafe(`SELECT "modelId", "soLuong", "khachTra" FROM "MiiGiaKhach" WHERE "sn" = $1`, sn)
    return r.map(x => ({ modelId: String(x.modelId), soLuong: Number(x.soLuong), khachTra: Number(x.khachTra) }))
}

/** Lưu tiền từng món của các đơn NHIỀU món trong tệp (đơn một món: ghi chú đơn là đủ). Gọi sau damBaoBangMii. */
export async function luuGiaKhachMon(sp: SP, ds: { sn: string; mon: GiaKhachMon[] }[]): Promise<void> {
    const dong = ds.flatMap(d => d.mon.map(m => ({ sn: d.sn, ...m })))
    if (!dong.length) return
    await sp.$executeRawUnsafe(
        `INSERT INTO "MiiGiaKhach" ("sn","modelId","soLuong","khachTra")
         SELECT s, m, q, k FROM unnest($1::text[], $2::text[], $3::int[], $4::float8[]) AS x(s, m, q, k)
         ON CONFLICT ("sn","modelId") DO UPDATE SET "soLuong" = EXCLUDED."soLuong", "khachTra" = EXCLUDED."khachTra", "luc" = now()
         WHERE "MiiGiaKhach"."soLuong" <> EXCLUDED."soLuong" OR "MiiGiaKhach"."khachTra" <> EXCLUDED."khachTra"`,
        dong.map(d => d.sn), dong.map(d => d.modelId), dong.map(d => d.soLuong), dong.map(d => d.khachTra),
    )
}

export interface HoaDonMiiDoc {
    /** Đủ MỌI lý do không xuất được; rỗng ⇒ xuất được theo `gia`. */
    loi: string[]
    khachTra: number | null
    gia: GiaKhachTra | null
}

/** Soát đơn MII + tính giá để xuất hoá đơn. `phieu` = phiếu bán kèm dòng hàng (đúng bản ghi sắp xuất). */
export async function docHoaDonMii(
    sp: SP, sn: string, phieu: { status?: string | null; items?: any[] | null } | null, tongTien?: number | null,
): Promise<HoaDonMiiDoc> {
    let don: any
    try {
        don = await sp.onlineOrder.findUnique({
            where: { orderNumber: maDonMii(sn) },
            select: { platform: true, status: true, note: true, items: { select: { externalItemId: true, productId: true, quantity: true } } },
        })
    } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc đơn hỏng — ${moTaLoi(e)}`)
        return { loi: ['chưa đọc được đơn này'], khachTra: null, gia: null }
    }
    const laMii = String(don?.platform ?? '').trim().toLowerCase() === NEN_TANG_MII
    const soat = soatXuatHoaDonMii({ don: laMii ? don : null, phieu, vuTra: await vuTraMiiConHieuLuc(sp, sn), tongTien })
    if (soat.khachTra === null || !phieu) return { loi: soat.loi, khachTra: soat.khachTra, gia: null }

    const dong: any[] = phieu.items || []
    if (dong.length <= 1) return { loi: soat.loi, khachTra: soat.khachTra, gia: { tong: soat.khachTra } }
    let mon: GiaKhachMon[]
    try { mon = await docGiaKhachMon(sp, sn) } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc tiền từng món hỏng — ${moTaLoi(e)}`)
        return { loi: [...soat.loi, 'chưa đọc được tiền từng món của đơn'], khachTra: soat.khachTra, gia: null }
    }
    const ghep = ghepGiaKhachTheoDong(dong, don?.items || [], mon)
    if (ghep.loi !== undefined) return { loi: [...soat.loi, ghep.loi], khachTra: soat.khachTra, gia: null }
    return { loi: soat.loi, khachTra: soat.khachTra, gia: { tong: soat.khachTra, theoDong: ghep.theoDong } }
}
