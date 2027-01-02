/* ═════════════════════════════════════════════════════════════════════════
 *  BỘ CANH WEBHOOK KIOTVIET — TỰ BẬT LẠI + BÁO CHỦ SHOP KHI TIN KIOTVIET IM (16/09/2026, làm lại 02/01/2027)
 *
 *  Chủ shop 16/09: "xem thử webhook có thay đổi gì không sao không cập nhật".
 *  Lần thứ BA cùng một bệnh (15/08, 21/08, 16/09): KiotViet tự tắt webhook
 *  (`isActive=false`) → hoá đơn ngừng về mà không ai hay, cho tới khi chủ shop
 *  nhìn thấy sổ thiếu.
 *
 *  Đo 16/09: 07:35 KiotViet dội ~144 webhook → Cloud Run nhân 1 → 3 bản → kết nối
 *  DB 18 → 49/50 suốt 5 phút → 07:38:30 hai request đọc KiotVietConfig hỏng
 *  ("Too many database connections") → mã cũ nuốt lỗi thành null → trả 403 →
 *  KiotViet tắt NGAY đúng hai webhook đó (invoice.update, customer.update).
 *  Hoá đơn ngừng về 7,5 giờ. Gốc đã vá ở routes/kiotviet.ts (đọc hỏng → 503) và
 *  lib/prisma.ts (trần kết nối) — bộ canh này là LƯỚI AN TOÀN cho lần sau.
 *
 *  LẦN THỨ TƯ (31/12/2026 14:54 → 02/01/2027 07:59): tin hoá đơn, tồn kho, đặt hàng
 *  im 41 giờ, tin khách và hàng hoá vẫn về; Kengi trả 200 cho mọi tin nhận được. Bộ
 *  canh KHÔNG ghi một dòng nào: nó chạy bằng setInterval (Cloud Run hãm CPU khi không
 *  có yêu cầu, log đầy "lượt quét hỏng P1001"), và nó chỉ chữa đúng một ca — webhook
 *  của Kengi bị tắt. Ba webhook lúc đó không ở ca ấy. Chủ shop tự bấm đăng ký lại lúc
 *  07:59 mới có tin. Chủ shop 02/01: "ok sửa luôn đi" — nay:
 *   • chạy theo NHỊP NGOÀI: /api/cron/tick phút 3, 13, 23… mở yêu cầu riêng
 *     POST /api/cron/canh-webhook-kv (có CPU suốt lượt); khoá CSDL ⇒ cả dịch vụ một lượt.
 *   • ĐO chứ không đoán tin im: tin hoá đơn về lần cuối lúc L mà KiotViet đã có hoá đơn
 *     TẠO sau L ≥ 20 phút ⇒ tin không tới. Không có hoá đơn mới (đêm) thì im là bình thường.
 *   • chữa từng tình trạng: webhook Kengi bị tắt ⇒ tạo lại (như cũ); webhook Kengi biến
 *     mất mà Kengi mới nhận loại đó ⇒ tạo lại; webhook Kengi đang bật mà im có bằng chứng
 *     ⇒ tạo lại MỘT lần mỗi sự cố (kèm tồn kho / đặt hàng nếu cũng im từ trước đó).
 *   • BÁO chủ shop (chuông + điện thoại): tin dính hoá đơn có chuông; mỗi sự cố báo một
 *     lần, sau một giờ vẫn im báo thêm một lần, về lại thì báo "đã về lại".
 *
 *  KHÔNG đụng webhook trỏ hệ thống khác (n8n) — quyết định của chủ shop (03/09/2026);
 *  bị chuyển đi thì chỉ BÁO. KHÔNG tự đồng bộ bù hoá đơn: chủ shop giữ quyền tự bấm các
 *  thao tác đổ dữ liệu vào sổ — tin báo chỉ đường bấm và khoảng ngày cần bù.
 * ═════════════════════════════════════════════════════════════════════════ */
import registryPrisma, { getStorePrisma } from '../lib/prisma'
import { KV, kvDate, type KiotVietCreds } from '../services/kiotviet'
import { moTaLoi } from '../lib/gomLoi'
import { giuKhoaViec } from '../lib/khoaViecNen'
import { kichYeuCauRieng, tuGoiDuoc } from '../lib/yeuCauRieng'
import { TIEU_DE_CANH_KV, nhomTinCanhKiotViet } from '../lib/tinCanhKiotViet'

export const DUONG_KENGI = '/api/kiotviet/webhook/'
/** Sáu loại Kengi đăng ký (routes/kiotviet.ts WEBHOOK_TYPES). Hoá đơn đứng đầu: nó quyết tiêu đề và thứ tự câu trong tin báo. */
export const LOAI_TIN = ['invoice.update', 'stock.update', 'product.update', 'customer.update', 'order.update', 'pricebook.update'] as const
const NHAN: Record<string, string> = {
    'invoice.update': 'hoá đơn', 'stock.update': 'tồn kho', 'product.update': 'hàng hoá',
    'customer.update': 'khách hàng', 'order.update': 'đặt hàng', 'pricebook.update': 'bảng giá',
}
const nhan = (t: string) => NHAN[t] || t

