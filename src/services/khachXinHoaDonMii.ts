/**
 * KHÁCH XIN HOÁ ĐƠN MANG TÊN MÌNH, ĐỌC TỪ BẢNG ĐỐI SOÁT S-RETAIL (19/12/2026).
 *
 * Trang «Xuất hóa đơn» của tệp đối soát liệt kê người mua đã xin hoá đơn lúc đặt trên Shopee: loại, mã số thuế, địa chỉ, email và tên
 * NGƯỜI mua — không có tên công ty. Không đọc trang này thì đơn của họ tự ra hoá đơn bán lẻ, mà hoá đơn đã lên cơ quan thuế không rút
 * lại được.
 *
 *  1. Mã đơn ghi vào MiiXinHoaDon CÙNG giao dịch CSDL với đơn giá (services/doiSoatMii luuDong) ⇒ không có lúc nào đơn đã có giá mà
 *     chưa biết khách xin hoá đơn. `xong` còn NULL và phiếu chưa có thông tin người mua ⇒ không tự xuất: hàng đợi lọc bằng SQL
 *     (routes/einvoice bieuThucHangDoi), docHoaDonMii chặn lần nữa ở mọi đường xuất.
 *  2. Đơn đã lên phiếu ⇒ điền Transaction.vatBuyerInfo KÈM CỜ choDuyet. Người xem lại rồi bấm Lưu ở hàng đợi hoá đơn thì mới tự xuất.
 *     Tên là tên ĐĂNG KÝ của mã số thuế, tra lúc điền; tra không được thì để tên người mua, người duyệt thấy tên đăng ký ở ô gợi ý.
 *  3. `xong` = đã điền, hoặc đã báo người xử lý. Từ đó người quyết là cuối cùng: đã bấm Lưu hay Gỡ thì lượt đọc sau không đụng lại.
 *
 * Bảng chỉ giữ MÃ ĐƠN. Thông tin người mua chỉ nằm trên phiếu, không vào log, cảnh báo hay tin báo.
 */
import { createHash } from 'crypto'
import type { KhachXinHoaDon } from '../lib/doiSoatMii'
import { mstHopLe } from '../lib/hoaDonKhach'
import { maPhieuMii } from '../lib/miiShopee'
import { traMst } from '../lib/traMst'

type SP = any
/** Mã số thuế ⇒ tên + địa chỉ đăng ký. Tra không được thì ném. */
export type TraTenDangKy = (mst: string) => Promise<{ ten: string; diaChi: string }>

export const BANG_KHACH_XIN = [['MiiXinHoaDon', `CREATE TABLE IF NOT EXISTS "MiiXinHoaDon" (
    "sn"   TEXT PRIMARY KEY,
    "luc"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "xong" TIMESTAMP(3)
)`]] as const

/** Hoá đơn đã có số — như chốt chống trùng của issueInvoiceForTransaction. */
const HD_CO_SO = ['ISSUING', 'issued', 'SIGNED', 'SENT']
const NGUON = 'bang-doi-soat'
/** Mỗi đơn có thể tra tên một lần, mà nguồn tra khoá 10 phút sau ~20 lượt. Đơn quá trần vẫn bị giữ lại, lượt đọc sau điền tiếp. */
const TRAN_DIEN = 10

/** Chỉ mã / loại lỗi: nội dung lỗi của Prisma có thể chép cả dữ liệu đang ghi, tức là thông tin người mua. */
export const tenLoi = (e: any): string => String(e?.code || e?.name || 'lỗi')

