/* ═══════════════════════════════════════════════════════════════════════════════
 *  ĐỘI PILOT — vận hành NHIỀU gian sàn cùng lúc (05/12/2026)
 *
 *  Chủ shop: "có thể tự vận hành 100 shop chẳng hạn". Trước đây:
 *    - Shopee Pilot «chạy cho tất cả gian» lặp MỌI gian trong MỘT lượt cron: 100 gian × ~1 phút/gian là quá giờ request,
 *      một gian treo thì cả đội đứng; cả đội chung MỘT trần ghi / ngày (50) ⇒ gian thứ ba đã hết lượt;
 *    - một gian hỏng token thì mỗi lượt lại hỏng y vậy, không có gì tự ngắt;
 *    - muốn dừng máy gấp phải vào TỪNG Pilot tắt lịch.
 *  Giờ:
 *    - mỗi gian một dòng PilotGian: lượt kế RIÊNG (nextRunAt), giành lượt RIÊNG (CAS + hạn giữ lượt dangChayDen), ghi đè RIÊNG
 *      (chế độ Xem trước / Tự động, nhịp phút, trần ghi / ngày), kết quả lượt cuối, đếm lượt hỏng liên tiếp;
 *    - mỗi nhịp cron chạy các gian TỚI HẸN, hẹn sớm nhất trước, trong NGÂN SÁCH thời gian (HAN_NHIP_MS) — gian chưa tới lượt giữ
 *      nguyên hẹn nên nhịp sau đứng đầu hàng; nhiều bản máy cùng quét thì chia nhau gian, không gian nào chạy đúp;
 *    - CẦU DAO từng gian: hỏng TRAN_LOI_LIEN lượt liên tiếp (token chết, sàn từ chối, chu kỳ gãy…) ⇒ gian đó TỰ TẠM DỪNG + báo
 *      chủ shop; các gian khác chạy tiếp. Chủ shop sửa xong bấm «Chạy lại» ở Trung tâm Pilot;
 *    - DỪNG KHẨN CẤP cả cửa hàng: các Pilot bán hàng (Shopee / TikTok / Lazada / Facebook) chạy NHƯ XEM TRƯỚC — vẫn đọc và lập
 *      nháp, máy và AI thôi tự ghi lên sàn (kể cả việc sửa combo: thành nháp chờ người). Người duyệt tay TỪNG kế hoạch vẫn làm
 *      được — người đang cầm lái. Riêng Facebook vẫn RÚT bài hẹn sai giá / hết hàng (chỉ gỡ, không đăng). Ads Pilot KHÔNG nằm trong
 *      nút này: chu kỳ của nó đang tự TẮT chiến dịch lỗ, dừng nó là để chiến dịch lỗ chạy tiếp (dừng quảng cáo ở chính Ads Pilot).
 *  Gian TẠM DỪNG (tay hoặc cầu dao) = như dừng khẩn cấp nhưng chỉ cho gian đó; lịch bỏ hẳn lượt của gian đó.
 *
 *  Bảng tạo lười lần đầu GHI (bật đội / tạm dừng / dừng khẩn cấp). Đọc khi bảng chưa có ⇒ coi như chưa dùng (không tạo hộ).
 *  Đọc HỎNG (CSDL lỗi) ⇒ máy KHÔNG tự ghi lượt đó (an toàn trước) và nói thật là đọc hỏng — "không đọc được" ≠ "không dừng".
 * ═══════════════════════════════════════════════════════════════════════════════ */

import crypto from 'crypto'
import { ToolError } from './mcpTypes'
import { guiTinPilot } from './pilotBaoChuShop'

export type SanDoi = 'shopee' | 'tiktok' | 'lazada'
export const SAN_DOI: readonly SanDoi[] = ['shopee', 'tiktok', 'lazada']
export const TEN_SAN: Record<SanDoi, string> = { shopee: 'Shopee', tiktok: 'TikTok', lazada: 'Lazada' }
export const laSanDoi = (x: unknown): x is SanDoi => typeof x === 'string' && (SAN_DOI as readonly string[]).includes(x)

/** Ngân sách thời gian MỘT lượt đội của MỘT sàn trong một nhịp cron (nhịp ~1 phút, request tối đa 900 giây) — gian chưa tới
 *  lượt chờ nhịp sau, giữ nguyên hẹn nên đứng đầu hàng. */
export const HAN_NHIP_MS = 3 * 60_000
/** Giữ lượt của một gian tối đa — bản máy chết giữa lượt thì quá hạn này gian được chạy lại. */
export const GIU_LUOT_MS = 20 * 60_000
/** Hỏng liên tiếp bao nhiêu lượt thì cầu dao tự tạm dừng gian. */
export const TRAN_LOI_LIEN = 3
/** Gian trễ hẹn quá mức này (đội chạy không kịp) thì Trung tâm Pilot cảnh báo. */
export const TRE_LICH_MS = 30 * 60_000
/** Nhịp gác cửa của chế độ đội: cấu hình cửa hàng được giành lại sau mỗi khoảng này để quét gian tới hẹn. */
export const NHIP_GAC_DOI_MS = 60_000

export const SQL_TAO_BANG_DOI = [
    `CREATE TABLE IF NOT EXISTS "PilotGian" (
        "platform" TEXT NOT NULL, "channelId" TEXT NOT NULL,
        "tamDung" BOOLEAN NOT NULL DEFAULT false, "lyDoTamDung" TEXT, "tamDungBoi" TEXT, "tamDungLuc" BIGINT,
        "rieng" TEXT NOT NULL DEFAULT '{}',
        "nextRunAt" BIGINT, "lastRunAt" BIGINT, "lastStatus" TEXT, "lastSummary" TEXT,
        "loiLien" INTEGER NOT NULL DEFAULT 0, "dangChayDen" BIGINT, "updatedAt" BIGINT NOT NULL DEFAULT 0,
        CONSTRAINT "PilotGian_pkey" PRIMARY KEY ("platform", "channelId"))`,
    `CREATE TABLE IF NOT EXISTS "PilotDoi" (
        "id" TEXT NOT NULL, "data" TEXT NOT NULL DEFAULT '{}', "updatedAt" BIGINT NOT NULL DEFAULT 0,
        CONSTRAINT "PilotDoi_pkey" PRIMARY KEY ("id"))`,
    `CREATE TABLE IF NOT EXISTS "PilotDoiNhatKy" (
        "id" TEXT NOT NULL, "luc" BIGINT NOT NULL, "nguoi" TEXT, "viec" TEXT NOT NULL, "chiTiet" TEXT,
        CONSTRAINT "PilotDoiNhatKy_pkey" PRIMARY KEY ("id"))`,
    `CREATE INDEX IF NOT EXISTS "PilotDoiNhatKy_luc_idx" ON "PilotDoiNhatKy"("luc")`,
]

