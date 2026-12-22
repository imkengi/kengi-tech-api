/**
 * ĐƠN SHOPEE MII → HOÁ ĐƠN KIOTVIET ĐỂ TRỪ TỒN — phần ĐỌC/GHI (21/12/2026). Lý do và luật: xem lib/miiKiotViet.ts.
 *
 * Hai bảng ở schema public (tạo lúc chạy, không cần migrate):
 *   MiiKiotVietCauHinh  — mỗi cửa hàng bán MII một dòng: cửa hàng mẹ có KiotViet, chi nhánh, người bán, kênh, đối tác giao,
 *                         từ ngày, công tắc tự lập mỗi giờ (mặc định TẮT).
 *   MiiHoaDonKiotViet   — mỗi phiếu MII một dòng, KHOÁ (con, sn) — chống lập trùng hai lớp: dòng giữ chỗ trước khi gọi
 *                         KiotViet + mã hoá đơn HDMII_<sn> xin KiotViet đặt.
 *     dang_lap  đã giữ chỗ, đang/đã gọi KiotViet mà CHƯA RÕ kết cục ⇒ KHÔNG tự lập lại (lập lại là trừ tồn hai lần);
 *               lượt sau tra hoá đơn theo mã HDMII_ nếu KiotViet giữ mã của mình, không thì để người soát
 *     xong      đã có hoá đơn (kvId, kvMa)
 *     bo_qua    mọi dòng của phiếu đều bị bỏ (thiếu tồn, KiotViet không có mã) — không gọi KiotViet; không tự làm lại
 *     loi       KiotViet TỪ CHỐI (4xx) ⇒ chắc chắn chưa có hoá đơn; lượt sau thử lại, tối đa 3 lần
 *     dang_huy / da_huy / loi_huy — phiếu MII bị huỷ hoặc S-Retail trả hàng ⇒ huỷ hoá đơn KiotViet để cộng tồn lại
 *
 * Mặc định CHẠY THỬ (không gọi API ghi, không ghi dòng nào). Ghi thật chỉ qua POST /admin/mii-kiotviet với con số đã gật,
 * hoặc nhịp phút 41 mỗi giờ (routes/cronTick.ts) khi công tắc bật. Hai đường giữ CÙNG một khoá CSDL (lib/khoaViecNen).
 */
import { KV, KiotVietError, type KiotVietCreds } from './kiotviet'
import * as K from '../lib/miiKiotViet'
import { maDonMii } from '../lib/miiShopee'
import { DAU_CHO_HANG_VE } from '../lib/donHoanTienSan'
import { moTaLoi } from '../lib/gomLoi'

export const BANG_HD = '"public"."MiiHoaDonKiotViet"'
export const BANG_CH = '"public"."MiiKiotVietCauHinh"'
const TIEN_TO_PHIEU = 'ONLINE-MII-'
const SCHEMA_RE = /^[A-Za-z0-9_]+$/
/** Trần đọc đầu phiếu một lượt — chạm trần thì BÁO, không im (trần cắt âm thầm) */
const TRAN_PHIEU = 20_000
const THU_TOI_DA = 3
/** Tên khoá việc nền (lib/khoaViecNen) — nhịp hằng giờ và đường quản trị ghi thật dùng chung */
export const khoaViecKvMii = (con: string) => `mii-kv:${con}`

/** Phần client CSDL mà dịch vụ dùng (registry) — bộ kiểm thay bằng bản giả. */
export interface DbRaw {
    $queryRawUnsafe<T = any>(sql: string, ...values: any[]): Promise<T>
    $executeRawUnsafe(sql: string, ...values: any[]): Promise<number>
}

/** Bốn việc với KiotViet — bộ kiểm thay bằng bản giả. `hang` / `hoaDonTheoMa` trả null CHỈ khi KiotViet nói «không có» (404). */
export interface KvMii {
    hang(ma: string): Promise<any | null>
    tao(than: Record<string, any>): Promise<any>
    huy(id: number): Promise<any>
    hoaDonTheoMa(ma: string): Promise<any | null>
    /** KiotViet có cho bán khi hết hàng không (GET /settings → AllowSellWhenOutStock) */
    choBanAm(): Promise<boolean>
}

const la404 = (e: any) => e instanceof KiotVietError && e.status === 404
export function kvMiiThat(creds: KiotVietCreds): KvMii {
    return {
        hang: async ma => { try { return await KV.productByCode(creds, ma) } catch (e) { if (la404(e)) return null; throw e } },
        tao: than => KV.createInvoice(creds, than),
        huy: id => KV.cancelInvoice(creds, id),
        hoaDonTheoMa: async ma => { try { return await KV.invoiceByCode(creds, ma) } catch (e) { if (la404(e)) return null; throw e } },
        // Đo 22/12/2026: /settings trả object phẳng { AllowSellWhenOutStock, AllowOrderWhenOutStock, … }
        choBanAm: async () => { const s: any = await KV.raw(creds, '/settings'); return s?.AllowSellWhenOutStock === true },
    }
}

/** Lỗi KiotViet giữ NGUYÊN VĂN (lỗi bên thứ ba phải đọc được, không bọc thành «Internal server error»). */
export function loiKv(e: any): string {
    if (e instanceof KiotVietError) {
        const than = String(e.body || '')
        return `${e.message}${than && !e.message.includes(than.slice(0, 40)) ? ` — ${than.slice(0, 300)}` : ''}`.slice(0, 600)
    }
    return moTaLoi(e).slice(0, 600)
}

/** 4xx (trừ 408/429) = KiotViet đã đọc và TỪ CHỐI ⇒ chắc chắn không có hoá đơn. Còn lại (mạng, hết giờ, 5xx) = chưa rõ. */
export function laTuChoi(e: any): boolean {
    return e instanceof KiotVietError && typeof e.status === 'number' && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429
}

// ─── bảng ────────────────────────────────────────────────────────────────────

