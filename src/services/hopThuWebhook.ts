/* ═══════════════════════════════════════════════════════════════════════════════
 *  HỘP THƯ WEBHOOK SÀN — GHI PUSH XUỐNG DB RỒI MỚI TRẢ 200 (13/09/2026)
 *
 *  Chủ shop: "sửa webhook trả 200 sau khi ghi xong luôn đi".
 *
 *  TRƯỚC: webhook Shopee/TikTok trả 200 NGAY rồi mới xử lý, lỗi chỉ console.error.
 *  Sàn đã nhận 200 nên KHÔNG BAO GIỜ đẩy lại. Đo 24 h (12→13/09): Shopee rơi
 *  416/5.027 push (8,3%) — 248 lỗi bị nuốt (178 lỗi Prisma rỗng ruột + ~70 lỗi
 *  proxy Tino "thất bại sau 3 lần"/"quá 30s") + 168 lần không lấy được chi tiết
 *  đơn là bỏ luôn; TikTok rơi 37/346. Toàn lỗi TẠM THỜI — thử lại sau vài phút là qua.
 *
 *  VÌ SAO KHÔNG DỜI res.status(200) XUỐNG CUỐI: đo cùng 24 h, xử lý một push
 *  Shopee mất trung vị 1,47 s nhưng p90 18 s, p95 36 s; 41% quá 3 s, 16% quá 10 s
 *  (vì phải gọi ngược API sàn qua proxy Tino). Giữ request tới lúc xong thì ~40%
 *  push bị sàn coi là hỏng và đẩy lại — đúng lỗi ghi chú 03/09 trong webhooks.ts
 *  đã chữa. Đuôi dài đó nhiều phần còn do xử lý chạy SAU khi đã trả lời, lúc Cloud
 *  Run (cpu-throttling: true) đã bóp CPU.
 *
 *  NÊN: (1) ghi NGUYÊN push (thân thô + chữ ký) vào bảng public."WebhookInbox" —
 *  một câu INSERT, vài chục ms; ghi hỏng → trả 503 để sàn đẩy lại. (2) Xử lý NGAY
 *  trong lúc request còn mở (còn CPU), tối đa NGAN_SACH_MS. (3) Trả 200. (4) Chưa
 *  xong thì chạy tiếp; hỏng thì dòng nằm lại với lịch thử lại giãn nhịp; máy bị giết
 *  giữa chừng thì dòng kẹt "dang" được quét lại sau 15'. Không push nào mất nữa trừ
 *  khi hỏng đủ SO_LAN_TOI_DA lần (khi đó trạng thái 'hong', vẫn còn cron sync vớt).
 *
 *  Trạng thái: dang → xong | bo (cố ý bỏ: mã không nhận, chữ ký bản của app khác…)
 *              dang → loi (hẹn giờ) → dang … → hong (hết lượt)
 *              dang → cho (hoãn có chủ đích, vd đợi lượt quét phiếu trả) → dang
 *
 *  19/12/2026: push ĐƠN của Shopee (mã 3, 4, 15, 30, 47) không xử lý từng tin tại chỗ nữa — ghi vào đây ở trạng thái
 *  'cho' rồi trả lời ngay, services/gomTinShopee.ts nhặt theo lô. Các loại khác vẫn đi nhanPush như cũ.
 *
 *  Nghiệm thu: GET /api/admin/do-hop-thu-webhook.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import crypto from 'crypto'
import registryPrisma, { laLoiMatKetNoi } from '../lib/prisma'
import { moTaLoi } from '../lib/gomLoi'
import { duongSanNghen } from '../lib/goiSan'
import { laLoiNgatMachProxy, laLoiChuaNoiDuoc } from '../lib/proxyBreaker'
import { BANG_KHOA, damBaoBangKhoa } from '../lib/khoaViecNen'

/** 'shopee-video' = push của APP Shopee Video (Set Push riêng, khoá riêng — lib/pushShopeeVideo.ts, 11/10/2026)
 *  'misa' = MISA AMIS Kế toán báo kết quả phiếu đã đẩy (lib/misaCallback.ts, 18/12/2026) */
export type NenTangPush = 'shopee' | 'tiktok' | 'shopee-video' | 'misa'

export interface TinPush {
    id: string
    platform: NenTangPush
    body: any
    /** undefined khi lúc nhận không đọc được thân thô → bộ xử lý bỏ qua kiểm chữ ký như trước */
    rawBody?: Buffer
    signature: string
    pushUrl: string
    nhanLuc: Date
    /** lần thử HIỆN TẠI, bắt đầu từ 1 */
    soLanThu: number
}

export type KetQuaPush =
    | { loai: 'xong'; ghiChu?: string }
    | { loai: 'bo'; lyDo: string }
    | { loai: 'hoan'; lyDo: string; sauGiay: number }

export const xongPush = (ghiChu?: string): KetQuaPush => ({ loai: 'xong', ghiChu })
export const boPush = (lyDo: string): KetQuaPush => ({ loai: 'bo', lyDo })
export const hoanPush = (lyDo: string, sauGiay: number): KetQuaPush => ({ loai: 'hoan', lyDo, sauGiay })

type BoXuLy = (tin: TinPush) => Promise<KetQuaPush>
const boXuLy = new Map<NenTangPush, BoXuLy>()

/** webhooks.ts đăng ký hàm xử lý lúc nạp module — tránh vòng import hai chiều. */
export function dangKyBoXuLyPush(platform: NenTangPush, f: BoXuLy): void {
    boXuLy.set(platform, f)
}

/* Ngân sách xử lý tại chỗ trước khi PHẢI trả lời sàn. Không có con số hạn chờ
 * chính thức của Shopee để dựa vào, nên chọn thấp: 2 s vẫn cho phần lớn push xong
 * tại chỗ (trung vị đo được 1,1–1,5 s, mà đó là số đo lúc CPU đã bị bóp). */
export const NGAN_SACH_MS = Math.max(200, parseInt(process.env.WEBHOOK_NGAN_SACH_MS || '2000', 10))
/* Giãn nhịp thử lại. Lượt 2 sau 30 s; proxy Tino tự ngắt mạch ~110 s nên trượt
 * thì lượt 3 sau 2' là qua. Tổng ~2,7 giờ trước khi bỏ cuộc. */
const GIAN_NHIP_GIAY = [30, 120, 600, 1800, 7200]
const SO_LAN_TOI_DA = GIAN_NHIP_GIAY.length + 1
const KET_QUA_PHUT = 15
const BANG = '"public"."WebhookInbox"'

