import { registryPrisma, getStorePrisma, giuClient } from '../lib/prisma'
import { moTaLoi } from '../lib/gomLoi'
import { gomThieuTonThue, moTaThieuTonThue } from '../lib/gomThieuTonThue'
import type { PhieuThieuTon } from '../lib/gomThieuTonThue'
import { layHoaDonKhachShopee } from '../lib/hoaDonKhachShopee'
import {
    ensureEInvoiceTablesFor, getActiveConfig, parseConfigExtra,
    findInvoiceQueue, issueInvoiceForTransaction, docPhieuChoDuyet, docChotTonDem,
} from '../routes/einvoice'
import { mocQuetDem, chayLuotDem, demKetQua, moTaChamTran } from '../lib/maChanHoaDon'
import type { KetQuaXuatThat } from '../lib/maChanHoaDon'
import { laVnpt, soatToMoi } from '../services/einvoice/soatTo'
import { coHan, laLoiQuaHan } from '../lib/coHan'
import { TheoDoiLuot, taoLichDem } from '../lib/lichLuotDem'
import type { CuaHangDem, KetQuaCuaHang } from '../lib/lichLuotDem'

/**
 * HÀNG ĐỢI XUẤT HOÁ ĐƠN THEO NGÀY — yêu cầu cơ quan thuế: chỉ xuất hoá đơn khi
 * khách NHẬN HÀNG thành công.
 *
 * Mỗi tối 20h30 VN (13:30 UTC) chạy 1 lần: với từng store đã BẬT cờ
 * autoIssueOnDelivery (PUT /einvoice/queue/auto) và có cấu hình NCC hoá đơn:
 * gom các phiếu bán online mà đơn gốc đã giao xong trong 7 ngày gần nhất và
 * chưa có hoá đơn → xuất lần lượt qua NCC. Idempotent (đơn đã có HĐ bị bỏ qua),
 * lỗi hôm nay tự thử lại tối hôm sau.
 *
 * LƯỢT KẸT (18/12/2026): mọi bước chờ đều có hạn (lib/coHan) và lịch tự gỡ lượt đứng yên, chạy lại trong đêm, lần nào bỏ nhịp
 * cũng ghi log (lib/lichLuotDem — vì sao và luật ở đó). Thêm bước `await` mới vào lượt thì bọc `lam(...)`, đừng để trần.
 *
 * Đơn POS bán trực tiếp (khách nhận tại quầy) KHÔNG vào hàng đợi này — xuất
 * theo luồng thủ công/POS như cũ.
 */

const RUN_HOUR_UTC = 13   // 20h30 VN — sau giờ các sàn chốt trạng thái giao trong ngày
const RUN_MINUTE = 30
/* Cửa sổ quét, trần gọi nhà cung cấp, trần quét, bộ lọc phiếu đủ điều kiện, chốt tồn và TRÌNH TỰ cả lượt
 * dùng CHUNG với màn «Mã đang chặn hoá đơn» (lib/maChanHoaDon → chayLuotDem, GET /einvoice/ma-chan-hoa-don)
 * — đổi luật ở đó, đừng chép lại ở đây, kẻo màn hình nói một đằng mà đêm xuất một nẻo. */
/** Nghỉ sau MỖI lần gọi nhà cung cấp — nhẹ tay với API NCC hoá đơn. Phiếu không tới NCC thì không nghỉ. */
const NGHI_SAU_MOI_LAN_GOI_MS = 300

export interface HanLuotDem {
    /** Mỗi bước chờ ngoài phần xuất từng phiếu. Phải NGẮN hơn ngưỡng gỡ lượt kẹt của lịch (lichLuotDem › KET_MS). */
    buocMs: number
    /** Trọn một phiếu. Phải DÀI hơn tổng các hạn của đường VNPT bên trong (HAN_VNPT: đăng nhập, chứng thư, phát hành, tra Fkey,
     *  xem lại tờ vừa gửi, gửi email ≈ 11 phút) — đó mới là chỗ xử đúng lỗi VNPT; hạn này là chốt cuối cho bước không tự có hạn (CSDL…). */
    phieuMs: number
    /** Tạo tin báo trong app — việc phụ, không đáng giữ lượt lâu. */
    guiTinMs: number
    anHanMs?: number
}
export const HAN_LUOT_DEM: HanLuotDem = { buocMs: 15 * 60_000, phieuMs: 12 * 60_000, guiTinMs: 2 * 60_000 }

/* CẦU DAO: có hạn rồi thì mỗi phiếu treo vẫn tốn vài phút — VNPT chết hay CSDL đứt mà cứ đi tiếp là đốt cả đêm và ghi hàng trăm
 * bản ghi lỗi. Hỏng LIÊN TIẾP chừng này phiếu thì dừng cửa hàng đó, lịch chạy lại sau — lượt chạy lại bỏ qua các phiếu vừa hỏng
 * (`hongDemNay`), kẻo vài phiếu hỏng riêng ở đầu hàng đợi chặn mọi phiếu phía sau. */
