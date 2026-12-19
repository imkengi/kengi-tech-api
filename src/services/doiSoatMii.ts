/**
 * ĐỌC BẢNG ĐỐI SOÁT CỦA S-RETAIL VÀO KENGI (19/12/2026) — luật đọc và gộp ở lib/doiSoatMii (đọc phần đó trước).
 *
 * Cửa hàng dán link MỘT lần ở Hoá đơn điện tử › Hàng đợi; nhịp mỗi giờ của kênh MII (services/miiShopee nhipMii) đọc lại tệp. Đọc
 * bằng quyền Google Drive của cửa hàng — cùng tài khoản đang đọc tệp đơn — nên tệp đối soát phải được chia sẻ cho tài khoản đó.
 *
 *   MiiDoiSoat      mỗi dòng một dòng của bảng; kỳ nào đổi thì thay cả kỳ. Trang tính của kỳ cũ bị xoá ⇒ GIỮ dòng đã lưu.
 *   MiiNguonDoiSoat một hàng: link đang dùng + lần đọc gần nhất + lỗi. Đọc hỏng ⇒ ghi LỖI, không bao giờ coi là «không có đơn nào».
 *
 * Mọi kỳ của một lượt đọc ghi trong CÙNG một giao dịch CSDL, và chỉ ghi khi đọc được ĐỦ mọi kỳ: dòng «lấy lại tiền» nằm ở kỳ sau, ghi
 * được kỳ trước mà hỏng kỳ sau là đơn khách đã trả hàng thành «có giá xuất». Danh sách khách xin hoá đơn (trang «Xuất hóa đơn») ghi
 * cùng giao dịch đó, rồi services/khachXinHoaDonMii điền lên phiếu cho người duyệt.
 */
import { createHash } from 'crypto'
import * as D from '../lib/doiSoatMii'
import { sqlKhachTra } from '../lib/hoaDonMii'
import { maTepTuLink, NEN_TANG_MII } from '../lib/miiShopee'
import { moTaLoi } from '../lib/gomLoi'
import { coBangMiiLuoi } from './giaKhachMii'
import { BANG_KHACH_XIN, dienKhachXin, tenLoi, type TraTenDangKy } from './khachXinHoaDonMii'
import { LoiTepMii, taiKhoanDocTep, taiTepMii, taoBangLuoi, type TaiKhoanDoc, type TepMii } from './miiShopee'

type SP = any
type TaiTep = (sp: SP, maTep: string) => Promise<TepMii>

const SQL_TAO_DONG = `CREATE TABLE IF NOT EXISTS "MiiDoiSoat" (
    "ky"      TEXT NOT NULL,
    "loai"    TEXT NOT NULL,
    "stt"     INTEGER NOT NULL,
    "trang"   TEXT NOT NULL,
    "soDong"  INTEGER NOT NULL,
    "sn"      TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "ten"     TEXT NOT NULL DEFAULT '',
    "soLuong" INTEGER NOT NULL,
    "giaBan"  DOUBLE PRECISION NOT NULL,
    "phi"     DOUBLE PRECISION NOT NULL,
    "thue"    DOUBLE PRECISION NOT NULL,
    "conLai"  DOUBLE PRECISION NOT NULL,
    "loi"     TEXT,
    "luc"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("ky", "loai", "stt")
)`
const SQL_TAO_NGUON = `CREATE TABLE IF NOT EXISTS "MiiNguonDoiSoat" (
    "id"         INTEGER PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
    "maTep"      TEXT NOT NULL,
    "link"       TEXT NOT NULL,
    "ten"        TEXT,
    "docLuc"     TIMESTAMP(3),
    "docDuocLuc" TIMESTAMP(3),
    "loi"        TEXT,
    "maLoi"      TEXT,
    "canhBao"    JSONB NOT NULL DEFAULT '[]'::jsonb,
    "dau"        JSONB NOT NULL DEFAULT '{}'::jsonb
)`
const DS_BANG = [
    ['MiiDoiSoat', SQL_TAO_DONG], ['MiiNguonDoiSoat', SQL_TAO_NGUON],
    ['MiiDoiSoat_sn_idx', `CREATE INDEX IF NOT EXISTS "MiiDoiSoat_sn_idx" ON "MiiDoiSoat" ("sn")`],
] as const

export interface NguonDoiSoat {
    maTep: string; link: string; ten: string | null; docLuc: Date | null; docDuocLuc: Date | null
    loi: string | null; maLoi: string | null; canhBao: string[]
    /** «loại|kỳ» ⇒ chữ ký nội dung đã lưu — kỳ không đổi thì không ghi lại. Thêm DAU_KHACH_XIN. */
    dau: Record<string, string>
}

