// ─────────────────────────────────────────────────────────────────────────────
//  VIỆC CỦA VỤ TRẢ / HÀNG HOÀN — ba danh sách cho "Việc cần làm › Bán hàng online"
//  (chủ shop 09/10/2026: "các đơn chưa khiếu nại, khiếu nại thất bại để khiếu nại
//  lại, các đơn hoàn về chưa nhận").
//
//  Đọc đúng những gì returnSync ghi vào ghi chú phiếu: "[Shopee] MÃ (giờ)",
//  "[Khiếu nại] …" / "[Từ chối TikTok] …", "[Tranh chấp TikTok] MÃ …", "Tracking: …",
//  "Need return: Có/Không". Web không còn bản sao luật khiếu nại (02/01/2027): GET
//  /online-orders/returns/list gửi sẵn `vongKhieuNai`, ChiTietVuTra.tsx chỉ hiện.
//  Hàm ở đây THUẦN (không DB, không Drive) để thử được bằng tsx.
// ─────────────────────────────────────────────────────────────────────────────

import { dichLyDoTraHang } from './lyDoTraHang'
import { choKhieuNaiThang } from './nhanHangHoan'
import { canNhacXacNhan, gioVN, conGioChu, DAU_TRANH_CHAP_TT } from './bangChungTikTok'
import { cheDoKhoTuBien } from './donHoanTienSan'
import { laSanXetYeuCau } from './ketCucVuTra'

export interface DongViec {
    /** mã hiển thị: mã phiếu trả / mã đơn / mã vận đơn */
    ma: string
    moTa: string
    /** trang mở đúng phiếu / đơn đó */
    duongDan: string
    tuoiNgay: number
    /** Thao tác ngay tại dòng — web HỎI LẠI (`xacNhan`) rồi POST `duong` với `than` */
    nut?: { nhan: string; duong: string; than: Record<string, string>; xacNhan: string }
}

const MOT_NGAY = 86_400_000
const fmtTien = (v: number) => new Intl.NumberFormat('vi-VN').format(Math.round(v || 0)) + '₫'
const tuoi = (tu: Date | string, homNay: Date) =>
    Math.max(0, Math.floor((homNay.getTime() - new Date(tu).getTime()) / MOT_NGAY))
const lienPhieu = (code: string) => `/dashboard-online-orders?tab=returns&tim=${encodeURIComponent(code)}`
const lienDon = (so: string) => `/dashboard-online-orders?tab=orders&tim=${encodeURIComponent(so)}`

/** Mã trạng thái GỐC cuối cùng sàn ghi vào ghi chú ("[Shopee] ACCEPTED (…)" / "Status: …"). */
export function maGocCuoi(notes?: string | null): string {
    const s = String(notes || '')
    const re = /\[(?:Shopee|TikTok)\]\s*(?:Status:\s*)?([A-Z_]+)/g
    let cuoi = ''
    let m: RegExpExecArray | null
    while ((m = re.exec(s)) !== null) cuoi = m[1] || cuoi
    return cuoi
}

/* ─── TỪNG LƯỢT KHIẾU NẠI (09/10/2026 — chủ shop: "khi khiếu nại lần 2, lần 3 thì chưa hiện lên") ───
 * Bản cũ chỉ coi dòng "[Khiếu nại]" do APP ghi là khiếu nại và lấy phán quyết cuối sau dòng đó. Khiếu
 * nại lại trên Seller Center thì sàn chuyển ACCEPTED → SELLER_DISPUTE, phiếu có thêm dòng mà kết quả
 * vẫn đứng ở "Bị từ chối" của lần 1 — lần 2 coi như không có. Nay: một LƯỢT bắt đầu khi app ghi
 * "[Khiếu nại]"/"[Từ chối TikTok]" HOẶC sàn sang SELLER_DISPUTE / JUDGING, mà lúc đó không có lượt
 * nào đang chờ; lượt kết thúc ở phán quyết đầu tiên sau nó. Phán quyết tiếp theo khi CHƯA khiếu nại
 * lại (vd ACCEPTED → REFUND_PAID) cập nhật kết quả lượt cuối. JUDGING là dòng trạng thái ĐẦU TIÊN thì
 * KHÔNG phải khiếu nại (laSanXetYeuCau). Trên đây là luật Shopee; TikTok đi luật riêng, xem vongTikTok. */