// ─── Kiểu ───────────────────────────────────────────────────────────────────────

/** Ghi đè theo gian — vắng trường nào thì theo cấu hình chung của Pilot sàn đó. */
export interface RiengGian {
    cheDo?: 'preview' | 'auto'
    nhipPhut?: number
    tranGhiNgay?: number
}
export interface HangGian {
    platform: SanDoi
    channelId: string
    tamDung: boolean
    lyDoTamDung: string | null
    /** 'may' = cầu dao tự dừng; còn lại = người (email / id) */
    tamDungBoi: string | null
    tamDungLuc: number | null
    rieng: RiengGian
    nextRunAt: number | null
    lastRunAt: number | null
    /** 'xong' | 'can-nguoi' | 'loi' */
    lastStatus: string | null
    lastSummary: TomTatLuot | null
    loiLien: number
    dangChayDen: number | null
    updatedAt: number
}
export interface KhanCap { lyDo: string; boi: string | null; luc: number }
export interface DongNhatKyDoi { id: string; luc: number; nguoi: string | null; viec: string; chiTiet: any }
export interface TomTatLuot {
    executionMode?: string
    dem: Record<string, number>
    canNguoi: string[]
    token?: boolean
    message?: string
}

export interface KhoDoi {
    dsGian(platform?: SanDoi): Promise<HangGian[]>
    layGian(platform: SanDoi, channelId: string): Promise<HangGian | null>
    /** thêm dòng cho gian chưa có (đã có thì giữ nguyên) */
    damBaoGian(platform: SanDoi, ds: { channelId: string; nextRunAt: number }[]): Promise<void>
    /** giành lượt: dời hẹn từ `cu` sang `moi`, giữ lượt tới `giuDen` — chỉ khi gian không tạm dừng và không ai đang giữ lượt */
    gianhLuot(platform: SanDoi, channelId: string, cu: number | null, moi: number, giuDen: number, now: number): Promise<boolean>
    ketThucLuot(platform: SanDoi, channelId: string, kq: { luc: number; status: string; tomTat: TomTatLuot; loiLien: number; tuDung?: { lyDo: string } }): Promise<void>
    suaGian(platform: SanDoi, channelId: string, sua: Partial<Pick<HangGian, 'tamDung' | 'lyDoTamDung' | 'tamDungBoi' | 'tamDungLuc' | 'rieng' | 'nextRunAt' | 'loiLien'>>): Promise<HangGian>
    docKhanCap(): Promise<KhanCap | null>
    luuKhanCap(k: KhanCap | null): Promise<void>
    ghiNhatKy(d: Omit<DongNhatKyDoi, 'id' | 'luc'> & { luc?: number }): Promise<void>
    dsNhatKy(lim: number): Promise<DongNhatKyDoi[]>
}

const docJson = (s: any, d: any = null) => { try { return s ? (typeof s === 'string' ? JSON.parse(s) : s) : d } catch { return d } }
const so = (v: any): number | null => (v == null ? null : Number(v))

/** Chuẩn hoá ghi đè theo gian — số lạ bỏ (về "theo chung"), kẹp trong khoảng an toàn. */
export function chuanHoaRieng(x: any): RiengGian {
    const r: RiengGian = {}
    if (x?.cheDo === 'auto' || x?.cheDo === 'preview') r.cheDo = x.cheDo
    const nhip = Number(x?.nhipPhut)
    if (Number.isFinite(nhip) && nhip > 0) r.nhipPhut = Math.min(Math.max(Math.round(nhip), 15), 7 * 24 * 60)
    const tran = Number(x?.tranGhiNgay)
    if (Number.isFinite(tran) && tran > 0) r.tranGhiNgay = Math.min(Math.max(Math.floor(tran), 1), 1000)
    return r
}

function hangGian(r: any): HangGian {
    return {
        platform: r.platform, channelId: r.channelId, tamDung: r.tamDung === true || r.tamDung === 't',
        lyDoTamDung: r.lyDoTamDung ?? null, tamDungBoi: r.tamDungBoi ?? null, tamDungLuc: so(r.tamDungLuc),
        rieng: chuanHoaRieng(docJson(r.rieng, {})), nextRunAt: so(r.nextRunAt), lastRunAt: so(r.lastRunAt),
        lastStatus: r.lastStatus ?? null, lastSummary: docJson(r.lastSummary, null), loiLien: Number(r.loiLien) || 0,
        dangChayDen: so(r.dangChayDen), updatedAt: Number(r.updatedAt) || 0,
    }
}

const daTaoBangDoi = new WeakSet<object>()
const COT_GIAN = `platform, "channelId", "tamDung", "lyDoTamDung", "tamDungBoi", "tamDungLuc"::float8 AS "tamDungLuc", rieng,
    "nextRunAt"::float8 AS "nextRunAt", "lastRunAt"::float8 AS "lastRunAt", "lastStatus", "lastSummary", "loiLien",
    "dangChayDen"::float8 AS "dangChayDen", "updatedAt"::float8 AS "updatedAt"`