const PHUT = 60_000, GIO = 60 * PHUT, NGAY = 24 * GIO
export const NGUONG = {
    /** KiotViet có hoá đơn tạo quá ngần này mà chưa có tin ⇒ tin không tới (bình thường tin về sau vài giây) */
    choGiao: 20 * PHUT,
    /** Chênh đồng hồ KiotViet ↔ máy chủ: hoá đơn tạo sát lúc nhận tin cuối không tính là bằng chứng */
    lechDongHo: 5 * PHUT,
    /** Tin hoá đơn mới về trong ngần này ⇒ đường tin còn sống, khỏi hỏi KiotViet */
    imToiThieu: 30 * PHUT,
    /** Tin hoá đơn im quá ngần này thì thôi soi: đã báo từ lâu, hoặc cửa hàng đã đổi cách dùng */
    xetImToiDa: 14 * NGAY,
    /** Webhook Kengi biến mất: chỉ tạo lại khi Kengi còn nhận loại đó trong ngần này */
    dungGanDayTaoLai: 30 * NGAY,
    /** Webhook bị chuyển sang hệ thống khác: chỉ báo khi Kengi còn nhận loại đó trong ngần này */
    dungGanDayDoiHuong: 7 * NGAY,
    /** Tin báo KHÔNG dính hoá đơn (đã tự bật lại loại khác) cách nhau ít nhất ngần này */
    gianBaoNhe: 6 * GIO,
    /** Đã tự đăng ký lại mà ngần này sau vẫn có hoá đơn mới không tin ⇒ báo thêm một lần */
    choVanIm: 60 * PHUT,
} as const
/** Một trang hoá đơn KiotViet (tối đa của họ) — chỉ cần biết CÓ hoá đơn mới hay không, không duyệt hết. */
const TRANG_SOAT = 100
/** `details` của dòng nhật ký bộ canh = dấu này + JSON trạng thái báo. Trang Admin › KiotViet JSON.parse `details` để vẽ bảng
 *  theo loại dữ liệu — chuỗi mở đầu bằng dấu này parse hỏng nên trang bỏ qua, không vẽ rác. */
const DAU_TRANG_THAI = 'CANH_WEBHOOK_KV '
const KHOA = 'kiotviet-canh-webhook'

type TinhTrang = 'kengi-bat' | 'kengi-tat' | 'thieu' | 'he-khac'
/** im = Kengi đang bật mà có bằng chứng tin không tới · van-im = đã tự đăng ký lại mà vẫn im · tat = KiotViet tắt webhook Kengi ·
 *  mat = webhook Kengi biến mất · doi-huong = loại đó nay trỏ hệ thống khác */
export type VanDe = 'im' | 'van-im' | 'tat' | 'mat' | 'doi-huong'

export interface KetQuaCanh {
    cuaHang: string
    webhook: Array<{ type: string; isActive: boolean; cuaKengi: boolean }>
    /** Loại đã xoá-tạo lại / tạo (chạy thử: loại SẼ làm) */
    batLai: string[]
    loi: string[]
    /** Lần cuối Kengi nhận tin từng loại (ISO) */
    tinCuoi?: Record<string, string | null>
    /** Hoá đơn KiotViet tạo sau tin hoá đơn cuối mà chưa có tin — mẫu tối đa 3 */
    bangChung?: { so: number; du: boolean; mau: Array<{ ma: string; luc: string }> }
    /** Tiêu đề tin đã báo (chạy thử: nguyên câu SẼ báo) */
    thongBao?: string[]
}

export interface PhuThuoc {
    kv: {
        listWebhooks: (c: KiotVietCreds) => Promise<any>
        deleteWebhook: (c: KiotVietCreds, id: any) => Promise<any>
        createWebhook: (c: KiotVietCreds, type: string, url: string, moTa: string) => Promise<any>
        invoices: (c: KiotVietCreds, params: Record<string, any>, opts?: any) => Promise<{ items: any[] }>
    }
    bayGio: () => Date
    /** Bắn push — mặc định routes/notifications.sendPushToStore (nó tự lọc người theo quyền của tin) */
    guiDay: (sp: any, title: string, body: string, extra: Record<string, any>) => Promise<unknown>
}

function phuThuocThat(): PhuThuoc {
    return {
        kv: KV as any,
        bayGio: () => new Date(),
        guiDay: async (sp, title, body, extra) => (await import('../routes/notifications')).sendPushToStore(sp, title, body, extra),
    }
}

const ngayGioVN = (d: Date) => d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' })
const ngayVN = (d: Date) => d.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' })

/**
 * Giờ KiotViet → Date. KiotViet trả giờ VIỆT NAM không kèm múi ("2027-01-02T08:02:41.3730000"): gắn +07:00 để đọc đúng ở mọi máy
 * (máy chủ đặt TZ=Asia/Ho_Chi_Minh nhưng bộ kiểm chạy cả TZ=UTC). Phần lẻ giây cắt còn 3 chữ số. Có múi sẵn thì giữ. Hỏng ⇒ null.
 */