export type LoaiKetQua = 'thua' | 'thang' | 'cho'
export interface VongKhieuNai {
    lan: number
    /** 'app' = khiếu nại từ Kengi, 'seller_center' = khiếu nại / từ chối ngay trên Seller Center */
    nguon: 'app' | 'seller_center'
    batDau?: string
    loai: LoaiKetQua
    nhan: string
    luc?: string
    /** TikTok: mới là shop từ chối, khách chưa kiện lên sàn — chưa thắng, mà cũng chưa có ai phân xử */
    shopTuChoi?: true
}
const CHO_PHAN_XU = 'Đang chờ sàn phân xử'
const DA_HOAN_TIEN = 'Bị từ chối — sàn đã hoàn tiền cho khách'
const CHO_KHACH_TRA = 'Bị từ chối — sàn cho khách trả hàng/hoàn tiền'
const VU_DA_DONG = 'Thắng — vụ đã đóng, khách không được hoàn tiền'
const DONG_APP_KHIEU_NAI = /^\[(?:Khiếu nại|Từ chối TikTok)\]\s*(.*)$/
const gioDongApp = (m: RegExpExecArray) => String(m[1] || '').split(' — ')[0] || undefined

export function vongKhieuNai(notes?: string | null): VongKhieuNai[] {
    const dong = String(notes || '').split(/\r?\n/).map(d => d.trim())
    return dong.some(d => /^\[(?:TikTok|Tranh chấp TikTok|Từ chối TikTok)\]/.test(d)) ? vongTikTok(dong) : vongShopee(dong)
}

/** Mã gốc của sàn là PHÁN QUYẾT nào — null = bước trung gian. */
function phanQuyet(ma: string): { loai: LoaiKetQua; nhan: string } | null {
    if (/REFUND_PAID|SUCCESS|COMPLETE/.test(ma)) return { loai: 'thua', nhan: DA_HOAN_TIEN }
    if (/^ACCEPTED$|AWAITING_BUYER_SHIP|BUYER_SHIPPED_ITEM/.test(ma)) return { loai: 'thua', nhan: CHO_KHACH_TRA }
    if (/CLOSED|CANCEL|REJECT/.test(ma)) return { loai: 'thang', nhan: VU_DA_DONG }
    return null
}

function vongShopee(cacDong: string[]): VongKhieuNai[] {
    const vong: VongKhieuNai[] = []
    let mo: VongKhieuNai | null = null, daThayMa = false
    for (const dong of cacDong) {
        const app = DONG_APP_KHIEU_NAI.exec(dong)
        if (app) {
            if (!mo) {
                mo = { lan: vong.length + 1, nguon: 'app', batDau: gioDongApp(app), loai: 'cho', nhan: CHO_PHAN_XU }
                vong.push(mo)
            }
            continue
        }
        const m = /^\[Shopee\]\s*(?:Status:\s*)?([A-Z_]+)(?:\s*\(([^)]*)\))?/.exec(dong)
        if (!m) continue
        const ma = m[1] || '', luc = m[2], sanXetYeuCau = laSanXetYeuCau(ma, daThayMa)
        daThayMa = true
        if (sanXetYeuCau) continue
        if (/^(SELLER_DISPUTE|JUDGING)$/.test(ma)) {
            if (!mo) {
                mo = { lan: vong.length + 1, nguon: 'seller_center', batDau: luc, loai: 'cho', nhan: CHO_PHAN_XU }
                vong.push(mo)
            }
            continue
        }
        const pq = phanQuyet(ma)
        if (!pq) continue
        const dich = mo || vong[vong.length - 1]
        if (!dich) continue   // phán quyết TRƯỚC mọi lượt khiếu nại — không phải kết quả khiếu nại
        dich.loai = pq.loai
        dich.nhan = pq.nhan
        dich.luc = luc
        mo = null
    }
    return vong
}

