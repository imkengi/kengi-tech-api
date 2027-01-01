/**
 * TỰ ĐỘNG ĐẨY HOÁ ĐƠN SANG MISA THEO GIỜ (chủ shop 20/10/2026: "đẩy hoá đơn, sẽ hiện theo ngày, cron tự động đẩy theo ngày giờ luôn")
 *
 * Thiết lập ở pushConfig.tuDong (services/misaPush.ts — CaiDatDay): bật, giờ chạy (giờ VN 'HH:MM'), phiếu của hôm qua / hôm nay,
 * chỉ phiếu Lấy HĐ. Nhịp ngoài /api/cron/tick gọi `nhipTuDongDayMisa` mỗi 5 phút. Mỗi cửa hàng, mỗi ngày MỘT lượt:
 *   1. tới giờ chưa, hôm nay chạy chưa (pushConfig.tuDongLan) — `denLuot`, hàm thuần có ca kiểm
 *   2. GIÀNH lượt bằng ghi so-rồi-ghi (capNhatCaiDat): Cloud Run nhiều bản máy, prod KHÔNG có Redis ⇒ loại trừ phải nằm trên dòng CSDL
 *   3. dựng kế hoạch như nút "Xem trước" rồi gửi mọi phiếu "Sẵn sàng" (guiDi) — y như bấm tay; phiếu đã đẩy tự đứng "Đã đẩy". Trừ bản ra lại mà
 *      bản cũ còn nằm bên MISA (banCuDaGui): gửi thêm là ghi bán hai lần ⇒ chừa lại cho kế toán, nói rõ trong ghi chú
 *   4. ghi kết quả vào tuDongLan — trang "Đẩy HĐ sang MISA" hiện "Lần tự đẩy gần nhất"
 * Lượt đang chạy mà treo quá 20 phút (bản máy chết giữa chừng) thì nhịp sau được giành lại. Phiếu đã gửi đã vào sổ MisaPushItem nên
 * chạy lại không gửi trùng.
 * MISA hỏng TẠM THỜI (MisaError.tamThoi: ngắt kết nối, báo bận) thì lượt đó là LƯỢT DỞ, 10 phút sau chạy lại, kể cả đã qua nửa đêm; tới giờ của
 * hôm sau mà vẫn dở thì lượt mới gánh luôn phiếu các ngày đó. Đóng lượt ngay lần hỏng đầu thì máy chủ MISA ngắt kết nối đúng giờ chạy là phiếu
 * cả ngày không lên. MISA trả lời rồi từ chối (sai tài khoản…) thì đóng luôn: chạy lại cũng vậy.
 *
 * org_refid băm từ CHUỖI SCHEMA: nhịp dùng Store.schema (registry), nút bấm tay dùng schema của phiên đăng nhập. Đo 20/10/2026 trên
 * HUTI: 23/23 phiếu đã đẩy khớp GUID băm bằng Store.schema (đối chứng sai một ký tự: 0/23) ⇒ hai đường ra cùng mã chứng từ.
 */
import { docCaiDat, docDanhMucMisa, lapKeHoach, guiDi, capNhatCaiDat, type CaiDatDay, type LanTuDong, type KetQuaGui } from '../services/misaPush'
import type { MisaCreds } from '../services/misa'

/** Lượt "đang chạy" quá lâu coi như bản máy đã chết giữa chừng */
export const TREO_MS = 20 * 60_000

/** MISA hỏng tạm thời ⇒ nghỉ bấy lâu rồi nhịp sau mới thử lại */
export const THU_LAI_SAU_MS = 10 * 60_000

/** Lượt dở mà bấy lâu không ai chạy tiếp (tắt tự đẩy, mấy tuần sau bật lại) thì bỏ — đừng tự lôi phiếu cũ ra đẩy */
export const BO_LUOT_DO_MS = 24 * 3600_000