const QUA_HAN_LIEN_TIEP_TOI_DA = 3
const HONG_LIEN_TIEP_TOI_DA = 10
/** Cuối lượt xem lại các tờ với VNPT (soatToMoi) tối đa chừng này, phải NGẮN hơn HAN_LUOT_DEM.buocMs. Tờ chưa kịp xem thì đêm sau. */
const XEM_LAI_TOI_DA_MS = 8 * 60_000
/** Phiếu lâu hơn chừng này thì ghi log từng bước (tối đa SO_DONG_PHIEU_CHAM dòng mỗi lượt). */
const PHIEU_CHAM_MS = 120_000
const SO_DONG_PHIEU_CHAM = 10

/** `prisma`, `o.nghiMs`, `o.han` truyền vào được chỉ để bộ soát (scripts/check-ma-chan-hoa-don.ts, check-luot-dem-ket.ts) chạy
 *  CHÍNH lượt đêm trên CSDL giả; cron luôn để mặc định. `o.luot`, `o.hongDemNay` = sổ của lịch (lib/lichLuotDem). */
export async function runQueueForStore(schema: string, storeName: string, prisma: any = getStorePrisma(schema),
    o: { nghiMs?: number; luot?: TheoDoiLuot; han?: HanLuotDem; hongDemNay?: Set<string> } = {}): Promise<KetQuaCuaHang> {
    const han = o.han ?? HAN_LUOT_DEM
    const anHan = { anHanMs: han.anHanMs }
    const theo = o.luot ?? new TheoDoiLuot(0, '')
    if (!o.luot) theo.moCuaHang(storeName)
    const lam = <T>(buoc: string, viec: (nhipTho: () => void) => Promise<T>) => theo.lam(buoc, han.buocMs, viec, anHan)

    await lam('kiểm bảng HĐĐT', () => ensureEInvoiceTablesFor(prisma, schema))

    // nemLoi: đọc cấu hình HỎNG không được hiểu là «chưa cấu hình» — bản cũ nuốt lỗi thành null rồi thoát im, mất cả đêm
    const config = await lam('đọc cấu hình HĐĐT', () => getActiveConfig(prisma, { nemLoi: true }))
    if (!config) return { ghiChu: 'chưa cấu hình HĐĐT' }
    const extra = parseConfigExtra(config)

    // HĐ đã xuất mà khách có khai HĐ công ty/hộ KD trên Shopee ⇒ điền sẵn + báo xuất thay thế (không tự xuất)
    try { await lam('soát HĐ đã xuất', () => soatHoaDonDaXuat(prisma, storeName)) } catch (e: any) { console.warn(`[EInvoiceQueue] ${storeName}: soát HĐ đã xuất hỏng —`, e?.message || e) }

    // Hai chế độ chạy song song:
    // 1) auto TOÀN CỤC (autoIssueOnDelivery): xuất mọi đơn giao xong từ mốc bật.
    // 2) đơn KHÁCH YÊU CẦU HĐ (vatBuyerInfo gắn trên phiếu): LUÔN tự xuất khi
    //    giao xong + gửi email — kể cả khi auto toàn cục tắt.
    // Mốc đủ điều kiện = ĐÚNG lúc bật nút, KHÔNG kẹp về 7 ngày (lý do ở mocQuetDem).
    // Quét từ mốc bật nút để gom hết tồn đọng, cũ trước, theo trang (tối đa TRAN_QUET_MOI_DEM phiếu). Trần
    // mỗi đêm là SỐ LẦN GỌI nhà cung cấp (TRAN_GOI_NCC_MOI_DEM): phiếu bị chặn vì thiếu tồn kho thuế không
    // gọi NCC nên không chiếm chỗ — trước 17/12/2026 chúng chiếm chỗ trong 300 phiếu đầu hàng đợi, phiếu mới
    // xuất được không bao giờ tới lượt. Auto tắt thì giữ cửa sổ 7 ngày cho nhánh khách-yêu-cầu-HĐ.
    const batDau = Date.now()
    const bayGio = new Date()
    const nghiMs = o.nghiMs ?? NGHI_SAU_MOI_LAN_GOI_MS
    const nghi = () => {
        theo.sang('nghỉ sau khi gọi nhà cung cấp')
        return nghiMs > 0 ? new Promise(r2 => setTimeout(r2, nghiMs)) : Promise.resolve()
    }
    const { autoFrom, autoFromMii, sweepFrom } = mocQuetDem(extra, bayGio)

    let issued = 0, failed = 0, mii = 0
    let quaHanLienTiep = 0, hongLienTiep = 0, soDongPhieuCham = 0, deLaiVuaHong = 0
    let loiKyHieu = ''      // năm trong ký hiệu sai: phiếu nào cũng không gửi được, chờ người đổi cấu hình
    const hongDemNay = o.hongDemNay ?? new Set<string>()
    const errors: string[] = [], lyDoMii: string[] = []
    /* Lỗi KHÔNG phải thiếu tồn (VNPT, mạng…) — dạng chữ, để bản gộp đếm "N lỗi khác". Thiếu tồn kho thuế thì
     * gom từ danh sách CÓ CẤU TRÚC của chốt tồn (dưới) — đo tối 16/08/2026: gần nửa số phiếu một đêm bị chặn mà chủ
     * shop chỉ thấy 3 dòng ví dụ, không biết phải nhập chứng từ cho mã nào. */
    const tatCaLoi: string[] = []
    const hoiShopee = { daHoi: 0, coKhai: 0, dungDuoc: 0, daGhi: 0, caNhanBiChe: 0, loi: [] as string[] }
    /** Số của các tờ VNPT đã cấp số mà chưa phát hành xong: phải có người vào cổng VNPT, nên báo riêng một tin. */
    const chuaPhatHanhXong = new Set<string>()

    const luot = await chayLuotDem<any>({
        docTrang: (offset, limit) => lam('đọc hàng đợi', () => findInvoiceQueue(prisma, { from: sweepFrom, to: bayGio, limit, offset, miiTu: autoFromMii })),
        docChotTon: ds => lam('đọc chốt tồn kho thuế', nhipTho => docChotTonDem(prisma, ds, nhipTho)),
        /* 12/11/2026 — thông tin HĐ CÓ MST gửi qua trang công khai kengi.vn/hoadon mang cờ choDuyet (routes/yeuCauHoaDon):
         * ai cầm mã đơn (in trên tem kiện) cũng gửi được form ⇒ KHÔNG tự xuất HĐĐT thật theo MST người lạ khai, kể cả khi
         * bật tự xuất toàn cục. Nhân viên xác minh rồi bấm Lưu ở hàng chờ HĐ (PUT …/buyer ghi lại vatBuyerInfo ⇒ mất cờ)
         * thì đêm sau mới xuất. Đọc cờ hỏng ⇒ để lại MỌI phiếu có vatBuyerInfo của đoạn đó — thà xuất muộn một đêm còn
         * hơn xuất HĐ thật cho người lạ. */
        docChoDuyet: ids => lam('đọc cờ chờ duyệt', () => docPhieuChoDuyet(prisma, ids)),
        khiChoDuyetHong: 'de-lai',
        dungSom: () => theo.daGo ? `lượt đã bị gỡ: ${theo.lyDoGo}`
            : loiKyHieu ? loiKyHieu
            : quaHanLienTiep >= QUA_HAN_LIEN_TIEP_TOI_DA ? `${quaHanLienTiep} phiếu liền không xong trong hạn (VNPT hoặc cơ sở dữ liệu không trả lời)`
            : hongLienTiep >= HONG_LIEN_TIEP_TOI_DA ? `${hongLienTiep} phiếu liền bị lỗi`
            : null,
        /* THÔNG TIN HĐ KHÁCH KHAI TRÊN SHOPEE (15/10/2026) — hỏi NGAY TRƯỚC khi xuất (Shopee không có push cho yêu cầu
         * hoá đơn): HĐ công ty/hộ KD có MST rõ ⇒ ghi lên phiếu ⇒ xuất đúng tên đơn vị/MST/email ngay lần đầu. Trước đây
         * phải bấm "Lấy từ Shopee" tay — quên là xuất thiếu MST, khách nhắn đòi, lại xuất thay thế (lib/hoaDonKhachShopee.ts).
         * Hỏi theo từng đoạn: lượt dừng vì đủ trần gọi thì các đoạn sau không tốn lượt hỏi Shopee. */
        truocKhiLoc: async (doan) => {
            const canHoi = doan.filter((r: any) => !r.hasBuyerInfo && /^ONLINE-SPE-/i.test(String(r.receiptNumber || '')))
            if (!canHoi.length) return
            try {
                const kq = await lam('hỏi Shopee thông tin HĐ', () => layHoaDonKhachShopee(prisma, canHoi, { ghi: true }))
                const da = new Set(kq.daGhiPhieu)
                for (const r of doan) if (da.has(r.id)) r.hasBuyerInfo = true
                hoiShopee.daHoi += kq.daHoi; hoiShopee.coKhai += kq.coKhai; hoiShopee.dungDuoc += kq.dungDuoc
                hoiShopee.daGhi += kq.daGhiPhieu.length; hoiShopee.caNhanBiChe += kq.caNhanBiChe
                hoiShopee.loi.push(...kq.loi)
            } catch (e: any) { console.warn(`[EInvoiceQueue] ${storeName}: hỏi thông tin HĐ Shopee hỏng —`, e?.message || e) }
        },
        xuat: async (r): Promise<KetQuaXuatThat> => {
            if (hongDemNay.has(String(r.id))) { deLaiVuaHong++; return { goiNcc: false, daPhatHanh: false } }
            const ma = String(r.receiptNumber || r.id)
            const phieu = theo.moPhieu(ma)
            const tuLuc = Date.now()
            try {
                const rs = await coHan(`phiếu ${ma}`, han.phieuMs, () => issueInvoiceForTransaction(prisma, r.id, {}, schema,
                    { thongBaoLe: false, buoc: phieu.buoc, conCan: phieu.conCan }), anHan)
                const lau = Date.now() - tuLuc
                if (lau >= PHIEU_CHAM_MS && soDongPhieuCham++ < SO_DONG_PHIEU_CHAM) {
                    console.warn(`[EInvoiceQueue] ${storeName}: phiếu ${ma} mất ${Math.round(lau / 1000)}s — ${theo.moTaPhieu()}`)
                }
                // Nhà cung cấp có trả lời (kể cả từ chối) là đường còn sống ⇒ đếm lại từ đầu
                if (rs.quaHan) { quaHanLienTiep++; hongLienTiep++; hongDemNay.add(String(r.id)) } else { quaHanLienTiep = 0; hongLienTiep = 0 }
                // Ký hiệu sai năm: chưa gửi, chưa ghi gì. Không đếm là phiếu hỏng; dungSom dừng cả lượt ngay sau phiếu này
                if (rs.kyHieuSaiNam) { loiKyHieu = rs.error || 'ký hiệu hoá đơn sai năm'; return { goiNcc: false, daPhatHanh: false } }
                // Đã có số (vừa có người xuất tay) ⇒ không gọi NCC
                if (rs.success && rs.skipped) return { goiNcc: false, daPhatHanh: false, daCoSo: true }
                if (rs.success) {
                    theo.daXuat = ++issued
                    await nghi()
                    return { goiNcc: true, daPhatHanh: true }
                }
                // Chốt tồn của chính đường xuất chặn (tồn đổi giữa lượt): KHÔNG gọi NCC, không tính trần, không phải lỗi
                if (rs.stockShort) {
                    if (!rs.thieu?.length) tatCaLoi.push(moTaLoi(rs.error))   // không kèm danh sách ⇒ dự phòng tách chữ
                    return { goiNcc: false, daPhatHanh: false, chan: true, thieu: rs.thieu || [] }
                }
                // Đơn Shopee MII chưa đủ điều kiện (đang khiếu nại trả hàng, chưa biết khách trả bao nhiêu…) — chừa lại, không phải lỗi
                if (rs.chanMii) {
                    mii++
                    if (lyDoMii.length < 3) lyDoMii.push(`${r.receiptNumber}: ${rs.lyDo || rs.error}`)
                    return { goiNcc: false, daPhatHanh: false }
                }
                theo.daHong = ++failed
                if (rs.invoiceNumber) chuaPhatHanhXong.add(String(rs.invoiceNumber))
                tatCaLoi.push(moTaLoi(rs.error))
                // Tờ có số đã có tin riêng nói đủ cách làm, tin tổng kết chỉ nhắc tên
                if (errors.length < 3) errors.push(`${r.receiptNumber}: ${rs.invoiceNumber ? `hoá đơn số ${rs.invoiceNumber} chưa phát hành xong` : rs.error}`)
                if (rs.goiNcc) await nghi()
                return { goiNcc: !!rs.goiNcc, daPhatHanh: false }
            } catch (e: any) {
                theo.daHong = ++failed
                hongLienTiep++
                hongDemNay.add(String(r.id))
                let loi = moTaLoi(e)
                if (laLoiQuaHan(e)) {
                    quaHanLienTiep++
                    phieu.bo()      // phiếu còn chạy ngầm: thôi ghi bước, và chưa tới NCC thì không được tới nữa (conCan)
                    loi = `quá ${e.giay} giây, kẹt ở bước «${theo.buoc}»`
                    console.warn(`[EInvoiceQueue] ${storeName}: BỎ phiếu ${ma} — ${loi} (${theo.moTaPhieu()}) — làm tiếp phiếu sau, phiếu này đêm sau thử lại`)
                }
                tatCaLoi.push(loi)
                if (errors.length < 3) errors.push(`${r.receiptNumber}: ${loi}`)
                await nghi()
                // Không biết lỗi nổ trước hay sau khi tới NCC ⇒ tính là ĐÃ GỌI (trần an toàn), không trừ tồn
                return { goiNcc: true, daPhatHanh: false }
            } finally {
                phieu.dong()
            }
        },
    }, { autoFrom, autoFromMii })

    /* XEM LẠI VỚI VNPT (02/01/2027): có tờ VNPT trả lời «thành công» rồi mới hỏng ở bước ký, sổ đã ghi «đã gửi» mà khách không dùng được. Lượt vừa dừng vì VNPT
     * không trả lời thì thôi, lần chạy lại xem. Hỏng ở bước này không làm hỏng lượt: tờ chưa xem được thì đêm sau. */
    if (!theo.daGo && !luot.dungSom && laVnpt(config.provider)) {
        const het = Date.now() + XEM_LAI_TOI_DA_MS
        try {
            const kq = await lam('xem lại tờ với VNPT', nhipTho => soatToMoi(prisma, config, bayGio, { nhipTho, tiep: () => { nhipTho(); return !theo.daGo && Date.now() < het } }))
            for (const k of kq) if (k.ketQua === 'chua-xong' && k.to.invoiceNumber) chuaPhatHanhXong.add(k.to.invoiceNumber)
            const so = (loai: string) => kq.filter(k => k.ketQua === loai || k.doi === loai).length
            if (kq.length) console.log(`[EInvoiceQueue] ${storeName}: xem lại ${kq.length} tờ với VNPT: chưa phát hành xong ${so('chua-xong')} (vừa hạ xuống lỗi ${so('thanh-loi')}), vừa ghi nhận xong ${so('thanh-xong')}, VNPT không có ${so('khong-co')}, chưa hỏi được ${so('khong-hoi-duoc')}`)
        } catch (e) { console.warn(`[EInvoiceQueue] ${storeName}: chưa xem lại được các tờ với VNPT — ${moTaLoi(e)}`) }
    }
    const giay = Math.round((Date.now() - batDau) / 1000)
    const dem = demKetQua(luot.ketQua)
    const soChan = dem.chan
    theo.sang('tổng kết')
    if (theo.daGo) {
        // Lượt mới đã (hoặc sắp) chạy lại cửa hàng này và tự báo tổng kết — lượt cũ chỉ để lại dấu vết trong log
        console.warn(`[EInvoiceQueue] ${storeName}: lượt này đã bị gỡ (${theo.lyDoGo}) — dừng ở đây, đã xuất ${issued}, lỗi ${failed}`)
        return {}
    }
    if (chuaPhatHanhXong.size) {
        await theo.lam('tạo tin chưa phát hành xong', han.guiTinMs, () => baoChuaPhatHanhXong(prisma, [...chuaPhatHanhXong]), anHan).catch(e =>
            console.warn(`[EInvoiceQueue] ${storeName}: chưa tạo được tin hoá đơn chưa phát hành xong — ${moTaLoi(e)}`))
    }
    const theoBuoc = theo.tongTheoBuoc()
    if (theoBuoc) console.log(`[EInvoiceQueue] ${storeName}: thời gian theo bước — ${theoBuoc}`)
    if (luot.soCoTraHang) console.log(`[EInvoiceQueue] ${storeName}: bỏ qua ${luot.soCoTraHang} đơn có trả hàng/hoàn tiền`)
    if (hoiShopee.daHoi || hoiShopee.loi.length) {
        console.log(`[EInvoiceQueue] ${storeName}: hỏi Shopee thông tin HĐ ${hoiShopee.daHoi} đơn → ${hoiShopee.coKhai} có khai, ` +
            `${hoiShopee.dungDuoc} HĐ công ty/hộ KD, ghi ${hoiShopee.daGhi} phiếu` +
            (hoiShopee.caNhanBiChe ? `, ${hoiShopee.caNhanBiChe} cá nhân bị Shopee che (bỏ)` : '') +
            (hoiShopee.loi.length ? ` | lỗi: ${hoiShopee.loi.slice(0, 2).join('; ')}` : ''))
    }
    if (luot.soDeLaiDocCoHong) {
        console.warn(`[EInvoiceQueue] ${storeName}: đọc cờ chờ duyệt hỏng — đêm nay để lại ${luot.soDeLaiDocCoHong} phiếu có thông tin người mua`)
    }
    const soChoDuyetThat = luot.soChoDuyet - luot.soDeLaiDocCoHong
    if (soChoDuyetThat > 0) console.log(`[EInvoiceQueue] ${storeName}: để lại ${soChoDuyetThat} phiếu thông tin HĐ có MST gửi qua kengi.vn/hoadon — chờ nhân viên duyệt`)
    if (loiKyHieu) {
        // Chạy lại trong đêm cũng vậy nên không xin chạy lại (chayLai): phải có người đổi ký hiệu
        const con = luot.soChuaToiLuot + 1
        console.warn(`[EInvoiceQueue] ${storeName}: DỪNG CẢ LƯỢT, xuất ${issued}, lỗi ${failed}, còn ${con} phiếu · ${giay}s | ${loiKyHieu}`)
        await theo.lam('tạo tin ký hiệu sai năm', han.guiTinMs, () => baoKyHieuSaiNam(prisma, loiKyHieu, issued, con), anHan).catch(e =>
            console.warn(`[EInvoiceQueue] ${storeName}: chưa tạo được tin ký hiệu sai năm — ${moTaLoi(e)}`))
        return { ghiChu: 'ký hiệu hoá đơn sai năm, dừng cả lượt' }
    }
    const cauTran = moTaChamTran(luot)
    const chayLai = luot.dungSom
    if (dem.kiem === 0) {
        // Đêm không có gì để xuất cũng phải có dòng này — im lặng thì không phân biệt được với «lượt không chạy»
        console.log(`[EInvoiceQueue] ${storeName}: quét ${luot.soQuet} phiếu, không phiếu nào đủ điều kiện xuất · ${giay}s`)
        if (cauTran) console.warn(`[EInvoiceQueue] ${storeName}: ${cauTran}`)
        return { chayLai }
    }

    /* Gộp theo MÃ HÀNG: hàng chục phiếu bị chặn co về vài mã cần mua chứng từ đầu vào — đó mới là việc chủ shop
     * làm được. Nguồn: danh sách thiếu CÓ CẤU TRÚC của từng phiếu bị chặn (chốt tồn trước khi xuất, hoặc chốt
     * của chính đường xuất — `thieu`); lỗi khác vẫn ở dạng chữ để đếm. */
    const phieuChan: PhieuThieuTon[] = luot.ketQua
        .filter(k => k.ketQua === 'chan' && k.thieu.length)
        .map(k => ({ thieu: k.thieu }))
    const gomLai = gomThieuTonThue([...phieuChan, ...tatCaLoi])
    const tomTat = moTaThieuTonThue(gomLai)
    // "xuất N, lỗi M" giữ nguyên chữ — bộ lọc log đo theo mẫu `xu.t [0-9]+, l.i [0-9]+` (memory einvoice-delivery-queue)
    console.log(`[EInvoiceQueue] ${storeName}: quét ${luot.soQuet} phiếu, xét ${dem.kiem} phiếu đủ điều kiện → ` +
        `gọi NCC ${luot.soLanGoiNcc} lần: xuất ${issued}, lỗi ${failed}` +
        (soChan ? `, chặn ${soChan} phiếu thiếu tồn kho thuế (không tính vào trần)` : '') +
        (mii ? `, chừa ${mii} phiếu Shopee MII (vd: ${lyDoMii.join('; ')})` : '') +
        (deLaiVuaHong ? `, để lại ${deLaiVuaHong} phiếu đã hỏng ở lượt trước trong đêm` : '') +
        ` · ${giay}s` +
        (chayLai ? ` | DỪNG SỚM: ${chayLai}, còn ${luot.soChuaToiLuot} phiếu chưa tới lượt` : '') +
        (tomTat ? ` | ${tomTat}` : '') +
        (errors.length ? ` | vd: ${errors.join('; ')}` : ''))
    if (cauTran) console.warn(`[EInvoiceQueue] ${storeName}: ${cauTran}`)
    // Thông báo tổng kết đêm (web + app Android đọc chung GET /notifications)
    if (issued > 0 || failed > 0 || soChan > 0 || mii > 0) {
        // MỘT tin + MỘT push cho cả đêm (06/10/2026) — thay cho push từng hoá đơn.
        const tin = await theo.lam('tạo tin tổng kết', han.guiTinMs, () => (prisma as any).notification.create({
            data: {
                type: 'einvoice',
                /* Phiếu bị chặn KHÔNG còn đếm là "lỗi" (17/12/2026): chúng không tới nhà cung cấp; việc cần làm là
                 * nhập chứng từ đầu vào — danh sách mã ở thân tin. "Lỗi" chỉ còn là lỗi thật (VNPT, mạng…). */
                title: `🧾 Tự động xuất hoá đơn: ${issued} thành công${failed ? `, ${failed} lỗi` : ''}`
                    + (soChan ? `, ${soChan} chờ chứng từ đầu vào` : ''),
                /* Câu trần đặt TRƯỚC danh sách mã: tin bị cắt ở 500 ký tự thì mất đuôi danh sách ("…và N mã nữa"),
                 * không mất lời báo lượt đã dừng giữa chừng. Ví dụ lỗi chỉ còn là lỗi thật nên luôn kèm. */
                message: (`Lượt 20:30 xét ${dem.kiem} phiếu đủ điều kiện.`
                    + (chayLai ? ` Lượt dừng giữa chừng: ${chayLai} — còn ${luot.soChuaToiLuot} phiếu chưa tới lượt, hệ thống tự chạy lại.` : '')
                    + (cauTran ? ` ${cauTran}` : '')
                    + (mii ? ` ${mii} đơn Shopee MII chưa xuất được, vd ${lyDoMii[0]}.` : '')
                    + (tomTat ? ` ${tomTat}` : '')
                    + (errors.length ? ` · Lỗi: ${errors.join('; ')}` : '')).slice(0, 500),
            },
        }), anHan).catch(() => null) as any
        if (tin) {
            const { sendPushToStore } = await import('../routes/notifications')
            sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
        }
    }
    return { chayLai }
}

