/**
 * VNPT GIẢ CÓ TRẠNG THÁI — 02/01/2027, cho các bộ kiểm đường hoá đơn điện tử. Thay fetch toàn cục, mã VnptProvider thật vẫn chạy nguyên.
 *
 * Giữ đúng hai chuyện từng làm sổ ghi nhầm: VNPT cấp SỐ trước rồi mới xin mã và ký, nên báo lỗi mà tờ vẫn nằm lại bên họ; và lời đáp «thành công» có thể
 * tới trước khi tờ hỏng ở bước ký. Trùng Fkey thì từ chối, như VNPT. Mọi số, mã, tên đều bịa.
 */
import { HAN_VNPT } from '../src/services/einvoice/vnpt'

/** Chuyện xảy ra với MỘT lần gửi:
 *  - tot: xong ngay. dang-lam: báo thành công, hỏi lại lần đầu còn «tạo mới», lần hai mới xong.
 *  - khong-ma: báo lỗi, tờ nằm lại có số mà không có mã. hong-ky: báo THÀNH CÔNG kèm số và mã, rồi hỏng ở bước ký.
 *  - dut-tot, dut-hong: gửi tới nơi rồi đứt mạng, tờ bên kia tốt / không có mã. dut-truoc: đứt khi chưa tới nơi.
 *  - tu-choi: từ chối, không có tờ nào. loi-500: máy chủ họ hỏng, không có tờ nào. */
export type KichBan = 'tot' | 'dang-lam' | 'khong-ma' | 'hong-ky' | 'dut-tot' | 'dut-hong' | 'dut-truoc' | 'tu-choi' | 'loi-500'
export interface ToGia { fkey: string; so: string; ma: string; status: number; kyHieu: string; loai: 'ban' | 'dieu-chinh' | 'thay-the'; goc: string | null; loi?: [string, string]; conLam?: number; tien: number }

export const CAU_KHONG_MA = 'Không tạo được Mã của cơ quan thuế do không cấp được số'

export function vnptGia(o: { kichBan?: (fkey: string, lanGui: number) => KichBan | undefined; soDau?: number } = {}) {
    const to = new Map<string, ToGia>(), gui: string[] = [], hoi: string[] = [], email: string[] = []
    /** Hỏi tờ: 'dut' = đứt mạng, '500' = máy chủ họ hỏng. Bỏ trống = trả lời thật. */
    const che: { hoi?: 'dut' | '500'; dangNhap?: 'dut' } = {}
    let so = o.soDau ?? 100
    const maCua = (so: string) => `M2-26-GIA01-${so.padStart(11, '0')}`
    const dap = (than: unknown, status = 200) => new Response(typeof than === 'string' ? than : JSON.stringify(than), { status, headers: { 'Content-Type': 'application/json' } })
    const dut = (): never => { throw new TypeError('fetch failed (giả)') }
    ;(globalThis as any).fetch = async (url: any, init: any = {}) => {
        const duong = String(url).replace(/^https:\/\/[^/]+\/(admin-api|pos-api)\/api\/v1\/saas\//, '').replace(/\?.*/, ''), b = init.body ? JSON.parse(init.body) : {}
        if (duong === 'auth') return che.dangNhap ? dut() : dap({ err_code: '0', data: { access_token: 'gia', clientId: 'gia' } })
        if (duong === 'ca-config/findAll') return dap({ data: { datas: [{ actived: 1, flag_valid: 1, serial: 'GIA', serial_number: 'GIA', type: 'HSM' }] } })
        if (duong === 'posinvoice/send-email') { email.push(String(b.id ?? b.ids ?? '')); return dap({ err_code: '0' }) }
        if (duong === 'portal/get-pos-by-fkey') {
            const fkey = String(b.fkey), t = to.get(fkey)
            hoi.push(fkey)
            if (che.hoi === 'dut') return dut()
            if (che.hoi === '500') return dap('<html>502 Bad Gateway</html>', 502)
            if (t?.conLam !== undefined && t.conLam-- <= 0) { delete t.conLam; t.status = 1; t.ma = maCua(t.so) }
            return dap({ err_code: '0', data: t ? {
                id: `id-${t.so}`, status: t.status, statusSend: t.ma ? 1 : 0, sHDon: t.so.padStart(8, '0'), mCCQT: t.ma || null, kHHDon: t.kyHieu, errorCode: t.loi?.[0] ?? null, errorValue: t.loi?.[1] ?? null,
            } : null })
        }
        const ban = duong === 'posinvoice/create-and-publish', hd = ban ? b.HDons?.[0] : duong === 'invoice-adjustment/save-and-publish' ? b.HDon : null
        if (!hd) throw new Error(`VNPT giả chưa biết ${duong}`)
        const fkey = String(hd.Fkey)
        gui.push(fkey)
        if (to.has(fkey)) return dap({ err_code: '1', message: `Fkey ${fkey} đã được sử dụng` })
        const kb = o.kichBan?.(fkey, gui.length) ?? 'tot'
        if (kb === 'dut-truoc') return dut()
        if (kb === 'tu-choi') return dap({ err_code: '1', message: 'Chứng thư số không hợp lệ (giả)' })
        if (kb === 'loi-500') return dap({ err_code: '1', message: 'Lỗi máy chủ (giả)' }, 500)
        const t: ToGia = {
            fkey, so: String(++so), ma: '', status: 1, kyHieu: String(b.KHHDon), loai: ban ? 'ban' : b.TCHDon === 2 ? 'dieu-chinh' : 'thay-the', goc: ban ? null : String(b.Fkey), tien: Number(hd.TgTTTBSo) || 0,
        }
        to.set(fkey, t)
        if (kb === 'khong-ma' || kb === 'dut-hong') Object.assign(t, { status: 2, loi: ['E01', CAU_KHONG_MA] })
        else if (kb === 'hong-ky') Object.assign(t, { status: 2, ma: maCua(t.so), loi: ['E02', 'Ký hoá đơn lỗi (giả)'] })
        else if (kb === 'dang-lam') Object.assign(t, { status: 0, conLam: 1 })
        else t.ma = maCua(t.so)
        if (kb === 'dut-tot' || kb === 'dut-hong') return dut()
        if (kb === 'khong-ma') return dap({ err_code: '1', message: CAU_KHONG_MA }, 500)
        return dap({ err_code: '0', data: [{ SHDon: t.so.padStart(8, '0'), MCCQT: kb === 'dang-lam' ? '' : t.ma }] })
    }
    return {
        to, gui, hoi, email, che,
        /** Người của cửa hàng vào cổng VNPT bấm «Phát hành hóa đơn» cho tờ đang lỗi. */
        phatHanhLai: (fkey: string) => { const t = to.get(fkey)!; t.status = 1; t.ma ||= maCua(t.so); delete t.loi; return t },
        /** Tờ tốt có sẵn bên VNPT (chưa chắc đã có trong sổ). */
        them: (fkey: string, t: Partial<ToGia> & { so: string }) => { to.set(fkey, { fkey, ma: maCua(t.so), status: 1, kyHieu: '', loai: 'ban', goc: null, tien: 0, ...t }); return to.get(fkey)! },
    }
}

/** Rút các hạn chờ VNPT cho bộ kiểm chạy nhanh; trả hàm đặt lại như cũ. */
export function rutHanVnpt(): () => void {
    const goc = { ...HAN_VNPT }
    Object.assign(HAN_VNPT, { dangNhapMs: 300, goiMs: 300, phatHanhMs: 300, traLaiMs: 300, choTraLaiMs: 5, anHanMs: 10 })
    return () => { Object.assign(HAN_VNPT, goc) }
}