export async function docNguonDoiSoat(sp: SP): Promise<NguonDoiSoat | null> {
    if (!(await coBangMiiLuoi(sp, 'MiiNguonDoiSoat'))) return null
    const r: any[] = await sp.$queryRawUnsafe(
        `SELECT "maTep","link","ten","docLuc","docDuocLuc","loi","maLoi","canhBao","dau" FROM "MiiNguonDoiSoat" WHERE "id" = 1`)
    return r[0] ?? null
}

/** Lưu link. Tệp khác tệp cũ ⇒ quên kết quả lần đọc cũ (các kỳ đã lưu vẫn giữ). Link sai khuôn ⇒ false. */
export async function luuLinkDoiSoat(sp: SP, link: string): Promise<boolean> {
    const maTep = maTepTuLink(link)
    if (!maTep) return false
    await taoBangLuoi(sp, DS_BANG)
    await sp.$executeRawUnsafe(
        `INSERT INTO "MiiNguonDoiSoat" ("id","maTep","link") VALUES (1,$1,$2)
         ON CONFLICT ("id") DO UPDATE SET "maTep" = EXCLUDED."maTep", "link" = EXCLUDED."link", "docLuc" = NULL, "loi" = NULL, "maLoi" = NULL,
             "ten" = CASE WHEN "MiiNguonDoiSoat"."maTep" = EXCLUDED."maTep" THEN "MiiNguonDoiSoat"."ten" END,
             "docDuocLuc" = CASE WHEN "MiiNguonDoiSoat"."maTep" = EXCLUDED."maTep" THEN "MiiNguonDoiSoat"."docDuocLuc" END`,
        maTep, link.trim().slice(0, 1000))
    return true
}

/** Trong `dau`: mã tệp đã từng có trang khách xin hoá đơn. */
const DAU_KHACH_XIN = 'khach-xin'

const chuKy = (dong: D.DongDoiSoat[]) => createHash('sha1').update(JSON.stringify(dong)).digest('hex')

/** Ghi mã đơn khách xin hoá đơn + thay trọn từng kỳ ĐÃ ĐỔI, tất cả trong một giao dịch. Trả chữ ký mới. */
async function luuDong(sp: SP, dong: D.DongDoiSoat[], khachXin: D.KhachXinHoaDon[], dauCu: Record<string, string>): Promise<Record<string, string>> {
    const nhom = new Map<string, D.DongDoiSoat[]>()
    for (const d of dong) nhom.set(`${d.loai}|${d.ky}`, [...(nhom.get(`${d.loai}|${d.ky}`) ?? []), d])
    const dau = { ...dauCu }
    const viec: any[] = []
    if (khachXin.length) {
        await taoBangLuoi(sp, BANG_KHACH_XIN)
        viec.push(sp.$executeRawUnsafe(`INSERT INTO "MiiXinHoaDon" ("sn") SELECT unnest($1::text[]) ON CONFLICT ("sn") DO NOTHING`, khachXin.map(x => x.sn)))
    }
    for (const [k, g] of nhom) {
        const moi = chuKy(g)
        if (dauCu[k] === moi) continue
        dau[k] = moi
        viec.push(
            sp.$executeRawUnsafe(`DELETE FROM "MiiDoiSoat" WHERE "ky" = $1 AND "loai" = $2`, g[0].ky, g[0].loai),
            sp.$executeRawUnsafe(
                `INSERT INTO "MiiDoiSoat" ("ky","loai","stt","trang","soDong","sn","modelId","ten","soLuong","giaBan","phi","thue","conLai","loi")
                 SELECT $1::text, $2::text, x.* FROM unnest($3::int[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[], $9::int[], $10::float8[], $11::float8[], $12::float8[], $13::float8[], $14::text[]) AS x`,
                g[0].ky, g[0].loai, g.map(d => d.stt), g.map(d => d.trang), g.map(d => d.soDong), g.map(d => d.sn), g.map(d => d.modelId), g.map(d => d.ten),
                g.map(d => Math.trunc(d.soLuong)), g.map(d => d.giaBan), g.map(d => d.phi), g.map(d => d.thue), g.map(d => d.conLai), g.map(d => d.loi)),
        )
    }
    if (viec.length) await sp.$transaction(viec)
    return dau
}

export interface LuotDoiSoat {
    ok: boolean; loi: string | null; maLoi: string | null; ten: string | null; ky: D.KyDoiSoat[]; canhBao: string[]; soDong: number
    /** Số đơn khách xin hoá đơn mang tên mình; null = tệp không có trang đó. Nội dung không đưa ra ngoài. */
    soKhachXin: number | null
}
const KHONG_CO_TRANG_XIN = 'không có trang «Xuất hóa đơn» nên không biết đơn nào khách xin hoá đơn mang tên mình'