/* HĐ ĐÃ XUẤT (30 ngày) không MST mà khách có khai HĐ công ty/hộ KD trên Shopee — khai sau khi xuất, hoặc xuất trước khi có bước
 * tự lấy (đo 15/10: Kengi Tools đơn SPE-260922P2CABRFF) ⇒ ghi thông tin lên phiếu (nút "🔁 Xuất HĐ thay thế với thông tin này" ở
 * chi tiết đơn tự điền sẵn) + MỘT thông báo. KHÔNG tự xuất thay thế — HĐ thay thế là chứng từ với cơ quan thuế, chủ shop bấm. */
async function soatHoaDonDaXuat(prisma: any, storeName: string): Promise<void> {
    const ds: any[] = await prisma.$queryRawUnsafe(
        `SELECT DISTINCT t.id, t."receiptNumber" FROM "Transaction" t JOIN "EInvoice" e ON e."transactionId" = t.id
         WHERE t."receiptNumber" LIKE 'ONLINE-SPE-%' AND t."vatBuyerInfo" IS NULL
           AND e.status IN ('ISSUING','issued','SIGNED','SENT') AND coalesce(e."buyerTaxCode", '') = ''
           AND coalesce(e."issuedAt", e."createdAt") >= now() - interval '30 days'
         LIMIT 500`)
    if (!ds.length) return
    const kq = await layHoaDonKhachShopee(prisma, ds, { ghi: true })
    console.log(`[EInvoiceQueue] ${storeName}: soát ${kq.daHoi} HĐ đã xuất không MST → ${kq.dungDuoc} khách có khai HĐ công ty/hộ KD, ` +
        `điền sẵn ${kq.daGhiDon.length}` + (kq.loi.length ? ` | lỗi: ${kq.loi.slice(0, 2).join('; ')}` : ''))
    if (!kq.daGhiDon.length) return
    const tin = await prisma.notification.create({
        data: {
            type: 'einvoice',
            title: `🧾 ${kq.daGhiDon.length} đơn Shopee khách yêu cầu HĐ công ty — cần xuất HĐ thay thế`,
            message: (`Hoá đơn đã xuất KHÔNG có MST trong khi khách khai HĐ công ty/hộ kinh doanh trên Shopee. Thông tin đã điền sẵn — ` +
                `mở chi tiết đơn, bấm "Xuất HĐ thay thế với thông tin này": ${kq.daGhiDon.slice(0, 10).join(', ')}` +
                `${kq.daGhiDon.length > 10 ? ` …(+${kq.daGhiDon.length - 10})` : ''}`).slice(0, 500),
        },
    }).catch(() => null)
    if (tin) {
        const { sendPushToStore } = await import('../routes/notifications')
        sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
    }
}