/* ─── TIKTOK (02/01/2027) ───
 * Shop từ chối, hoặc bị khách kiện, NGAY TRÊN Seller Center thì ghi chú chỉ có mã REJECT và dòng «[Tranh chấp TikTok]». Bản cũ coi
 * như chưa khiếu nại: thắng thua không ai báo, hàng hư không vào kho, Việc cần làm vẫn ghi «CHƯA khiếu nại». Luật dưới đây đo từ lịch
 * sử TikTok trả cho từng vụ:
 *   · REJECT là SHOP từ chối, CHƯA phải kết quả (từ chối qua app cũng vậy): khách còn vài ngày để kiện, và đa số có kiện. Khách bỏ thì
 *     TikTok tự huỷ vụ (CANCEL), lúc đó mới là thắng. Bản cũ gọi REJECT là thắng ⇒ từng báo thắng và chuyển kho một vụ hôm sau thua.
 *   · Khách kiện ⇒ IN_PROGRESS ⇒ SUPPORT_SELLER = thắng, SUPPORT_BUYER = thua. Xử xong mã trạng thái có khi đứng yên ở REJECT cả ngày.
 *     CLOSED = tranh chấp đóng mà không xử cho ai ⇒ theo mã trạng thái.
 *   · Một lượt đồng bộ ghi dòng tranh chấp TRƯỚC dòng «[TikTok]»; dòng tranh chấp cũng có khi tới sau cả COMPLETE ⇒ kết quả một lượt
 *     khiếu nại đọc từ CẶP (mã trạng thái, tranh chấp) mới nhất của nó, không theo dòng nào đứng sau. */
function ketQuaTikTok(ma: string, tranhChap: string): Pick<VongKhieuNai, 'loai' | 'nhan' | 'shopTuChoi'> {
    if (/SUCCESS|COMPLETE/.test(ma)) return { loai: 'thua', nhan: DA_HOAN_TIEN }   // tiền đã ra thì xử cho ai cũng là thua
    if (tranhChap === 'SUPPORT_SELLER') return { loai: 'thang', nhan: 'Thắng — sàn xử cho shop' }
    if (/CANCEL/.test(ma)) return { loai: 'thang', nhan: VU_DA_DONG }
    if (tranhChap === 'SUPPORT_BUYER') return { loai: 'thua', nhan: 'Bị từ chối — sàn xử cho khách' }
    if (tranhChap === 'IN_PROGRESS') return { loai: 'cho', nhan: CHO_PHAN_XU }
    if (/AWAITING_BUYER_SHIP|BUYER_SHIPPED_ITEM/.test(ma)) return { loai: 'thua', nhan: CHO_KHACH_TRA }
    if (/REJECT/.test(ma)) return { loai: 'cho', nhan: 'Shop đã từ chối — khách chưa kiện lên sàn', shopTuChoi: true }
    return { loai: 'cho', nhan: CHO_PHAN_XU }
}

function vongTikTok(cacDong: string[]): VongKhieuNai[] {
    const luot: { vong: VongKhieuNai; ma: string; tranhChap: string }[] = []
    let maCuoi = '', vuaXu = false   // vuaXu: dòng trước là phán quyết tranh chấp, chưa thấy trạng thái nào khác
    const moLuot = (nguon: VongKhieuNai['nguon'], batDau: string | undefined, ma: string) => {
        const l = { vong: { lan: luot.length + 1, nguon, batDau, loai: 'cho', nhan: CHO_PHAN_XU } as VongKhieuNai, ma, tranhChap: '' }
        luot.push(l)
        return l
    }
    const tinhLai = (l: typeof luot[number], luc?: string) => {
        const { shopTuChoi, ...kq } = ketQuaTikTok(l.ma, l.tranhChap)
        if (kq.nhan !== l.vong.nhan) l.vong.luc = luc
        Object.assign(l.vong, kq)
        if (shopTuChoi) l.vong.shopTuChoi = true
        else delete l.vong.shopTuChoi
    }
    for (const dong of cacDong) {
        const cuoi = luot[luot.length - 1], dangMo = cuoi?.vong.loai === 'cho' ? cuoi : undefined
        const app = DONG_APP_KHIEU_NAI.exec(dong)
        if (app) {
            if (!dangMo) moLuot('app', gioDongApp(app), '')
            vuaXu = false
            continue
        }
        if (dong.startsWith(DAU_TRANH_CHAP_TT)) {
            const tc = (/^[A-Z_]+/.exec(dong.slice(DAU_TRANH_CHAP_TT.length).trim()) || [''])[0], luc = dong.split(' — từ ')[1]
            const daXu = /^SUPPORT_(SELLER|BUYER)$/.test(tc)
            if (!daXu && tc !== 'IN_PROGRESS') {
                if (dangMo) { dangMo.tranhChap = ''; tinhLai(dangMo, luc) }
                continue
            }
            // Phán quyết ghi muộn (vụ đã COMPLETE / CANCEL) thuộc về lượt vừa xong; còn lại là một lượt mới
            const l = dangMo || (daXu && cuoi && !cuoi.tranhChap ? cuoi : moLuot('seller_center', luc, maCuoi))
            l.tranhChap = tc
            tinhLai(l, luc)
            vuaXu = daXu
            continue
        }
        const m = /^\[TikTok\]\s*(?:Status:\s*)?([A-Z_]+)(?:\s*\(([^)]*)\))?/.exec(dong)
        if (!m) continue
        const ma = m[1] || '', luc = m[2], maTruoc = maCuoi
        maCuoi = ma
        if (/REJECT/.test(ma)) {
            // Lần từ chối ĐÃ được phân xử mà giờ mới ghi (cùng lượt với phán quyết) — không phải lần từ chối mới
            if (!dangMo && vuaXu && !/REJECT/.test(maTruoc)) continue
            const l = dangMo || moLuot('seller_center', luc, ma)
            l.ma = ma
            tinhLai(l, luc)
            continue
        }
        vuaXu = false
        if (/PENDING/.test(ma) && dangMo?.vong.shopTuChoi) { luot.pop(); continue }   // khách yêu cầu lại từ đầu ⇒ shop phải trả lời lại
        // Bước trung gian, hoặc trạng thái có TRƯỚC mọi lượt khiếu nại — không phải kết quả khiếu nại
        if (!cuoi || !/SUCCESS|COMPLETE|CANCEL|AWAITING_BUYER_SHIP|BUYER_SHIPPED_ITEM/.test(ma)) continue
        cuoi.ma = ma
        if (cuoi.tranhChap === 'IN_PROGRESS') cuoi.tranhChap = ''   // vụ đã đi tiếp mà TikTok không báo phân xử ra sao
        tinhLai(cuoi, luc)
    }
    return luot.map(l => l.vong)
}