/** Chữ ký nội dung dòng trên bảng — bên kia sửa lại trong lúc phiếu còn chờ duyệt thì phải điền lại. */
const dauNoiDung = (x: KhachXinHoaDon) => createHash('sha1').update(JSON.stringify([x.loai, x.ten, x.mst, x.diaChi, x.email])).digest('hex').slice(0, 16)
const chiSo = (v: unknown) => String(v ?? '').replace(/\D/g, '')
const chuThuong = (v: unknown) => String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Phiếu đang thế nào thì làm gì với một đơn khách xin hoá đơn:
 *   dien      ghi thông tin lên phiếu, kèm cờ chờ duyệt
 *   khac      phiếu đã có thông tin người mua KHÁC bảng đối soát ⇒ giữ nguyên, báo người xem
 *   thay-the  đơn đã có hoá đơn không mang tên khách xin ⇒ báo người lập hoá đơn thay thế
 *   bo-qua    đã khớp, hoặc người đã quyết
 */
export type ViecKhachXin = 'dien' | 'khac' | 'thay-the' | 'bo-qua'
export function quyetKhachXin(
    moi: KhachXinHoaDon,
    v: { xong: boolean; thongTin: string | null; hoaDon: { mst?: string | null; ten?: string | null }[] },
): ViecKhachXin {
    let cu: any = null
    try { cu = v.thongTin ? JSON.parse(v.thongTin) : null } catch { /* chuỗi hỏng ⇒ coi là thông tin khác */ }
    if (!v.hoaDon.length && cu?.nguon === NGUON && cu.choDuyet === true) return cu.dau === dauNoiDung(moi) ? 'bo-qua' : 'dien'
    if (v.xong) return 'bo-qua'
    // Công ty mà mã số thuế trên bảng không đọc được ⇒ không có gì để nói là đã khớp
    const khop = (mst: unknown, ten: unknown) =>
        moi.mst ? chiSo(mst) === chiSo(moi.mst) : moi.loai === 'ca_nhan' && !chiSo(mst) && chuThuong(ten) === chuThuong(moi.ten)
    if (v.hoaDon.length) return v.hoaDon.some(h => khop(h.mst, h.ten)) ? 'bo-qua' : 'thay-the'
    if (v.thongTin) return khop(cu?.taxCode, cu?.name) ? 'bo-qua' : 'khac'
    return 'dien'
}

/** Nội dung ghi lên Transaction.vatBuyerInfo — cùng khoá với các đường khác ghi trường này. */
async function thongTinTuBang(x: KhachXinHoaDon, traTen: TraTenDangKy) {
    let dangKy: { ten: string; diaChi: string } | null = null
    if (mstHopLe(x.mst)) { try { dangKy = await traTen(x.mst) } catch { /* để tên người mua — màn duyệt tự tra lại và gợi ý */ } }
    return {
        name: dangKy?.ten || x.ten, taxCode: x.mst, address: x.diaChi || dangKy?.diaChi || '', email: x.email, nationalId: '',
        loai: x.loai, nguon: NGUON, dau: dauNoiDung(x), luc: new Date().toISOString(), choDuyet: true,
    }
}

const keDon = (ds: string[]) => `Đơn ${ds.slice(0, 5).join(', ')}${ds.length > 5 ? ` và ${ds.length - 5} đơn nữa` : ''}`

/** Điền thông tin người mua của các đơn khách xin hoá đơn lên phiếu, kèm cờ chờ duyệt, rồi báo MỘT tin. Gọi sau khi mã đơn đã nằm trong
 *  MiiXinHoaDon. Đơn nào hỏng hoặc chưa lên phiếu thì vẫn bị giữ lại, lượt đọc sau làm tiếp. */