export function gioKiotViet(v: unknown): Date | null {
    if (v == null || v === '') return null
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v
    let s = String(v).trim().replace(/(\.\d{3})\d+/, '$1')
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(s)) s += '+07:00'
    const d = new Date(s)
    return isNaN(d.getTime()) ? null : d
}

const laCuaKengi = (w: any) => String(w?.url || '').includes(DUONG_KENGI)
const hostCua = (url: unknown) => { try { return new URL(String(url || '')).host } catch { return '' } }

/** Đọc trạng thái báo trong `details` một dòng nhật ký bộ canh. Không phải dòng của bộ canh mới ⇒ null. */
export function docTrangThai(details: unknown): { bao: Record<string, { van: VanDe; chuaChac: boolean }>; veLai: string[]; imTaoLai: boolean } | null {
    if (typeof details !== 'string' || !details.startsWith(DAU_TRANG_THAI)) return null
    try {
        const j = JSON.parse(details.slice(DAU_TRANG_THAI.length))
        return {
            bao: j?.bao && typeof j.bao === 'object' && !Array.isArray(j.bao) ? j.bao : {},
            veLai: Array.isArray(j?.veLai) ? j.veLai.map(String) : [],
            imTaoLai: j?.imTaoLai === true,
        }
    } catch { return null }
}

interface DauBao {
    /** Lần báo gần nhất về từng loại */
    baoCuoi: Record<string, { luc: Date; van: VanDe; chuaChac: boolean }>
    /** Lần báo "đã về lại" gần nhất của từng loại */
    veLaiCuoi: Record<string, Date>
    /** Lần gần nhất bộ canh có gửi thông báo (bất kỳ) */
    tinCuoi: Date | null
    /** Lần gần nhất bộ canh tự đăng ký lại vì tin hoá đơn im (kể cả khi ghi thông báo lần đó hỏng) */
    imTaoLaiCuoi: Date | null
}

/** Lần cuối Kengi nhận tin từng loại: dòng nhật ký webhook (handleWebhook ghi mọi tin nhận được, entity = '<loại>.<mã cửa hàng KV>'). */
async function lanCuoiNhan(sp: any, now: Date): Promise<Record<string, Date | null>> {
    const L: Record<string, Date | null> = {}
    const tu = new Date(now.getTime() - NGUONG.dungGanDayTaoLai)
    // Tuần tự, không Promise.all: client cửa hàng chỉ một kết nối (lib/prisma)
    for (const t of LOAI_TIN) {
        const r = await sp.kiotVietSyncLog.findFirst({
            where: { mode: 'webhook', entity: { startsWith: t }, startedAt: { gte: tu } },
            orderBy: { startedAt: 'desc' }, select: { startedAt: true },
        })
        L[t] = r?.startedAt ? new Date(r.startedAt) : null
    }
    return L
}

async function docDauBao(sp: any, now: Date): Promise<DauBao> {
    const rows: any[] = await sp.kiotVietSyncLog.findMany({
        where: { entity: 'webhook-watchdog', startedAt: { gte: new Date(now.getTime() - NGUONG.xetImToiDa) } },
        orderBy: { startedAt: 'desc' }, take: 300, select: { startedAt: true, details: true },
    })
    const kq: DauBao = { baoCuoi: {}, veLaiCuoi: {}, tinCuoi: null, imTaoLaiCuoi: null }
    for (const r of rows || []) {                  // mới → cũ: gặp trước là gần nhất
        const tt = docTrangThai(r?.details)
        if (!tt) continue
        const luc = new Date(r.startedAt)
        if (!kq.tinCuoi && (Object.keys(tt.bao).length || tt.veLai.length)) kq.tinCuoi = luc
        if (!kq.imTaoLaiCuoi && tt.imTaoLai) kq.imTaoLaiCuoi = luc
        for (const [t, b] of Object.entries(tt.bao)) {
            if (!kq.baoCuoi[t]) kq.baoCuoi[t] = { luc, van: (b as any)?.van, chuaChac: !!(b as any)?.chuaChac }
        }
        for (const t of tt.veLai) if (!kq.veLaiCuoi[t]) kq.veLaiCuoi[t] = luc
    }
    return kq
}

/** Ghi một thông báo (chuông) + push. Ghi CSDL hỏng ⇒ false (chưa đánh dấu đã báo, lượt sau báo lại). Push là phụ: chờ tối đa
 *  10 giây cho kịp đi trong lúc yêu cầu còn mở (đóng yêu cầu là Cloud Run cắt CPU), hỏng cũng không sao. */
async function ghiThongBao(sp: any, title: string, message: string, dep: PhuThuoc): Promise<boolean> {
    let tin: any
    try {
        tin = await sp.notification.create({ data: { type: 'warning', title, message } })
    } catch (e) {
        console.error(`[KiotViet canh] ghi thông báo hỏng: ${moTaLoi(e)}`)
        return false
    }
    const nhom = nhomTinCanhKiotViet(title) || 'he_thong'
    let hen: NodeJS.Timeout | undefined
    await Promise.race([
        (async () => dep.guiDay(sp, title, message, { id: tin?.id, type: 'warning', nhom }))().catch(() => { }),
        new Promise<void>(xong => { hen = setTimeout(xong, 10_000) }),
    ])
    if (hen) clearTimeout(hen)
    return true
}