let bangSan: Promise<void> | null = null
export function damBaoBangKvMii(db: DbRaw): Promise<void> {
    if (!bangSan) {
        bangSan = (async () => {
            const tao = async (sql: string) => {
                try { await db.$executeRawUnsafe(sql) } catch (e: any) {
                    // Hai bản máy cùng tạo một lúc: Postgres có thể ném trùng pg_type dù có IF NOT EXISTS
                    if (!/already exists|duplicate key value/i.test(String(e?.message || ''))) throw e
                }
            }
            await tao(`CREATE TABLE IF NOT EXISTS ${BANG_CH} (
                "con"        TEXT PRIMARY KEY,
                "me"         TEXT NOT NULL,
                "bat"        BOOLEAN NOT NULL DEFAULT false,
                "chiNhanh"   BIGINT NOT NULL,
                "nguoiBan"   BIGINT NOT NULL,
                "kenh"       BIGINT,
                "doiTacGiao" BIGINT,
                "tuNgay"     DATE NOT NULL,
                "capNhatLuc" TIMESTAMPTZ NOT NULL DEFAULT now()
            )`)
            // Mã để kho kiểm lại, chốt theo mốc lúc tạo phiếu: { "<sku>": "<ISO>" } (lib/miiKiotViet.ts KhoKiem) — thêm 22/12/2026
            await tao(`ALTER TABLE ${BANG_CH} ADD COLUMN IF NOT EXISTS "khoKiem" JSONB`)
            await tao(`CREATE TABLE IF NOT EXISTS ${BANG_HD} (
                "con"        TEXT NOT NULL,
                "sn"         TEXT NOT NULL,
                "me"         TEXT NOT NULL,
                "trangThai"  TEXT NOT NULL,
                "kvId"       BIGINT,
                "kvMa"       TEXT,
                "soCai"      INT NOT NULL DEFAULT 0,
                "tien"       BIGINT NOT NULL DEFAULT 0,
                "chiTiet"    JSONB,
                "loi"        TEXT,
                "soLanThu"   INT NOT NULL DEFAULT 0,
                "taoLuc"     TIMESTAMPTZ NOT NULL DEFAULT now(),
                "capNhatLuc" TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY ("con", "sn")
            )`)
        })().catch(e => { bangSan = null; throw e })
    }
    return bangSan
}

export interface CauHinhMiiKv extends K.CauHinhKv {
    con: string
    me: string
    bat: boolean
    /** 'YYYY-MM-DD' — phiếu MII có ngày bán (giờ VN) từ ngày này */
    tuNgay: string
    /** mã để kho kiểm lại → mốc ISO: dòng mã đó trên phiếu tạo trước/đúng mốc thì không trừ */
    khoKiem: Record<string, string>
}

const docJson = (x: any): any => { if (typeof x !== 'string') return x; try { return JSON.parse(x) } catch { return null } }
/** Chỉ giữ cặp mã → mốc hợp lệ (dữ liệu hỏng thì bỏ cặp đó, không đoán) */
function gonKhoKiem(x: any): Record<string, string> {
    const o = docJson(x)
    const ra: Record<string, string> = {}
    if (o && typeof o === 'object' && !Array.isArray(o)) {
        for (const [k, v] of Object.entries(o)) if (k.trim() && typeof v === 'string' && !Number.isNaN(Date.parse(v))) ra[k.trim()] = new Date(v).toISOString()
    }
    return ra
}
export const khoKiemTu = (r: Record<string, string>): K.KhoKiem => new Map(Object.entries(r).map(([k, v]) => [k, new Date(v)]))

/**
 * MỞ LẠI đơn đã 'bo_qua' CHỈ vì các mã cho trước (chủ shop quyết trừ — vd đã bật cho bán khi hết hàng bên KiotViet): bỏ chốt các mã
 * đó + xoá dòng bo_qua mà MỌI dòng bỏ đều thuộc các mã đó ⇒ lượt sau xét lại như đơn mới. Dòng bo_qua có mã khác, dòng 'xong'
 * (đã có hoá đơn) giữ nguyên. Gọi dưới khoá việc nền `khoaViecKvMii(con)`.
 */
export async function moLaiBoQuaKvMii(db: DbRaw, con: string, ma: string[]): Promise<{ sn: string[]; khoKiem: Record<string, string> | null }> {
    await damBaoBangKvMii(db)
    const ds = [...new Set(ma.map(m => String(m).trim()).filter(Boolean))]
    if (!ds.length) return { sn: [], khoKiem: null }
    const khoKiem = await ghiKhoKiemKvMii(db, con, {}, ds)
    const r: any[] = await db.$queryRawUnsafe(
        `DELETE FROM ${BANG_HD} h
          WHERE h."con" = $1 AND h."trangThai" = 'bo_qua'
            AND jsonb_typeof(h."chiTiet"->'boQua') = 'array' AND jsonb_array_length(h."chiTiet"->'boQua') > 0
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(h."chiTiet"->'boQua') b
                             WHERE (b->>'sku') IS NULL OR (b->>'sku') NOT IN (SELECT jsonb_array_elements_text($2::jsonb)))
          RETURNING h."sn"`, con, JSON.stringify(ds))
    return { sn: (r || []).map(x => String(x.sn)), khoKiem }
}

export async function docCauHinhKvMii(db: DbRaw, con: string): Promise<CauHinhMiiKv | null> {
    await damBaoBangKvMii(db)
    const r: any[] = await db.$queryRawUnsafe(
        `SELECT "con","me","bat","chiNhanh"::text AS "chiNhanh","nguoiBan"::text AS "nguoiBan","kenh"::text AS "kenh",
                "doiTacGiao"::text AS "doiTacGiao", to_char("tuNgay",'YYYY-MM-DD') AS "tuNgay", "khoKiem"
           FROM ${BANG_CH} WHERE "con" = $1`, con)
    const c = r?.[0]
    if (!c) return null
    const so = (x: any) => (x === null || x === undefined ? null : Number(x))
    return {
        con: c.con, me: c.me, bat: !!c.bat, tuNgay: c.tuNgay, khoKiem: gonKhoKiem(c.khoKiem),
        chiNhanh: Number(c.chiNhanh), nguoiBan: Number(c.nguoiBan), kenh: so(c.kenh), doiTacGiao: so(c.doiTacGiao),
    }
}