/* PROXY TINO ĐANG NGẮT MẠCH ≠ MỘT LẦN THỬ (17/11/2026).
 * Ngắt mạch chặn lệnh TRƯỚC khi gửi (lib/proxyBreaker): chưa tới sàn, chưa làm gì cả. Bản cũ vẫn tính
 * là một lần hỏng ⇒ 16/11 Tino chặn IP bản chính ~6 giờ, 6 lượt thử chỉ trải ~2,7 giờ ⇒ 804 push
 * Shopee 'hong' dù không lượt nào thật sự được gửi. Nay: hoãn 2' (đúng thời gian ngắt mạch nghỉ),
 * trả lại lượt thử; chờ quá 24 giờ mới bỏ cuộc cho người soi (AutoSync vẫn vớt đơn). */
const HOAN_NGAT_MACH_GIAY = 120
const TRAN_HOAN_NGAT_MACH_MS = 24 * 3600_000
/** Câu trong ghi chú của tin bị hoãn vì chưa gửi được gì sang sàn — keoTinHoanVeNgay tìm theo câu này. */
const DAU_HOAN = 'hoãn, không tính lượt'

/** Quyết định cho một tin vừa hỏng vì ngắt mạch proxy (hàm thuần — bộ kiểm chứng gọi thẳng). */
export function xuLyTinNgatMach(nhanLucMs: number, bayGio = Date.now()): { loai: 'hong' } | { loai: 'cho'; sauGiay: number } {
    return bayGio - nhanLucMs > TRAN_HOAN_NGAT_MACH_MS
        ? { loai: 'hong' }
        : { loai: 'cho', sauGiay: HOAN_NGAT_MACH_GIAY }
}

/** Push nào phải gọi ngược sàn mà có thể phải qua proxy Tino — đường đó đang nghẽn thì lượt quét để yên, khỏi nhặt ra rồi hoãn. */
const NEN_TANG_QUA_PROXY = ['shopee', 'shopee-video']

let bangSan: Promise<void> | null = null
function damBaoBang(): Promise<void> {
    if (!bangSan) {
        bangSan = (async () => {
            const cau = [
                `CREATE TABLE IF NOT EXISTS ${BANG} (
                    "id"        BIGSERIAL PRIMARY KEY,
                    "platform"  TEXT NOT NULL,
                    "loaiPush"  INTEGER,
                    "shopId"    TEXT,
                    "khoaTrung" TEXT NOT NULL,
                    "than"      TEXT NOT NULL,
                    "coThanTho" BOOLEAN NOT NULL DEFAULT true,
                    "chuKy"     TEXT NOT NULL DEFAULT '',
                    "pushUrl"   TEXT NOT NULL DEFAULT '',
                    "trangThai" TEXT NOT NULL DEFAULT 'dang',
                    "soLanThu"  INTEGER NOT NULL DEFAULT 0,
                    "nhanLuc"   TIMESTAMPTZ NOT NULL DEFAULT now(),
                    "henLuc"    TIMESTAMPTZ NOT NULL DEFAULT now(),
                    "batDauLuc" TIMESTAMPTZ,
                    "xongLuc"   TIMESTAMPTZ,
                    "ghiChu"    TEXT
                )`,
                `CREATE UNIQUE INDEX IF NOT EXISTS "WebhookInbox_khoaTrung_key" ON ${BANG} ("khoaTrung")`,
                `CREATE INDEX IF NOT EXISTS "WebhookInbox_cho_idx" ON ${BANG} ("trangThai", "henLuc")`,
                `CREATE INDEX IF NOT EXISTS "WebhookInbox_nhanLuc_idx" ON ${BANG} ("nhanLuc")`,
            ]
            for (const c of cau) {
                try {
                    await registryPrisma.$executeRawUnsafe(c)
                } catch (e: any) {
                    // Hai bản máy cùng tạo một lúc: Postgres có thể ném trùng pg_type dù có IF NOT EXISTS.
                    if (!/already exists|duplicate key value/i.test(String(e?.message || ''))) throw e
                }
            }
        })().catch(e => { bangSan = null; throw e })
    }
    return bangSan
}

/** Các cột dựng từ một push — chung cho cả hai cách ghi (xử lý tại chỗ / để dành cho lượt gom). */
function dongGhi(p: PushVao): { coThanTho: boolean; than: string; khoaTrung: string; loai: number | null; shopId: string | null } {
    const coThanTho = !!p.rawBody
    const than = coThanTho ? p.rawBody!.toString('utf8') : JSON.stringify(p.body ?? {})
    /* Khoá trùng GỒM CẢ CHỮ KÝ: sàn đẩy lại cùng một lần giao thì thân + chữ ký y
     * hệt → gộp. Còn "một sự kiện, hai app" (shopee-push-hai-app) thì chữ ký khác
     * nhau → giữ CẢ HAI; gộp theo thân thôi thì lỡ bản của app kia tới trước là giữ
     * nhầm bản không kiểm được chữ ký và vứt bản thật. */
    const khoaTrung = crypto.createHash('sha256').update(`${p.platform}|${p.signature}|${than}`).digest('hex')
    const loai = Number(p.platform === 'misa' ? p.body?.data_type : p.platform.startsWith('shopee') ? p.body?.code : p.body?.type)
    return { coThanTho, than, khoaTrung, loai: Number.isFinite(loai) ? loai : null, shopId: p.body?.shop_id == null ? null : String(p.body.shop_id) }
}

/** Ghi push vào hộp thư, trạng thái 'dang' (sắp xử lý tại chỗ). null = bản TRÙNG đã có. */
async function ghiVaoHopThu(p: PushVao): Promise<TinPush | null> {
    await damBaoBang()
    const d = dongGhi(p)
    const rows: any[] = await registryPrisma.$queryRawUnsafe(
        `INSERT INTO ${BANG} ("platform","loaiPush","shopId","khoaTrung","than","coThanTho","chuKy","pushUrl","trangThai","soLanThu","batDauLuc")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'dang',1,now())
         ON CONFLICT ("khoaTrung") DO NOTHING
         RETURNING "id"::text AS id, "nhanLuc"`,
        p.platform, d.loai, d.shopId, d.khoaTrung, d.than, d.coThanTho, p.signature || '', p.pushUrl || '',
    )
    if (!rows.length) return null
    return {
        id: rows[0].id, platform: p.platform, body: p.body, rawBody: p.rawBody,
        signature: p.signature || '', pushUrl: p.pushUrl || '', nhanLuc: new Date(rows[0].nhanLuc), soLanThu: 1,
    }
}

