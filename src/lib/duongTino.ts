/**
 * ĐƯỜNG TỪ MÁY NÀY TỚI TINO CÓ THÔNG KHÔNG (19/12/2026) — phần đo của lib/doiMay.ts. Chỉ bắt tay rồi đóng, không gửi gì.
 */
import net from 'net'
import tls from 'tls'
import { Resolver } from 'dns/promises'

export interface NoiToi { host: string; port: number; tls: boolean }

export interface KetQuaNoi {
    host: string
    thong: boolean
    ms: number
    /** Đứng ở bước nào: tìm địa chỉ → nối TCP → bắt tay TLS → xong */
    buoc: 'ten' | 'tcp' | 'tls' | 'xong'
    loi: string
    /** Chờ hết hạn mà không ai trả lời (tường lửa bỏ rơi gói) — khác với bị từ chối thẳng */
    hetHan: boolean
    /** Đồng hồ máy này chạy trễ hẳn (bị cắt CPU giữa chừng) ⇒ "hết hạn" không nói gì về đường mạng */
    tre: boolean
}

export type KetLuanDuong = 'thong' | 'chan' | 'khong-ro'

/** Nối thử một nơi. Không bao giờ ném. */
export function noiThu(n: NoiToi, hanMs: number): Promise<KetQuaNoi> {
    return new Promise(xong => {
        const tu = Date.now()
        let buoc: KetQuaNoi['buoc'] = net.isIP(n.host) ? 'tcp' : 'ten'
        let daXong = false
        const s: net.Socket = n.tls
            // Không gửi gì qua kết nối này nên không xét chứng chỉ: chỉ hỏi có nối tới được hay không
            ? tls.connect({ host: n.host, port: n.port, servername: net.isIP(n.host) ? undefined : n.host, rejectUnauthorized: false })
            : net.connect({ host: n.host, port: n.port })
        const ket = (thong: boolean, loi: string, hetHan = false) => {
            if (daXong) return
            daXong = true
            clearTimeout(hen)
            s.destroy()
            const ms = Date.now() - tu
            xong({ host: n.host, thong, ms, buoc: thong ? 'xong' : buoc, loi, hetHan, tre: hetHan && ms - hanMs > 1_500 })
        }
        const hen = setTimeout(() => ket(false, 'không ai trả lời', true), hanMs)
        s.on('lookup', (e: Error | null) => { if (!e) buoc = 'tcp' })
        s.on('connect', () => { if (n.tls) buoc = 'tls'; else ket(true, '') })
        s.on('secureConnect', () => ket(true, ''))
        s.on('error', (e: any) => {
            const ma = String(e?.code || e?.message || e).slice(0, 120)
            // Nối TCP xong rồi mới hỏng vì chứng chỉ / giao thức TLS: bên kia có trả lời ⇒ đường mạng vẫn thông
            ket(buoc === 'tls' && /^(ERR_SSL|ERR_TLS|EPROTO|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO)/.test(ma), ma, ma === 'ETIMEDOUT')
        })
    })
}

/** Cổng chuyển tiếp trên Tino mà lời gọi Shopee / Lazada đi qua. null = không dùng proxy. */
export function noiToiProxy(): NoiToi | null {
    try {
        const u = new URL(process.env.SHOPEE_FORWARD_PROXY || process.env.PLATFORM_FORWARD_PROXY || '')
        const coTls = u.protocol === 'https:'
        return { host: u.hostname, port: Number(u.port) || (coTls ? 443 : 80), tls: coTls }
    } catch { return null }
}

/** Nơi đối chứng: không nằm ở Tino, máy chủ vốn gọi hằng ngày. Một nơi thông là biết mạng và CPU của máy này vẫn chạy. */
const DOI_CHUNG: NoiToi[] = [
    { host: 'www.googleapis.com', port: 443, tls: true },
    { host: 'open-api.tiktokglobalshop.com', port: 443, tls: true },
]

export interface DuongRa { tino: KetQuaNoi; doiChung: KetQuaNoi[] }

export async function xemDuong(hanMs: number, toi = noiToiProxy(), doiChung = DOI_CHUNG): Promise<DuongRa> {
    if (!toi) throw new Error('chưa cấu hình proxy chuyển tiếp')
    const [tino, ...con] = await Promise.all([toi, ...doiChung].map(n => noiThu(n, hanMs)))
    return { tino: tino!, doiChung: con }
}

/**
 * 'chan' = RIÊNG đường tới Tino bị bỏ rơi. Nơi đối chứng cũng không tới (mạng / CPU của máy này có chuyện), không tìm ra địa chỉ, bị từ
 * chối thẳng (máy chủ web bên Tino đang tắt, đổi máy cũng thế) hay đồng hồ trễ ⇒ không kết luận.
 */
export function ketLuanDuong({ tino, doiChung }: DuongRa): KetLuanDuong {
    if (tino.thong) return 'thong'
    if (!tino.hetHan || tino.tre || tino.buoc === 'ten') return 'khong-ro'
    return doiChung.some(d => d.thong) ? 'chan' : 'khong-ro'
}

/** Địa chỉ máy này dùng để ra mạng (hỏi máy chủ tên miền của Google) — chỉ để ghi log. '' = không hỏi được. */
export async function ipRa(): Promise<string> {
    try {
        const r = new Resolver({ timeout: 1_500, tries: 1 })
        r.setServers(['216.239.32.10'])
        return (await r.resolveTxt('o-o.myaddr.l.google.com')).flat()[0] ?? ''
    } catch { return '' }
}