/** Kết quả lượt khiếu nại CUỐI + tổng số lượt; null = vụ chưa từng khiếu nại (app hay Seller Center). */
export function ketQuaKhieuNai(notes?: string | null): (VongKhieuNai & { soLan: number }) | null {
    const v = vongKhieuNai(notes)
    if (!v.length) return null
    return { ...v[v.length - 1]!, soLan: v.length }
}

/** Đã khiếu nại (từ app hay trên Seller Center) — dùng cho việc "chưa khiếu nại". */
export const daKhieuNai = (notes?: string | null) => vongKhieuNai(notes).length > 0

/** Sàn ĐANG phân xử: đừng khiếu nại thêm. Shop từ chối mà khách chưa kiện (TikTok) cũng 'cho' nhưng chưa có ai phân xử. */
export const dangPhanXu = (kq?: VongKhieuNai | null): boolean => kq?.loai === 'cho' && !kq.shopTuChoi

/** Kết cục vừa ĐỔI thành thắng / thua giữa hai bản ghi chú, không thì null. Ghi chú cũ đã mang sẵn kết cục đó thì không phải việc của
 *  lượt này: luật đọc có đổi, hay sàn chỉ thêm một bước cho vụ đã xử xong, cũng không báo lại và không chuyển kho lại. */
export function ketCucVuaDoi(cu: string | null | undefined, moi: string): (VongKhieuNai & { soLan: number }) | null {
    const truoc = ketQuaKhieuNai(cu), sau = ketQuaKhieuNai(moi)
    if (!sau || sau.loai === 'cho' || sau.lan < (truoc?.lan ?? 0)) return null
    return sau.lan === truoc?.lan && sau.loai === truoc.loai ? null : sau
}

/** Trạng thái khiếu nại nói bằng lời — cho dòng việc "hàng hoàn hư chờ khiếu nại thắng". */
export function moTaKhieuNai(notes?: string | null, daHoanTien = false): string {
    const kq = ketQuaKhieuNai(notes)
    if (!kq) return daHoanTien ? 'chưa khiếu nại — sàn đã hoàn tiền cho khách' : 'CHƯA khiếu nại'
    const lan = kq.soLan > 1 ? ` lần ${kq.lan}` : ''
    if (kq.shopTuChoi) return `shop đã từ chối${lan}, khách chưa kiện lên sàn`
    if (kq.loai === 'cho') return `đang chờ sàn phân xử${lan}`
    if (kq.loai === 'thua') return `khiếu nại${lan} bị từ chối${daHoanTien ? ' — sàn đã hoàn tiền' : ''}`
    // Thắng mà hàng hư vẫn chưa vào Kho Hư Hỏng: chuyển hỏng (thiếu tồn, không rõ mặt hàng…) hoặc vụ cũ hệ thống không tự chuyển — cần người xem
    return `khiếu nại${lan} đã thắng${choKhieuNaiThang(notes) ? ' — hàng chưa vào Kho Hư Hỏng, xem tay' : ''}`
}