/** 'YYYY-MM-DD' + 'HH:MM' giờ VN của một thời điểm */
export function gioVN(d: Date): { ngay: string; gio: string } {
    const s = new Date(d.getTime() + 7 * 3600_000).toISOString()
    return { ngay: s.slice(0, 10), gio: s.slice(11, 16) }
}

/** Lượt gần nhất CHƯA TỚI NƠI: MISA hỏng tạm thời (có thuLaiLuc) hoặc chưa báo xong. null = đã đóng hẳn */
function luotDo(cd: CaiDatDay, now: Date): LanTuDong | null {
    const lan = cd.tuDongLan
    if (!lan || (lan.xong && !lan.thuLaiLuc)) return null
    return now.getTime() - Date.parse(lan.batDau) >= BO_LUOT_DO_MS ? null : lan
}
const luotCua = (lan: LanTuDong): string => lan.luotCua || lan.ngay

/** Tới lượt tự đẩy chưa — HÀM THUẦN (scripts/check-misa-lien-ket.ts) */
export function denLuot(cd: CaiDatDay, now: Date): { duoc: boolean; lyDo: 'tat' | 'chua-den-gio' | 'da-chay' | 'cho-thu-lai' | 'dang-chay' | 'den-luot' } {
    if (!cd.tuDong.bat) return { duoc: false, lyDo: 'tat' }
    const { ngay, gio } = gioVN(now)
    const lan = cd.tuDongLan
    const dangDo = luotDo(cd, now)
    const conLuotHomNay = gio >= cd.tuDong.gio && !(lan && luotCua(lan) === ngay)
    if (dangDo) {
        if (!dangDo.xong && now.getTime() - Date.parse(dangDo.batDau) < TREO_MS) return { duoc: false, lyDo: 'dang-chay' }
        // Lượt hôm nay tới giờ thì chạy luôn, khỏi chờ hẹn. Trừ hao 1 phút: nhịp xê dịch vài giây là hẹn 10 phút thành 15
        if (!conLuotHomNay && now.getTime() + 60_000 < Date.parse(dangDo.thuLaiLuc || '')) return { duoc: false, lyDo: 'cho-thu-lai' }
        return { duoc: true, lyDo: 'den-luot' }
    }
    if (gio < cd.tuDong.gio) return { duoc: false, lyDo: 'chua-den-gio' }
    return conLuotHomNay ? { duoc: true, lyDo: 'den-luot' } : { duoc: false, lyDo: 'da-chay' }
}

/** Ngày bán của phiếu mà lượt ngày `ngay` phải đẩy: hôm đó hoặc hôm trước đó */
const ngayPhieuCua = (cd: CaiDatDay, ngay: string): string =>
    cd.tuDong.ngay === 'hom_nay' ? ngay : new Date(Date.parse(`${ngay}T00:00:00Z`) - 86400_000).toISOString().slice(0, 10)

/**
 * Lượt sắp chạy là lượt của ngày nào (`luotCua`), đẩy phiếu bán từ ngày nào (`phieuTu`) tới ngày nào (`ngay`), giờ VN — HÀM THUẦN.
 * Lượt dở thì làm NỐT đúng ngày phiếu của nó dù đã qua nửa đêm; tới giờ của hôm nay mà vẫn dở thì lượt hôm nay gánh luôn các ngày đó.
 */
export function khoangNgayPhieu(cd: CaiDatDay, now: Date): { luotCua: string; phieuTu: string; ngay: string; tu: Date; den: Date } {
    const { ngay: homNay, gio } = gioVN(now)
    const dangDo = luotDo(cd, now)
    const lamNot = !!dangDo && (luotCua(dangDo) === homNay || gio < cd.tuDong.gio)
    const cua = lamNot ? luotCua(dangDo!) : homNay
    const ngay = (lamNot && dangDo!.ngayPhieu) || ngayPhieuCua(cd, cua)
    const conThieuTu = dangDo ? dangDo.phieuTu || dangDo.ngayPhieu || ngayPhieuCua(cd, luotCua(dangDo)) : ngay
    const phieuTu = conThieuTu < ngay ? conThieuTu : ngay
    return { luotCua: cua, phieuTu, ngay, tu: new Date(`${phieuTu}T00:00:00+07:00`), den: new Date(`${ngay}T23:59:59.999+07:00`) }
}