/** Lượt đêm dừng vì năm trong ký hiệu sai: MỘT tin cho cả đêm. Máy khởi động lại trong đêm thì lượt chạy bù cũng dừng ở đây (cờ «đêm nay đã chạy» nằm trong
 *  RAM), nên dò tin cùng tiêu đề đã có trong 12 giờ qua trước khi tạo thêm. Tối hôm sau chưa đổi thì báo lại. */
const TIN_KY_HIEU_SAI_NAM = '⚠️ Chưa xuất hoá đơn: ký hiệu sai năm'
async function baoKyHieuSaiNam(prisma: any, loi: string, daXuat: number, con: number): Promise<void> {
    const daBao = await prisma.notification.findFirst({
        where: { type: 'einvoice', title: TIN_KY_HIEU_SAI_NAM, createdAt: { gte: new Date(Date.now() - 12 * 3600_000) } }, select: { id: true },
    }).catch(() => null)      // đọc hỏng: thà báo thừa một tin còn hơn không báo
    if (daBao) return
    const tin = await prisma.notification.create({
        data: {
            type: 'einvoice', title: TIN_KY_HIEU_SAI_NAM,
            message: (`Lượt tự xuất đêm nay đã dừng${daXuat ? ` sau khi xuất ${daXuat} hoá đơn` : ''}, còn ${con} phiếu. ${loi} `
                + 'Đổi xong, các phiếu này xuất ở Hàng đợi hoặc để 20:30 tối mai tự xuất.').slice(0, 500),
        },
    })
    const { sendPushToStore } = await import('../routes/notifications')
    sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
}