/**
 * Soát MỘT cửa hàng. `chayThu` ⇒ chỉ báo cáo (không xoá/tạo, không thông báo, không ghi nhật ký). `thuMoc` (chỉ chạy thử) ⇒ giả
 * như tin hoá đơn về lần cuối lúc đó — để đo trên dữ liệu thật xem bằng chứng "KiotViet có hoá đơn mới" ra đúng không.
 */
export async function canhMotCuaHang(a: {
    code: string; sp: any; cfg: any; myUrl: string; chayThu: boolean; thuMoc?: Date | null; dep: PhuThuoc
}): Promise<KetQuaCanh> {
    const { code, sp, cfg, myUrl, chayThu, dep } = a
    const now = dep.bayGio()
    const nowMs = now.getTime()
    const dong: KetQuaCanh = { cuaHang: code, webhook: [], batLai: [], loi: [], tinCuoi: {}, thongBao: [] }
    const creds: KiotVietCreds = {
        clientId: String(cfg.clientId || '').trim(),
        clientSecret: String(cfg.clientSecret || '').trim(),
        retailer: String(cfg.retailer || '').trim(),
    }

    let hienCo: any[]
    try {
        hienCo = (await dep.kv.listWebhooks(creds))?.data || []
    } catch (e) {
        dong.loi.push(`không đọc được danh sách webhook từ KiotViet: ${moTaLoi(e)}`)
        return dong
    }
    dong.webhook = hienCo.map((w: any) => ({ type: String(w?.type), isActive: !!w?.isActive, cuaKengi: laCuaKengi(w) }))

    /* ĐỌC HỎNG ≠ KHÔNG CÓ: không đọc được nhật ký thì không biết loại nào im, cũng không biết đã báo chưa ⇒ thôi lượt này — đừng
     * tạo lại bừa hay báo trùng. CSDL hỏng thì chính cửa nhận webhook cũng đang hỏng; lượt sau (10 phút) làm tiếp. */
    let L: Record<string, Date | null>
    let dau: DauBao
    try {
        L = await lanCuoiNhan(sp, now)
        dau = await docDauBao(sp, now)
    } catch (e) {
        dong.loi.push(`không đọc được nhật ký đồng bộ: ${moTaLoi(e)}`)
        return dong
    }
    if (chayThu && a.thuMoc) L['invoice.update'] = a.thuMoc
    for (const t of LOAI_TIN) dong.tinCuoi![t] = L[t] ? L[t]!.toISOString() : null

    const tinhTrang = (t: string): { tt: TinhTrang; w: any } => {
        const cung = hienCo.filter((w: any) => String(w?.type) === t)
        const k = cung.find(laCuaKengi)
        if (k) return { tt: k.isActive ? 'kengi-bat' : 'kengi-tat', w: k }
        if (cung.length) return { tt: 'he-khac', w: cung[0] }
        return { tt: 'thieu', w: null }
    }
    /* Loại mà Kengi đang đồng bộ. Tắt đồng bộ loại nào thì cửa nhận webhook `continue` KHÔNG ghi nhật ký ⇒ "lần cuối nhận" đứng yên
     * mà chẳng có gì hỏng — không được coi là im. syncInvoices mặc định TẮT (schema), hai cờ kia mặc định BẬT. */
    const dungLoai = (t: string) => t === 'invoice.update' ? cfg.syncInvoices === true
        : (t === 'stock.update' || t === 'product.update') ? cfg.syncProducts !== false
            : t === 'customer.update' ? cfg.syncCustomers !== false
                : true

    /* ── BẰNG CHỨNG TIN HOÁ ĐƠN IM ── lọc theo ngày bán (đường lọc lượt đồng bộ tay dùng, đã đo chạy đúng), rồi tự soát ngày TẠO:
     * hoá đơn sửa / đơn sàn có ngày bán cũ hơn ngày tạo — lọt thì chỉ thiếu bằng chứng, không báo oan. */
    const Linv = L['invoice.update']
    const bangChung: Array<{ luc: Date; ma: string }> = []
    let bcDu = true
    if (dungLoai('invoice.update') && tinhTrang('invoice.update').tt === 'kengi-bat' && Linv) {
        const imMs = nowMs - Linv.getTime()
        const tu = new Date(Linv.getTime() + NGUONG.lechDongHo)
        const den = new Date(nowMs - NGUONG.choGiao)
        if (imMs >= NGUONG.imToiThieu && imMs <= NGUONG.xetImToiDa && den > tu) {
            try {
                const r = await dep.kv.invoices(creds, { includePayment: false, fromPurchaseDate: kvDate(tu) },
                    { pageSize: TRANG_SOAT, maxPages: 1, delayMs: 0 })
                const ds = Array.isArray(r?.items) ? r.items : []
                bcDu = ds.length < TRANG_SOAT
                for (const iv of ds) {
                    const luc = gioKiotViet(iv?.createdDate) ?? gioKiotViet(iv?.purchaseDate)
                    if (luc && luc >= tu && luc <= den) bangChung.push({ luc, ma: String(iv?.code || '').slice(0, 40) })
                }
                bangChung.sort((x, y) => x.luc.getTime() - y.luc.getTime())
            } catch (e) {
                dong.loi.push(`không đọc được hoá đơn KiotViet để soát tin im: ${moTaLoi(e)}`)
            }
        }
    }
    dong.bangChung = { so: bangChung.length, du: bcDu, mau: bangChung.slice(0, 3).map(b => ({ ma: b.ma, luc: b.luc.toISOString() })) }

    /* ── QUYẾT TỪNG LOẠI ── một SỰ CỐ = một loại + lần cuối nhận tin loại đó. Đã có lần báo về loại này SAU lần nhận cuối ⇒ cùng sự
     * cố, đã báo rồi (tin im thì "lần nhận cuối" đứng yên suốt sự cố). Nhận được tin mới sau lần báo ⇒ sự cố cũ đã qua. */
    const moi: Record<string, { van: VanDe; chuaChac: boolean; host?: string; dangTat?: boolean }> = {}
    const lam: Array<{ t: string; cu: any | null }> = []         // cu = webhook phải xoá trước (KiotViet chỉ cho một mỗi loại); null = tạo mới
    const lamDoIm: string[] = []                                   // phần của `lam` vì tin hoá đơn im có bằng chứng
    const veLai: string[] = []
    for (const t of LOAI_TIN) {
        const { tt, w } = tinhTrang(t)
        const Lt = L[t]
        const bc = dau.baoCuoi[t]
        const daBaoSuCoNay = !!bc && (!Lt || Lt.getTime() <= bc.luc.getTime())
        if (tt === 'kengi-tat') {
            lam.push({ t, cu: w })                                  // như bản cũ: lượt nào thấy tắt cũng bật lại
            if (!daBaoSuCoNay) moi[t] = { van: 'tat', chuaChac: false }
        } else if (tt === 'thieu') {
            if (dungLoai(t) && Lt && nowMs - Lt.getTime() <= NGUONG.dungGanDayTaoLai) {
                lam.push({ t, cu: null })
                if (!daBaoSuCoNay) moi[t] = { van: 'mat', chuaChac: false }
            }
        } else if (tt === 'he-khac') {
            // KHÔNG giành lại (chủ shop 03/09/2026) — chỉ báo, và chỉ khi Kengi mới nhận loại này gần đây (vừa bị chuyển đi)
            if (dungLoai(t) && Lt && nowMs - Lt.getTime() <= NGUONG.dungGanDayDoiHuong && !daBaoSuCoNay) {
                moi[t] = { van: 'doi-huong', chuaChac: true, host: hostCua(w?.url), dangTat: !w?.isActive }
            }
        } else if (t === 'invoice.update' && bangChung.length) {
            if (!daBaoSuCoNay) {
                moi[t] = { van: 'im', chuaChac: true }
                /* Tạo lại MỘT lần mỗi sự cố: lần trước đã tạo lại mà ghi thông báo hỏng thì lượt này chỉ báo. */
                if (!(dau.imTaoLaiCuoi && Lt && dau.imTaoLaiCuoi.getTime() >= Lt.getTime())) {
                    lam.push({ t, cu: w })
                    lamDoIm.push(t)
                }
            } else if (bc!.van === 'im' && nowMs - bc!.luc.getTime() >= NGUONG.choVanIm
                && bangChung.some(b => b.luc.getTime() > bc!.luc.getTime() + NGUONG.lechDongHo)) {
                moi[t] = { van: 'van-im', chuaChac: true }
            }
        } else if (bc?.chuaChac && Lt && Lt.getTime() > bc.luc.getTime()
            && !(dau.veLaiCuoi[t] && dau.veLaiCuoi[t].getTime() >= bc.luc.getTime())) {
            veLai.push(t)                                           // từng báo chưa chắc chữa được, nay đã nhận tin sau lần báo
        }
    }
    /* Tin hoá đơn im có bằng chứng: tồn kho / đặt hàng cùng im từ TRƯỚC hoá đơn đầu tiên lỡ tin thì tạo lại luôn — 31/12 ba loại
     * tắt cùng lúc. Loại còn nhận tin sau đó thì để nguyên (tạo lại là hở vài giây không nhận tin). */
    if (lamDoIm.includes('invoice.update')) {
        const dauBC = bangChung[0].luc.getTime()
        for (const t of ['stock.update', 'order.update']) {
            const { tt, w } = tinhTrang(t)
            const Lt = L[t]
            if (tt === 'kengi-bat' && dungLoai(t) && (!Lt || Lt.getTime() < dauBC - NGUONG.lechDongHo)) {
                lam.push({ t, cu: w })
                lamDoIm.push(t)
            }
        }
    }

    /* ── LÀM ── xoá rồi tạo (KiotViet không có API bật lại, và không cho hai webhook cùng loại). Xoá xong mà tạo hỏng ⇒ loại đó
     * thành "thiếu", lượt sau tạo tiếp. */
    const daLam: string[] = []
    const loiLam: Record<string, string> = {}
    if (!chayThu) {
        for (const h of lam) {
            try {
                if (h.cu?.id != null) await dep.kv.deleteWebhook(creds, h.cu.id)
                await dep.kv.createWebhook(creds, h.t, myUrl, `Kengi ${code}`)
                daLam.push(h.t)
            } catch (e) {
                loiLam[h.t] = moTaLoi(e).slice(0, 250)
                dong.loi.push(`${h.t}: ${loiLam[h.t]}`)
                if (moi[h.t]) moi[h.t].chuaChac = true
            }
        }
    }
    dong.batLai = chayThu ? lam.map(h => `${h.t} (sẽ ${h.cu ? 'xoá rồi tạo lại' : 'tạo'})`) : daLam

    /* ── SOẠN TIN ── */
    const gio = ngayGioVN
    const xong = (t: string) => chayThu || daLam.includes(t)
    // Đúng chữ trên trang Admin › KiotViet (web admin/KiotVietTab.tsx). Nút đăng ký chỉ hiện khi có loại bị tắt / thiếu — đúng ca chữa hỏng.
    const MUC_WEBHOOK = 'Admin › KiotViet, mục «Webhook — tự nhận biến động»'
    const NUT_DANG_KY = `anh vào ${MUC_WEBHOOK} bấm «Đăng ký loại còn trống»`
    const cau: string[] = []
    for (const t of LOAI_TIN) {
        const v = moi[t]
        if (!v) continue
        const loi = loiLam[t] || 'lỗi không rõ'
        if (v.van === 'im') {
            const b0 = bangChung[0]
            cau.push(`Từ ${gio(Linv!)} Kengi chưa nhận được tin hoá đơn nào từ KiotViet, trong khi KiotViet đã có `
                + `${bcDu ? '' : 'ít nhất '}${bangChung.length} hoá đơn mới (${bcDu ? 'sớm nhất' : 'ví dụ'} ${b0.ma || 'không rõ mã'} lúc ${gio(b0.luc)}).`)
            const duoc = lamDoIm.filter(xong), hong = lamDoIm.filter(k => !xong(k))
            if (duoc.length) cau.push(`Kengi đã tự đăng ký lại đường tin ${duoc.map(nhan).join(', ')} lúc ${gio(now)}.`)
            else if (!lamDoIm.length && dau.imTaoLaiCuoi) cau.push(`Kengi đã tự đăng ký lại đường tin hoá đơn lúc ${gio(dau.imTaoLaiCuoi)}.`)
            if (hong.length) cau.push(`Đăng ký lại đường tin ${hong.map(nhan).join(', ')} không được (${loiLam[hong[0]] || 'lỗi không rõ'}) — ${NUT_DANG_KY}.`)
        } else if (v.van === 'van-im') {
            const bc = dau.baoCuoi[t]!
            const sau = bangChung.filter(b => b.luc.getTime() > bc.luc.getTime() + NGUONG.lechDongHo)
            const dauCau = dau.imTaoLaiCuoi ? `Kengi đã tự đăng ký lại đường tin hoá đơn lúc ${gio(dau.imTaoLaiCuoi)}` : `Từ lần báo lúc ${gio(bc.luc)}`
            cau.push(`${dauCau} mà KiotViet vẫn chưa gửi tin: ${bcDu ? '' : 'ít nhất '}`
                + `${sau.length} hoá đơn tạo sau đó chưa có tin (${bcDu ? 'sớm nhất' : 'ví dụ'} ${sau[0].ma || 'không rõ mã'} lúc ${gio(sau[0].luc)}). `
                + `Đường tin vẫn đang bật nên Kengi không tự làm gì thêm — anh nhờ KiotViet kiểm tra webhook của cửa hàng.`)
        } else if (v.van === 'tat') {
            cau.push(xong(t) ? `KiotViet đã tự tắt đường tin ${nhan(t)} — Kengi đã bật lại lúc ${gio(now)}.`
                : `KiotViet đã tự tắt đường tin ${nhan(t)} mà Kengi bật lại không được (${loi}) — ${NUT_DANG_KY}.`)
        } else if (v.van === 'mat') {
            cau.push(xong(t) ? `Đường tin ${nhan(t)} không còn trong KiotViet — Kengi đã đăng ký lại lúc ${gio(now)}.`
                : `Đường tin ${nhan(t)} không còn trong KiotViet mà Kengi đăng ký lại không được (${loi}) — ${NUT_DANG_KY}.`)
        } else if (v.van === 'doi-huong') {
            cau.push(`Đường tin ${nhan(t)} đang trỏ sang hệ thống khác (${v.host || 'không rõ địa chỉ'}${v.dangTat ? ', đang tắt' : ''}) nên Kengi `
                + `không nhận từ ${gio(L[t]!)}. Kengi không tự giành lại; muốn Kengi nhận thì anh vào ${MUC_WEBHOOK} bấm `
                + `«Thay thế tất cả về Kengi».`)
        }
    }
    const vInv = moi['invoice.update']?.van
    if (vInv && vInv !== 'van-im') {
        // Hoá đơn lọc theo NGÀY CHỨNG TỪ, mà đơn sàn tạo trước vài ngày mới hoàn thành (trạng thái 3 → 1) ⇒ lùi thêm 14 ngày
        const tuNgay = Linv ? ngayVN(new Date(Linv.getTime() - 14 * NGAY)) : '(14 ngày trước)'
        cau.push(`Hoá đơn trong lúc ngừng chưa vào Kengi: Admin › KiotViet, mục «Đồng bộ theo khoảng ngày», chọn Hoá đơn bán, `
            + `từ ngày ${tuNgay} tới hôm nay, bấm «Chạy thử (không ghi)» xem số rồi «Ghi thật».`)
    }
    if (moi['stock.update'] || lamDoIm.includes('stock.update')) {
        cau.push('Tồn kho trong lúc ngừng có thể lệch: đồng bộ Hàng hoá ở Admin › KiotViet, mục «Đồng bộ theo khoảng ngày».')
    }
    const noiDung = cau.join(' ')
    const loaiMoi = Object.keys(moi)
    const dinhHoaDon = !!moi['invoice.update']
    const tieuDe = vInv === 'van-im' ? TIEU_DE_CANH_KV.vanIm : dinhHoaDon ? TIEU_DE_CANH_KV.hoaDon : TIEU_DE_CANH_KV.trucTrac
    // Tin không dính hoá đơn (đã tự chữa) thì thưa: KiotViet tắt đi tắt lại cả ngày cũng chỉ một tin mỗi 6 giờ
    const chanNhe = loaiMoi.length > 0 && !dinhHoaDon && !!dau.tinCuoi && nowMs - dau.tinCuoi.getTime() < NGUONG.gianBaoNhe
    const guiBao = loaiMoi.length > 0 && !chanNhe
    const Lmoi = veLai.map(t => L[t]!.getTime())
    const cauVeLai = veLai.length
        ? `Kengi đã nhận lại tin ${veLai.map(nhan).join(', ')} từ KiotViet (tin mới nhất lúc ${gio(new Date(Math.max(...Lmoi)))}).`
        + (veLai.includes('invoice.update') ? ' Hoá đơn trong lúc ngừng mà chưa đồng bộ bù thì anh làm theo thông báo trước.' : '')
        : ''

    if (chayThu) {
        if (guiBao) dong.thongBao!.push(`(chạy thử) ${tieuDe}: ${noiDung}`)
        else if (chanNhe) dong.thongBao!.push(`(chạy thử — không báo vì đã báo trong 6 giờ qua) ${tieuDe}: ${noiDung}`)
        if (veLai.length) dong.thongBao!.push(`(chạy thử) ${TIEU_DE_CANH_KV.veLai}: ${cauVeLai}`)
        return dong
    }

    /* ── BÁO + GHI NHẬT KÝ ── chỉ đánh dấu "đã báo" khi thông báo ghi được; dòng nhật ký hiện ở "Lịch sử đồng bộ" của Admin › KiotViet. */
    const daGui: { bao: Record<string, { van: VanDe; chuaChac: boolean }>; veLai: string[]; imTaoLai?: boolean } = { bao: {}, veLai: [] }
    if (lamDoIm.length) daGui.imTaoLai = true
    if (guiBao && await ghiThongBao(sp, tieuDe, noiDung, dep)) {
        for (const t of loaiMoi) daGui.bao[t] = { van: moi[t].van, chuaChac: moi[t].chuaChac }
        dong.thongBao!.push(tieuDe)
    }
    if (veLai.length && await ghiThongBao(sp, TIEU_DE_CANH_KV.veLai, cauVeLai, dep)) {
        daGui.veLai = veLai
        dong.thongBao!.push(TIEU_DE_CANH_KV.veLai)
    }
    const nLoi = Object.keys(loiLam).length
    if (lam.length || Object.keys(daGui.bao).length || daGui.veLai.length) {
        const phan: string[] = []
        if (Object.keys(daGui.bao).length) phan.push(`Đã báo chủ shop «${tieuDe}»: ${noiDung}`)
        else if (loaiMoi.length) phan.push(`${noiDung} (${chanNhe ? 'Chưa báo chủ shop: đã có thông báo trong 6 giờ qua.' : 'Ghi thông báo hỏng, lượt sau báo lại.'})`)
        else if (daLam.length) phan.push(`Đã bật lại đường tin ${daLam.map(nhan).join(', ')} lúc ${gio(now)} (sự cố này đã báo trước đó).`)
        if (nLoi && !loaiMoi.length) phan.push(`Lỗi: ${Object.entries(loiLam).map(([t, e]) => `${t}: ${e}`).join(' | ')}`)
        if (daGui.veLai.length) phan.push(`Đã báo «${TIEU_DE_CANH_KV.veLai}»: ${cauVeLai}`)
        const note = phan.join('\n')
        await sp.kiotVietSyncLog.create({
            data: {
                entity: 'webhook-watchdog', mode: 'cron',
                status: nLoi ? (daLam.length ? 'partial' : 'failed') : 'success',
                fetched: lam.length, created: 0, updated: daLam.length, skipped: 0, failed: nLoi,
                errors: note.slice(0, 2000) || null,
                details: DAU_TRANG_THAI + JSON.stringify(daGui),
                startedAt: now, finishedAt: now,
            },
        }).catch((e: any) => console.error(`[KiotViet canh] ${code}: không ghi được nhật ký: ${moTaLoi(e)}`))
        console.warn(`[KiotViet canh] ${code}: ${note.replace(/\n/g, ' ')}`)
    }
    return dong
}

