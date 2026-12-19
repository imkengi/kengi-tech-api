/**
 * KHOÁ "CẢ DỊCH VỤ CHỈ MỘT LƯỢT" TRÊN CSDL (19/12/2026)
 *
 * Máy chủ thật KHÔNG có Redis nên lib/leaderLock chỉ chặn được trong MỘT bản máy; Cloud Run chạy tới 3 bản. Việc nào phải
 * một-lượt-một-lúc cho cả dịch vụ (chạy tác vụ AI, xả tin Shopee) thì giữ một dòng ở public."KhoaViecNen".
 *
 * Khoá CÓ HẠN và có nhịp gia hạn: bản máy đang giữ bị tắt / bị cắt CPU thì khoá tự hết, bản khác giành được — không kẹt mãi.
 * Mọi mốc giờ lấy theo đồng hồ CSDL (now()), không so đồng hồ hai máy. Bị người khác giành mất thì conGiu() ra false: người
 * giữ cũ phải thôi nhận việc mới. Việc bên trong vẫn phải tự chịu được hai lượt chạy chồng (giành từng dòng), vì máy bị đóng
 * băng rồi tỉnh lại thì không biết mình đã mất khoá.
 */
import crypto from 'crypto'
import registryPrisma from './prisma'
import { moTaLoi } from './gomLoi'

export const BANG_KHOA = '"public"."KhoaViecNen"'

/** Phần client registry mà khoá dùng — bộ kiểm thay bằng bản giả. */
export interface DbKhoa {
    $queryRawUnsafe<T = any>(sql: string, ...values: any[]): Promise<T>
    $executeRawUnsafe(sql: string, ...values: any[]): Promise<number>
}

let bangSan: Promise<void> | null = null
export function damBaoBangKhoa(db: DbKhoa = registryPrisma as any): Promise<void> {
    if (!bangSan) {
        bangSan = (async () => {
            try {
                await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS ${BANG_KHOA} (
                    "ten"    TEXT PRIMARY KEY,
                    "chu"    TEXT NOT NULL,
                    "batDau" TIMESTAMPTZ NOT NULL DEFAULT now(),
                    "hetHan" TIMESTAMPTZ NOT NULL
                )`)
            } catch (e: any) {
                // Hai bản máy cùng tạo một lúc: Postgres có thể ném trùng pg_type dù có IF NOT EXISTS.
                if (!/already exists|duplicate key value/i.test(String(e?.message || ''))) throw e
            }
        })().catch(e => { bangSan = null; throw e })
    }
    return bangSan
}

export interface KhoaViec {
    ten: string
    /** Còn chắc chắn giữ khoá không. False ⇒ thôi nhận việc mới. */
    conGiu(): boolean
    /** Trả khoá (chỉ xoá khi còn là chủ). Gọi trong finally. Không ném. */
    tra(): Promise<void>
}

const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/**
 * Giành khoá `ten`. Người khác đang giữ ⇒ thử lại trong `kienNhanMs` rồi trả null. NÉM khi không đọc / ghi được CSDL.
 * `hanMs`: khoá sống bao lâu kể từ lần gia hạn cuối; `nhipMs`: bao lâu gia hạn một lần.
 */
export async function giuKhoaViec(
    ten: string,
    o: { hanMs?: number; nhipMs?: number; kienNhanMs?: number; db?: DbKhoa } = {},
): Promise<KhoaViec | null> {
    const db = o.db ?? (registryPrisma as any as DbKhoa)
    const hanMs = o.hanMs ?? 90_000
    const nhipMs = o.nhipMs ?? Math.floor(hanMs / 4)
    const chu = `${process.env.K_REVISION || 'local'}:${process.pid}:${crypto.randomBytes(6).toString('hex')}`
    await damBaoBangKhoa(db)
    const hetKienNhan = Date.now() + (o.kienNhanMs ?? 0)
    let luc = Date.now()
    for (;;) {
        luc = Date.now()
        const r: any[] = await db.$queryRawUnsafe(
            `INSERT INTO ${BANG_KHOA} AS k ("ten","chu","batDau","hetHan")
             VALUES ($1, $2, now(), now() + ($3::int * interval '1 millisecond'))
             ON CONFLICT ("ten") DO UPDATE SET "chu" = EXCLUDED."chu", "batDau" = now(), "hetHan" = EXCLUDED."hetHan"
              WHERE k."hetHan" <= now()
             RETURNING k."chu"`, ten, chu, hanMs)
        if (r.length) break
        if (Date.now() >= hetKienNhan) return null
        await ngu(Math.min(500, Math.max(20, hetKienNhan - Date.now())))
    }

    let mat = false
    let chacDen = luc + hanMs   // theo đồng hồ máy này, tính từ TRƯỚC câu lệnh ⇒ luôn sớm hơn hạn thật trên CSDL
    let dangGiaHan = false
    const giaHan = async () => {
        if (mat || dangGiaHan) return
        dangGiaHan = true
        const tu = Date.now()
        try {
            const r: any[] = await db.$queryRawUnsafe(
                `UPDATE ${BANG_KHOA} SET "hetHan" = now() + ($3::int * interval '1 millisecond')
                  WHERE "ten" = $1 AND "chu" = $2 RETURNING "chu"`, ten, chu, hanMs)
            if (r.length) chacDen = tu + hanMs
            else { mat = true; console.warn(`[Khoá việc nền] '${ten}' đã bị lượt khác giành — thôi nhận việc mới`) }
        } catch (e) {
            // Chưa gia hạn được thì chưa kết luận mất: conGiu() tự ra false khi quá hạn lần gia hạn cuối.
            console.warn(`[Khoá việc nền] '${ten}' chưa gia hạn được: ${moTaLoi(e)}`)
        } finally {
            dangGiaHan = false
        }
    }
    const nhip = setInterval(giaHan, nhipMs)
    if (typeof nhip.unref === 'function') nhip.unref()
    return {
        ten,
        conGiu: () => !mat && Date.now() < chacDen,
        tra: async () => {
            clearInterval(nhip)
            mat = true
            try {
                await db.$executeRawUnsafe(`UPDATE ${BANG_KHOA} SET "hetHan" = now() WHERE "ten" = $1 AND "chu" = $2`, ten, chu)
            } catch (e) {
                console.warn(`[Khoá việc nền] '${ten}' chưa trả được (tự hết sau ${Math.round(hanMs / 1000)}s): ${moTaLoi(e)}`)
            }
        },
    }
}

/** Khoá đang có ai giữ, từ lúc nào — cho trang quản trị. */
export async function xemKhoaViec(db: DbKhoa = registryPrisma as any): Promise<Array<{ ten: string; dangGiu: boolean; tuLuc: string; conGiay: number }>> {
    await damBaoBangKhoa(db)
    const r: any[] = await db.$queryRawUnsafe(
        `SELECT "ten", "hetHan" > now() AS "dangGiu", "batDau" AS "tuLuc",
                round(extract(epoch FROM "hetHan" - now()))::int AS "conGiay" FROM ${BANG_KHOA} ORDER BY "ten"`)
    return r.map(x => ({ ten: String(x.ten), dangGiu: !!x.dangGiu, tuLuc: new Date(x.tuLuc).toISOString(), conGiay: Number(x.conGiay) }))
}