/**
 * Ghi mã để kho kiểm lại. `them`: mã → mốc (mốc cũ muộn hơn thì GIỮ mốc cũ — không bao giờ thu hẹp phần đã chốt);
 * `xoa`: bỏ chốt hẳn mã đó — chỉ tác động phiếu CHƯA có dòng trong bảng (đơn đã 'bo_qua'/'xong' giữ nguyên, không tự lập bù). Trả bản sau khi ghi.
 */
export async function ghiKhoKiemKvMii(db: DbRaw, con: string, them: Record<string, Date>, xoa: string[] = []): Promise<Record<string, string> | null> {
    await damBaoBangKvMii(db)
    const r: any[] = await db.$queryRawUnsafe(`SELECT "khoKiem" FROM ${BANG_CH} WHERE "con" = $1`, con)
    if (!r?.length) return null
    const cu = gonKhoKiem(r[0].khoKiem)
    for (const [ma, den] of Object.entries(them)) {
        const k = ma.trim()
        if (!k || Number.isNaN(den.getTime())) continue
        if (!cu[k] || Date.parse(cu[k]) < den.getTime()) cu[k] = den.toISOString()
    }
    for (const ma of xoa) delete cu[ma.trim()]
    await db.$executeRawUnsafe(`UPDATE ${BANG_CH} SET "khoKiem" = $2::jsonb, "capNhatLuc" = now() WHERE "con" = $1`, con, JSON.stringify(cu))
    return cu
}

export async function luuCauHinhKvMii(db: DbRaw, c: Omit<CauHinhMiiKv, 'bat' | 'khoKiem'>): Promise<void> {
    await damBaoBangKvMii(db)
    await db.$executeRawUnsafe(
        `INSERT INTO ${BANG_CH} ("con","me","bat","chiNhanh","nguoiBan","kenh","doiTacGiao","tuNgay","capNhatLuc")
         VALUES ($1, $2, false, $3::bigint, $4::bigint, $5::bigint, $6::bigint, $7::date, now())
         ON CONFLICT ("con") DO UPDATE SET "me" = EXCLUDED."me", "chiNhanh" = EXCLUDED."chiNhanh", "nguoiBan" = EXCLUDED."nguoiBan",
             "kenh" = EXCLUDED."kenh", "doiTacGiao" = EXCLUDED."doiTacGiao", "tuNgay" = EXCLUDED."tuNgay", "capNhatLuc" = now()`,
        c.con, c.me, String(c.chiNhanh), String(c.nguoiBan), c.kenh === null ? null : String(c.kenh),
        c.doiTacGiao === null ? null : String(c.doiTacGiao), c.tuNgay)
}

export async function datCongTacKvMii(db: DbRaw, con: string, bat: boolean): Promise<boolean> {
    await damBaoBangKvMii(db)
    const n = await db.$executeRawUnsafe(`UPDATE ${BANG_CH} SET "bat" = $2, "capNhatLuc" = now() WHERE "con" = $1`, con, bat)
    return n > 0
}

/** Khoá KiotViet của cửa hàng mẹ — đọc qua registry để không mở thêm client cửa hàng. null = chưa nối KiotViet. */
export async function docKhoaKvMe(db: DbRaw, me: string): Promise<KiotVietCreds | null> {
    const s: any[] = await db.$queryRawUnsafe(`SELECT "schema" FROM "public"."Store" WHERE "code" = $1 LIMIT 1`, me)
    const schema = String(s?.[0]?.schema || '')
    if (!SCHEMA_RE.test(schema)) return null
    const r: any[] = await db.$queryRawUnsafe(
        `SELECT "clientId","clientSecret","retailer" FROM "${schema}"."KiotVietConfig" WHERE "id" = 'default' LIMIT 1`)
    const c = r?.[0]
    if (!c?.clientId || !c?.clientSecret || !c?.retailer) return null
    return { clientId: String(c.clientId).trim(), clientSecret: String(c.clientSecret).trim(), retailer: String(c.retailer).trim() }
}

export interface DongBangKv {
    sn: string
    trangThai: string
    kvId: number | null
    kvMa: string | null
    soLanThu: number
    loi: string | null
}

async function docBang(db: DbRaw, con: string): Promise<Map<string, DongBangKv>> {
    const r: any[] = await db.$queryRawUnsafe(
        `SELECT "sn","trangThai","kvId"::text AS "kvId","kvMa","soLanThu","loi" FROM ${BANG_HD} WHERE "con" = $1`, con)
    return new Map((r || []).map(d => [String(d.sn), {
        sn: String(d.sn), trangThai: String(d.trangThai), kvId: d.kvId === null || d.kvId === undefined ? null : Number(d.kvId),
        kvMa: d.kvMa ?? null, soLanThu: Number(d.soLanThu) || 0, loi: d.loi ?? null,
    }]))
}

/** Giữ chỗ trước khi gọi KiotViet: dòng mới, hoặc dòng `loi` còn lượt thử. Không giữ được (lượt khác đang làm / đã xong) ⇒ false. */
async function giuChoLap(db: DbRaw, con: string, me: string, sn: string): Promise<boolean> {
    const r: any[] = await db.$queryRawUnsafe(
        `INSERT INTO ${BANG_HD} AS h ("con","sn","me","trangThai","soLanThu","taoLuc","capNhatLuc")
         VALUES ($1, $2, $3, 'dang_lap', 1, now(), now())
         ON CONFLICT ("con","sn") DO UPDATE SET "trangThai" = 'dang_lap', "soLanThu" = h."soLanThu" + 1, "loi" = NULL, "capNhatLuc" = now()
          WHERE h."trangThai" = 'loi' AND h."soLanThu" < ${THU_TOI_DA}
         RETURNING h."sn"`, con, sn, me)
    return (r || []).length > 0
}