/** Kho đội trên schema cửa hàng (raw SQL). Đọc khi chưa có bảng ⇒ rỗng, KHÔNG tạo hộ; ghi ⇒ tạo bảng lười. */
export function khoDoiSql(prisma: any): KhoDoi {
    let coBang: boolean | null = daTaoBangDoi.has(prisma) ? true : null
    const daCoBang = async (): Promise<boolean> => {
        if (coBang) return true
        const rs: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"PilotGian"')::text AS g, to_regclass('"PilotDoi"')::text AS d`)
        coBang = !!(rs?.[0]?.g && rs?.[0]?.d)
        return coBang
    }
    const chacBang = async () => {
        if (daTaoBangDoi.has(prisma)) return
        for (const sql of SQL_TAO_BANG_DOI) await prisma.$executeRawUnsafe(sql)
        daTaoBangDoi.add(prisma); coBang = true
    }
    const doc = async (sql: string, ...v: any[]): Promise<any[]> => ((await daCoBang()) ? prisma.$queryRawUnsafe(sql, ...v) : [])
    const ghi = async (sql: string, ...v: any[]): Promise<number> => { await chacBang(); return prisma.$executeRawUnsafe(sql, ...v) }
    const kho: KhoDoi = {
        async dsGian(platform) {
            const rs = platform
                ? await doc(`SELECT ${COT_GIAN} FROM "PilotGian" WHERE platform = $1 ORDER BY "nextRunAt" ASC NULLS FIRST`, platform)
                : await doc(`SELECT ${COT_GIAN} FROM "PilotGian" ORDER BY platform, "nextRunAt" ASC NULLS FIRST`)
            return rs.map(hangGian)
        },
        async layGian(platform, channelId) {
            const [r] = await doc(`SELECT ${COT_GIAN} FROM "PilotGian" WHERE platform = $1 AND "channelId" = $2`, platform, channelId)
            return r ? hangGian(r) : null
        },
        async damBaoGian(platform, ds) {
            if (!ds.length) return
            const now = Date.now()
            for (const g of ds) {
                await ghi(`INSERT INTO "PilotGian" (platform, "channelId", "nextRunAt", "updatedAt") VALUES ($1, $2, $3, $4)
                           ON CONFLICT (platform, "channelId") DO NOTHING`, platform, g.channelId, Math.floor(g.nextRunAt), now)
            }
        },
        async gianhLuot(platform, channelId, cu, moi, giuDen, now) {
            const n = await ghi(`UPDATE "PilotGian" SET "nextRunAt" = $4, "dangChayDen" = $5, "updatedAt" = $6
                                  WHERE platform = $1 AND "channelId" = $2 AND "nextRunAt" IS NOT DISTINCT FROM $3::bigint
                                    AND "tamDung" = false AND ("dangChayDen" IS NULL OR "dangChayDen" < $6)`,
                platform, channelId, cu == null ? null : Math.floor(cu), Math.floor(moi), Math.floor(giuDen), Math.floor(now))
            return n === 1
        },
        async ketThucLuot(platform, channelId, kq) {
            const tuDung = kq.tuDung
            await ghi(`UPDATE "PilotGian" SET "lastRunAt" = $3, "lastStatus" = $4, "lastSummary" = $5, "loiLien" = $6, "dangChayDen" = NULL,
                              "tamDung" = CASE WHEN $7::boolean THEN true ELSE "tamDung" END,
                              "lyDoTamDung" = CASE WHEN $7::boolean THEN $8 ELSE "lyDoTamDung" END,
                              "tamDungBoi" = CASE WHEN $7::boolean THEN 'may' ELSE "tamDungBoi" END,
                              "tamDungLuc" = CASE WHEN $7::boolean THEN $3 ELSE "tamDungLuc" END,
                              "updatedAt" = $3
                        WHERE platform = $1 AND "channelId" = $2`,
                platform, channelId, Math.floor(kq.luc), kq.status, JSON.stringify(kq.tomTat).slice(0, 8000), kq.loiLien, !!tuDung, tuDung ? tuDung.lyDo.slice(0, 500) : null)
        },
        async suaGian(platform, channelId, sua) {
            const now = Date.now()
            const cu = (await kho.layGian(platform, channelId))
            const moi: HangGian = {
                ...(cu || {
                    platform, channelId, tamDung: false, lyDoTamDung: null, tamDungBoi: null, tamDungLuc: null, rieng: {},
                    nextRunAt: now, lastRunAt: null, lastStatus: null, lastSummary: null, loiLien: 0, dangChayDen: null, updatedAt: now,
                }),
                ...sua, updatedAt: now,
            } as HangGian
            moi.rieng = chuanHoaRieng(moi.rieng)
            await ghi(`INSERT INTO "PilotGian" (platform, "channelId", "tamDung", "lyDoTamDung", "tamDungBoi", "tamDungLuc", rieng, "nextRunAt", "loiLien", "updatedAt")
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                       ON CONFLICT (platform, "channelId") DO UPDATE SET "tamDung" = EXCLUDED."tamDung", "lyDoTamDung" = EXCLUDED."lyDoTamDung",
                       "tamDungBoi" = EXCLUDED."tamDungBoi", "tamDungLuc" = EXCLUDED."tamDungLuc", rieng = EXCLUDED.rieng,
                       "nextRunAt" = EXCLUDED."nextRunAt", "loiLien" = EXCLUDED."loiLien", "updatedAt" = EXCLUDED."updatedAt"`,
                platform, channelId, moi.tamDung, moi.lyDoTamDung, moi.tamDungBoi, moi.tamDungLuc == null ? null : Math.floor(moi.tamDungLuc),
                JSON.stringify(moi.rieng), moi.nextRunAt == null ? null : Math.floor(moi.nextRunAt), moi.loiLien, now)
            return moi
        },
        async docKhanCap() {
            const [r] = await doc(`SELECT data FROM "PilotDoi" WHERE id = 'khan-cap'`)
            const d = docJson(r?.data, null)
            return d && typeof d.lyDo === 'string' ? { lyDo: d.lyDo, boi: d.boi ?? null, luc: Number(d.luc) || 0 } : null
        },
        async luuKhanCap(k) {
            if (!k) { if (await daCoBang()) await ghi(`DELETE FROM "PilotDoi" WHERE id = 'khan-cap'`); return }
            await ghi(`INSERT INTO "PilotDoi" (id, data, "updatedAt") VALUES ('khan-cap', $1, $2)
                       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, "updatedAt" = EXCLUDED."updatedAt"`, JSON.stringify(k), Date.now())
        },
        async ghiNhatKy(d) {
            await ghi(`INSERT INTO "PilotDoiNhatKy" (id, luc, nguoi, viec, "chiTiet") VALUES ($1, $2, $3, $4, $5)`,
                crypto.randomUUID(), Math.floor(d.luc ?? Date.now()), d.nguoi ?? null, d.viec, d.chiTiet == null ? null : JSON.stringify(d.chiTiet).slice(0, 4000))
        },
        async dsNhatKy(lim) {
            const rs = await doc(`SELECT id, luc::float8 AS luc, nguoi, viec, "chiTiet" FROM "PilotDoiNhatKy" ORDER BY luc DESC LIMIT $1`, lim)
            return rs.map(r => ({ id: r.id, luc: Number(r.luc), nguoi: r.nguoi ?? null, viec: r.viec, chiTiet: docJson(r.chiTiet, null) }))
        },
    }
    return kho
}