/** Tờ VNPT đã cấp số mà chưa phát hành xong: chỉ người vào cổng VNPT mới gỡ được, nên đêm nào còn thì báo. Chạy lại trong cùng đêm mà vẫn đúng các tờ đó thì thôi. */
async function baoChuaPhatHanhXong(prisma: any, so: string[]): Promise<void> {
    so.sort((a, b) => Number(a) - Number(b))
    const title = `⚠️ ${so.length} hoá đơn VNPT chưa phát hành xong`
    const message = (`Số ${so.slice(0, 20).join(', ')}${so.length > 20 ? ` và ${so.length - 20} tờ nữa` : ''}: VNPT đã cấp số nhưng chưa phát hành xong, khách chưa dùng được. `
        + 'Vào cổng VNPT, lọc «Phát hành lỗi», phát hành lại đúng các tờ này. Xong bấm «Thử lại» trên hoá đơn, hoặc để 20:30 tối mai Kengi tự ghi nhận.').slice(0, 500)
    const daBao = await prisma.notification.findFirst({
        where: { type: 'einvoice', title, message, createdAt: { gte: new Date(Date.now() - 12 * 3600_000) } }, select: { id: true },
    }).catch(() => null)      // đọc hỏng: thà báo thừa một tin còn hơn không báo
    if (daBao) return
    const tin = await prisma.notification.create({ data: { type: 'einvoice', title, message } })
    const { sendPushToStore } = await import('../routes/notifications')
    sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
}