async function ghiXong(db: DbRaw, con: string, sn: string, kvId: number | null, kvMa: string | null, soCai: number, tien: number, chiTiet: any): Promise<void> {
    await db.$executeRawUnsafe(
        `UPDATE ${BANG_HD} SET "trangThai" = 'xong', "kvId" = $3::bigint, "kvMa" = $4, "soCai" = $5, "tien" = $6::bigint,
                "chiTiet" = $7::jsonb, "loi" = NULL, "capNhatLuc" = now()
          WHERE "con" = $1 AND "sn" = $2`,
        con, sn, kvId === null ? null : String(kvId), kvMa, soCai, String(Math.round(tien)), JSON.stringify(chiTiet))
}

/** Đổi trạng thái; có `tu` thì CHỈ đổi khi đang ở trạng thái đó (giành dòng) — trả số dòng đổi được. */
async function ghiTrangThai(db: DbRaw, con: string, sn: string, trangThai: string, loi: string | null, tu?: string): Promise<number> {
    return db.$executeRawUnsafe(
        `UPDATE ${BANG_HD} SET "trangThai" = $3, "loi" = $4, "capNhatLuc" = now()
          WHERE "con" = $1 AND "sn" = $2${tu ? ` AND "trangThai" = $5` : ''}`,
        ...(tu ? [con, sn, trangThai, loi, tu] : [con, sn, trangThai, loi]))
}

/** KiotViet CHƯA nhận yêu cầu (429 quá tải) ⇒ trả chỗ: dòng về `loi`, KHÔNG tính là một lần thử */
async function traChoLap(db: DbRaw, con: string, sn: string, loi: string): Promise<void> {
    await db.$executeRawUnsafe(
        `UPDATE ${BANG_HD} SET "trangThai" = 'loi', "soLanThu" = GREATEST("soLanThu" - 1, 0), "loi" = $3, "capNhatLuc" = now()
          WHERE "con" = $1 AND "sn" = $2 AND "trangThai" = 'dang_lap'`, con, sn, loi)
}

async function ghiBoQua(db: DbRaw, con: string, me: string, sn: string, chiTiet: any): Promise<void> {
    await db.$executeRawUnsafe(
        `INSERT INTO ${BANG_HD} AS h ("con","sn","me","trangThai","chiTiet","taoLuc","capNhatLuc")
         VALUES ($1, $2, $3, 'bo_qua', $4::jsonb, now(), now())
         ON CONFLICT ("con","sn") DO UPDATE SET "trangThai" = 'bo_qua', "chiTiet" = EXCLUDED."chiTiet", "loi" = NULL, "capNhatLuc" = now()
          WHERE h."trangThai" = 'loi'`,
        con, sn, me, JSON.stringify(chiTiet))
}

// ─── đọc phiếu MII ───────────────────────────────────────────────────────────

interface DauPhieu {
    id: string
    sn: string
    soPhieu: string
    status: string
    notes: string
    ngay: Date
    taoLuc: Date
}

/** Ngày 'YYYY-MM-DD' (giờ VN) → mốc UTC của 0h VN ngày đó */
export const mocNgayVN = (ngay: string) => new Date(`${ngay}T00:00:00+07:00`)

/** Bước 1: chỉ ĐẦU phiếu (nhẹ) — mỗi giờ đọc lại toàn bộ từ «từ ngày» mà không kéo dòng hàng. */
async function docDauPhieu(sp: any, tuNgay: string): Promise<{ dau: DauPhieu[]; chamTran: boolean }> {
    const ds: any[] = await sp.transaction.findMany({
        where: { receiptNumber: { startsWith: TIEN_TO_PHIEU }, transactionDate: { gte: mocNgayVN(tuNgay) } },
        select: { id: true, receiptNumber: true, status: true, notes: true, transactionDate: true, createdAt: true },
        orderBy: { transactionDate: 'asc' },
        take: TRAN_PHIEU,
    })
    return {
        dau: ds.map(t => ({
            id: String(t.id),
            sn: String(t.receiptNumber).slice(TIEN_TO_PHIEU.length),
            soPhieu: String(t.receiptNumber),
            status: String(t.status || ''),
            notes: String(t.notes || ''),
            ngay: new Date(t.transactionDate ?? t.createdAt),
            taoLuc: new Date(t.createdAt),
        })),
        chamTran: ds.length >= TRAN_PHIEU,
    }
}

/** Bước 2: dòng hàng + mã vận đơn CHỈ cho các phiếu sắp lập. */
async function docDongPhieu(sp: any, dau: DauPhieu[]): Promise<K.PhieuMiiKv[]> {
    const dong = new Map<string, any[]>()
    const vanDon = new Map<string, string | null>()
    for (let i = 0; i < dau.length; i += 300) {
        const lo = dau.slice(i, i + 300)
        const ds: any[] = await sp.transaction.findMany({
            where: { id: { in: lo.map(p => p.id) } },
            select: { id: true, items: { select: { sku: true, productName: true, quantity: true, unitPrice: true, discount: true } } },
        })
        for (const t of ds) dong.set(String(t.id), t.items || [])
        const don: any[] = await sp.onlineOrder.findMany({
            where: { orderNumber: { in: lo.map(p => maDonMii(p.sn)) } },
            select: { orderNumber: true, trackingNumber: true },
        })
        for (const od of don) vanDon.set(String(od.orderNumber), od.trackingNumber ? String(od.trackingNumber) : null)
    }
    return dau.map(p => ({
        sn: p.sn,
        soPhieu: p.soPhieu,
        ngay: p.ngay,
        taoLuc: p.taoLuc,
        vanDon: vanDon.get(maDonMii(p.sn)) ?? null,
        dong: (dong.get(p.id) || []).map((dh: any) => ({
            sku: String(dh.sku || '').trim(),
            ten: String(dh.productName || ''),
            sl: Number(dh.quantity),
            thanhTien: Number(dh.unitPrice) * Number(dh.quantity) - (Number(dh.discount) || 0),
        })),
    }))
}