/** Kho đội trong bộ nhớ — cho bộ kiểm (cùng hợp đồng với khoDoiSql). */
export function khoDoiBoNho(): KhoDoi & { _gian: HangGian[]; _nhatKy: DongNhatKyDoi[]; _khanCap: () => KhanCap | null } {
    const gian: HangGian[] = []
    const nhatKy: DongNhatKyDoi[] = []
    let khanCap: KhanCap | null = null
    const sao = <T>(v: T): T => JSON.parse(JSON.stringify(v))
    const tim = (p: SanDoi, c: string) => gian.find(g => g.platform === p && g.channelId === c)
    const kho: KhoDoi & { _gian: HangGian[]; _nhatKy: DongNhatKyDoi[]; _khanCap: () => KhanCap | null } = {
        _gian: gian, _nhatKy: nhatKy, _khanCap: () => khanCap,
        async dsGian(platform) {
            return sao(gian.filter(g => !platform || g.platform === platform).sort((a, b) => (a.nextRunAt ?? -1) - (b.nextRunAt ?? -1)))
        },
        async layGian(p, c) { const g = tim(p, c); return g ? sao(g) : null },
        async damBaoGian(p, ds) {
            for (const d of ds) {
                if (tim(p, d.channelId)) continue
                gian.push({
                    platform: p, channelId: d.channelId, tamDung: false, lyDoTamDung: null, tamDungBoi: null, tamDungLuc: null, rieng: {},
                    nextRunAt: Math.floor(d.nextRunAt), lastRunAt: null, lastStatus: null, lastSummary: null, loiLien: 0, dangChayDen: null, updatedAt: Date.now(),
                })
            }
        },
        async gianhLuot(p, c, cu, moi, giuDen, now) {
            const g = tim(p, c)
            if (!g || g.tamDung || (g.nextRunAt ?? null) !== (cu ?? null) || (g.dangChayDen != null && g.dangChayDen >= now)) return false
            g.nextRunAt = moi; g.dangChayDen = giuDen; g.updatedAt = now
            return true
        },
        async ketThucLuot(p, c, kq) {
            const g = tim(p, c)
            if (!g) return
            Object.assign(g, { lastRunAt: kq.luc, lastStatus: kq.status, lastSummary: sao(kq.tomTat), loiLien: kq.loiLien, dangChayDen: null, updatedAt: kq.luc })
            if (kq.tuDung) Object.assign(g, { tamDung: true, lyDoTamDung: kq.tuDung.lyDo, tamDungBoi: 'may', tamDungLuc: kq.luc })
        },
        async suaGian(p, c, sua) {
            let g = tim(p, c)
            if (!g) {
                g = { platform: p, channelId: c, tamDung: false, lyDoTamDung: null, tamDungBoi: null, tamDungLuc: null, rieng: {}, nextRunAt: Date.now(), lastRunAt: null, lastStatus: null, lastSummary: null, loiLien: 0, dangChayDen: null, updatedAt: Date.now() }
                gian.push(g)
            }
            Object.assign(g, sao(sua), { updatedAt: Date.now() })
            g.rieng = chuanHoaRieng(g.rieng)
            return sao(g)
        },
        async docKhanCap() { return khanCap ? sao(khanCap) : null },
        async luuKhanCap(k) { khanCap = k ? sao(k) : null },
        async ghiNhatKy(d) { nhatKy.push({ id: crypto.randomUUID(), luc: d.luc ?? Date.now(), nguoi: d.nguoi ?? null, viec: d.viec, chiTiet: d.chiTiet == null ? null : sao(d.chiTiet) }) },
        async dsNhatKy(lim) { return sao([...nhatKy].sort((a, b) => b.luc - a.luc).slice(0, lim)) },
    }
    return kho
}

// ─── Máy có được tự ghi cho gian này không ─────────────────────────────────────

export interface TrangThaiMay {
    khanCap: KhanCap | null
    gian: HangGian | null
    /** lý do máy / AI KHÔNG được tự ghi lên sàn cho gian này — null = được */
    chanMay: string | null
}