/**
 * Quét mọi cửa hàng bật KiotViet. `chayThu = true` → chỉ báo cáo, không xoá/tạo, không báo, không ghi nhật ký (bộ đo
 * GET /admin/do-canh-webhook-kiotviet). `thuMoc` chỉ dùng khi chạy thử — xem canhMotCuaHang.
 */
export async function canhWebhookKiotViet(chayThu = false, o: { thuMoc?: Date | null } = {}, dep: PhuThuoc = phuThuocThat()): Promise<KetQuaCanh[]> {
    /* Tìm cửa hàng BẬT KiotViet bằng client registry (một kết nối), KHÔNG mở client
     * từng cửa hàng — đi mở cả 12 client mỗi 10 phút là tự đốt ngân sách kết nối. */
    const coBang: Array<{ s: string }> = await registryPrisma.$queryRawUnsafe(
        `SELECT table_schema AS s FROM information_schema.tables WHERE table_name = 'KiotVietConfig'`)
    if (!coBang.length) return []
    const stores = await registryPrisma.store.findMany({
        where: { status: 'active', schema: { in: coBang.map(r => r.s) } },
        select: { code: true, schema: true },
    })

    const base = process.env.PUBLIC_API_BASE_URL || process.env.PUBLIC_API_URL || 'https://api.kengi.vn'
    const kq: KetQuaCanh[] = []
    for (const st of stores) {
        if (!/^[a-z0-9_]+$/i.test(st.schema)) continue
        const bat: any[] = await registryPrisma.$queryRawUnsafe<any[]>(
            `SELECT enabled FROM "${st.schema}"."KiotVietConfig" WHERE id = 'default'`).catch(() => [] as any[])
        if (!bat[0]?.enabled) continue

        const sp: any = getStorePrisma(st.schema)
        let cfg: any
        try {
            cfg = await sp.kiotVietConfig.findUnique({ where: { id: 'default' } })
        } catch (e) {
            kq.push({ cuaHang: st.code, webhook: [], batLai: [], loi: [`không đọc được cấu hình: ${moTaLoi(e)}`] })
            continue
        }
        if (!cfg?.clientId || !cfg?.webhookToken) continue
        const myUrl = `${base}${DUONG_KENGI}${encodeURIComponent(st.code)}/${cfg.webhookToken}`
        try {
            kq.push(await canhMotCuaHang({ code: st.code, sp, cfg, myUrl, chayThu, thuMoc: o.thuMoc ?? null, dep }))
        } catch (e) {
            kq.push({ cuaHang: st.code, webhook: [], batLai: [], loi: [`lượt soát hỏng: ${moTaLoi(e)}`] })
        }
    }
    return kq
}