/** Tải + đọc tệp, KHÔNG ghi gì. Không ném: lỗi nằm ở kết quả. */
async function taiVaDoc(sp: SP, maTep: string, taiTep: TaiTep): Promise<LuotDoiSoat & { dong: D.DongDoiSoat[]; khachXin: D.KhachXinHoaDon[] | null }> {
    const rong = { ten: null, ky: [], canhBao: [], soDong: 0, soKhachXin: null, dong: [], khachXin: null }
    try {
        const tep = await taiTep(sp, maTep)
        const b = D.docBangDoiSoat(tep.bang)
        const kq = {
            ten: tep.ten, ky: b.ky, soDong: b.dong.length, dong: b.dong, khachXin: b.khachXin, soKhachXin: b.khachXin?.length ?? null,
            canhBao: b.khachXin || !b.dong.length ? b.canhBao : [...b.canhBao, `Tệp ${KHONG_CO_TRANG_XIN} — các đơn đó sẽ ra hoá đơn bán lẻ`],
        }
        if (b.trangLa.length) {
            return { ...kq, ok: false, maLoi: 'thieu-cot', loi: `trang ${b.trangLa.map(t => `«${t}»`).join(', ')} không đủ cột như mọi lần nên chưa đọc được` }
        }
        if (!b.dong.length) return { ...kq, ok: false, maLoi: 'khong-phai-doi-soat', loi: `tệp «${tep.ten}» không có trang nào mang đủ cột của bảng đối soát (Kỳ thanh toán, Mã đơn hàng, Giá bán, Giá trị còn lại…)` }
        return { ...kq, ok: true, loi: null, maLoi: null }
    } catch (e) {
        return { ...rong, ok: false, loi: e instanceof LoiTepMii ? e.message : `lỗi khi đọc tệp — ${moTaLoi(e)}`, maLoi: e instanceof LoiTepMii ? e.ma : 'loi' }
    }
}

/** ĐỌC THỬ một link bất kỳ: không ghi gì. Link sai khuôn ⇒ null. */
export async function docThuDoiSoat(sp: SP, link: string, taiTep: TaiTep = taiTepMii): Promise<LuotDoiSoat | null> {
    const maTep = maTepTuLink(link)
    if (!maTep) return null
    const { dong: _d, khachXin: _k, ...kq } = await taiVaDoc(sp, maTep, taiTep)
    return kq
}

/**
 * MỘT lượt đọc + lưu. Giành lượt trên chính hàng nguồn (nhiều bản Cloud Run / bấm hai lần ⇒ một lượt chạy): null = chưa nối link,
 * hoặc lượt trước chưa tới `cachPhut`. `baoHong`: lượt tự động vừa từ đọc được sang hỏng ⇒ báo một tin trong app.
 */
export async function docDoiSoat(
    sp: SP, o: { cachPhut: number; baoHong?: boolean }, taiTep: TaiTep = taiTepMii, traTen?: TraTenDangKy,
): Promise<LuotDoiSoat | null> {
    const cu = await docNguonDoiSoat(sp)
    if (!cu) return null
    const gianh: number = await sp.$executeRawUnsafe(
        `UPDATE "MiiNguonDoiSoat" SET "docLuc" = now() WHERE "id" = 1 AND "maTep" = $1 AND ("docLuc" IS NULL OR "docLuc" <= now() - make_interval(mins => $2::int))`,
        cu.maTep, o.cachPhut)
    if (!gianh) return null
    const { dong, khachXin, ...kq } = await taiVaDoc(sp, cu.maTep, taiTep)
    // Tệp này trước đây CÓ trang khách xin hoá đơn mà nay không thấy ⇒ không còn biết ai xin: coi là đọc hỏng, không nhận giá kỳ mới
    if (kq.ok && !khachXin && cu.dau[DAU_KHACH_XIN] === cu.maTep) {
        kq.ok = false; kq.maLoi = 'thieu-cot'; kq.loi = `tệp giờ ${KHONG_CO_TRANG_XIN}`
    }
    let dau = cu.dau
    if (kq.ok) {
        try { dau = { ...await luuDong(sp, dong, khachXin ?? [], cu.dau), ...(khachXin ? { [DAU_KHACH_XIN]: cu.maTep } : {}) } } catch (e) {
            kq.ok = false; kq.maLoi = 'loi'; kq.loi = `đọc được tệp nhưng không lưu được — ${moTaLoi(e)}`
        }
    }
    await sp.$executeRawUnsafe(
        `UPDATE "MiiNguonDoiSoat" SET "ten" = COALESCE($2, "ten"), "docDuocLuc" = CASE WHEN $3 THEN now() ELSE "docDuocLuc" END,
             "loi" = $4, "maLoi" = $5, "canhBao" = CASE WHEN $6 THEN $7::jsonb ELSE "canhBao" END, "dau" = $8::jsonb
         WHERE "id" = 1 AND "maTep" = $1`,
        cu.maTep, kq.ten, kq.ok, kq.loi, kq.maLoi, dong.length > 0, JSON.stringify(kq.canhBao.slice(0, 50)), JSON.stringify(dau))
    if (kq.ok && khachXin) {
        await dienKhachXin(sp, khachXin, traTen).catch(e => console.warn(`[HdMii] chưa điền được thông tin khách xin hoá đơn, các đơn đó vẫn bị giữ lại — ${tenLoi(e)}`))
    }
    if (!kq.ok && o.baoHong && cu.docDuocLuc && !cu.maLoi) {
        await sp.notification.create({ data: {
            type: 'einvoice', title: 'Không đọc được bảng đối soát Shopee MII',
            message: `Đơn MII ở kỳ mới sẽ chưa tự xuất hoá đơn cho tới khi đọc lại được. ${kq.loi}`.slice(0, 500),
        } }).catch(() => { })
    }
    return kq
}