function credsOf(cfg: any): MisaCreds {
    return {
        appId: String(cfg.appId || '').trim(),
        accessCode: String(cfg.accessCode || '').trim(),
        orgCompanyCode: String(cfg.orgCompanyCode || '').trim(),
        baseUrl: cfg.baseUrl ? String(cfg.baseUrl).trim() : undefined,
        clientId: cfg.clientId ? String(cfg.clientId).trim() : undefined,
        clientSecret: cfg.clientSecret ? String(cfg.clientSecret).trim() : undefined,
    }
}

/** Phụ thuộc gọi MISA — ca kiểm thay bằng bản giả */
export interface PhuThuocTuDong {
    docDanhMuc: typeof docDanhMucMisa
    lapKeHoach: typeof lapKeHoach
    guiDi: typeof guiDi
}
const THAT: PhuThuocTuDong = { docDanhMuc: docDanhMucMisa, lapKeHoach, guiDi }

/** Một cửa hàng. Trả chuỗi ngắn cho nhịp; '' = không có việc (chưa bật / chưa tới giờ / đã chạy / bản máy khác đang chạy) */
export async function tuDongDayMotCuaHang(sp: any, schema: string, now = new Date(), pt: PhuThuocTuDong = THAT): Promise<string> {
    const cfg = await sp.misaConfig.findUnique({ where: { id: 'default' } })
        .catch((e: any) => { if (/MisaConfig|does not exist/i.test(String(e?.message))) return null; throw e })
    if (!cfg || !denLuot(docCaiDat(cfg.pushConfig), now).duoc) return ''

    const { ngay } = gioVN(now)
    const batDau = now.toISOString()
    let kp = khoangNgayPhieu(docCaiDat(cfg.pushConfig), now)
    // GIÀNH lượt: xét lại "tới lượt" trên bản VỪA ĐỌC trong cùng lần ghi có điều kiện ⇒ hai bản máy không cùng chạy
    const gianh = await capNhatCaiDat(sp, cu => {
        if (!denLuot(cu, now).duoc) return null
        kp = khoangNgayPhieu(cu, now)
        const tuDongLan: LanTuDong = { ngay, batDau, xong: false, ngayPhieu: kp.ngay }
        if (kp.luotCua !== ngay) tuDongLan.luotCua = kp.luotCua
        if (kp.phieuTu !== kp.ngay) tuDongLan.phieuTu = kp.phieuTu
        // Làm nốt lượt dở thì đếm tiếp từ chỗ lần trước đã gửi được
        const truoc = cu.tuDongLan
        if (truoc && luotCua(truoc) === kp.luotCua) {
            for (const k of ['tong', 'sanSang', 'daGui', 'thieu'] as const) if (truoc[k] !== undefined) tuDongLan[k] = truoc[k]
        }
        return { ...cu, tuDongLan }
    })
    if (!gianh) return ''

    const lan: LanTuDong = { ...gianh.tuDongLan!, xong: true }
    const daGuiTruoc = lan.daGui || 0
    const dem: KetQuaGui = { daGui: 0, loi: [], xuLy: [] }
    try {
        const creds = credsOf(cfg)
        const dm = await pt.docDanhMuc(creds, schema)
        const kh = await pt.lapKeHoach(sp, creds, gianh, dm, {
            loai: 'banhang', tu: kp.tu, den: kp.den, schema, chiLayHoaDon: gianh.tuDong.chiLayHoaDon,
        })
        const sanSang = kh.dong.filter(d => d.trangThai === 'san_sang' && !d.banCuDaGui)
        const chuaLai = kh.dong.filter(d => d.trangThai === 'san_sang' && d.banCuDaGui).map(d => d.refNo)
        lan.tong = kh.dong.length
        lan.sanSang = daGuiTruoc + sanSang.length
        lan.thieu = kh.dem.thieu || 0
        lan.daGui = daGuiTruoc
        if (sanSang.length) {
            const kq = await pt.guiDi(sp, creds, 'banhang', sanSang, dem)
            lan.daGui = daGuiTruoc + kq.daGui
            lan.loi = kq.loi.length
            if (kq.loi.length) lan.ghiChu = kq.loi.slice(0, 3).map(l => `${l.refNo}: ${l.loi}`).join(' · ').slice(0, 300)
        } else if (kh.canhBaoChung.length) {
            lan.ghiChu = kh.canhBaoChung.join(' · ').slice(0, 300)
        }
        if (chuaLai.length) {
            const nhac = `${chuaLai.length} bản ra lại chưa tự gửi vì bản cũ còn nằm bên MISA: ${chuaLai.slice(0, 3).join(', ')}${chuaLai.length > 3 ? '…' : ''}`
            lan.ghiChu = [nhac, lan.ghiChu].filter(Boolean).join(' · ').slice(0, 300)
        }
        if (lan.phieuTu && !lan.ghiChu) lan.ghiChu = `Gồm cả phiếu từ ${lan.phieuTu.split('-').reverse().join('/')} — mấy hôm đó chưa gọi được MISA`
    } catch (e: any) {
        if (dem.daGui) lan.daGui = daGuiTruoc + dem.daGui   // đứt giữa chừng: các mẻ trước đó đã lên MISA
        lan.ghiChu = `Lỗi: ${String(e?.message || e).slice(0, 200)}`
        if (e?.tamThoi === true) {
            const hen = new Date(now.getTime() + THU_LAI_SAU_MS)
            lan.thuLaiLuc = hen.toISOString()
            lan.ghiChu += ` — Kengi tự thử lại từ ${gioVN(hen).gio}`
        }
    }
    lan.ketThuc = new Date().toISOString()
    // Chỉ đè kết quả của ĐÚNG lượt này; người dùng vừa lưu thiết lập giữa chừng thì capNhatCaiDat đọc lại, giữ thiết lập mới
    await capNhatCaiDat(sp, cu => (cu.tuDongLan?.batDau === batDau ? { ...cu, tuDongLan: lan } : null), 5)
    const tom = `${lan.daGui ?? 0}/${lan.sanSang ?? 0} phiếu${lan.loi ? `, ${lan.loi} lỗi` : ''}${lan.thieu ? `, ${lan.thieu} thiếu` : ''}`
    console.log(`[misa-tu-dong] ${schema} — phiếu ngày ${kp.phieuTu !== kp.ngay ? `${kp.phieuTu} → ` : ''}${kp.ngay}: ${tom}${lan.ghiChu ? ` — ${lan.ghiChu}` : ''}`)
    return tom
}

/** Nhịp ngoài: mọi cửa hàng đang hoạt động, TUẦN TỰ (pool prod nhỏ, đừng Promise.all) — routes/cronTick.ts gọi mỗi 5 phút */
export async function nhipTuDongDayMisa(): Promise<string> {
    const { registryPrisma, getStorePrisma } = await import('./prisma')
    const stores: any[] = await (registryPrisma as any).store.findMany({ where: { status: 'active' }, select: { schema: true, code: true } })
    const ra: string[] = []
    for (const s of stores) {
        try {
            const kq = await tuDongDayMotCuaHang(getStorePrisma(s.schema) as any, s.schema)
            if (kq) ra.push(`${s.code}:${kq}`)
        } catch (e: any) { ra.push(`${s.code}:loi ${String(e?.message || e).slice(0, 80)}`) }
    }
    return ra.join(' ') || 'khong-co-gi'
}