/** Một dòng cho log nhịp. */
function tomTat(kq: KetQuaCanh[]): string {
    if (!kq.length) return 'khong-co-cua-hang'
    return kq.map(d => [
        `${d.cuaHang}: ${d.webhook.length} webhook`,
        d.batLai.length ? `bật lại ${d.batLai.join(',')}` : '',
        d.thongBao?.length ? `báo ${d.thongBao.length}` : '',
        d.loi.length ? `lỗi: ${d.loi.join(' | ').slice(0, 160)}` : '',
    ].filter(Boolean).join(' · ')).join(' | ').slice(0, 500)
}

/** Một lượt thật cho cả dịch vụ (khoá CSDL — không có Redis thì chayNeuLanhDao không chặn được hai bản máy). NÉM khi CSDL hỏng. */
export async function nhipCanhWebhookKV(): Promise<string> {
    const khoa = await giuKhoaViec(KHOA, { hanMs: 5 * PHUT })
    if (!khoa) return 'may-khac-dang-chay'
    try {
        return tomTat(await canhWebhookKiotViet(false))
    } finally {
        await khoa.tra()
    }
}

/** Nhịp phút (routes/cronTick.ts) gọi: trên Cloud Run mở yêu cầu riêng POST /api/cron/canh-webhook-kv rồi đi tiếp — gọi KiotViet
 *  có khi mất cả phút (hạn 60 giây, thử lại 3 lần), đừng giữ chân nhịp. Máy lập trình thì chạy tại chỗ. */
export async function moCanhWebhookKV(): Promise<string> {
    if (!tuGoiDuoc()) return nhipCanhWebhookKV()
    return (await kichYeuCauRieng('canh-webhook-kv')).cau
}