async function capNhat(sql: string, ...thamSo: any[]): Promise<void> {
    try {
        await registryPrisma.$executeRawUnsafe(sql, ...thamSo)
    } catch (e) {
        // Ghi trạng thái hỏng thì dòng kẹt 'dang' → lượt quét sau 15' nhặt lại. Không mất.
        console.error(`[Hộp thư webhook] không ghi được trạng thái: ${moTaLoi(e)}`)
    }
}

/** Một tin đi tiếp về đâu sau khi đã xử lý. */
export interface KetLuan {
    trangThai: 'xong' | 'bo' | 'cho' | 'loi' | 'hong'
    ghiChu: string | null
    /** 'cho' / 'loi': chạy lại sau bao nhiêu giây */
    sauGiay?: number
    /** Lượt này KHÔNG ăn vào số lần thử: lượt nhặt (hoặc lúc nhận) đã +1 thì trả lại. */
    traLuot?: boolean
    /** Câu log khi có chuyện đáng nói (cứu được ở lần sau, hỏng, bỏ cuộc) */
    bao?: { muc: 'log' | 'warn' | 'error'; cau: string }
}

/** Kết luận cho một tin từ kết quả xử lý, hoặc từ lỗi nó ném. MỘT luật cho cả đường từng tin lẫn lượt gom. Hàm thuần. */
export function ketLuanTin(tin: Pick<TinPush, 'nhanLuc' | 'soLanThu'>, kq: KetQuaPush | { loai: 'nem'; loi: unknown }, bayGio = Date.now()): KetLuan {
    if (kq.loai === 'xong') {
        return {
            trangThai: 'xong', ghiChu: kq.ghiChu ?? (tin.soLanThu > 1 ? `xong ở lần ${tin.soLanThu}` : null),
            ...(tin.soLanThu > 1 ? { bao: { muc: 'log', cau: `✅ CỨU ĐƯỢC ở lần thử ${tin.soLanThu}` } } : {}),
        }
    }
    if (kq.loai === 'bo') return { trangThai: 'bo', ghiChu: kq.lyDo }
    if (kq.loai === 'hoan') {
        // Hoãn mãi quá 3 giờ là có chuyện (lượt quét nền chết liên tục?) → bỏ cuộc cho người soi.
        if (bayGio - tin.nhanLuc.getTime() > 3 * 3600_000) {
            return {
                trangThai: 'hong', ghiChu: `hoãn quá 3 giờ — ${kq.lyDo}`,
                bao: { muc: 'error', cau: `❌ hoãn quá 3 giờ — bỏ cuộc: ${kq.lyDo}` },
            }
        }
        /* Hoãn có chủ đích KHÔNG ăn vào số lần thử. Không có luật này thì một lượt quét phiếu
         * trả 6,5 phút đủ đốt hết 6 lượt thử. */
        return { trangThai: 'cho', sauGiay: Math.max(1, Math.round(kq.sauGiay)), ghiChu: kq.lyDo, traLuot: true }
    }
    const moTa = moTaLoi(kq.loi)
    /* "Chưa nối được" (19/12/2026) cùng loại với ngắt mạch: mọi lượt gọi đều hỏng TRƯỚC khi gửi. Máy bị Tino chặn gặp lỗi này vài lượt đầu
     * rồi ngắt mạch mới mở; bản cũ tính đó là những lần thử hỏng nên đơn bị đẩy sang lịch thử lại thưa dần. */
    const chuaNoi = laLoiChuaNoiDuoc(kq.loi)
    if (chuaNoi || laLoiNgatMachProxy(kq.loi)) {
        const viSao = chuaNoi ? 'chưa nối được' : 'proxy đang ngắt mạch'
        const qd = xuLyTinNgatMach(tin.nhanLuc.getTime(), bayGio)
        return qd.loai === 'hong'
            ? {
                trangThai: 'hong', ghiChu: `${viSao} quá 24 giờ — ${moTa}`,
                bao: { muc: 'error', cau: `❌ BỎ CUỘC: ${viSao} quá 24 giờ (cron sync còn vớt): ${moTa}` },
            }
            : { trangThai: 'cho', sauGiay: qd.sauGiay, ghiChu: `${viSao} — ${DAU_HOAN}: ${moTa}`, traLuot: true }
    }
    if (tin.soLanThu >= SO_LAN_TOI_DA) {
        return {
            trangThai: 'hong', ghiChu: `hỏng đủ ${tin.soLanThu} lần — ${moTa}`,
            bao: { muc: 'error', cau: `❌ BỎ CUỘC sau ${tin.soLanThu} lần (cron sync còn vớt): ${moTa}` },
        }
    }
    const cho = GIAN_NHIP_GIAY[Math.min(Math.max(tin.soLanThu, 1) - 1, GIAN_NHIP_GIAY.length - 1)]!
    return {
        trangThai: 'loi', sauGiay: cho, ghiChu: `lần ${tin.soLanThu}: ${moTa}`,
        bao: { muc: 'warn', cau: `lần ${tin.soLanThu} hỏng — thử lại sau ${cho}s: ${moTa}` },
    }
}

/** Ghi một kết luận cho một hay nhiều tin. Ghi hỏng thì dòng nằm lại 'dang' và được nhặt lại sau — không ném. */
async function ghiKetLuan(ids: string[], kl: KetLuan): Promise<void> {
    await capNhat(
        `UPDATE ${BANG}
            SET "trangThai" = $2, "ghiChu" = $3,
                "xongLuc"  = CASE WHEN $4::int IS NULL THEN now() ELSE NULL END,
                "henLuc"   = CASE WHEN $4::int IS NULL THEN "henLuc" ELSE now() + ($4::int * interval '1 second') END,
                "soLanThu" = CASE WHEN $5::boolean THEN GREATEST("soLanThu" - 1, 0) ELSE "soLanThu" END
          WHERE "id" = ANY($1::bigint[])`,
        ids, kl.trangThai, kl.ghiChu == null ? null : kl.ghiChu.slice(0, 2000), kl.sauGiay ?? null, !!kl.traLuot)
}

/** Chạy một tin tới trạng thái kế tiếp. KHÔNG BAO GIỜ ném. */
async function chayTin(tin: TinPush): Promise<void> {
    const f = boXuLy.get(tin.platform)
    let kl: KetLuan
    if (!f) {
        kl = { trangThai: 'hong', ghiChu: `chưa đăng ký bộ xử lý cho ${tin.platform}` }
    } else {
        try { kl = ketLuanTin(tin, await f(tin)) } catch (e) { kl = ketLuanTin(tin, { loai: 'nem', loi: e }) }
    }
    await ghiKetLuan([tin.id], kl)
    if (kl.bao) console[kl.bao.muc](`[Hộp thư webhook] ${tin.platform} tin ${tin.id} ${kl.bao.cau}`)
}

