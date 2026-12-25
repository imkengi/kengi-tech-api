/**
 * ĐỌC GIÁ NGƯỜI MUA TRẢ + SOÁT ĐIỀU KIỆN XUẤT HOÁ ĐƠN CỦA MỘT ĐƠN SHOPEE MII (18/12/2026).
 *
 * Nguồn của mọi đường xuất hoá đơn MII: issueInvoiceForTransaction (routes/einvoice) gọi docHoaDonMii NGAY TRONG nó, nên nút xuất
 * ở chi tiết đơn, lô tick chọn, lượt 20:30 và /admin/xuat-hd-mii đều qua cùng một chốt — không đường nào xuất theo giá trên phiếu.
 * Luật ở lib/hoaDonMii (hàm thuần). Chỉ ĐỌC; đọc hỏng ⇒ trả LÝ DO chứ không ném và không đoán: lượt đêm dừng cả cửa hàng sau 10
 * phiếu lỗi liền nhau, vài đơn MII đọc hỏng không được kéo theo đơn sàn khác.
 *
 * ĐƠN GIÁ lấy ở bảng đối soát của S-Retail (bảng MiiDoiSoat, services/doiSoatMii đọc về — chủ shop 19/12/2026). Đơn chưa lên bảng thì
 * chừa lại; người dùng gật (chapNhanChuaDoiSoat) mới dùng số người mua trả ghi ở đơn: cả đơn nằm ở ghi chú đơn (lib/miiShopee
 * ghiChuDonMii), từng món của đơn nhiều món ở bảng MiiGiaKhach — tệp đơn chỉ giữ ~7 ngày nên mỗi lượt đọc tệp lưu lại.
 */
import { maDonMii, maPhieuMii, NEN_TANG_MII } from '../lib/miiShopee'
import { ghepGiaKhachTheoDong, khachTraTuGhiChu, soatXuatHoaDonMii } from '../lib/hoaDonMii'
import type { GiaKhachMon, GiaKhachTra, KetSoatHoaDonMii, KhachXinChuaDuyet } from '../lib/hoaDonMii'
import { gopDonDoiSoat, type DonDoiSoat } from '../lib/doiSoatMii'
import { CO_CHO_DUYET } from '../lib/maChanHoaDon'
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
/** Bảng MII tạo lười (lượt đọc tệp đầu tiên tạo) — cửa hàng không bán MII thì không có. Đã thấy thì nhớ, chưa thấy thì lần sau
 *  hỏi lại. Đọc hỏng ⇒ NÉM: không coi là «chưa có bảng», vì như vậy là bỏ qua khiếu nại trả hàng.
 *  PhiSanDon (lib/phiSanGiuLai): cửa hàng chưa chạy /admin/migrate thì chưa có. */