export async function dienKhachXin(sp: SP, ds: KhachXinHoaDon[], traTen: TraTenDangKy = mst => traMst(mst, { timeoutMs: 4000 })): Promise<void> {
    if (!ds.length) return
    const ma = ds.map(x => x.sn)
    const r: any[] = await sp.$queryRawUnsafe(`SELECT "sn" FROM "MiiXinHoaDon" WHERE "xong" IS NOT NULL AND "sn" = ANY($1::text[])`, ma)
    const daXong = new Set(r.map(x => String(x.sn)))
    const phieu: any[] = await sp.transaction.findMany({
        where: { receiptNumber: { in: ma.map(maPhieuMii) } }, select: { id: true, receiptNumber: true, vatBuyerInfo: true },
    })
    const hoaDon: any[] = phieu.length ? await sp.eInvoice.findMany({
        where: { transactionId: { in: phieu.map(p => p.id) }, status: { in: HD_CO_SO }, invoiceNumber: { not: null } },
        select: { transactionId: true, buyerTaxCode: true, buyerName: true },
    }) : []

    const bao: Record<Exclude<ViecKhachXin, 'bo-qua'>, string[]> = { dien: [], khac: [], 'thay-the': [] }
    const xong: string[] = []
    let soDien = 0
    for (const x of ds) {
        const p = phieu.find(t => t.receiptNumber === maPhieuMii(x.sn))
        if (!p) continue
        try {
            const viec = quyetKhachXin(x, {
                xong: daXong.has(x.sn), thongTin: p.vatBuyerInfo || null,
                hoaDon: hoaDon.filter(h => h.transactionId === p.id).map(h => ({ mst: h.buyerTaxCode, ten: h.buyerName })),
            })
            // Đã có hoá đơn mà phiếu còn trống ⇒ cũng điền, để form hoá đơn thay thế có sẵn thông tin
            if (viec === 'dien' || (viec === 'thay-the' && !p.vatBuyerInfo)) {
                if (++soDien > TRAN_DIEN) continue
                const info = await thongTinTuBang(x, traTen)
                // Chỉ ghi khi phiếu còn đúng như lúc đọc: có người vừa sửa thì để lượt sau xét lại
                const n = await sp.transaction.updateMany({ where: { id: p.id, vatBuyerInfo: p.vatBuyerInfo }, data: { vatBuyerInfo: JSON.stringify(info) } })
                if (n.count !== 1) continue
            }
            if (viec !== 'bo-qua') bao[viec].push(x.sn)
            if (!daXong.has(x.sn)) xong.push(x.sn)
        } catch (e) {
            console.warn(`[HdMii] ${x.sn}: chưa điền được thông tin khách xin hoá đơn, đơn vẫn bị giữ lại — ${tenLoi(e)}`)
        }
    }
    if (xong.length) await sp.$executeRawUnsafe(`UPDATE "MiiXinHoaDon" SET "xong" = now() WHERE "xong" IS NULL AND "sn" = ANY($1::text[])`, xong)

    if (soDien > TRAN_DIEN) console.log(`[HdMii] khách xin hoá đơn: còn ${soDien - TRAN_DIEN} đơn để lượt đọc sau điền, vẫn bị giữ lại`)

    const cau = [
        bao.dien.length && `${keDon(bao.dien)}: phiếu đang chờ duyệt thông tin người mua, CHƯA tự xuất. Mở Hoá đơn điện tử › Hàng đợi, kiểm lại mã số thuế, tên, địa chỉ rồi bấm Lưu.`,
        bao['thay-the'].length && `${keDon(bao['thay-the'])}: đã có hoá đơn nhưng không mang tên khách xin. Mở chi tiết đơn, kiểm lại rồi bấm «Xuất HĐ thay thế với thông tin này».`,
        bao.khac.length && `${keDon(bao.khac)}: phiếu đã có thông tin người mua khác với bảng đối soát, giữ nguyên — cần xem lại.`,
    ].filter(Boolean)
    if (!cau.length) return
    const so = bao.dien.length + bao.khac.length + bao['thay-the'].length
    console.log(`[HdMii] khách xin hoá đơn: ${bao.dien.length} đơn chờ duyệt, ${bao['thay-the'].length} cần thay thế, ${bao.khac.length} khác thông tin đã có`)
    await sp.notification.create({ data: { type: 'einvoice', title: `Khách Shopee MII xin hoá đơn — ${so} đơn cần xem lại`, message: cau.join(' ').slice(0, 500) } }).catch(() => { })
}