/* ─── PUSH ĐƠN SHOPEE: GHI RỒI ĐỂ DÀNH CHO LƯỢT GOM (19/12/2026) ───────────────
 * Năm mã này chỉ nói "đơn X vừa đổi", chi tiết phải hỏi lại Shopee. Một sự kiện tới BA lần (ba app cùng trỏ một địa chỉ),
 * một đơn ra nhiều sự kiện liền nhau ⇒ xử lý từng tin là hỏi Shopee chừng mười lần cho một đơn. Nay ghi 'cho' rồi trả lời
 * ngay; services/gomTinShopee.ts nhặt theo lô. Câu SQL nằm cả ở đây vì bảng là của hộp thư. */
export const MA_PUSH_DON_SHOPEE = [3, 4, 15, 30, 47]
export const KHOA_XA_TIN_SHOPEE = 'xa-tin-shopee'
const LA_PUSH_DON = `"platform" = 'shopee' AND COALESCE("loaiPush", -1) IN (${MA_PUSH_DON_SHOPEE.join(',')})`
/** Tin 'dang' quá chừng này mà không ai giữ khoá gom = lượt trước chết giữa chừng. */
const KET_GOM_PHUT = 4

/** Công tắc: SHOPEE_GOM_TIN=tat ⇒ về đúng đường cũ (xử lý từng tin ngay trong yêu cầu của Shopee). */
export const gomTinShopeeBat = () => String(process.env.SHOPEE_GOM_TIN || '').trim().toLowerCase() !== 'tat'

type PushVao = { platform: NenTangPush; body: any; rawBody?: Buffer; signature: string; pushUrl: string }

/** Ghi push ở trạng thái 'cho', tới hạn ngay. `dangXa` = đang có lượt gom giữ khoá (khỏi đánh thức). null = bản TRÙNG đã có. */
export async function ghiChoGom(p: PushVao): Promise<{ id: string; dangXa: boolean } | null> {
    await damBaoBang()
    await damBaoBangKhoa()
    const d = dongGhi(p)
    const rows: any[] = await registryPrisma.$queryRawUnsafe(
        `INSERT INTO ${BANG} ("platform","loaiPush","shopId","khoaTrung","than","coThanTho","chuKy","pushUrl","trangThai","soLanThu")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'cho',0)
         ON CONFLICT ("khoaTrung") DO NOTHING
         RETURNING "id"::text AS id, EXISTS (SELECT 1 FROM ${BANG_KHOA} k WHERE k."ten" = $9 AND k."hetHan" > now()) AS "dangXa"`,
        p.platform, d.loai, d.shopId, d.khoaTrung, d.than, d.coThanTho, p.signature || '', p.pushUrl || '', KHOA_XA_TIN_SHOPEE)
    return rows.length ? { id: String(rows[0].id), dangXa: !!rows[0].dangXa } : null
}

/** Tin nhặt theo lô: thêm ghi chú lượt trước (dấu đã ghi mã vận đơn nằm ở đó). */
export type TinGom = TinPush & { shopId: string; ghiChu: string }

/** Nhặt các push đơn tới hạn, cũ trước. Giành từng dòng (SKIP LOCKED) nên hai lượt chạy chồng cũng không cùng nhặt một tin. */
export async function nhatLoGom(toiDa = 300): Promise<TinGom[]> {
    const rows: any[] = await registryPrisma.$queryRawUnsafe(
        `UPDATE ${BANG} w
            SET "trangThai" = 'dang', "batDauLuc" = now(), "soLanThu" = w."soLanThu" + 1
          WHERE w."id" IN (
                SELECT "id" FROM ${BANG}
                 WHERE ${LA_PUSH_DON} AND "trangThai" IN ('cho','loi') AND "henLuc" <= now()
                 ORDER BY "id" LIMIT $1::int FOR UPDATE SKIP LOCKED)
      RETURNING w."id"::text AS id, w."shopId", w."than", w."coThanTho", w."chuKy", w."pushUrl", w."nhanLuc", w."soLanThu", w."ghiChu"`,
        toiDa)
    return rows.sort((a, b) => Number(a.id) - Number(b.id)).map(r => {
        let body: any = {}
        try { body = JSON.parse(r.than) } catch { /* thân hỏng → không có mã đơn → bị bỏ kèm lý do */ }
        return {
            id: String(r.id), platform: 'shopee' as const, body, rawBody: r.coThanTho ? Buffer.from(r.than, 'utf8') : undefined,
            signature: r.chuKy || '', pushUrl: r.pushUrl || '', nhanLuc: new Date(r.nhanLuc), soLanThu: Number(r.soLanThu),
            shopId: String(r.shopId ?? ''), ghiChu: String(r.ghiChu || ''),
        }
    })
}

/** Ghi kết luận cho nhiều tin: gộp các tin cùng kết luận vào một câu lệnh. */
export async function ghiKetLuanLo(ds: Array<{ id: string; kl: KetLuan }>): Promise<void> {
    const nhom = new Map<string, { ids: string[]; kl: KetLuan }>()
    for (const { id, kl } of ds) {
        const k = JSON.stringify([kl.trangThai, kl.ghiChu, kl.sauGiay ?? null, !!kl.traLuot])
        const n = nhom.get(k)
        if (n) n.ids.push(id)
        else nhom.set(k, { ids: [id], kl })
    }
    for (const n of nhom.values()) {
        await ghiKetLuan(n.ids, n.kl)
        if (n.kl.bao) console[n.kl.bao.muc](`[Hộp thư webhook] shopee ${n.ids.length} tin (${n.ids.slice(0, 5).join(', ')}${n.ids.length > 5 ? '…' : ''}) ${n.kl.bao.cau}`)
    }
}

/** Máy bị Tino chặn sắp nhường chỗ cho máy khác (lib/doiMay.ts): tin nó đã hoãn vì chưa gửi được thì tới hạn ngay. Trả số tin. */
export async function keoTinHoanVeNgay(): Promise<number> {
    await damBaoBang()
    return registryPrisma.$executeRawUnsafe(
        `UPDATE ${BANG} SET "henLuc" = now() WHERE "trangThai" = 'cho' AND "henLuc" > now() AND "ghiChu" LIKE '%${DAU_HOAN}%'`)
}

