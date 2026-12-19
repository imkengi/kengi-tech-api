/**
 * NHỜ CLOUD RUN RA MỘT BẢN MỚI Y HỆT BẢN ĐANG CHẠY (19/12/2026) — lib/doiMay.ts dùng khi máy này bị Tino chặn.
 *
 * Cloud Run bật máy của bản mới xong rồi mới chuyển khách sang, máy cũ còn sống để làm nốt yêu cầu đang mở ⇒ không ai phải chờ, như một lần
 * deploy bình thường. Lệnh chỉ ghi hai trường nhãn client / clientVersion và bảo "cứ ra bản mới": ảnh, biến môi trường, RAM, số máy giữ
 * nguyên. Gọi bằng chính tài khoản mà dịch vụ đang chạy, không cần khoá nào.
 */
import { moTaLoi } from './gomLoi'

export interface KetQuaRaBan {
    /** 'xong' = khách đã sang bản mới (chiTiet = tên bản). 'ban-ron' = chưa tạo gì, lát nữa thử lại được. 'khong-duoc' = chưa tạo gì, thử nữa
     *  cũng vậy (không có quyền…). 'khong-len' = đã tạo, hoặc không rõ, mà bản mới chưa chạy được: khách vẫn ở bản cũ. */
    kq: 'xong' | 'ban-ron' | 'khong-duoc' | 'khong-len'
    chiTiet: string
}

const ngu = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Không bao giờ ném. Tham số chỉ để bộ kiểm trỏ sang máy chủ giả. */
export async function raBanMoi({ meta = 'http://metadata.google.internal', api = 'https://run.googleapis.com', hanMs = 90_000, hoiMs = 2_000 } = {}): Promise<KetQuaRaBan> {
    let khoa: string, duongDv: string
    try {
        const hoiMay = async (duong: string) => {
            const r = await fetch(`${meta}/computeMetadata/v1/instance/${duong}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) })
            if (!r.ok) throw new Error(`HTTP ${r.status}`)
            return (await r.text()).trim()
        }
        const [token, vung] = await Promise.all([hoiMay('service-accounts/default/token'), hoiMay('region')])
        khoa = JSON.parse(token).access_token
        const m = /^projects\/([^/]+)\/regions\/([^/]+)$/.exec(vung)
        if (!khoa || !m || !process.env.K_SERVICE) throw new Error('thiếu khoá, vùng hoặc tên dịch vụ')
        duongDv = `projects/${m[1]}/locations/${m[2]}/services/${process.env.K_SERVICE}`
    } catch (e) {
        return { kq: 'khong-duoc', chiTiet: `không hỏi được máy chủ thông tin của Google: ${moTaLoi(e)}` }
    }

    const goi = async (cach: 'PATCH' | 'GET', duong: string, than?: object) => {
        const r = await fetch(`${api}/v2/${duong}`, {
            method: cach, headers: { Authorization: `Bearer ${khoa}`, 'Content-Type': 'application/json' },
            body: than && JSON.stringify(than), signal: AbortSignal.timeout(20_000),
        })
        return { ma: r.status, d: await r.json().catch(() => ({})) as any }
    }
    const het = Date.now() + hanMs
    try {
        const r = await goi('PATCH', `${duongDv}?updateMask=client,clientVersion&forceNewRevision=true`, { client: 'kengi-tu-doi-may', clientVersion: new Date().toISOString() })
        if (r.ma !== 200) {
            const chiTiet = `Cloud Run trả HTTP ${r.ma}: ${String(r.d?.error?.message ?? '').slice(0, 300)}`
            return { kq: [400, 401, 403, 404].includes(r.ma) ? 'khong-duoc' : 'ban-ron', chiTiet }
        }
        let viec = r.d
        while (!viec.done) {
            if (Date.now() >= het) return { kq: 'khong-len', chiTiet: `chờ ${hanMs / 1000} giây bản mới chưa lên` }
            await ngu(hoiMs)
            const h = await goi('GET', viec.name).catch(() => null)   // hỏi hụt một lần thì hỏi lại
            if (h?.ma === 200) viec = h.d
        }
        if (viec.error) return { kq: 'khong-len', chiTiet: String(viec.error.message ?? viec.error.code).slice(0, 300) }
        return { kq: 'xong', chiTiet: String(viec.response?.latestReadyRevision ?? '').split('/').pop() || 'không rõ tên' }
    } catch (e) {
        return { kq: 'khong-len', chiTiet: `không rõ lệnh đã tới Cloud Run chưa: ${moTaLoi(e)}` }
    }
}