// ─── một lượt ────────────────────────────────────────────────────────────────

const ngayVN = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10).split('-').reverse().join('/')

export interface KetQuaKvMii {
    ok: boolean
    loi?: string
    chayThat: boolean
    soPhieuDoc: number
    keHoach: {
        soHoaDon: number
        soCai: number
        tien: number
        boQuaCaDon: number
        maThieuTon: K.MaThieuTon[]
        maKhongCo: string[]
        /** Gom các dòng bị bỏ theo mã + lý do — đọc nhanh, không phải đếm tay */
        dongBoQua: { sku: string; sl: number; lyDo: string }[]
        /** Theo mã: tồn KiotViet bây giờ, sẽ trừ bao nhiêu, còn lại bao nhiêu */
        theoMa: { sku: string; tenKv: string; ton: number; tru: number; conLai: number }[]
        mau: Record<string, any>[]
        /** mã đang chốt để kho kiểm lại (mã → mốc) */
        khoKiem: Record<string, string>
        /** KiotViet cho bán khi hết hàng ⇒ không bỏ mã thiếu tồn */
        choBanAm?: boolean
    }
    /** CHỈ khi ghi thật: mã vừa chốt thêm trong lượt này (tổng cần > tồn) */
    chotThem?: string[]
    /** CHỈ khi chạy thử: từng hoá đơn sẽ lập */
    danhSach?: { sn: string; ngay: string; soCai: number; tien: number; dong: string[]; boQua: string[] }[]
    daLap: { sn: string; kvId: number | null; kvMa: string | null; soCai: number; tien: number; trangThaiKv: string }[]
    loiLap: { sn: string; loi: string }[]
    boQuaGhi: number
    canHuy: string[]
    daHuy: string[]
    loiHuy: { sn: string; loi: string }[]
    choHangVe: string[]
    chuaRo: { sn: string; trangThai: string; loi: string | null }[]
    dung?: string
}

export interface TuyChonKvMii {
    con: string
    sp: any
    db: DbRaw
    kv: KvMii
    ch: CauHinhMiiKv
    apply: boolean
    /** tối đa bao nhiêu hoá đơn LẬP trong lượt này (huỷ không tính) */
    gioiHan?: number
    /** chỉ làm các đơn này (số đơn S-Retail) */
    chiSn?: string[]
    /** mốc Date.now() phải dừng */
    hetHan?: number
    /** còn giữ khoá việc nền không — false ⇒ thôi nhận việc mới */
    conGiu?: () => boolean
    nghi?: (ms: number) => Promise<void>
    /** con số đã gật — khác kế hoạch hiện tại thì KHÔNG ghi */
    xacNhan?: { soHoaDon: number; soCai: number }
}