/** Hết số lần chạy lại trong đêm mà vẫn chưa xong: báo chủ shop — log thì không ai mở ra xem. */
async function baoLuotChuaXong(ch: CuaHangDem, lyDo: string, soLan: number): Promise<void> {
    const prisma = getStorePrisma(ch.schema) as any
    const tin = await coHan('tạo tin lượt chưa xong', HAN_LUOT_DEM.guiTinMs, () => prisma.notification.create({
        data: {
            type: 'einvoice',
            title: '⚠️ Tự động xuất hoá đơn đêm nay chưa xong',
            message: (`Lượt 20:30 đã chạy lại ${soLan} lần mà vẫn dừng giữa chừng: ${lyDo}. `
                + 'Phiếu chưa xuất vẫn nằm trong hàng đợi, tối mai hệ thống tự chạy tiếp.').slice(0, 500),
        },
    })) as any
    const { sendPushToStore } = await import('../routes/notifications')
    sendPushToStore(prisma, tin.title, tin.message, { id: tin.id, type: 'einvoice' }).catch(() => { })
}

/* "Từ 13:30 UTC trở đi trong ngày" chứ không phải "đúng khung 13:3x": trước đây so sánh === giờ nên Fatal lúc 13:39 là hết
 * cửa thử lại. Mọi nhịp 10' còn chưa-chạy-đêm-nay đều chạy bù được, kể cả máy khởi động lại giữa tối. */