export async function coBangMiiLuoi(sp: SP, ten: 'MiiTraHang' | 'MiiGiaKhach' | 'MiiDoiSoat' | 'MiiNguonDoiSoat' | 'MiiXinHoaDon' | 'PhiSanDon'): Promise<boolean> {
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

/** Đơn này trên bảng đối soát đã lưu; chưa nối bảng / đơn chưa lên bảng ⇒ null. Đọc hỏng ⇒ NÉM. */
export async function docDonDoiSoat(sp: SP, sn: string): Promise<DonDoiSoat | null> {
    if (!(await coBangMiiLuoi(sp, 'MiiDoiSoat'))) return null
    return gopDonDoiSoat(await sp.$queryRawUnsafe(`SELECT "ky", "loai", "modelId", "soLuong", "giaBan", "loi" FROM "MiiDoiSoat" WHERE "sn" = $1`, sn))
}

/** Người mua xin hoá đơn mang tên mình mà chưa ai duyệt thông tin (services/khachXinHoaDonMii, kengi.vn/hoadon). null = không vướng. */
async function docKhachXin(sp: SP, sn: string, thongTin: string | null | undefined): Promise<KhachXinChuaDuyet | null> {
    if (thongTin) return thongTin.includes(CO_CHO_DUYET) ? 'cho-duyet' : null
    try {
        if (!(await coBangMiiLuoi(sp, 'MiiXinHoaDon'))) return null
        const r: any[] = await sp.$queryRawUnsafe(`SELECT "sn" FROM "MiiXinHoaDon" WHERE "sn" = $1 AND "xong" IS NULL`, sn)
        return r.length ? 'chua-co' : null
    } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc danh sách khách xin hoá đơn hỏng — ${moTaLoi(e)}`)
        return 'doc-hong'
    }
}

export interface HoaDonMiiDoc extends KetSoatHoaDonMii {
    gia: GiaKhachTra | null
    /** Bảng đối soát ghi khác số người mua trả ghi ở đơn — hoá đơn vẫn theo bảng đối soát, đây là để nhắc. null = không khác. */
    lechVoiDon: number | null
}

/** Soát đơn MII + tính giá để xuất hoá đơn. `phieu` = phiếu bán kèm dòng hàng và vatBuyerInfo (đúng bản ghi sắp xuất).
 *  nguoiMuaTay: người gọi đưa thẳng thông tin người mua (lib/hoaDonMii coNguoiMuaTay) ⇒ không chờ duyệt thông tin khách khai. */
export async function docHoaDonMii(
    sp: SP, sn: string, phieu: { status?: string | null; items?: any[] | null; vatBuyerInfo?: string | null } | null,
    { nguoiMuaTay, ...o }: { tongTien?: number | null; chapNhanChuaDoiSoat?: boolean; nguoiMuaTay?: boolean } = {},
): Promise<HoaDonMiiDoc> {
    let don: any
    try {
        don = await sp.onlineOrder.findUnique({
            where: { orderNumber: maDonMii(sn) },
            select: { platform: true, status: true, note: true, items: { select: { externalItemId: true, productId: true, quantity: true } } },
        })
    } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc đơn hỏng — ${moTaLoi(e)}`)
        return { loi: ['chưa đọc được đơn này'], khachTra: null, nguonGia: null, chuaDoiSoat: false, gia: null, lechVoiDon: null }
    }
    let doiSoat: DonDoiSoat | null | undefined
    try { doiSoat = await docDonDoiSoat(sp, sn) } catch (e) { console.warn(`[HdMii] ${sn}: đọc bảng đối soát hỏng — ${moTaLoi(e)}`) }
    const laMii = String(don?.platform ?? '').trim().toLowerCase() === NEN_TANG_MII
    const soat = soatXuatHoaDonMii({
        don: laMii ? don : null, phieu, vuTra: await vuTraMiiConHieuLuc(sp, sn), doiSoat,
        khachXin: phieu && !nguoiMuaTay ? await docKhachXin(sp, sn, phieu.vatBuyerInfo) : null, ...o,
    })
    const tong = soat.khachTra
    const theoDon = soat.nguonGia === 'doi-soat' ? khachTraTuGhiChu(don?.note) : null
    const ra = (gia: GiaKhachTra | null, themLoi?: string): HoaDonMiiDoc => ({
        ...soat, gia, lechVoiDon: theoDon !== null && theoDon !== tong ? theoDon : null,
        ...(themLoi ? { loi: [...soat.loi, themLoi], chuaDoiSoat: false } : {}),
    })
    if (tong === null || !phieu) return ra(null)

    const dong: any[] = phieu.items || []
    const theoBang = soat.nguonGia === 'doi-soat'
    if (!theoBang && dong.length <= 1) return ra({ tong })
    let mon: GiaKhachMon[]
    try { mon = theoBang ? doiSoat!.mon : await docGiaKhachMon(sp, sn) } catch (e) {
        console.warn(`[HdMii] ${sn}: đọc tiền từng món hỏng — ${moTaLoi(e)}`)
        return ra(null, 'chưa đọc được tiền từng món của đơn')
    }
    const ghep = ghepGiaKhachTheoDong(dong, don?.items || [], mon, theoBang ? 'bảng đối soát' : undefined)
    return ghep.loi !== undefined ? ra(null, ghep.loi) : ra({ tong, theoDong: ghep.theoDong })
}