const nghiThat = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export async function chayHoaDonKvMii(o: TuyChonKvMii): Promise<KetQuaKvMii> {
    const { con, sp, db, kv, ch } = o
    const nghi = o.nghi ?? nghiThat
    const kq: KetQuaKvMii = {
        ok: true, chayThat: o.apply, soPhieuDoc: 0,
        keHoach: { soHoaDon: 0, soCai: 0, tien: 0, boQuaCaDon: 0, maThieuTon: [], maKhongCo: [], dongBoQua: [], theoMa: [], mau: [], khoKiem: ch.khoKiem || {} },
        daLap: [], loiLap: [], boQuaGhi: 0, canHuy: [], daHuy: [], loiHuy: [], choHangVe: [], chuaRo: [],
    }
    const conViec = () => {
        if (o.conGiu && !o.conGiu()) return 'mất khoá việc nền — lượt khác đang chạy, lượt này thôi'
        if (o.hetHan && Date.now() > o.hetHan) return 'hết giờ của lượt — lượt sau làm tiếp'
        return null
    }
    await damBaoBangKvMii(db)
    const batDau = new Date()   // phiếu đọc ở lượt này đều tạo TRƯỚC mốc này — mốc chốt mã thiếu tồn
    const { dau, chamTran } = await docDauPhieu(sp, ch.tuNgay)
    kq.soPhieuDoc = dau.length
    if (chamTran) return { ...kq, ok: false, loi: `chạm trần ${TRAN_PHIEU} phiếu MII một lượt — thu hẹp «từ ngày» rồi chạy lại` }
    const bang = await docBang(db, con)
    const chi = o.chiSn?.length ? new Set(o.chiSn) : null

    // Dòng chưa rõ kết cục: tra lại theo mã HDMII_ — CHỈ tin «không có» khi đã thấy KiotViet giữ mã của mình (có dòng xong mang HDMII_)
    const kvGiuMa = [...bang.values()].some(d => d.trangThai === 'xong' && String(d.kvMa || '').startsWith(K.TIEN_TO_HD_MII))
    for (const d of bang.values()) {
        if (d.trangThai !== 'dang_lap' && d.trangThai !== 'dang_huy' && d.trangThai !== 'loi_huy') continue
        if (o.apply && d.trangThai === 'dang_lap' && kvGiuMa) {
            try {
                const hd = await kv.hoaDonTheoMa(K.maHoaDonKvMii(d.sn))
                if (hd && Number(hd.id) > 0) {
                    await ghiXong(db, con, d.sn, Number(hd.id), String(hd.code || ''), 0, 0, { traLai: true, trangThaiKv: hd.status })
                    d.trangThai = 'xong'; d.kvId = Number(hd.id); d.kvMa = String(hd.code || '')
                    continue
                }
                if (hd === null) {
                    await ghiTrangThai(db, con, d.sn, 'loi', 'tra lại: KiotViet không có hoá đơn này — thử lập lại', 'dang_lap')
                    d.trangThai = 'loi'
                    continue
                }
            } catch (e) { d.loi = `${d.loi || ''} | tra lại hỏng: ${loiKv(e)}`.slice(0, 600) }
        }
        kq.chuaRo.push({ sn: d.sn, trangThai: d.trangThai, loi: d.loi })
    }

    const dauLap: DauPhieu[] = []
    const canHuy: { sn: string; kvId: number }[] = []
    for (const p of dau) {
        if (chi && !chi.has(p.sn)) continue
        const d = bang.get(p.sn)
        if (p.status === 'voided') {
            if (d?.trangThai === 'xong' && d.kvId) {
                // S-Retail trả hàng mà kiện CHƯA về kho ⇒ đợi trạm nhận kiện rồi mới cộng tồn KiotViet
                if (p.notes.includes(DAU_CHO_HANG_VE)) kq.choHangVe.push(p.sn)
                else canHuy.push({ sn: p.sn, kvId: d.kvId })
            }
            continue
        }
        if (!d || (d.trangThai === 'loi' && d.soLanThu < THU_TOI_DA)) dauLap.push(p)
    }
    kq.canHuy = canHuy.map(x => x.sn)
    const canLap = dauLap.length ? await docDongPhieu(sp, dauLap) : []

    // Tra hàng KiotViet theo mã — đọc hỏng thì DỪNG (không đọc được ≠ không có)
    const hang = new Map<string, K.HangKv | null>()
    const ma = [...new Set(canLap.flatMap(p => p.dong.map(d => d.sku)).filter(Boolean))]
    for (const m of ma) {
        let raw: any
        try { raw = await kv.hang(m) } catch (e) {
            return { ...kq, ok: false, loi: `đọc mã ${m} bên KiotViet hỏng (đã tra ${hang.size}/${ma.length} mã): ${loiKv(e)}` }
        }
        if (raw === null) { hang.set(m, null); continue }
        const h = K.hangKvTu(raw, ch.chiNhanh)
        if (!h) return { ...kq, ok: false, loi: `KiotViet trả hàng hoá mã ${m} không có id — dừng, không đoán` }
        hang.set(m, h)
    }

    // KiotViet cho bán khi hết hàng ⇒ trừ cả mã thiếu tồn (tồn âm, kho kiểm sau). Đọc hỏng thì DỪNG: đoán «không cho» là chốt oan
    // mã thiếu tồn vĩnh viễn, đoán «cho» là KiotViet từ chối hàng loạt.
    let choAm = false
    if (ma.length) {
        try { choAm = await kv.choBanAm() } catch (e) {
            return { ...kq, ok: false, loi: `đọc cài đặt KiotViet (cho bán khi hết hàng) hỏng: ${loiKv(e)}` }
        }
    }
    const kh = K.keHoachHoaDonKv(canLap, hang, khoKiemTu(ch.khoKiem || {}), choAm)
    const boQuaGom = new Map<string, { sku: string; sl: number; lyDo: string }>()
    for (const h of kh.hoaDon) for (const b of h.boQua) {
        const khoa = `${b.sku}|${b.lyDo}`
        const g = boQuaGom.get(khoa)
        if (g) g.sl += b.sl; else boQuaGom.set(khoa, { ...b })
    }
    const tru = new Map<string, number>()
    for (const h of kh.hoaDon) for (const d of h.dong) tru.set(d.sku, (tru.get(d.sku) || 0) + d.sl)
    kq.keHoach = {
        soHoaDon: kh.soHoaDon, soCai: kh.soCai, tien: kh.tien,
        boQuaCaDon: kh.hoaDon.filter(h => !h.dong.length).length,
        maThieuTon: kh.maThieuTon, maKhongCo: kh.maKhongCo,
        dongBoQua: [...boQuaGom.values()].sort((a, b) => b.sl - a.sl),
        theoMa: [...tru].map(([sku, n]) => {
            const h = hang.get(sku)!
            return { sku, tenKv: h.ten, ton: h.ton, tru: n, conLai: h.ton - n }
        }).sort((a, b) => b.tru - a.tru),
        mau: kh.hoaDon.filter(h => h.dong.length).slice(0, 2).map(h => K.thanHoaDonKv(h, ch)),
        khoKiem: ch.khoKiem || {},
        choBanAm: choAm,
    }
    if (!o.apply) {
        kq.danhSach = kh.hoaDon.map(h => ({
            sn: h.sn, ngay: ngayVN(h.ngay), soCai: h.soCai, tien: h.tien,
            dong: h.dong.map(d => `${d.maKv} × ${d.sl} @ ${d.donGia}`),
            boQua: h.boQua.map(b => `${b.sku} × ${b.sl}: ${b.lyDo}`),
        }))
        return kq
    }

    if (o.xacNhan && (o.xacNhan.soHoaDon !== kh.soHoaDon || o.xacNhan.soCai !== kh.soCai)) {
        return { ...kq, ok: false, loi: `kế hoạch đã đổi: nay ${kh.soHoaDon} hoá đơn / ${kh.soCai} cái, con số đã gật ${o.xacNhan.soHoaDon} / ${o.xacNhan.soCai} — chạy thử lại rồi gật số mới` }
    }

    // Chốt mã thiếu tồn TRƯỚC khi lập: lượt bị cắt (giới hạn, hết giờ) thì lượt sau vẫn bỏ đúng các mã này trên phiếu cũ
    if (kh.maThieuTon.length) {
        const them: Record<string, Date> = {}
        for (const m of kh.maThieuTon) them[m.sku] = batDau
        const moi = await ghiKhoKiemKvMii(db, con, them)
        if (moi) kq.keHoach.khoKiem = moi
        kq.chotThem = kh.maThieuTon.map(m => m.sku)
    }

    const gioiHan = o.gioiHan ?? Number.POSITIVE_INFINITY
    let tuChoiLienTiep = 0
    for (const h of kh.hoaDon) {
        if (kq.daLap.length >= gioiHan) break
        const dung = conViec()
        if (dung) { kq.dung = dung; break }
        if (!h.dong.length) {
            await ghiBoQua(db, con, ch.me, h.sn, { boQua: h.boQua })
            kq.boQuaGhi++
            continue
        }
        if (!(await giuChoLap(db, con, ch.me, h.sn))) continue
        let r: any
        try {
            r = await kv.tao(K.thanHoaDonKv(h, ch))
        } catch (e) {
            const loi = loiKv(e)
            if (e instanceof KiotVietError && e.status === 429) {
                await traChoLap(db, con, h.sn, loi)
                kq.dung = `KiotViet báo quá tải (429) — dừng, lượt sau làm tiếp`
                break
            }
            if (laTuChoi(e)) {
                await ghiTrangThai(db, con, h.sn, 'loi', loi, 'dang_lap')
                kq.loiLap.push({ sn: h.sn, loi })
                if (++tuChoiLienTiep >= 3) { kq.dung = 'KiotViet từ chối ba hoá đơn liền — dừng để xem lỗi'; break }
                continue
            }
            await ghiTrangThai(db, con, h.sn, 'dang_lap', loi, 'dang_lap')
            kq.chuaRo.push({ sn: h.sn, trangThai: 'dang_lap', loi })
            kq.dung = `không rõ KiotViet đã lập hoá đơn cho đơn ${h.sn} chưa — dừng, không lập tiếp`
            break
        }
        tuChoiLienTiep = 0
        const kvId = Number(r?.id)
        const coId = Number.isSafeInteger(kvId) && kvId > 0
        const kvMa = r?.code ? String(r.code) : null
        const trangThaiKv = `${r?.status ?? '?'} ${r?.statusValue ?? ''}`.trim()
        await ghiXong(db, con, h.sn, coId ? kvId : null, kvMa, h.soCai, h.tien,
            { dong: h.dong.map(d => ({ sku: d.sku, sl: d.sl, donGia: d.donGia })), boQua: h.boQua, trangThaiKv })
        kq.daLap.push({ sn: h.sn, kvId: coId ? kvId : null, kvMa, soCai: h.soCai, tien: h.tien, trangThaiKv })
        if (!coId) { kq.dung = `KiotViet trả lời không có id hoá đơn (đơn ${h.sn}) — dừng để soát`; break }
        // Hoàn thành (1) = sẽ chạy vào sổ cửa hàng mẹ — sai ý thiết kế, dừng ngay để người xem
        if (Number(r?.status) === 1) { kq.dung = `KiotViet lập ${kvMa || kvId} ở trạng thái HOÀN THÀNH, không phải «Đang xử lý» — dừng để soát`; break }
        await nghi(200)
    }

    if (!kq.dung) {
        for (const x of canHuy) {
            const dung = conViec()
            if (dung) { kq.dung = dung; break }
            const giu = await ghiTrangThai(db, con, x.sn, 'dang_huy', null, 'xong')
            if (!giu) continue
            try {
                await kv.huy(x.kvId)
                await ghiTrangThai(db, con, x.sn, 'da_huy', null, 'dang_huy')
                kq.daHuy.push(x.sn)
            } catch (e) {
                const loi = loiKv(e)
                if (laTuChoi(e)) { await ghiTrangThai(db, con, x.sn, 'loi_huy', loi, 'dang_huy'); kq.loiHuy.push({ sn: x.sn, loi }) }
                else {
                    await ghiTrangThai(db, con, x.sn, 'dang_huy', loi, 'dang_huy')
                    kq.chuaRo.push({ sn: x.sn, trangThai: 'dang_huy', loi })
                    kq.dung = 'không rõ KiotViet đã huỷ hoá đơn chưa — dừng'
                    break
                }
            }
            await nghi(200)
        }
    }
    return kq
}