/** Nút "Đưa vào kho hư hỏng" cho một vụ — chủ shop thôi chờ khiếu nại (thua hẳn / đã được đền ngoài hệ thống), hoặc đã thắng mà hàng chưa vào. */
const nutVaoKhoHu = (loai: 'phieu' | 'don', ma: string, daThang = false): NonNullable<DongViec['nut']> => ({
    nhan: 'Đưa vào kho hư hỏng',
    duong: '/online-orders/returns/hang-hoan-vao-kho-hu',
    than: { loai, ma },
    xacNhan: daThang ? `Khiếu nại đã thắng — đưa hàng của ${ma} vào Kho Hư Hỏng?`
        : `Đưa hàng của ${ma} vào Kho Hư Hỏng NGAY, không chờ khiếu nại thắng nữa?\n\nDùng khi không khiếu nại tiếp, hoặc sàn đã đền bên ngoài hệ thống.`,
})

/** "Tracking: X" — mã vận đơn HÀNG TRẢ; N/A = khách chưa gửi. Cùng luật route /returns/list. */
export function maVanDonTra(notes?: string | null): string | null {
    const m = /(?:^|\n)\s*Tracking:\s*(.+?)\s*(?:\n|$)/i.exec(notes || '')
    const v = m?.[1]?.trim()
    return !v || v.toUpperCase() === 'N/A' ? null : v
}

/** "Need return: Có" — khách phải gửi hàng lại. (\b của JS không hiểu chữ "ó" → dùng lookahead.) */
export const canGuiHangLai = (notes?: string | null) => /(?:^|\n)\s*Need return:\s*Có(?=\s|$)/.test(String(notes || ''))

export interface PhieuTraDoc {
    code: string
    status: string
    notes: string | null
    reason: string | null
    totalRefund: number | null
    createdAt: Date | string
    updatedAt: Date | string
}

export interface DonHuyDaGiao {
    orderNumber: string
    platform: string | null
    trackingNumber: string | null
    shippedAt: Date | string | null
    total: number | null
    /** trạm quay ghi "[Nhận hàng hoàn]" vào đây khi kiện giao thất bại về tới shop */
    internalNote?: string | null
}

/** Kiện đang/đã hoàn về: mã vận đơn để dò video mở hàng + dòng hiển thị. */
export interface KienHoan { maVanDon: string; soTien: number; dong: DongViec }

// Mã gốc cho thấy vụ ĐÃ có quyết định / đang khiếu nại — không còn là "chưa khiếu nại". JUDGING (kể cả lúc Shopee
// mới xét yêu cầu của khách): shop chưa làm gì được nên chưa nhắc; Shopee mở vụ (PROCESSING) thì tự vào danh sách.
// TikTok tên mới REQUEST_REJECTED quy đổi thành 'pending' nên PHẢI chặn bằng mã gốc.
const DA_QUYET_HOAC_DANG_KHIEU_NAI = /SELLER_DISPUTE|JUDGING|CANCEL|CLOS|REJECT|SUCCESS|COMPLETE|REFUND_PAID/