const gioVN = (ms: number) => {
    const d = new Date(ms + 7 * 3600_000), p = (n: number) => String(n).padStart(2, '0')
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`
}

export function cauKhanCap(k: KhanCap): string {
    return `ĐANG DỪNG KHẨN CẤP từ ${gioVN(k.luc)}${k.boi ? ` (${String(k.boi).slice(0, 60)})` : ''}: ${k.lyDo.slice(0, 200)} — máy và AI không tự ghi lên sàn; bỏ dừng ở Trung tâm Pilot.`
}
export function cauTamDung(g: HangGian, tenGian?: string | null): string {
    const ai = g.tamDungBoi === 'may' ? 'cầu dao tự dừng' : g.tamDungBoi ? `người dừng: ${String(g.tamDungBoi).slice(0, 60)}` : 'đã tạm dừng'
    return `Gian${tenGian ? ` "${tenGian}"` : ''} đang TẠM DỪNG ở Trung tâm Pilot (${ai}${g.lyDoTamDung ? ` — ${g.lyDoTamDung.slice(0, 200)}` : ''}) — máy và AI không tự ghi lên sàn cho gian này.`
}

/** Đọc dừng khẩn cấp + dòng gian. Đọc hỏng ⇒ chanMay có lý do (an toàn trước: lượt đó máy không tự ghi). */
export async function docTrangThaiMay(kho: KhoDoi, platform: SanDoi, channelId: string | null | undefined, tenGian?: string | null): Promise<TrangThaiMay> {
    try {
        const khanCap = await kho.docKhanCap()
        const gian = channelId ? await kho.layGian(platform, channelId) : null
        const chanMay = khanCap ? cauKhanCap(khanCap) : gian?.tamDung ? cauTamDung(gian, tenGian) : null
        return { khanCap, gian, chanMay }
    } catch (e: any) {
        return {
            khanCap: null, gian: null,
            chanMay: `Không đọc được trạng thái Trung tâm Pilot (${String(e?.message || e).slice(0, 160)}) — lượt này máy không tự ghi lên sàn cho chắc.`,
        }
    }
}

/** Pilot KHÔNG có gian trong đội (Facebook — fanpage): chỉ dừng khẩn cấp cả cửa hàng. null = máy được tự ghi; đọc hỏng ⇒ chặn. */
export async function docChanMayCuaHang(kho: KhoDoi): Promise<string | null> {
    try {
        const k = await kho.docKhanCap()
        return k ? cauKhanCap(k) : null
    } catch (e: any) {
        return `Không đọc được trạng thái Trung tâm Pilot (${String(e?.message || e).slice(0, 160)}) — lượt này máy không tự ghi cho chắc.`
    }
}

/** Kho đội của một ngữ cảnh Pilot: bộ kiểm truyền kho giả (`ctx.doi`), còn lại SQL trên schema cửa hàng. */
export function khoDoiCua(ctx: { prisma: any; doi?: KhoDoi }): KhoDoi {
    return ctx.doi || khoDoiSql(ctx.prisma)
}

// ─── Tóm tắt một lượt ─────────────────────────────────────────────────────────

const laToken = (r: any) => r?.action === 'token'
const canNguoiDong = (r: any) => r?.canNguoi === true || ['failed', 'uncertain', 'partial'].includes(String(r?.status || '')) || laToken(r)

/** Kết quả chu kỳ → tóm tắt gọn cho Trung tâm Pilot + trạng thái lượt ('xong' | 'can-nguoi' | 'loi'). */
export function tomTatLuot(kq: { ok: boolean; executionMode?: string; results?: any[]; message?: string }): { status: string; tomTat: TomTatLuot } {
    const results = Array.isArray(kq.results) ? kq.results : []
    const dem: Record<string, number> = {}
    for (const r of results) { const st = String(r?.status || 'khac'); dem[st] = (dem[st] || 0) + 1 }
    const token = results.some(laToken)
    const gay = !kq.ok || results.some(r => r?.action === 'cycle' && r?.status === 'failed')
    const canNguoi = results.filter(canNguoiDong).map(r => String(r?.message || '').slice(0, 300)).filter(Boolean).slice(0, 5)
    const status = gay || token ? 'loi' : canNguoi.length ? 'can-nguoi' : 'xong'
    return {
        status,
        tomTat: {
            ...(kq.executionMode ? { executionMode: kq.executionMode } : {}),
            dem, canNguoi, ...(token ? { token: true } : {}),
            ...(kq.ok ? {} : { message: String(kq.message || 'Chu kỳ gãy').slice(0, 500) }),
        },
    }
}

// ─── Chạy đội theo lịch ─────────────────────────────────────────────────────────

export interface GianChay { id: string; name: string }
export interface KetQuaDoi {
    executionMode: string
    results: any[]
    daChay: { channelId: string; ten: string; status: string }[]
    /** gian tới hẹn mà hết ngân sách nhịp — chạy ở nhịp sau */
    conCho: number
    tuDung: string[]
}

/**
 * MỘT lượt đội của MỘT sàn: gian tới hẹn chạy tuần tự (hẹn sớm nhất trước) tới khi hết ngân sách `hanMs`.
 * `chay(kenhId)` = một chu kỳ của Pilot sàn đó cho đúng gian (ném = lượt hỏng).
 */
export async function chayDoi(o: {
    kho: KhoDoi; platform: SanDoi; nhipMacDinhPhut: number
    dsGian: () => Promise<GianChay[]>
    chay: (kenhId: string) => Promise<{ executionMode?: string; results?: any[] }>
    prisma?: any
    hanMs?: number
    bayGio?: () => number
}): Promise<KetQuaDoi> {
    const gio = o.bayGio || Date.now
    const batDau = gio()
    const han = batDau + (o.hanMs ?? HAN_NHIP_MS)
    const kenh = await o.dsGian()
    const out: KetQuaDoi = { executionMode: 'preview', results: [], daChay: [], conCho: 0, tuDung: [] }
    if (!kenh.length) return out
    const nhipMs = (g: HangGian | null) => Math.max(15, g?.rieng.nhipPhut || o.nhipMacDinhPhut || 180) * 60_000
    // gian mới vào đội: dàn hẹn đều trong MỘT nhịp — 100 gian không ập vào cùng một phút
    const coSan = new Map((await o.kho.dsGian(o.platform)).map(g => [g.channelId, g]))
    const moi = kenh.filter(c => !coSan.has(c.id))
    if (moi.length) {
        const buoc = Math.floor(Math.max(15, o.nhipMacDinhPhut || 180) * 60_000 / Math.max(kenh.length, 1))
        await o.kho.damBaoGian(o.platform, moi.map((c, i) => ({ channelId: c.id, nextRunAt: batDau + i * buoc })))
    }
    const hang = new Map((await o.kho.dsGian(o.platform)).map(g => [g.channelId, g]))
    const toiHen = kenh
        .map(c => ({ c, g: hang.get(c.id) || null }))
        .filter(x => x.g && !x.g.tamDung && (x.g.nextRunAt ?? 0) <= batDau && !(x.g.dangChayDen != null && x.g.dangChayDen >= batDau))
        .sort((a, b) => (a.g!.nextRunAt ?? 0) - (b.g!.nextRunAt ?? 0))
    for (let i = 0; i < toiHen.length; i++) {
        const { c, g } = toiHen[i]
        const now = gio()
        if (now >= han) { out.conCho = toiHen.length - i; break }
        if (!(await o.kho.gianhLuot(o.platform, c.id, g!.nextRunAt, now + nhipMs(g), now + GIU_LUOT_MS, now))) continue
        let kq: { ok: boolean; executionMode?: string; results?: any[]; message?: string }
        try {
            const r = await o.chay(c.id)
            kq = { ok: true, executionMode: r?.executionMode, results: r?.results || [] }
        } catch (e: any) {
            kq = { ok: false, message: String(e?.message || e).slice(0, 500) }
        }
        if (kq.executionMode) out.executionMode = kq.executionMode
        const { status, tomTat } = tomTatLuot(kq)
        const loiLien = status === 'loi' ? (g!.loiLien || 0) + 1 : 0
        const lyDoLoi = tomTat.message || tomTat.canNguoi[0] || 'lượt hỏng'
        const tuDung = loiLien >= TRAN_LOI_LIEN ? { lyDo: `Tự tạm dừng sau ${loiLien} lượt hỏng liên tiếp — lần cuối: ${lyDoLoi.slice(0, 300)}` } : undefined
        await o.kho.ketThucLuot(o.platform, c.id, { luc: gio(), status, tomTat, loiLien, tuDung }).catch((e: any) => {
            console.error(`[DoiPilot] ghi kết quả gian ${c.id} hỏng:`, e?.message || e)
        })
        out.daChay.push({ channelId: c.id, ten: c.name, status })
        if (!kq.ok) out.results.push({ action: 'cycle', status: 'failed', channel: c.name, message: `[${c.name}] ${kq.message}` })
        for (const r of kq.results || []) out.results.push({ ...r, channel: c.name, message: `[${c.name}] ${r?.message ?? ''}` })
        if (tuDung) {
            out.tuDung.push(c.name)
            out.results.push({ action: 'cycle', status: 'failed', canNguoi: true, channel: c.name, message: `[${c.name}] CẦU DAO: ${tuDung.lyDo} Sửa xong bấm «Chạy lại» ở Trung tâm Pilot.` })
            await o.kho.ghiNhatKy({ nguoi: 'may', viec: 'cau-dao', chiTiet: { platform: o.platform, channelId: c.id, ten: c.name, lyDo: tuDung.lyDo } }).catch(() => { })
            if (o.prisma) {
                await guiTinPilot(o.prisma, `${TEN_SAN[o.platform]} Pilot`, `${TEN_SAN[o.platform]} Pilot: gian "${c.name}" tự tạm dừng`,
                    `${tuDung.lyDo.slice(0, 400)} — mở Trung tâm Pilot để xem và chạy lại.`).catch(() => { })
            }
        }
    }
    return out
}

// ─── Thao tác của người (Trung tâm Pilot) ──────────────────────────────────────

export async function datKhanCap(kho: KhoDoi, o: { bat: boolean; lyDo?: string; nguoi?: string | null }): Promise<KhanCap | null> {
    if (o.bat) {
        const lyDo = String(o.lyDo || '').trim().slice(0, 300) || 'Chủ shop bấm Dừng khẩn cấp'
        const k: KhanCap = { lyDo, boi: o.nguoi ?? null, luc: Date.now() }
        await kho.luuKhanCap(k)
        await kho.ghiNhatKy({ nguoi: o.nguoi ?? null, viec: 'dung-khan-cap', chiTiet: { lyDo } })
        return k
    }
    const cu = await kho.docKhanCap()
    await kho.luuKhanCap(null)
    if (cu) await kho.ghiNhatKy({ nguoi: o.nguoi ?? null, viec: 'bo-dung-khan-cap', chiTiet: { lyDoCu: cu.lyDo, tuLuc: cu.luc } })
    return null
}

/** Sửa một gian: tạm dừng / chạy lại, ghi đè chế độ, nhịp, trần ghi. `null` ở trường ghi đè = bỏ ghi đè (theo chung). */
export async function suaGianDoi(kho: KhoDoi, o: {
    platform: SanDoi; channelId: string; tenGian?: string; nguoi?: string | null
    tamDung?: boolean; lyDo?: string
    cheDo?: 'preview' | 'auto' | null; nhipPhut?: number | null; tranGhiNgay?: number | null
}): Promise<HangGian> {
    const cu = await kho.layGian(o.platform, o.channelId)
    const sua: Partial<HangGian> = {}
    const thayDoi: string[] = []
    if (typeof o.tamDung === 'boolean' && o.tamDung !== (cu?.tamDung === true)) {
        if (o.tamDung) {
            Object.assign(sua, { tamDung: true, lyDoTamDung: String(o.lyDo || '').trim().slice(0, 300) || 'Người tạm dừng', tamDungBoi: o.nguoi || 'nguoi', tamDungLuc: Date.now() })
            thayDoi.push('tạm dừng')
        } else {
            // chạy lại: xoá đếm lỗi để cầu dao không bật lại ngay lượt đầu; hẹn chạy sớm
            Object.assign(sua, { tamDung: false, lyDoTamDung: null, tamDungBoi: null, tamDungLuc: null, loiLien: 0, nextRunAt: Date.now() })
            thayDoi.push('chạy lại')
        }
    }
    const rieng: RiengGian = { ...(cu?.rieng || {}) }
    let doiRieng = false
    if (o.cheDo !== undefined) { if (o.cheDo === null) delete rieng.cheDo; else if (o.cheDo === 'auto' || o.cheDo === 'preview') rieng.cheDo = o.cheDo; else throw new ToolError('Chế độ chỉ nhận preview / auto / null'); doiRieng = true }
    if (o.nhipPhut !== undefined) { if (o.nhipPhut === null) delete rieng.nhipPhut; else rieng.nhipPhut = Number(o.nhipPhut); doiRieng = true }
    if (o.tranGhiNgay !== undefined) { if (o.tranGhiNgay === null) delete rieng.tranGhiNgay; else rieng.tranGhiNgay = Number(o.tranGhiNgay); doiRieng = true }
    if (doiRieng) {
        const chuan = chuanHoaRieng(rieng)
        if (o.nhipPhut != null && chuan.nhipPhut == null) throw new ToolError('Nhịp phải là số phút > 0')
        if (o.tranGhiNgay != null && chuan.tranGhiNgay == null) throw new ToolError('Trần ghi / ngày phải là số > 0')
        sua.rieng = chuan
        thayDoi.push(`ghi đè: ${JSON.stringify(chuan)}`)
    }
    if (!thayDoi.length) return cu || kho.suaGian(o.platform, o.channelId, {})
    const moi = await kho.suaGian(o.platform, o.channelId, sua)
    await kho.ghiNhatKy({ nguoi: o.nguoi ?? null, viec: 'sua-gian', chiTiet: { platform: o.platform, channelId: o.channelId, ten: o.tenGian || null, thayDoi } })
    return moi
}

// ─── Trạng thái cho Trung tâm Pilot ───────────────────────────────────────────

const BANG_PILOT: Record<SanDoi, string> = { shopee: 'ShopeePilot', tiktok: 'TikTokPilot', lazada: 'LazadaPilot' }

async function coBangSql(prisma: any, ten: string): Promise<boolean> {
    const rs: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass($1)::text AS t`, `"${ten}"`)
    return !!rs?.[0]?.t
}