/** Đếm bảng theo trạng thái + các dòng cần người xem (lỗi, chưa rõ) — cho trang quản trị */
export async function xemBangKvMii(db: DbRaw, con: string): Promise<{ theoTrangThai: any[]; canXem: any[] }> {
    await damBaoBangKvMii(db)
    const theoTrangThai: any[] = await db.$queryRawUnsafe(
        `SELECT "trangThai", COUNT(*)::int AS "soDon", COALESCE(SUM("soCai"),0)::int AS "soCai", COALESCE(SUM("tien"),0)::bigint::text AS "tien"
           FROM ${BANG_HD} WHERE "con" = $1 GROUP BY 1 ORDER BY 2 DESC`, con)
    const canXem: any[] = await db.$queryRawUnsafe(
        `SELECT "sn","trangThai","kvMa","soLanThu","loi", to_char("capNhatLuc" AT TIME ZONE 'Asia/Ho_Chi_Minh','DD/MM HH24:MI') AS "luc"
           FROM ${BANG_HD} WHERE "con" = $1 AND "trangThai" NOT IN ('xong','da_huy','bo_qua') ORDER BY "capNhatLuc" DESC LIMIT 50`, con)
    return { theoTrangThai, canXem }
}

/** Một dòng nhật ký cho một lượt ghi thật — dùng chung nhịp hằng giờ và đường quản trị */
export function dongNhatKyKvMii(con: string, kq: KetQuaKvMii): string {
    return `[MII→KiotViet] ${con}: lập ${kq.daLap.length} hoá đơn (${kq.daLap.reduce((s, x) => s + x.soCai, 0)} cái) · huỷ ${kq.daHuy.length}`
        + ` · bỏ cả đơn ${kq.boQuaGhi} · từ chối ${kq.loiLap.length} · huỷ hỏng ${kq.loiHuy.length} · chờ hàng về ${kq.choHangVe.length}`
        + ` · chưa rõ ${kq.chuaRo.length}${kq.chotThem?.length ? ` · chốt để kho kiểm lại: ${kq.chotThem.join(', ')}` : ''}`
        + `${kq.dung ? ` · DỪNG: ${kq.dung}` : ''}`
}