/** Chia phiếu trả sàn thành bốn danh sách việc. Cũ nhất lên đầu (gần hạn nhất / lâu nhất). */
export function phanLoaiVuTra(ds: PhieuTraDoc[], homNay = new Date()) {
    const chuaKhieuNai: (DongViec & { soTien: number })[] = []
    const khieuNaiThua: (DongViec & { soTien: number })[] = []
    const choHoan: KienHoan[] = []
    const hangHuChoKhieuNai: (DongViec & { soTien: number })[] = []
    const choXacNhanBangChung: (DongViec & { soTien: number; hetHan: number })[] = []
    for (const r of ds) {
        const notes = r.notes || ''
        const t = tuoi(r.createdAt, homNay)
        const soTien = Number(r.totalRefund) || 0
        const goc = maGocCuoi(notes)

        /* TikTok: 24 GIỜ xác nhận "đã đủ bằng chứng" sau khi khiếu nại / khách đưa vụ lên sàn
         * (chủ shop 09/10/2026). Độc lập với các danh sách dưới — một vụ có thể vừa chờ xác nhận
         * vừa là hàng hư chờ khiếu nại thắng. Nút OK tắt nhắc mỗi giờ. */
        if (r.code.startsWith('RTN-TT-')) {
            const bc = canNhacXacNhan(notes, homNay)
            if (bc) {
                choXacNhanBangChung.push({
                    ma: r.code, soTien, tuoiNgay: t, duongDan: lienPhieu(r.code), hetHan: bc.hetHan.getTime(),
                    moTa: `còn ${conGioChu(bc.conPhut)} · hạn ${gioVN(bc.hetHan)} · ${bc.nguon === 'tranh-chap' ? 'khách đưa vụ lên sàn' : 'shop vừa khiếu nại'}`,
                    nut: {
                        nhan: 'OK — đã xác nhận',
                        duong: '/online-orders/returns/xac-nhan-bang-chung-tiktok',
                        than: { ma: r.code },
                        xacNhan: `Đã bấm xác nhận "đủ bằng chứng" trên TikTok Seller Center cho vụ ${r.code}?\n\nBấm OK để tắt nhắc mỗi giờ.`,
                    },
                })
            }
        }

        /* HÀNG HOÀN VỀ KHÔNG NGUYÊN VẸN, chưa vào kho hư hỏng (chủ shop 09/10/2026: chờ khiếu nại
         * thành công mới vào kho hư hỏng, không thì đưa vào việc cần làm để khiếu nại tiếp). Một
         * vụ một chỗ: đã ở đây thì KHÔNG nhắc lại ở "chưa khiếu nại" / "khiếu nại thua". */
        const hu = choKhieuNaiThang(notes)
        if (hu) {
            hangHuChoKhieuNai.push({
                ma: r.code, soTien, tuoiNgay: t, duongDan: lienPhieu(r.code),
                moTa: `${hu.tinhTrang || 'Không nguyên vẹn'} · ${moTaKhieuNai(notes, r.status === 'refunded')}${soTien ? ` · ${fmtTien(soTien)}` : ''}`,
                nut: nutVaoKhoHu('phieu', r.code, ketQuaKhieuNai(notes)?.loai === 'thang'),
            })
            continue
        }

        if (r.status === 'pending' && !daKhieuNai(notes) && !DA_QUYET_HOAC_DANG_KHIEU_NAI.test(goc)) {
            chuaKhieuNai.push({
                ma: r.code, soTien, tuoiNgay: t, duongDan: lienPhieu(r.code),
                moTa: `${dichLyDoTraHang(r.reason) || 'Không rõ lý do'} · ${fmtTien(soTien)} · ${t === 0 ? 'hôm nay' : `${t} ngày`}`,
            })
        }

        const kq = ketQuaKhieuNai(notes)
        // Đã hoàn tiền thì sàn đóng vụ — khiếu nại lại không còn cửa, không đưa vào việc.
        if (kq?.loai === 'thua' && r.status !== 'refunded' && tuoi(r.updatedAt, homNay) <= 30) {
            khieuNaiThua.push({
                ma: r.code, soTien, tuoiNgay: t, duongDan: lienPhieu(r.code),
                moTa: `${kq.nhan}${kq.luc ? ` · ${kq.luc}` : ''} · ${fmtTien(soTien)}`,
            })
        }

        // Khách PHẢI gửi hàng lại, đã có mã vận đơn trả, vụ đã được chấp nhận → kiện đang về.
        // Trạm quay đã ghi "[Nhận hàng hoàn]" (09/10/2026) = đã nhận — chắc hơn dò tên video.
        const trk = maVanDonTra(notes)
        if (trk && canGuiHangLai(notes) && (r.status === 'approved' || r.status === 'refunded') && !notes.includes('[Nhận hàng hoàn]')) {
            choHoan.push({
                maVanDon: trk, soTien,
                dong: { ma: trk, tuoiNgay: t, duongDan: lienPhieu(r.code), moTa: `Hàng khách trả · ${r.code} · ${t} ngày` },
            })
        }
    }
    const cuTruoc = (a: { tuoiNgay: number }, b: { tuoiNgay: number }) => b.tuoiNgay - a.tuoiNgay
    chuaKhieuNai.sort(cuTruoc)
    khieuNaiThua.sort(cuTruoc)
    hangHuChoKhieuNai.sort(cuTruoc)
    choXacNhanBangChung.sort((a, b) => a.hetHan - b.hetHan)   // gần hạn nhất lên đầu
    return { chuaKhieuNai, khieuNaiThua, choHoan, hangHuChoKhieuNai, choXacNhanBangChung }
}