export const denGioXuatDem = (nay: Date): boolean => nay.getUTCHours() > RUN_HOUR_UTC
    || (nay.getUTCHours() === RUN_HOUR_UTC && nay.getUTCMinutes() >= RUN_MINUTE)

const lich = taoLichDem({
    ten: '[EInvoiceQueue]',
    docCuaHang: () => registryPrisma.store.findMany({
        where: { status: 'active', hasOnlineChannels: true } as any,
    }) as Promise<any[]>,
    async chay(ch, luot, hongDemNay) {
        // Giữ client suốt lượt (119 phiếu × 300ms + gọi VNPT có thể vượt 10 phút) — xem giuClient().
        const nhaClient = giuClient(ch.schema)
        try { return await runQueueForStore(ch.schema, ch.name, undefined, { luot, hongDemNay }) } finally { nhaClient() }
    },
    denGio: denGioXuatDem,
    // Schema cửa hàng thiếu bảng/cột HĐĐT ⇒ cửa hàng không dùng tính năng này
    loiBoQua: (e: any) => String(e?.message || '').includes('does not exist'),
    khiHetLan: baoLuotChuaXong,
})

let timer: NodeJS.Timeout | null = null

export function startEInvoiceQueueCron(): void {
    if (timer) return
    console.log(`🧾 E-invoice queue cron started (daily ${RUN_HOUR_UTC}:${RUN_MINUTE} UTC = 20:30 VN)`)
    // Nhịp 10 phút: tới giờ + chưa chạy đêm nay → chạy; đang chạy → ghi log bước đang làm, gỡ nếu kẹt. Máy khởi động lại giữa
    // ngày không sao — issueInvoiceForTransaction idempotent.
    timer = setInterval(() => {
        try { lich.nhip() } catch (e) { console.error('[EInvoiceQueue] nhịp lịch lỗi:', moTaLoi(e)) }
    }, 10 * 60_000)
}

export function stopEInvoiceQueueCron(): void {
    if (timer) { clearInterval(timer); timer = null }
}