/**
 * Tin + push khi lượt TỰ ĐỘNG vừa chốt mã thiếu tồn (KiotViet không đủ hàng cho các đơn MII đang chờ): các dòng đó KHÔNG lập hoá đơn,
 * kho phải kiểm lại — không báo thì chủ shop không biết đơn nào chưa trừ tồn (đặt im = trần cắt âm thầm). type 'warning' (chuông web
 * + app đã nhận, nhóm Hệ thống) — KHÔNG đặt type mới (phải khai 3 chỗ: BE/Android/web).
 */
export function tinChotKhoKiem(kq: KetQuaKvMii): { title: string; message: string } | null {
    const ds = kq.keHoach.maThieuTon.filter(m => kq.chotThem?.includes(m.sku))
    if (!ds.length) return null
    return {
        title: `⚠️ Shopee MII: ${ds.length} mã chưa trừ được tồn KiotViet`,
        message: (`KiotViet không đủ hàng cho các đơn Shopee MII: `
            + ds.map(m => `${m.sku} (tồn ${m.ton}, đơn cần ${m.can})`).join('; ')
            + `. Các dòng này KHÔNG lập hoá đơn KiotViet — nhờ kho kiểm lại tồn. Đơn MII mới của các mã này vẫn tự trừ khi KiotViet đủ hàng.`).slice(0, 500),
    }
}

/**
 * Nhịp phút 41 mỗi giờ (routes/cronTick.ts): mọi cửa hàng đã BẬT tự lập. Tuần tự (pool prod = 1); mỗi cửa hàng một khoá CSDL.
 * Chưa ai cấu hình (bảng chưa có) ⇒ trả '' ngay, không tạo bảng từ nhịp.
 */
export async function nhipKvMii(nganSachMs = 35_000): Promise<string> {
    const hetHan = Date.now() + nganSachMs
    const { registryPrisma, getStorePrisma, giuClient } = await import('../lib/prisma')
    const { giuKhoaViec } = await import('../lib/khoaViecNen')
    const db = registryPrisma as any as DbRaw
    const co: any[] = await db.$queryRawUnsafe(`SELECT to_regclass('${BANG_CH}') IS NOT NULL AS co`)
    if (!co?.[0]?.co) return ''
    const ds: any[] = await db.$queryRawUnsafe(`SELECT "con" FROM ${BANG_CH} WHERE "bat" = true ORDER BY "con"`)
    const ra: string[] = []
    for (const { con } of ds) {
        if (hetHan - Date.now() < 10_000) { ra.push('het-gio'); break }
        let khoa: Awaited<ReturnType<typeof giuKhoaViec>> = null
        try {
            khoa = await giuKhoaViec(khoaViecKvMii(con), { hanMs: 120_000 })
            if (!khoa) { ra.push(`${con}:dang-co-luot-khac`); continue }
            const ch = await docCauHinhKvMii(db, con)
            if (!ch?.bat) continue
            const s: any[] = await db.$queryRawUnsafe(`SELECT "schema" FROM "public"."Store" WHERE "code" = $1 AND "status" = 'active' LIMIT 1`, con)
            const schema = String(s?.[0]?.schema || '')
            if (!SCHEMA_RE.test(schema)) { ra.push(`${con}:khong-thay-cua-hang`); continue }
            const khoaKv = await docKhoaKvMe(db, ch.me)
            if (!khoaKv) { ra.push(`${con}:me-chua-noi-kiotviet`); continue }
            const nha = giuClient(schema)
            try {
                const sp = getStorePrisma(schema)
                const kq = await chayHoaDonKvMii({
                    con, sp, db, kv: kvMiiThat(khoaKv), ch, apply: true,
                    gioiHan: 30, hetHan: hetHan - 3_000, conGiu: khoa.conGiu,
                })
                if (!kq.ok) { console.warn(`[MII→KiotViet] ${con}: ${kq.loi}`); ra.push(`${con}:loi`); continue }
                const tin = tinChotKhoKiem(kq)
                if (tin) {
                    try {
                        const n = await (sp as any).notification.create({ data: { type: 'warning', title: tin.title, message: tin.message } })
                        const { sendPushToStore } = await import('../routes/notifications')
                        sendPushToStore(sp, tin.title, tin.message, { id: n.id, type: 'warning' }).catch(() => { })
                    } catch (e: any) { console.warn(`[MII→KiotViet] ${con}: không gửi được tin mã thiếu tồn — ${moTaLoi(e)}`) }
                }
                if (kq.daLap.length || kq.daHuy.length || kq.loiLap.length || kq.loiHuy.length || kq.boQuaGhi || kq.chotThem?.length || (kq.dung && !/^hết giờ/.test(kq.dung))) {
                    console.log(dongNhatKyKvMii(con, kq))
                    for (const x of kq.loiLap.slice(0, 3)) console.warn(`[MII→KiotViet] ${con}: đơn ${x.sn} bị từ chối — ${x.loi}`)
                }
                ra.push(`${con}:lap ${kq.daLap.length}/${kq.keHoach.soHoaDon}${kq.daHuy.length ? ` huy ${kq.daHuy.length}` : ''}`)
            } finally { nha() }
        } catch (e: any) {
            console.error(`[MII→KiotViet] ${con}: lỗi — ${moTaLoi(e)}`)
            ra.push(`${con}:loi`)
        } finally {
            if (khoa) await khoa.tra()
        }
    }
    return ra.join(' ')
}