/** Đơn GIAO THẤT BẠI đã về shop mà hàng KHÔNG nguyên vẹn, chưa vào kho hư hỏng. Không có phiếu
 *  trả nên hệ thống không đọc được kết quả khiếu nại — xong thì chủ shop bấm nút ở dòng này. */
export function hangHuTuDonHuy(ds: DonHuyDaGiao[], homNay = new Date()): (DongViec & { soTien: number })[] {
    const ra: (DongViec & { soTien: number })[] = []
    for (const d of ds) {
        const hu = choKhieuNaiThang(d.internalNote)
        if (!hu) continue
        ra.push({
            ma: d.orderNumber, soTien: Number(d.total) || 0,
            tuoiNgay: d.shippedAt ? tuoi(d.shippedAt, homNay) : 0, duongDan: lienDon(d.orderNumber),
            moTa: `${hu.tinhTrang || 'Không nguyên vẹn'} · giao thất bại — khiếu nại với sàn / đơn vị vận chuyển`,
            nut: nutVaoKhoHu('don', d.orderNumber),
        })
    }
    return ra.sort((a, b) => b.tuoiNgay - a.tuoiNgay)
}

/** Đơn bị huỷ SAU KHI ĐVVC đã lấy hàng (shippedAt = pickup_done_time / collection_time / shipped_at)
 *  = giao thất bại / huỷ giữa đường → kiện quay về shop bằng chính mã vận đơn gửi đi. */
export function kienHoanTuDonHuy(ds: DonHuyDaGiao[], homNay = new Date()): KienHoan[] {
    const ra: KienHoan[] = []
    for (const d of ds) {
        const trk = String(d.trackingNumber || '').trim()
        if (trk.length < 6 || !d.shippedAt || String(d.internalNote || '').includes('[Nhận hàng hoàn]')) continue
        const t = tuoi(d.shippedAt, homNay)
        ra.push({
            maVanDon: trk, soTien: Number(d.total) || 0,
            dong: { ma: trk, tuoiNgay: t, duongDan: lienDon(d.orderNumber), moTa: `Giao thất bại · đơn ${d.orderNumber} · ${t} ngày` },
        })
    }
    return ra
}

/** Kiện nào CHƯA có video mở hàng hoàn. `tenVideo` đã viết HOA. Mã quá ngắn bỏ qua (dễ khớp nhầm). */
export function kienChuaNhan(cho: KienHoan[], tenVideo: string[]): KienHoan[] {
    const daGap = new Set<string>()
    const ra: KienHoan[] = []
    for (const k of cho) {
        const ma = k.maVanDon.toUpperCase()
        if (ma.length < 6 || daGap.has(ma)) continue
        daGap.add(ma)
        if (!tenVideo.some(t => t.includes(ma))) ra.push(k)
    }
    return ra.sort((a, b) => b.dong.tuoiNgay - a.dong.tuoiNgay)
}