/** Đầu mỗi lượt gom (đã giữ khoá): tin lượt trước bỏ dở ⇒ trả về hàng đợi. Trả số tin đã gỡ. */
export async function goTinGomKet(): Promise<number> {
    return registryPrisma.$executeRawUnsafe(
        `UPDATE ${BANG}
            SET "trangThai" = CASE WHEN "soLanThu" >= $1 THEN 'hong' ELSE 'loi' END, "henLuc" = now(),
                "xongLuc" = CASE WHEN "soLanThu" >= $1 THEN now() ELSE NULL END,
                "ghiChu" = left(COALESCE("ghiChu" || ' | ', '') || 'lượt gom trước bỏ dở quá ${KET_GOM_PHUT} phút', 2000)
          WHERE ${LA_PUSH_DON} AND "trangThai" = 'dang' AND "batDauLuc" < now() - interval '${KET_GOM_PHUT} minutes'`,
        SO_LAN_TOI_DA)
}

/** Có push đơn nào tới hạn (hoặc bị bỏ dở) mà KHÔNG có lượt gom nào đang giữ khoá không — một câu, dùng ở nhịp mỗi phút. */
export async function conTinGomBoVo(): Promise<boolean> {
    await damBaoBang()
    await damBaoBangKhoa()
    const r: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT NOT EXISTS (SELECT 1 FROM ${BANG_KHOA} WHERE "ten" = $1 AND "hetHan" > now())
            AND EXISTS (SELECT 1 FROM ${BANG}
                         WHERE ${LA_PUSH_DON}
                           AND (("trangThai" IN ('cho','loi') AND "henLuc" <= now())
                             OR ("trangThai" = 'dang' AND "batDauLuc" < now() - interval '${KET_GOM_PHUT} minutes'))) AS co`,
        KHOA_XA_TIN_SHOPEE)
    return !!r[0]?.co
}

/**
 * Nhận một push: ghi hộp thư → xử lý tại chỗ tối đa NGAN_SACH_MS → trả lời.
 * `traLoi200` phải là lời đáp sàn đòi (Shopee: 200 thân rỗng; TikTok: JSON).
 */
export async function nhanPush(
    p: PushVao,
    traLoi200: () => void,
    traLoi503: () => void,
): Promise<void> {
    const batDau = Date.now()
    /* MỘT hạn chung cho cả ghi lẫn xử lý: INSERT phải chờ pool (PRISMA_POOL_TIMEOUT=30
     * trên prod) thì có thể giữ request hàng chục giây → sàn hết hạn chờ. Ghi không kịp
     * trong NGAN_SACH_MS → 503 ngay cho sàn đẩy lại, NHƯNG vẫn đợi câu ghi: ghi được thì
     * xử lý luôn, và lần sàn đẩy lại sẽ trùng khoá → nhận 200 mà không làm lại. */
    const ghi = ghiVaoHopThu(p)
    let henGhi: NodeJS.Timeout | undefined
    const kipGhi = await Promise.race([
        ghi.then(() => true, () => true),
        new Promise<false>(r => { henGhi = setTimeout(() => r(false), NGAN_SACH_MS) }),
    ])
    if (henGhi) clearTimeout(henGhi)
    if (!kipGhi) {
        console.error(`[Hộp thư webhook] ghi push ${p.platform} quá ${NGAN_SACH_MS}ms — trả 503 cho sàn đẩy lại, vẫn chờ ghi xong để xử lý`)
        traLoi503()
        ghi.then(t => (t ? chayTin(t) : undefined), e => {
            console.error(`[Hộp thư webhook] ghi chậm rồi hỏng luôn, chờ sàn đẩy lại: ${moTaLoi(e)}`)
        })
        return
    }
    let tin: TinPush | null
    try {
        tin = await ghi
    } catch (e) {
        if (laLoiMatKetNoi(e)) {
            // DB không tới được thì xử lý cũng không ghi được gì → để sàn đẩy lại là đúng.
            console.error(`[Hộp thư webhook] ❌ KHÔNG ghi được push ${p.platform} (mất kết nối DB) — trả 503 để sàn đẩy lại: ${moTaLoi(e)}`)
            traLoi503()
            return
        }
        /* Lỗi KHÁC (bảng/SQL của chính hộp thư hỏng): KHÔNG được trả 503 hàng loạt — sàn
         * sẽ đẩy lại dồn dập và có thể tự tắt push (KiotViet từng làm vậy). Lùi về đúng
         * đường cũ: trả 200 rồi xử lý trong bộ nhớ. Tệ nhất cũng chỉ bằng trước 13/09. */
        console.error(`[Hộp thư webhook] ❌ HỘP THƯ HỎNG — lùi về đường cũ (200 rồi xử lý, không thử lại) cho push ${p.platform}: ${moTaLoi(e)}`)
        traLoi200()
        const f = boXuLy.get(p.platform)
        if (f) {
            await f({
                id: 'khong-hop-thu', platform: p.platform, body: p.body, rawBody: p.rawBody,
                signature: p.signature || '', pushUrl: p.pushUrl || '', nhanLuc: new Date(), soLanThu: 1,
            }).catch(err => console.error(`[Hộp thư webhook] đường cũ hỏng, push ${p.platform} RƠI: ${moTaLoi(err)}`))
        }
        return
    }
    if (!tin) {
        // Sàn đẩy lại đúng bản đã có trong hộp thư → nhận, không làm lại.
        traLoi200()
        return
    }
    const viec = chayTin(tin)
    const conLai = NGAN_SACH_MS - (Date.now() - batDau)
    if (conLai > 0) {
        let hen: NodeJS.Timeout | undefined
        await Promise.race([
            viec,
            new Promise<void>(r => { hen = setTimeout(r, conLai) }),
        ])
        if (hen) clearTimeout(hen)
    }
    traLoi200()
    // Chưa xong trong ngân sách thì `viec` vẫn chạy tiếp; dòng đã nằm trong hộp thư nên không mất.
}

/* ─── QUÉT HỘP THƯ (cron, mỗi phút, chỉ bản lãnh đạo) ────────────────────── */
let lanDonGanNhat = 0

/** `chiNenTang` (11/10/2026): nhịp cron ngoài (/api/cron/tick, có CPU cả đêm) quét RIÊNG push app Video
 *  — lượt thử lại của push 38 là thứ đăng tiếp video lên Shopee; quét chung vẫn chạy ở hopThuWebhookCron. */
export async function quetHopThu(tuyChon: { epDon?: boolean; chiNenTang?: NenTangPush; nganSachMs?: number } = {}): Promise<void> {
    if (tuyChon.epDon) lanDonGanNhat = 0
    await damBaoBang()
    // 1) Dòng kẹt 'dang' quá 15' = máy bị giết / treo giữa chừng → trả về hàng đợi.
    await registryPrisma.$executeRawUnsafe(
        `UPDATE ${BANG}
            SET "trangThai" = CASE WHEN "soLanThu" >= $1 THEN 'hong' ELSE 'loi' END,
                "henLuc" = now(),
                "xongLuc" = CASE WHEN "soLanThu" >= $1 THEN now() ELSE NULL END,
                "ghiChu" = left(COALESCE("ghiChu" || ' | ', '') || 'kẹt ở "dang" quá ${KET_QUA_PHUT} phút (máy bị giết giữa chừng?)', 2000)
          WHERE "trangThai" = 'dang' AND "batDauLuc" < now() - interval '${KET_QUA_PHUT} minutes'`,
        SO_LAN_TOI_DA,
    )
    // 2) Nhặt từng dòng tới hạn, chạy TUẦN TỰ (PRISMA_POOL_SIZE=1 — không Promise.all).
    const hetGio = Date.now() + (tuyChon.nganSachMs ?? 45_000)
    let soDong = 0
    while (Date.now() < hetGio) {
        const rows: any[] = await registryPrisma.$queryRawUnsafe(
            `UPDATE ${BANG} w
                SET "trangThai" = 'dang', "batDauLuc" = now(), "soLanThu" = w."soLanThu" + 1
              WHERE w."id" = (
                    SELECT "id" FROM ${BANG}
                     WHERE "trangThai" IN ('cho','loi') AND "henLuc" <= now()
                       AND ($1::text IS NULL OR "platform" = $1::text)
                       AND NOT ($2::boolean AND "platform" IN (${NEN_TANG_QUA_PROXY.map(p => `'${p}'`).join(',')}))
                       AND NOT ($3::boolean AND ${LA_PUSH_DON} AND "henLuc" > now() - interval '3 minutes')
                     ORDER BY "henLuc" ASC
                     LIMIT 1
                     FOR UPDATE SKIP LOCKED)
          RETURNING w."id"::text AS id, w."platform", w."than", w."coThanTho", w."chuKy", w."pushUrl", w."nhanLuc", w."soLanThu"`,
            tuyChon.chiNenTang ?? null,
            // Xét lại MỖI vòng: hết 2' nghỉ thì ngắt mạch tự đóng và cho một tin đi thử. Hàng chờ proxy của bản
            // này đang đầy / vừa từ chối (19/11/2026) ⇒ cũng để yên push qua proxy: nhặt ra chỉ để bị từ chối rồi hoãn,
            // mỗi vòng hai câu ghi CSDL mà không tiến được gì. Còn app gọi thẳng được thì Tino hỏng không giữ tin lại.
            duongSanNghen('shopee'),
            // Push đơn Shopee là phần của lượt gom; quá hạn 3 phút vẫn chưa ai nhặt (không đánh thức được lượt gom) thì làm ở đây.
            gomTinShopeeBat(),
        )
        if (!rows.length) break
        const r = rows[0]
        let body: any = {}
        try { body = JSON.parse(r.than) } catch { /* thân hỏng → bộ xử lý tự báo */ }
        await chayTin({
            id: r.id, platform: r.platform, body,
            rawBody: r.coThanTho ? Buffer.from(r.than, 'utf8') : undefined,
            signature: r.chuKy || '', pushUrl: r.pushUrl || '',
            nhanLuc: new Date(r.nhanLuc), soLanThu: Number(r.soLanThu),
        })
        soDong++
    }
    if (soDong) console.log(`[Hộp thư webhook] lượt quét${tuyChon.chiNenTang ? ` (${tuyChon.chiNenTang})` : ''} chạy lại ${soDong} push`)
    if (tuyChon.chiNenTang) return   // quét riêng một loại: phần dọn để lượt quét chung lo

    // 3) Dọn mỗi giờ một lần. Giữ 'xong' 2 ngày (đủ đo nghiệm thu 24 h), 'bo' 1 ngày
    //    (phần lớn là bản của app kia), 'hong' 14 ngày để còn soi.
    if (Date.now() - lanDonGanNhat > 3600_000) {
        lanDonGanNhat = Date.now()
        const xoa = await registryPrisma.$executeRawUnsafe(
            `DELETE FROM ${BANG}
              WHERE ("trangThai" = 'xong' AND "nhanLuc" < now() - interval '2 days')
                 OR ("trangThai" = 'bo'   AND "nhanLuc" < now() - interval '1 day')
                 OR ("trangThai" = 'hong' AND "nhanLuc" < now() - interval '14 days')`,
        )
        if (xoa) console.log(`[Hộp thư webhook] dọn ${xoa} dòng cũ`)
    }
}

/** Đưa các push đã bỏ cuộc về hàng đợi để chạy lại từ đầu (sau khi đã chữa nguyên nhân). */
export async function chayLaiPushHong(platform?: NenTangPush): Promise<number> {
    await damBaoBang()
    return registryPrisma.$executeRawUnsafe(
        `UPDATE ${BANG} SET "trangThai"='loi', "soLanThu"=0, "henLuc"=now(), "xongLuc"=NULL,
                "ghiChu"=left('chạy lại tay | ' || COALESCE("ghiChu",''), 2000)
          WHERE "trangThai"='hong' AND ($1::text IS NULL OR "platform"=$1::text)`,
        platform ?? null,
    )
}

export async function thongKeHopThu(): Promise<any> {
    await damBaoBang()
    const theoTrangThai: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT "platform", "trangThai", count(*)::int AS so
           FROM ${BANG} WHERE "nhanLuc" > now() - interval '24 hours'
          GROUP BY 1, 2 ORDER BY 1, 2`,
    )
    const thoiGian: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT "platform",
                count(*)::int AS "soXong",
                count(*) FILTER (WHERE "soLanThu" = 1 AND "xongLuc" - "nhanLuc" <= ($1::int * interval '1 millisecond'))::int AS "xongTaiCho",
                count(*) FILTER (WHERE "soLanThu" > 1)::int AS "cuuNhoThuLai",
                round(percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM "xongLuc" - "nhanLuc"))::numeric, 2)::float8 AS "p50Giay",
                round(percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM "xongLuc" - "nhanLuc"))::numeric, 2)::float8 AS "p90Giay",
                round(percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM "xongLuc" - "nhanLuc"))::numeric, 2)::float8 AS "p99Giay"
           FROM ${BANG}
          WHERE "trangThai" = 'xong' AND "nhanLuc" > now() - interval '24 hours'
          GROUP BY 1`,
        NGAN_SACH_MS,
    )
    const dangCho: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT "platform", count(*)::int AS so,
                round(extract(epoch FROM now() - min("nhanLuc"))::numeric, 0)::float8 AS "cuNhatGiay"
           FROM ${BANG} WHERE "trangThai" IN ('dang','cho','loi')
          GROUP BY 1`,
    )
    const loiGanDay: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT "id"::text AS id, "platform", "loaiPush", "trangThai", "soLanThu", "nhanLuc", "henLuc", left("ghiChu", 300) AS "ghiChu"
           FROM ${BANG} WHERE "trangThai" IN ('loi','hong')
          ORDER BY "nhanLuc" DESC LIMIT 15`,
    )
    const lyDoBo: any[] = await registryPrisma.$queryRawUnsafe(
        `SELECT "platform", left("ghiChu", 80) AS "lyDo", count(*)::int AS so
           FROM ${BANG} WHERE "trangThai" = 'bo' AND "nhanLuc" > now() - interval '24 hours'
          GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 12`,
    )
    return { nganSachMs: NGAN_SACH_MS, soLanToiDa: SO_LAN_TOI_DA, gianNhipGiay: GIAN_NHIP_GIAY, theoTrangThai, thoiGian, dangCho, loiGanDay, lyDoBo }
}

/* ─── TỰ KIỂM TRÊN DB THẬT ────────────────────────────────────────────────────
 * Máy dev không có Postgres, mà SQL hộp thư sai là mọi push đổ về 503. Hàm này
 * chạy DÒNG GIẢ qua mọi câu SQL rồi xoá chúng: POST /api/admin/thu-hop-thu-webhook.
 * Dòng Shopee giả mang mã push 999999 → bộ xử lý THẬT trả 'bo' trước khi đụng cửa
 * hàng nào. Các bước còn lại dùng nền tảng giả 'tu-kiem' có bộ xử lý giả.
 * Các câu SQL của lượt gom (19/12/2026) chạy trên dòng Shopee giả shop_id = 0: lượt gom THẬT có nhặt trúng thì cũng chỉ bỏ
 * vì không cửa hàng nào mang mã đó. */
export async function tuKiemHopThu(): Promise<{ ok: boolean; buoc: Array<{ buoc: string; ok: boolean; chiTiet?: any }> }> {
    const buoc: Array<{ buoc: string; ok: boolean; chiTiet?: any }> = []
    const ghi = (ten: string, ok: boolean, chiTiet?: any) => { buoc.push({ buoc: ten, ok, chiTiet }) }
    const ma = `tu-kiem-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
    const GIA = 'tu-kiem' as unknown as NenTangPush
    const idGia: string[] = []
    const docDong = async (id: string): Promise<any> => (await registryPrisma.$queryRawUnsafe<any[]>(
        `SELECT "trangThai", "soLanThu", "ghiChu", round(extract(epoch FROM "henLuc" - now()))::int AS "henSauGiay"
           FROM ${BANG} WHERE "id" = $1::bigint`, id))[0]
    const themGia = async (kieu: string): Promise<TinPush | null> => {
        const than = Buffer.from(JSON.stringify({ tuKiem: ma, kieu }), 'utf8')
        const t = await ghiVaoHopThu({ platform: GIA, body: { tuKiem: ma, kieu }, rawBody: than, signature: `${ma}-${kieu}`, pushUrl: '' })
        if (t) idGia.push(t.id)
        return t
    }
    const daHoan = new Set<string>()
    boXuLy.set(GIA, async (tin) => {
        const kieu = tin.body?.kieu
        if (kieu === 'loi-lan-1' && tin.soLanThu === 1) throw new Error('lỗi giả lần 1 (tự kiểm)')
        if (kieu === 'hoan' && !daHoan.has(tin.id)) { daHoan.add(tin.id); return hoanPush('tự kiểm: hoãn', 5) }
        return xongPush(`tự kiểm: xong ở lần ${tin.soLanThu}`)
    })
    try {
        await damBaoBang()
        ghi('tạo bảng + chỉ mục', true)

        const thanShopee = Buffer.from(JSON.stringify({ code: 999999, shop_id: 0, data: {}, tuKiem: ma }), 'utf8')
        const vao = { platform: 'shopee' as NenTangPush, body: JSON.parse(thanShopee.toString('utf8')), rawBody: thanShopee, signature: ma, pushUrl: 'tu-kiem' }
        const t1 = await ghiVaoHopThu(vao)
        if (t1) idGia.push(t1.id)
        ghi('INSERT push', !!t1, t1 && { id: t1.id })
        ghi('bản trùng bị chặn (ON CONFLICT)', (await ghiVaoHopThu(vao)) === null)
        if (t1) {
            await chayTin(t1)
            const r = await docDong(t1.id)
            ghi("bộ xử lý Shopee THẬT, mã push lạ → 'bo'", r?.trangThai === 'bo', r)
        }

        const t2 = await themGia('loi-lan-1')
        if (t2) {
            await chayTin(t2)
            const r = await docDong(t2.id)
            ghi("lần 1 ném → 'loi', hẹn ~30s", r?.trangThai === 'loi' && r?.henSauGiay > 0 && r?.henSauGiay <= 31, r)
        }

        const t3 = await themGia('hoan')
        if (t3) {
            await chayTin(t3)
            const r = await docDong(t3.id)
            ghi("hoãn có chủ đích → 'cho', hẹn ~5s, KHÔNG ăn lượt thử", r?.trangThai === 'cho' && r?.henSauGiay > 0 && r?.henSauGiay <= 6 && Number(r?.soLanThu) === 0, r)
        }

        const t4 = await themGia('ket')
        if (t4) {
            // Giả máy bị giết giữa chừng: 'dang' từ 1 giờ trước.
            await registryPrisma.$executeRawUnsafe(`UPDATE ${BANG} SET "batDauLuc" = now() - interval '1 hour' WHERE "id" = $1::bigint`, t4.id)
        }
        if (t2) await registryPrisma.$executeRawUnsafe(`UPDATE ${BANG} SET "henLuc" = now() - interval '1 second' WHERE "id" = $1::bigint`, t2.id)
        if (t3) await registryPrisma.$executeRawUnsafe(`UPDATE ${BANG} SET "henLuc" = now() - interval '1 second' WHERE "id" = $1::bigint`, t3.id)
        await quetHopThu({ epDon: true })
        if (t2) { const r = await docDong(t2.id); ghi("lượt quét nhặt dòng 'loi' → 'xong' ở lần 2", r?.trangThai === 'xong' && Number(r?.soLanThu) === 2, r) }
        if (t3) { const r = await docDong(t3.id); ghi("lượt quét nhặt dòng 'cho' → 'xong' (lần thử vẫn là 1)", r?.trangThai === 'xong' && Number(r?.soLanThu) === 1, r) }
        if (t4) { const r = await docDong(t4.id); ghi("gỡ kẹt 'dang' quá 15' → nhặt lại → 'xong' ở lần 2", r?.trangThai === 'xong' && Number(r?.soLanThu) === 2, r) }

        if (t4) {
            await registryPrisma.$executeRawUnsafe(`UPDATE ${BANG} SET "trangThai" = 'hong' WHERE "id" = $1::bigint`, t4.id)
            const n = await chayLaiPushHong(GIA)
            const r = await docDong(t4.id)
            ghi("chạy lại dòng 'hong' (chỉ nền tảng giả)", n === 1 && r?.trangThai === 'loi' && Number(r?.soLanThu) === 0, { soDong: n, ...r })
        }

        const tk = await thongKeHopThu()
        ghi('câu thống kê', Array.isArray(tk.theoTrangThai) && Array.isArray(tk.thoiGian))

        // ── Lượt gom push đơn Shopee: ghi 'cho' → nhặt lô → ghi kết luận theo nhóm → gỡ tin bỏ dở
        const gomGia = async (n: number) => {
            const body = { code: 3, shop_id: 0, data: { ordersn: `TUKIEM${n}` }, tuKiem: ma }
            const r = await ghiChoGom({ platform: 'shopee', body, rawBody: Buffer.from(JSON.stringify(body), 'utf8'), signature: `${ma}-gom${n}`, pushUrl: 'tu-kiem' })
            if (r) idGia.push(r.id)
            return r
        }
        const g1 = await gomGia(1), g2 = await gomGia(2)
        ghi("gom: INSERT 'cho'", !!g1 && !!g2, { dangXa: g1?.dangXa })
        ghi('gom: bản trùng bị chặn', (await gomGia(1)) === null)
        if (g1 && g2) {
            // Chỉ nhặt đúng hai dòng giả: đẩy giờ hẹn của mọi dòng giả về trước, còn tin thật đang chờ thì trả lại nguyên vẹn ở dưới
            const nhat = await nhatLoGom(300)
            const cuaMinh = nhat.filter(t => t.id === g1.id || t.id === g2.id)
            const tinThat = nhat.filter(t => t.id !== g1.id && t.id !== g2.id)
            await ghiKetLuanLo(tinThat.map(t => ({ id: t.id, kl: { trangThai: 'cho', sauGiay: 1, ghiChu: t.ghiChu || null, traLuot: true } })))
            // Lượt gom thật chạy cùng lúc có thể nhặt trước (và bỏ vì shop_id = 0) — cũng là câu SQL chạy đúng
            const bo = (await Promise.all([g1.id, g2.id].map(docDong))).filter(r => r?.trangThai === 'bo').length
            ghi('gom: nhặt lô', cuaMinh.length + bo === 2 && cuaMinh.every(t => t.soLanThu === 1 && t.shopId === '0' && !!t.rawBody), { nhat: cuaMinh.length, luotKhacNhat: bo, traLaiTinThat: tinThat.length })
            if (cuaMinh.length === 2) {
                await ghiKetLuanLo([
                    { id: g1.id, kl: { trangThai: 'loi', sauGiay: 30, ghiChu: 'tự kiểm: hẹn lại' } },
                    { id: g2.id, kl: { trangThai: 'cho', sauGiay: 600, ghiChu: 'tự kiểm: hoãn', traLuot: true } },
                ])
                const [r1, r2] = [await docDong(g1.id), await docDong(g2.id)]
                ghi("gom: ghi kết luận theo nhóm ('loi' ăn lượt, 'cho' trả lượt)", r1?.trangThai === 'loi' && Number(r1?.soLanThu) === 1 && r1?.henSauGiay > 20
                    && r2?.trangThai === 'cho' && Number(r2?.soLanThu) === 0 && r2?.henSauGiay > 500, { r1, r2 })
                await registryPrisma.$executeRawUnsafe(`UPDATE ${BANG} SET "trangThai" = 'dang', "batDauLuc" = now() - interval '1 hour' WHERE "id" = $1::bigint`, g1.id)
                const soGo = await goTinGomKet()
                const r3 = await docDong(g1.id)
                ghi('gom: gỡ tin bỏ dở', soGo >= 1 && ['loi', 'dang', 'bo'].includes(r3?.trangThai), { soGo, ...r3 })
            }
            ghi('gom: câu dò của nhịp mỗi phút', typeof (await conTinGomBoVo()) === 'boolean')
            // Tin hoãn vì chưa gửi được ⇒ kéo về tới hạn ngay; tin hoãn vì lý do khác đứng yên. Tin thật đang hoãn cùng lý do: chỉ chạy sớm hơn.
            if (cuaMinh.length === 2) {
                await registryPrisma.$executeRawUnsafe(
                    `UPDATE ${BANG} SET "trangThai" = 'cho', "henLuc" = now() + interval '1 hour',
                        "ghiChu" = CASE WHEN "id" = $1::bigint THEN 'tự kiểm — ${DAU_HOAN}' ELSE 'tự kiểm: hoãn' END WHERE "id" = ANY($2::bigint[])`, g1.id, [g1.id, g2.id])
                const soKeo = await keoTinHoanVeNgay()
                const [r4, r5] = [await docDong(g1.id), await docDong(g2.id)]
                ghi('gom: kéo tin hoãn về ngay', soKeo >= 1 && !(r4?.trangThai === 'cho' && r4?.henSauGiay > 1) && r5?.henSauGiay > 3000, { soKeo, r4, r5 })
            }
        }
    } catch (e) {
        ghi('LỖI giữa chừng', false, moTaLoi(e))
    } finally {
        boXuLy.delete(GIA)
        try {
            const n = await registryPrisma.$executeRawUnsafe(
                `DELETE FROM ${BANG} WHERE "platform" = 'tu-kiem' OR "id" = ANY($1::bigint[])`, idGia)
            ghi('xoá dòng giả', true, { soDong: n })
        } catch (e) {
            ghi('xoá dòng giả', false, moTaLoi(e))
        }
    }
    return { ok: buoc.every(b => b.ok), buoc }
}