/** Cấu hình thô của Pilot một sàn (không tạo bảng hộ) — null = cửa hàng chưa dùng Pilot đó. */
async function docCauHinhTho(prisma: any, tien: string, cotGian: string, cotCheDo: string): Promise<any | null> {
    if (!(await coBangSql(prisma, `${tien}Config`))) return null
    const [r] = await prisma.$queryRawUnsafe(`SELECT ${cotGian} AS gian, ${cotCheDo} AS "cheDo", schedule, "nextRunAt"::float8 AS "nextRunAt",
                                                     "lastRunAt"::float8 AS "lastRunAt", "lastResult" FROM "${tien}Config" WHERE id = 'default'`)
    if (!r) return { gian: null, cheDo: 'preview', lich: {}, nextRunAt: null, lastRunAt: null, lastResult: null }
    const kq = docJson(r.lastResult, null)
    return {
        gian: r.gian ?? null, cheDo: r.cheDo === 'auto' ? 'auto' : r.cheDo || 'preview', lich: docJson(r.schedule, {}) || {},
        nextRunAt: so(r.nextRunAt), lastRunAt: so(r.lastRunAt),
        lastResult: kq ? { ok: kq.ok !== false, message: kq.message ? String(kq.message).slice(0, 300) : undefined, ...tomTatLuot({ ok: kq.ok !== false, results: kq.results, executionMode: kq.executionMode, message: kq.message }) } : null,
    }
}