/** Nhịp mỗi giờ: bảng mỗi tuần thêm một kỳ nên đọc được rồi thì gần 3 giờ mới đọc lại; đang hỏng (chưa chia sẻ tệp…) thì giờ nào cũng thử. */
export async function nhipDoiSoat(sp: SP): Promise<string | null> {
    const cu = await docNguonDoiSoat(sp)
    if (!cu) return null
    const kq = await docDoiSoat(sp, { cachPhut: cu.maLoi ? 50 : 170, baoHong: true })
    return kq ? (kq.ok ? `doi-soat ok ${kq.soDong}` : `doi-soat loi ${kq.maLoi}`) : null
}

export interface TomTatDoiSoat {
    /** null = chưa dán link. */
    nguon: Omit<NguonDoiSoat, 'maTep' | 'dau'> | null
    /** Tài khoản Google đang đọc tệp — tệp đối soát phải chia sẻ cho tài khoản này. */
    taiKhoan: TaiKhoanDoc
    ky: { ky: string; loai: D.LoaiDoiSoat; soDon: number; tienBan: number; tienVe: number; dongLoi: number }[]
    /** Số đơn có đơn giá xuất chắc chắn. */
    donCoGia: number
    /** Trong đó: đơn mà bảng đối soát ghi khác số tiền người mua trả ghi ở đơn (hoá đơn theo bảng đối soát). */
    donLech: number
}

/** Cho màn Hàng đợi hoá đơn: link, lần đọc gần nhất, các kỳ đã lưu. Chỉ đọc. */
export async function tomTatDoiSoat(sp: SP): Promise<TomTatDoiSoat> {
    const n = await docNguonDoiSoat(sp)
    const taiKhoan = await taiKhoanDocTep(sp)
    if (!n) return { nguon: null, taiKhoan, ky: [], donCoGia: 0, donLech: 0 }
    const ky: any[] = await sp.$queryRawUnsafe(
        `SELECT "ky", "loai", COUNT(DISTINCT "sn")::int AS "soDon", SUM("soLuong" * "giaBan")::float8 AS "tienBan", SUM("conLai")::float8 AS "tienVe",
                COUNT("loi")::int AS "dongLoi" FROM "MiiDoiSoat" GROUP BY 1, 2`)
    ky.sort((a, b) => D.khoaKy(b.ky).localeCompare(D.khoaKy(a.ky)) || a.loai.localeCompare(b.loai))
    const dem: any[] = await sp.$queryRawUnsafe(
        `SELECT COUNT(x.tien)::int AS "donCoGia", COUNT(*) FILTER (WHERE x.tien <> x.tra)::int AS "donLech"
         FROM (SELECT ${D.sqlTienDoiSoat('m.sn')} AS tien, ${sqlKhachTra('o.note')} AS tra
               FROM (SELECT DISTINCT "sn" AS sn FROM "MiiDoiSoat") m
               LEFT JOIN "OnlineOrder" o ON o."orderNumber" = 'MII-' || m.sn AND LOWER(o.platform) = '${NEN_TANG_MII}') x`)
    const { maTep: _m, dau: _d, ...nguon } = n
    return { nguon, taiKhoan, ky, donCoGia: dem[0]?.donCoGia ?? 0, donLech: dem[0]?.donLech ?? 0 }
}