/* ─── LỜI CỦA VIỆC «HÀNG HOÀN CHƯA NHẬN» THEO CÔNG TẮC DAO_PHIEU_HOAN_TIEN (05/12/2026) ───
 * Kiện chưa về có làm kho ghi dư hay không là tuỳ đường đảo nào đã chạy, mà đường đảo tuỳ công tắc. Câu cũ một chế độ
 * ("Kho đã được cộng lại lúc sàn hoàn tiền / huỷ đơn") SAI với hàng khách trả từ khi prod bật 'khi-hang-ve' (02/12/2026).
 * Đọc công tắc LÚC GỌI qua cheDoKhoTuBien — cùng cách services/onlineOrderReversal.isReversalStatus.
 *   · tắt: đơn sang TO_RETURN (khách yêu cầu trả) là đảo + cộng kho ngay; vụ 'refunded' / đơn huỷ cũng cộng.
 *   · 'cong-kho': TO_RETURN thôi đảo; sàn hoàn tiền TOÀN BỘ ⇒ đảo + cộng kho ngay (services/daoPhieuDonHoanTien).
 *   · 'khi-hang-ve': sàn hoàn tiền ⇒ huỷ phiếu, GIỮ COGS-, CHƯA cộng kho; trạm quay ghi hàng về NGUYÊN VẸN
 *     (POST /online-orders/returns/nhan-hang-hoan) mới cộng kho + đảo COGS-. Từ 05/12/2026 gồm cả vụ sàn báo 'refunded'
 *     lúc đơn gốc CÒN trong bảng (returnSync ⇒ daoDonSanDaHoanTien; trước đó cộng kho ngay, không theo công tắc).
 *     Vẫn cộng ngay:
 *       – đơn huỷ SAU khi ĐVVC đã lấy (CANCELLED ⇒ reverseOnlineOrderEffects) = kiện "giao thất bại";
 *       – đơn mang cờ đã trừ kho mà thẻ kho KHÔNG có dòng xuất 'ONLINE-<mã>' (lập phiếu hỏng giữa chừng — trạm quay
 *         cộng theo thẻ nên không cộng lại được) mà sàn hoàn tiền lúc đơn còn trong bảng (daoDonSanDaHoanTien để cách
 *         cũ). Lời nêu theo CƠ CHẾ «thẻ kho thiếu dòng Bán hàng online», không theo đường trừ: từ 05/12/2026 đổi trạng
 *         thái tay (PUT status) cũng ghi thẻ (lib/theKhoXuatDonSan), và đo prod thì đơn thiếu thẻ đều do lập phiếu hỏng;
 *       – vụ đã cộng TRƯỚC khi đổi: vụ TikTok 'refunded' còn đơn trong bảng trước 05/12/2026; vụ Shopee đảo lúc TO_RETURN
 *         khi công tắc còn tắt (trước 02/12/2026, đơn còn trong bảng). Vụ Shopee hoàn tiền từ 02/12 đi đường đảo theo tiền
 *         (chờ trạm quay), đơn Shopee đã dọn trước 02/12 được huỷ phiếu kèm dấu chờ trong lượt ghi thật 02/12 — nên lời
 *         chỉ nêu đích danh TikTok trước 05/12 và Shopee khách yêu cầu trả trước 02/12.
 * Đo prod 05/12/2026 (chỉ đọc): kiện hàng khách trả trong danh sách đều là TikTok, gần hết là vụ 'refunded' đã cộng kho
 * lúc hoàn (thẻ kho "Hoàn tiền TikTok - phiếu …"); đơn giao thất bại đều đã cộng lúc huỷ. Vụ Shopee chưa vào danh sách
 * này vì ghi chú luôn "Need return: Không" (shopee.ts đọc sai tên trường) — lời đã nêu sẵn trường hợp Shopee để khi sửa cờ
 * đó vẫn đúng. Đổi đường kho nào ở returnSync / onlineOrderReversal ⇒ mục [14]/[15] đỏ, sửa lời theo.
 * Chỉ đổi LỜI — luật đếm / mức gấp / danh sách ở lib/viecCanLam mục 6c giữ nguyên. Bộ kiểm: mục [14] check-don-hoan-tien. */
export function chiTietHangHoanChuaNhan(env: string | null | undefined = process.env.DAO_PHIEU_HOAN_TIEN): string {
    const cheDo = cheDoKhoTuBien(env)
    const kho = cheDo === 'khi-hang-ve'
        ? 'Đơn giao thất bại: kho đã cộng lại lúc huỷ — kiện chưa về là kho đang ghi dư. Vụ sàn đã hoàn tiền: phiếu bán đã huỷ, kho chỉ cộng khi trạm quay ghi hàng về nguyên vẹn. Vụ sàn chưa hoàn tiền: phiếu bán còn nguyên, kho chưa cộng. Riêng vụ lúc đơn còn trong danh sách đơn online mà TikTok hoàn tiền trước 05/12/2026, Shopee khách yêu cầu trả trước 02/12/2026, hoặc sàn hoàn tiền đơn mà thẻ kho thiếu dòng «Bán hàng online» của đơn: kho đã cộng sẵn — kiện chưa về là kho đang ghi dư.'
        : cheDo === 'cong-kho'
            ? 'Kho đã được cộng lại lúc sàn hoàn tiền / huỷ đơn — kiện chưa về là kho đang ghi dư (vụ khách trả mà sàn chưa hoàn tiền thì kho chưa cộng).'
            : 'Kho đã được cộng lại lúc khách yêu cầu trả / sàn hoàn tiền / huỷ đơn — kiện chưa về là kho đang ghi dư.'
    return `${kho} Kiện đã về thì quét ở trạm quay, quay video mở hàng (HOAN_<mã vận đơn>) và chọn tình trạng hàng là tự hết khỏi danh sách; quá lâu chưa về thì hỏi ĐVVC / khiếu nại sàn. Kiện TikTok / GHN / J&T có khi quét mã ngắn trên tem (GYY…, JNTMP…) nên không khớp — mở phiếu kiểm tay.`
}