async function demTheoGian(prisma: any, sql: string, ...v: any[]): Promise<Map<string, number> | null> {
    try {
        const rs: any[] = await prisma.$queryRawUnsafe(sql, ...v)
        return new Map(rs.map(r => [String(r.gian ?? ''), Number(r.n) || 0]))
    } catch { return null }
}

/**
 * Trạng thái Trung tâm Pilot: mọi gian Shopee / TikTok / Lazada của cửa hàng + Facebook / Ads Pilot, đội, dừng khẩn cấp,
 * nhật ký điều hành. `tienIch` = tiện ích Pilot cửa hàng được bật (gian của sàn chưa bật vẫn hiện, đánh dấu chưa bật).
 * KHÔNG trả token / khoá — chỉ cờ "đã uỷ quyền".
 */
export async function xayTrangThaiDoi(prisma: any, o: { tienIch: string[]; kho?: KhoDoi; bayGio?: number }): Promise<any> {
    const now = o.bayGio ?? Date.now()
    const kho = o.kho || khoDoiSql(prisma)
    const dauNgay = Math.floor((now + 7 * 3600_000) / 86400_000) * 86400_000 - 7 * 3600_000
    const kenh: any[] = await prisma.onlineChannel.findMany({
        where: { platform: { in: [...SAN_DOI] } },
        select: { id: true, name: true, platform: true, status: true, shopId: true, accessToken: true, tokenExpiresAt: true, lastSyncAt: true },
        orderBy: { createdAt: 'asc' },
    })
    let khanCap: KhanCap | null = null, hangDoi: HangGian[] = [], loiDocDoi: string | null = null
    try { khanCap = await kho.docKhanCap(); hangDoi = await kho.dsGian() } catch (e: any) { loiDocDoi = String(e?.message || e).slice(0, 200) }
    const nhatKy = await kho.dsNhatKy(30).catch(() => [])
    // đơn 7 ngày theo gian (đơn về — ngày tạo đơn), bỏ đơn huỷ / chưa thanh toán
    const don = new Map<string, { n: number; tong: number }>()
    try {
        const rs: any[] = await prisma.$queryRawUnsafe(
            `SELECT "channelId" AS gian, COUNT(*)::int AS n, COALESCE(SUM(total), 0)::float8 AS tong FROM "OnlineOrder"
              WHERE "createdAt" >= $1 AND status NOT IN ('CANCELLED','IN_CANCEL','UNPAID','cancelled','cancelling') GROUP BY "channelId"`,
            new Date(now - 7 * 86400_000))
        for (const r of rs) don.set(String(r.gian), { n: Number(r.n) || 0, tong: Number(r.tong) || 0 })
    } catch { /* để trống — trang hiện "—" */ }

    const san: any[] = []
    for (const p of SAN_DOI) {
        const tienIch = `${p}_pilot`
        const batTienIch = o.tienIch.includes(tienIch)
        const ds = kenh.filter(c => c.platform === p)
        if (!ds.length && !batTienIch) continue
        const tien = BANG_PILOT[p]
        let cfg: any = null, loiCfg: string | null = null
        try { cfg = await docCauHinhTho(prisma, tien, '"channelId"', '"executionMode"') } catch (e: any) { loiCfg = String(e?.message || e).slice(0, 200) }
        const coBangPilot = !!cfg
        const doi = cfg?.lich?.allChannels === true
        const gianChon = cfg?.gian || (ds.length === 1 ? ds[0].id : null)
        // Shopee ghi gian vào kế hoạch / sổ ghi ⇒ đếm được theo gian; TikTok / Lazada (một gian) ⇒ cả sổ thuộc gian đang chọn
        const theoGian = p === 'shopee'
        const nhap = coBangPilot ? await demTheoGian(prisma, theoGian
            ? `SELECT data::jsonb->>'channelId' AS gian, COUNT(*)::int AS n FROM "${tien}Plan" WHERE status = 'draft' GROUP BY 1`
            : `SELECT NULL AS gian, COUNT(*)::int AS n FROM "${tien}Plan" WHERE status = 'draft'`) : new Map()
        const ghi = coBangPilot ? await demTheoGian(prisma, theoGian
            ? `SELECT payload::jsonb->>'channelId' AS gian, COUNT(*)::int AS n FROM "${tien}Write" WHERE "createdAt" >= $1 AND action <> 'config' GROUP BY 1`
            : `SELECT NULL AS gian, COUNT(*)::int AS n FROM "${tien}Write" WHERE "createdAt" >= $1 AND action <> 'config'`, dauNgay) : new Map()
        const lichBat = cfg?.lich?.enabled === true
        const nhipChung = Number(cfg?.lich?.intervalMinutes) || 180
        const gian = ds.map(c => {
            const h = hangDoi.find(g => g.platform === p && g.channelId === c.id) || null
            const trongDoi = doi ? !!(c.accessToken && c.shopId) : c.id === gianChon
            const cheDo = h?.rieng.cheDo || cfg?.cheDo || 'preview'
            // gian chạy theo đội ⇒ hẹn / lượt cuối của dòng gian; gian chạy một mình ⇒ của cấu hình chung
            const hen = doi ? (h?.nextRunAt ?? null) : (c.id === gianChon ? cfg?.nextRunAt ?? null : null)
            const lanCuoi = doi ? (h?.lastRunAt ?? null) : (c.id === gianChon ? cfg?.lastRunAt ?? null : null)
            const ketQua = doi ? (h?.lastSummary ? { status: h.lastStatus, tomTat: h.lastSummary } : null)
                : (c.id === gianChon && cfg?.lastResult ? { status: cfg.lastResult.status, tomTat: cfg.lastResult.tomTat } : null)
            /* dòng không mang gian ('' — kế hoạch / sổ ghi lập trước khi ghi gian, hoặc TikTok / Lazada một gian) thuộc gian đang
             * chọn; Shopee còn cộng phần đã mang đúng gian này */
            const dem = (m: Map<string, number> | null) => m == null ? null : (theoGian ? (m.get(c.id) || 0) : 0) + (c.id === gianChon ? (m.get('') || 0) : 0)
            return {
                id: c.id, name: c.name, platform: p, uyQuyen: !!(c.accessToken && c.shopId),
                tokenHetHan: c.tokenExpiresAt ? new Date(c.tokenExpiresAt).getTime() < now : false,
                trongDoi, cheDo, cheDoRieng: h?.rieng.cheDo || null, nhipPhut: h?.rieng.nhipPhut || null, tranGhiNgay: h?.rieng.tranGhiNgay || null,
                tamDung: h?.tamDung === true, lyDoTamDung: h?.lyDoTamDung || null, tamDungBoi: h?.tamDungBoi || null, tamDungLuc: h?.tamDungLuc ?? null,
                loiLien: h?.loiLien || 0, dangChay: !!(h?.dangChayDen && h.dangChayDen > now),
                hen, lanCuoi, ketQua,
                treLich: !!(lichBat && trongDoi && !h?.tamDung && hen != null && hen < now - TRE_LICH_MS),
                nhapCho: dem(nhap),
                ghiHomNay: dem(ghi),
                don7Ngay: don.get(c.id)?.n ?? 0, giaTriDon7Ngay: don.get(c.id)?.tong ?? 0,
            }
        })
        san.push({
            platform: p, ten: TEN_SAN[p], batTienIch, coDungPilot: coBangPilot, loiCauHinh: loiCfg,
            cheDo: cfg?.cheDo || 'preview', lichBat, nhipPhut: nhipChung, doi, gianChon,
            hoTroDoi: p === 'shopee',
            gian,
        })
    }

    // Facebook / Ads Pilot: chỉ thẻ trạng thái (không theo gian sàn). Ads KHÔNG theo nút dừng khẩn cấp.
    const khac: any[] = []
    if (o.tienIch.includes('facebook_pilot')) {
        for (const [tien, ten, cotGian, cotCheDo, theoKhanCap] of [
            ['FacebookPilot', 'Facebook Pilot', '"pageId"', '"executionMode"', true],
            ['FacebookAdsPilot', 'Ads Pilot', '"adAccountId"', 'mode', false],
        ] as const) {
            let cfg: any = null, loi: string | null = null
            try { cfg = await docCauHinhTho(prisma, tien, cotGian, cotCheDo) } catch (e: any) { loi = String(e?.message || e).slice(0, 200) }
            khac.push({
                ten, coDungPilot: !!cfg, loiCauHinh: loi, cheDo: cfg?.cheDo || 'preview', lichBat: cfg?.lich?.enabled === true,
                hen: cfg?.nextRunAt ?? null, lanCuoi: cfg?.lastRunAt ?? null, ketQua: cfg?.lastResult ? { status: cfg.lastResult.status, tomTat: cfg.lastResult.tomTat } : null,
                theoKhanCap,
            })
        }
    }

    const tatCa = san.flatMap(s => s.gian)
    return {
        bayGio: now,
        khanCap, loiDocDoi,
        tongQuan: {
            soGian: tatCa.length,
            trongDoi: tatCa.filter(g => g.trongDoi).length,
            tamDung: tatCa.filter(g => g.tamDung).length,
            loi: tatCa.filter(g => g.ketQua?.status === 'loi' || g.loiLien > 0).length,
            treLich: tatCa.filter(g => g.treLich).length,
            nhapCho: tatCa.reduce((s, g) => s + (g.nhapCho || 0), 0),
            ghiHomNay: tatCa.reduce((s, g) => s + (g.ghiHomNay || 0), 0),
            tuDong: tatCa.filter(g => g.trongDoi && g.cheDo === 'auto' && !g.tamDung).length,
        },
        san, khac, nhatKy,
        hang: { HAN_NHIP_MS, TRAN_LOI_LIEN, TRE_LICH_MS },
    }
}
