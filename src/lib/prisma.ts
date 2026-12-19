// ═══════════════════════════════════════════════════════════════════════════════
// PrismaManager — Multi-schema database manager
//
// Architecture:
//   registry        → public schema (Store lookup)
//   branch_<id>     → per-branch schema (all business data for that branch)
//
// Each branch has its own isolated PostgreSQL schema.
// Schema is created on first signup, or when a new branch is added.
//
// Usage in routes:
//   const prisma = req.storePrisma!   // per-branch client (attached by auth middleware)
//   const products = await prisma.product.findMany()  // no storeId/branchId filter needed
// ═══════════════════════════════════════════════════════════════════════════════

import { PrismaClient } from '@prisma/client'
import { PrismaClient as StorePrisma } from '../generated/store-client'
import { execSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { chonClientDeThai } from './thaiClientNhanRoi'
import { moTaLoi } from './gomLoi'
import { ghiMatKetNoiCsdl, ghiCsdlTotLai, batDauTruyVan, xongTruyVan } from './trangThaiCsdl'

const POOL_SIZE = parseInt(process.env.PRISMA_POOL_SIZE || '3', 10)
const POOL_TIMEOUT = parseInt(process.env.PRISMA_POOL_TIMEOUT || '10', 10)
const MAX_BRANCH_CLIENTS = parseInt(process.env.MAX_STORE_CLIENTS || '16', 10)

/* ─── THỬ LẠI KHI MẤT KẾT NỐI (13/09/2026) ────────────────────────────────────
 *
 * Cloud Run chạy với `cpu-throttling: true` — NGOÀI lúc xử lý request container
 * gần như không có CPU, nên keepalive của kết nối không chạy được và kết nối
 * nằm im lâu thì CHẾT ÂM THẦM. Truy vấn đầu tiên sau đó ăn `P1001 Can't reach
 * database server`; pool của Prisma sau đó tự thay kết nối, nên lần thử THỨ HAI
 * gần như luôn được.
 *
 * Đo 13/09 (09:55–12:25): 47 lần "không tới được DB", đơn thành chùm ở phút :25
 * và :55 — đúng nhịp cron 30'. Trong đó `onlineOrder.create` hỏng 40 lần và
 * `journalEntry.create` 6 lần. NGHIÊM TRỌNG vì webhook sàn trả 200 TRƯỚC khi xử
 * lý (webhooks.ts:58) rồi chỉ console.error, nên sàn không bao giờ đẩy lại —
 * mỗi lần hỏng là một đơn rơi, chỉ còn cron sync vớt. (Vì vậy CHƯA được bỏ cron
 * sync đơn.) Lỗi này có từ trước, không phải do nâng ngưỡng thải client; nâng
 * ngưỡng chỉ làm kết nối nằm im lâu hơn nên gặp nhiều hơn (21 → 47).
 *
 * Chỉ thử lại LỖI KẾT NỐI (P1001/P1017 — truy vấn chưa tới được máy chủ nên
 * chạy lại là an toàn). Mọi lỗi khác (ràng buộc, trùng khoá, dữ liệu) ném
 * nguyên, TUYỆT ĐỐI không thử lại kẻo ghi trùng.
 *
 * Prisma 6 đã bỏ `$use`, nên bọc bằng `$extends`. Client GỐC được giữ riêng để
 * `$disconnect()` — không phụ thuộc việc bản bọc có lộ hàm đó hay không. */
const MA_MAT_KET_NOI = new Set(['P1001', 'P1017'])
const CHO_THU_LAI_MS = [150, 600]
let soLanThuLai = 0
let soLanThuLaiThatBai = 0

function laLoiMatKetNoi(e: any): boolean {
    if (!e) return false
    if (typeof e.code === 'string' && MA_MAT_KET_NOI.has(e.code)) return true
    const m = String(e.message || '')
    return /Can't reach database server|Server has closed the connection|Connection reset by peer|Timed out trying to acquire a postgres advisory lock/i.test(m)
}

/** Hết chờ pool (P2024) — không thử lại (pool đang nghẽn, thử nữa chỉ dồn thêm), nhưng là dấu hiệu
 *  đường nối đang kẹt: báo cho lib/trangThaiCsdl như mất kết nối. */
function laLoiHetChoPool(e: any): boolean {
    if (!e) return false
    if (e.code === 'P2024') return true
    return /Timed out fetching a new connection from the connection pool/i.test(String(e.message || ''))
}

function bocThuLai<T extends { $extends: (x: any) => any }>(goc: T): T {
    return goc.$extends({
        name: 'thuLaiKhiMatKetNoi',
        query: {
            async $allOperations({ args, query }: any) {
                batDauTruyVan()
                try {
                    let cuoi: any
                    for (let lan = 0; lan <= CHO_THU_LAI_MS.length; lan++) {
                        try {
                            const kq = await query(args)
                            ghiCsdlTotLai()
                            return kq
                        } catch (e: any) {
                            if (!laLoiMatKetNoi(e)) {
                                if (laLoiHetChoPool(e)) ghiMatKetNoiCsdl()
                                throw e
                            }
                            cuoi = e
                            if (lan === CHO_THU_LAI_MS.length) break
                            soLanThuLai++
                            await new Promise(r => setTimeout(r, CHO_THU_LAI_MS[lan]))
                        }
                    }
                    soLanThuLaiThatBai++
                    // Thử lại hết vẫn không tới được ⇒ lịch nền ngắn nghỉ một lúc (lib/trangThaiCsdl, 17/11/2026).
                    ghiMatKetNoiCsdl()
                    throw cuoi
                } finally {
                    xongTruyVan()
                }
            },
        },
    }) as unknown as T
}

// ─── Registry Client (public schema — Store lookup only) ────────────────────

/* TRẦN KẾT NỐI CHO CẢ CỤM (16/09/2026).
 *
 * Postgres db-f1-micro: max_connections 50, 3 slot giữ cho superuser, 2 của
 * cloudsqladmin → app còn ~45 cho TẤT CẢ bản Cloud Run cộng lại (tối đa 3 bản).
 *
 * Đo 16/09 07:36: KiotViet dội ~144 webhook, Cloud Run nhân 1 → 3 bản, kết nối
 * nhảy 18 → 49 và kẹt 5 phút → "remaining connection slots are reserved" → đọc
 * cấu hình hỏng → trả 403 → KiotViet tắt webhook hoá đơn. Hai nguồn phình:
 *  - client REGISTRY không đặt connection_limit → Prisma lấy mặc định
 *    `số lõi VẬT LÝ × 2 + 1` của MÁY CHỦ VẬT LÝ Cloud Run (không phải 1 vCPU của
 *    mình) → một đợt request đồng thời nở pool registry tới cả chục kết nối/bản;
 *  - kết nối nhàn rỗi mặc định giữ 300 giây.
 *
 * Nay: registry trần PRISMA_REGISTRY_POOL_SIZE (mặc định 3 — truy vấn registry chỉ
 * vài ms); mọi client đóng kết nối nhàn rỗi sau PRISMA_IDLE_CONN_S (mặc định 60 s).
 * `max_idle_connection_lifetime` đóng KẾT NỐI chứ không huỷ CLIENT — nên không quay
 * lại vụ rò RAM khi tạo/thải client liên tục (13/09). Có sẵn trong bộ máy Prisma 6.4
 * (đã grep chuỗi tham số trong query engine). Env đã đặt tham số nào thì giữ của env.
 * Nghiệm thu: GET /api/admin/do-ket-noi-db. */
const IDLE_CONN_S = Math.max(10, parseInt(process.env.PRISMA_IDLE_CONN_S || '60', 10))
const REGISTRY_POOL_SIZE = Math.max(1, parseInt(process.env.PRISMA_REGISTRY_POOL_SIZE || '3', 10))

function themThamSoDb(url: string, thamSo: Record<string, string | number>): string {
    if (!url) return url
    let out = url
    for (const [k, v] of Object.entries(thamSo)) {
        if (new RegExp(`[?&]${k}=`).test(out)) continue
        out += (out.includes('?') ? '&' : '?') + `${k}=${encodeURIComponent(String(v))}`
    }
    return out
}

const registryPrismaGoc = new PrismaClient({
    datasources: {
        db: {
            url: themThamSoDb(process.env.DATABASE_URL || '', {
                application_name: 'registry',
                connection_limit: REGISTRY_POOL_SIZE,
                pool_timeout: POOL_TIMEOUT,
                max_idle_connection_lifetime: IDLE_CONN_S,
            }),
        },
    },
    log: process.env.NODE_ENV === 'production' ? ['error', 'warn'] : ['warn', 'error'],
})
const registryPrisma = bocThuLai(registryPrismaGoc)

// ─── Branch Client Cache (LRU) ───────────────────────────────────────────────

interface CachedClient {
    /** bản ĐÃ BỌC thử-lại — dùng để truy vấn */
    client: StorePrisma
    /** bản GỐC — chỉ dùng để $disconnect() */
    goc: StorePrisma
    lastUsed: number
    /** Số lượt chạy dài đang GIỮ client này (cron đồng bộ, quét toàn bộ). >0 = cấm thải. */
    dangBan: number
}

const branchClients = new Map<string, CachedClient>()

function getBaseDbUrl(): string {
    const url = process.env.DATABASE_URL || ''
    return url.replace(/[?&]schema=[^&]*/g, '').replace(/\?$/, '')
}

/**
 * Convert branch ID to PostgreSQL schema name.
 * e.g. "cm1a2b3c..." → "branch_cm1a2b3c"
 */
function branchIdToSchema(branchId: string): string {
    // Sanitize: only allow alphanumeric and underscores
    const safe = branchId.toLowerCase().replace(/[^a-z0-9]/g, '')
    return `branch_${safe}`
}

/**
 * Validate schema name to prevent SQL injection in raw queries.
 * Schema names must only contain lowercase alphanumeric chars and underscores.
 * Throws if invalid.
 */
function validateSchemaName(schemaName: string): void {
    if (!/^[a-z0-9_]+$/.test(schemaName)) {
        throw new Error(`Invalid schema name: "${schemaName}" — only [a-z0-9_] allowed`)
    }
    if (schemaName.length > 63) {
        throw new Error(`Schema name too long: "${schemaName}" (max 63 chars)`)
    }
}

/**
 * Get a Prisma client connected to a specific branch's schema.
 * Clients are cached and reused across requests (LRU eviction).
 */
function getStorePrisma(schemaName: string): StorePrisma {
    validateSchemaName(schemaName)
    const existing = branchClients.get(schemaName)
    if (existing) {
        existing.lastUsed = Date.now()
        return existing.client
    }

    // Evict least-recently-used if at capacity
    if (branchClients.size >= MAX_BRANCH_CLIENTS) {
        let oldest: string | null = null
        let oldestTime = Infinity
        for (const [key, val] of branchClients) {
            if (val.lastUsed < oldestTime) {
                oldestTime = val.lastUsed
                oldest = key
            }
        }
        if (oldest) {
            branchClients.get(oldest)?.goc.$disconnect().catch(() => { })
            branchClients.delete(oldest)
        }
    }

    const base = getBaseDbUrl()
    const sep = base.includes('?') ? '&' : '?'
    // IMPORTANT: Adding application_name=${schemaName} forces Prisma to treat this as a unique connection pool
    // This prevents the severe bug where multiple PrismaClients share the search_path of the first loaded schema
    const url = `${base}${sep}schema=${schemaName}&application_name=${schemaName}&connection_limit=${POOL_SIZE}&pool_timeout=${POOL_TIMEOUT}&max_idle_connection_lifetime=${IDLE_CONN_S}`

    const goc = new StorePrisma({
        datasources: { db: { url } },
        log: process.env.NODE_ENV === 'production' ? ['error', 'warn'] : ['warn', 'error'],
    })
    const client = bocThuLai(goc)
    // Stash schema name để tiện tra ngược (vd webhook dispatch fast-path).
    ;(client as any).__schema = schemaName

    branchClients.set(schemaName, { client, goc, lastUsed: Date.now(), dangBan: 0 })
    soClientDaTao++
    return client
}

/* ─── THẢI CLIENT NHÀN RỖI ────────────────────────────────────────────────────
 *
 * Trước đây client CHỈ bị thải khi map chạm `MAX_BRANCH_CLIENTS` (50) — với 9
 * cửa hàng thì không bao giờ. Cửa hàng ngồi im cả ngày vẫn ôm nguyên
 * `connection_limit` kết nối, và Cloud SQL db-f1-micro chỉ có 50 slot cho TẤT
 * CẢ instance cộng lại.
 *
 * Đo 16/08/2026: nền ~25 kết nối (một instance ấm), đỉnh 45–48 khi có hai
 * instance; chạm trần lúc 10:30 và 13:34 — mỗi lần là
 * `FATAL: remaining connection slots are reserved…`, tức ĐĂNG NHẬP SẬP CHO MỌI
 * CỬA HÀNG chứ không riêng tính năng nào.
 *
 * Thải theo thời gian nhàn rỗi trả kết nối về DB trong lúc vắng khách mà KHÔNG
 * giảm năng lực phục vụ: cửa hàng quay lại chỉ tốn một lần nối lại. Ngưỡng đặt
 * đủ dài để cửa hàng đang bán không bao giờ bị thải giữa chừng.
 */
/* HẠ 10' → 3' (19/08/2026). Đo 7 ngày: cron chạm cửa hàng mỗi 90s–5' trên mọi
 * bản nên với ngưỡng 10' KHÔNG cửa hàng nào từng được thải — nền 2 giờ sáng
 * vẫn 36–41/50 kết nối. Cron giờ đã dãn (30'/10'/5') và chỉ chạy trên một
 * bản, nên 3' là đủ để cửa hàng vắng thật sự trả kết nối. Cửa hàng đang bán
 * chạm liên tục nên không bao giờ tới hạn; nối lại chỉ tốn một lần bắt tay. */
/* NÂNG 3' → 30' (13/09/2026) — ĐO ĐƯỢC, không phải đoán. Máy chủ bị Cloud Run
 * giết vì hết RAM 28 lần/7 ngày, răng cưa leo 2,5–3 h mỗi nhịp. Đo trên prod:
 *
 *   • bản mới khởi động, 1 client:        rss 143 MB (heap 55)
 *   • chạm lần lượt 12 cửa hàng:         rss 233 MB, 12 client sống
 *     → MỖI CLIENT SỐNG chỉ tốn 8,2 MB, heap chỉ nhích 2 MB (phần tăng nằm
 *       NGOÀI heap = bộ máy truy vấn Prisma bằng mã Rust)
 *   • bản đã chạy 2,7–3,2 h (đã tạo 157–182 client): khi chỉ còn 3 client sống
 *     rss vẫn 420–451 MB, trong khi bản mới cùng 3 client chỉ ~160 MB
 *     → ~1,6 MB KHÔNG ĐƯỢC TRẢ LẠI cho mỗi vòng tạo–rồi-thải
 *
 * Với ngưỡng 3', cron chạm cửa hàng mỗi ~12' nên client bị thải rồi tạo lại
 * ~1 lần/phút ⇒ ~1,6 MB/phút ⇒ từ 143 MB lên 512 MiB đúng ~2,8 h. Khớp y hệt
 * nhịp răng cưa đo được.
 *
 * Giữ nguyên 12 client sống cả ngày chỉ tốn 98 MB — RẺ HƠN HẲN việc thải đi tạo
 * lại. Ngưỡng 30' đủ dài để hầu hết cửa hàng không bao giờ bị thải (cron chạm
 * mỗi 12'), nên số lần tạo tụt từ ~180/3h xuống ~12–20 mỗi đời bản máy.
 * Kết nối DB vẫn an toàn: 12 cửa hàng × connection_limit=1 = 12/bản (đo 13/09
 * đỉnh 17/50, và ngưỡng 3' ra đời 16/08 hồi POOL_SIZE=3 — giờ đã là 1).
 * Nghiệm thu: GET /api/admin/do-bo-nho — `daTao` phải gần bằng số cửa hàng,
 * không còn leo hàng trăm; rss phải phẳng quanh 240–270 MB. */
const NHAN_ROI_MS = parseInt(process.env.PRISMA_IDLE_EVICT_MS || String(30 * 60_000), 10)

function thaiClientNhanRoi(): void {
    /* Phần QUYẾT ĐỊNH nằm ở lib/thaiClientNhanRoi.ts (thuần, có bộ kiểm riêng);
     * ở đây chỉ thi hành. Client đang có lượt chạy dài giữ (dangBan > 0) KHÔNG
     * bị thải — xem giuClient(). */
    const danhSach = [...branchClients.entries()].map(([schema, v]) => ({ schema, lastUsed: v.lastUsed, dangBan: v.dangBan }))
    for (const schema of chonClientDeThai(danhSach, Date.now(), NHAN_ROI_MS)) {
        const val = branchClients.get(schema)
        if (!val) continue
        branchClients.delete(schema)
        soClientDaThai++
        val.goc.$disconnect().catch(() => { })
    }
}

/* Quét mỗi 2 phút. `unref()` để tiến trình không bị giữ sống chỉ vì hẹn giờ này
 * — thiếu nó thì container không thoát được lúc Cloud Run thu hồi. */
if (NHAN_ROI_MS > 0) {
    const hen = setInterval(thaiClientNhanRoi, 2 * 60_000)
    if (typeof hen.unref === 'function') hen.unref()
}

/* ĐẾM ĐỂ TRUY RÒ RỈ BỘ NHỚ (12/09/2026). Máy chủ leo từ ~52% lên 100% trong 1,5–3
 * giờ rồi bị Cloud Run giết, 18 lần/5 ngày. Nghi client Prisma bị tạo đi tạo lại
 * (thải nhàn rỗi 3' + cron 5–10' = mở lại liên tục), mỗi client kéo theo bộ máy
 * truy vấn bằng mã máy. GET /api/admin/do-bo-nho đọc mấy số này. */
let soClientDaTao = 0
let soClientDaThai = 0

/** Bao nhiêu lượt chạy dài đang giữ client cửa hàng (giuClient) trên máy này. */
const soLuotGiuClient = () => [...branchClients.values()].reduce((t, c) => t + c.dangBan, 0)

function thongKeClientStore() {
    const nay = Date.now()
    return {
        dangGiu: branchClients.size,
        daTao: soClientDaTao,
        daThai: soClientDaThai,
        thuLai: soLanThuLai,
        thuLaiThatBai: soLanThuLaiThatBai,
        chiTiet: [...branchClients.entries()].map(([schema, v]) => ({
            schema, nhanRoiGiay: Math.round((nay - v.lastUsed) / 1000), dangBan: v.dangBan,
        })),
    }
}

// ─── Schema Management ──────────────────────────────────────────────────────

/* TẠO BẢNG BẰNG SQL DỰNG SẴN (11/09/2026).
 *
 * Trước đây createBranchSchema chạy `npx prisma db push` bằng execSync: đẻ thêm
 * npm + Prisma CLI + schema engine (vài trăm MB) ngay cạnh máy chủ đang chạy.
 * Đo 11/09 20:36: đăng ký cửa hàng RONRON đẩy instance lên 543/512 MiB, Cloud
 * Run giết container giữa chừng → khách nhận 503 sau 12,8 s, cửa hàng kẹt lại
 * với chi nhánh mà KHÔNG có tài khoản nào. execSync còn chặn event loop cả
 * ~10 s — mọi cửa hàng khác đứng theo trong lúc có người đăng ký.
 *
 * dist/store-schema.sql sinh lúc build (npm run build) bằng
 * `prisma migrate diff --from-empty --to-schema-datamodel` — cùng bộ máy so khác
 * mà db push dùng, nên ra đúng các câu db push sẽ chạy trên schema rỗng. Chạy
 * trong MỘT giao dịch: hỏng câu nào thì cuộn lại hết, schema vẫn rỗng. */
const TEP_SQL_TAO_BANG = [join(__dirname, 'store-schema.sql'), join(process.cwd(), 'dist', 'store-schema.sql')]
let cauTaoBang: string[] | null = null
const GOI_DDL = 100

function docCauTaoBang(): string[] {
    if (cauTaoBang) return cauTaoBang
    const tep = TEP_SQL_TAO_BANG.find(p => existsSync(p))
    if (!tep) return []
    cauTaoBang = readFileSync(tep, 'utf8')
        .split(/;\s*\n/)
        .map(cau => cau.replace(/^\s*--.*$/gm, '').trim())
        // "CREATE SCHEMA IF NOT EXISTS public" của migrate diff — schema đích đã tạo ở bước 1
        .filter(cau => cau && !/^CREATE SCHEMA/i.test(cau))
    return cauTaoBang
}

/** Trả số câu đã chạy; 0 = không có file SQL (chạy từ mã nguồn, chưa build). */
async function taoBangTuSqlDungSan(schemaName: string): Promise<number> {
    const cacCau = docCauTaoBang()
    if (!cacCau.length) return 0
    await getStorePrisma(schemaName).$transaction(async (tx) => {
        // Câu SQL không ghi tên schema — ép search_path để bảng rơi đúng vào schema mới
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schemaName}"`)
        /* Gói GOI_DDL câu vào MỘT khối DO: chạy từng câu là một lượt đi-về Cloud SQL,
         * đo 11/09 = 571 câu × ~19 ms ≈ 11 s. Prisma không cho nhiều câu trong một
         * lệnh (prepared statement) nên gói bằng EXECUTE trong DO — cả gói chạy phía
         * máy chủ. Câu nào lỡ chứa thẻ bao $kengi_… thì không gói được → ném lỗi,
         * createBranchSchema lùi về db push. */
        if (cacCau.some(cau => cau.includes('$kengi_'))) throw new Error('store-schema.sql chứa "$kengi_" — không gói vào khối DO được')
        for (let i = 0; i < cacCau.length; i += GOI_DDL) {
            const than = cacCau.slice(i, i + GOI_DDL).map(cau => `EXECUTE $kengi_ddl$${cau}$kengi_ddl$;`).join('\n')
            await tx.$executeRawUnsafe(`DO $kengi_goi$ BEGIN\n${than}\nEND $kengi_goi$`)
        }
    }, { maxWait: 20_000, timeout: 180_000 })
    return cacCau.length
}

/**
 * Create a new PostgreSQL schema and push all branch tables into it.
 * Called at signup (main branch) and when adding new branches.
 *
 * @param schemaName  PostgreSQL schema name (e.g. "branch_cm1a2b3c")
 */
async function createBranchSchema(schemaName: string): Promise<void> {
    validateSchemaName(schemaName)
    // 1. Create the schema if it doesn't exist
    await registryPrisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`)
    console.log(`📦 Schema created: ${schemaName}`)

    // 2a. Tạo bảng từ SQL dựng sẵn lúc build — KHÔNG đẻ tiến trình con (xem taoBangTuSqlDungSan)
    try {
        const t0 = Date.now()
        const soCau = await taoBangTuSqlDungSan(schemaName)
        if (soCau > 0) {
            console.log(`✅ Tables created from store-schema.sql: ${schemaName} (${soCau} câu, ${Date.now() - t0} ms)`)
            return
        }
        console.warn(`⚠️ Không có dist/store-schema.sql — ${schemaName} tạo bảng bằng prisma db push`)
    } catch (err: any) {
        // Giao dịch đã cuộn lại ⇒ schema vẫn rỗng, đường cũ bên dưới chạy như trước
        console.warn(`⚠️ store-schema.sql lỗi cho ${schemaName}: ${moTaLoi(err)} — chuyển sang prisma db push`)
    }

    // 2b. Đường cũ: prisma db push (tiến trình con, nặng — chỉ còn là đường lùi)
    const base = getBaseDbUrl()
    const sep = base.includes('?') ? '&' : '?'
    const schemaUrl = `${base}${sep}schema=${schemaName}`

    try {
        execSync('npx prisma db push --schema=prisma/schema-store.prisma --skip-generate --accept-data-loss', {
            stdio: 'pipe',
            env: { ...process.env, STORE_DATABASE_URL: schemaUrl, DATABASE_URL: schemaUrl },
        })
        console.log(`✅ Tables pushed to schema: ${schemaName}`)
    } catch (err: any) {
        // If prisma db push fails, try to create tables with raw SQL as fallback
        console.warn(`⚠️ prisma db push failed for ${schemaName}, attempting raw SQL fallback...`)
        await createTablesRawSQL(schemaName)
    }
}

/**
 * Sync an EXISTING branch schema with the current schema-store.prisma.
 * Unlike createBranchSchema, this propagates errors (no raw-SQL fallback) so
 * the caller can report exactly which schema failed and why. Used by
 * POST /admin/sync-schemas after schema-store.prisma gains tables/columns.
 */
async function syncBranchSchemaTables(schemaName: string): Promise<void> {
    validateSchemaName(schemaName)
    const base = getBaseDbUrl()
    const sep = base.includes('?') ? '&' : '?'
    const schemaUrl = `${base}${sep}schema=${schemaName}`
    execSync('npx prisma db push --schema=prisma/schema-store.prisma --skip-generate --accept-data-loss', {
        stdio: 'pipe',
        env: { ...process.env, STORE_DATABASE_URL: schemaUrl, DATABASE_URL: schemaUrl },
    })
}

/**
 * Fallback: create minimal tables via raw SQL if prisma db push is unavailable.
 * This creates the core tables needed for a branch to function.
 */
async function createTablesRawSQL(schemaName: string): Promise<void> {
    validateSchemaName(schemaName)
    const q = (sql: string) => registryPrisma.$executeRawUnsafe(sql)

    // Full User table matching schema-store.prisma
    await q(`CREATE TABLE IF NOT EXISTS "${schemaName}"."User" (
        id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'cashier',
        phone TEXT,
        avatar TEXT,
        code TEXT,
        salary DOUBLE PRECISION,
        "hireDate" TIMESTAMP,
        shifts INTEGER NOT NULL DEFAULT 0,
        "totalSales" DOUBLE PRECISION NOT NULL DEFAULT 0,
        "employeeStatus" TEXT NOT NULL DEFAULT 'active',
        notes TEXT,
        "isLocked" BOOLEAN NOT NULL DEFAULT false,
        "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
        "twoFactorSecret" TEXT,
        "trustedDevices" TEXT NOT NULL DEFAULT '[]',
        permissions TEXT NOT NULL DEFAULT '[]',
        "branchId" TEXT,
        "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
    )`)
    // Indexes for User
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS "${schemaName}_User_code_key" ON "${schemaName}"."User" (code) WHERE code IS NOT NULL`)
    await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_User_branchId_idx" ON "${schemaName}"."User" ("branchId")`)
    await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_User_role_idx" ON "${schemaName}"."User" (role)`)
    await q(`CREATE INDEX IF NOT EXISTS "${schemaName}_User_employeeStatus_idx" ON "${schemaName}"."User" ("employeeStatus")`)

    await q(`CREATE TABLE IF NOT EXISTS "${schemaName}"."Branch" (
        id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
        name TEXT NOT NULL,
        code TEXT UNIQUE NOT NULL,
        address TEXT,
        phone TEXT,
        "isMainBranch" BOOLEAN NOT NULL DEFAULT false,
        status TEXT NOT NULL DEFAULT 'active',
        "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
    )`)

    await q(`CREATE TABLE IF NOT EXISTS "${schemaName}"."StoreSettings" (
        id TEXT PRIMARY KEY,
        name TEXT,
        address TEXT,
        phone TEXT,
        logo TEXT,
        currency TEXT NOT NULL DEFAULT 'VND',
        timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
        "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW()
    )`)

    console.log(`✅ Core tables created via raw SQL in: ${schemaName}`)
}

/**
 * Drop a branch schema (permanent, use with caution!)
 */
async function dropBranchSchema(schemaName: string): Promise<void> {
    validateSchemaName(schemaName)
    await registryPrisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
    branchClients.get(schemaName)?.goc.$disconnect().catch(() => { })
    branchClients.delete(schemaName)
    console.log(`🗑️ Dropped schema: ${schemaName}`)
}

// ─── Disconnect All ─────────────────────────────────────────────────────────

async function disconnectAll(): Promise<void> {
    await registryPrismaGoc.$disconnect()
    for (const [, { goc }] of branchClients) {
        await goc.$disconnect().catch(() => { })
    }
    branchClients.clear()
}

/**
 * Client cho schema này ĐANG được giữ sẵn chưa?
 *
 * Dùng cho các lượt QUÉT TOÀN BỘ CỬA HÀNG (vd /admin/health-overview): quét
 * xong thì trả lại đúng những client mà chính lượt quét đã tạo, đừng để lại 9
 * client ấm chỉ vì có người mở trang quản trị.
 */
function dangGiuClient(schemaName: string): boolean {
    return branchClients.has(schemaName)
}

/**
 * Trả client của schema này về (đóng kết nối). Không có thì thôi.
 *
 * Chỉ dùng cho lượt quét toàn bộ — ĐỪNG gọi trên đường phục vụ request thường,
 * cửa hàng đang bán mà bị đóng client là mỗi request phải nối lại.
 */
function traClient(schemaName: string): void {
    const c = branchClients.get(schemaName)
    if (!c) return
    // Lượt chạy dài khác đang giữ → để yên, họ sẽ nhả sau.
    if (c.dangBan > 0) return
    branchClients.delete(schemaName)
    c.goc.$disconnect().catch(() => { })
}

/**
 * GIỮ client cho một lượt chạy dài, trả về hàm NHẢ. Dùng dạng:
 *
 *     const nha = giuClient(schema)
 *     try { …chạy hàng chục phút… } finally { nha() }
 *
 * ⚠ VÌ SAO PHẢI CÓ (sự cố đêm 17→18/08/2026): bộ thải nhàn rỗi chỉ nhìn
 * `lastUsed`, mà `lastUsed` chỉ được chạm khi ai đó gọi getStorePrisma().
 * Cron đồng bộ gọi hàm đó MỘT LẦN đầu lượt rồi giữ tham chiếu client suốt cả
 * lượt — một lượt kéo lịch sử có thể dài hàng chục phút. Đến phút thứ 10 bộ
 * thải coi client là nhàn rỗi và $disconnect() NGAY DƯỚI CHÂN cron đang chạy.
 *
 * Hậu quả đo được: container tự tắt/khởi động lại 12 lần từ 01:00 đến 06:46,
 * 563 lần "connection limit: 1", 575 lần "Engine is not yet connected" riêng
 * giờ 06h, và 289 đơn chuyển hỏng cùng một phút. Ban ngày không lộ vì request
 * người dùng liên tục chạm client nên lastUsed luôn tươi; BAN ĐÊM chỉ còn cron
 * dùng nên nó chết. Đây là hồi quy do chính cơ chế thải nhàn rỗi thêm ngày
 * 16/08 gây ra — nó đúng ở nửa "cửa hàng ngồi im", sai ở nửa "cron chạy dài".
 *
 * Nhả bằng bộ đếm chứ không phải cờ, vì cùng lúc có thể có nhiều lượt giữ
 * (autoSync + feeSync + reconcile cùng một schema).
 */
function giuClient(schemaName: string): () => void {
    getStorePrisma(schemaName)               // đảm bảo tồn tại + chạm lastUsed
    const c = branchClients.get(schemaName)
    if (!c) return () => { }
    c.dangBan++
    let daNha = false
    return () => {
        if (daNha) return                    // gọi nhả hai lần không được trừ hai
        daNha = true
        const cc = branchClients.get(schemaName)
        if (cc && cc.dangBan > 0) { cc.dangBan--; cc.lastUsed = Date.now() }
    }
}

// ─── Concurrency helper ─────────────────────────────────────────────────────
// Cap concurrent fan-out across stores so we don't blow past Postgres
// max_connections or evict every entry in the LRU cache.

const STORE_FANOUT_CONCURRENCY = parseInt(process.env.STORE_FANOUT_CONCURRENCY || '5', 10)

/**
 * Map an async function over an array with bounded concurrency.
 * Drop-in replacement for `Promise.all(items.map(fn))` when iterating
 * across stores or other heavyweight resources.
 */
async function mapWithConcurrency<T, R>(
    items: T[],
    fn: (item: T, index: number) => Promise<R>,
    limit: number = STORE_FANOUT_CONCURRENCY,
): Promise<R[]> {
    const results: R[] = new Array(items.length)
    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
            const i = cursor++
            if (i >= items.length) return
            results[i] = await fn(items[i], i)
        }
    })
    await Promise.all(workers)
    return results
}

// ─── Exports ────────────────────────────────────────────────────────────────

export {
    registryPrisma,
    laLoiMatKetNoi,
    bocThuLai,          // bộ kiểm chứng scripts/check-hang-cho-proxy.ts gọi thẳng với client giả
    thongKeClientStore,
    soLuotGiuClient,
    getStorePrisma,
    branchIdToSchema,
    createBranchSchema,
    taoBangTuSqlDungSan,
    syncBranchSchemaTables,
    dropBranchSchema,
    disconnectAll,
    dangGiuClient,
    traClient,
    giuClient,
    mapWithConcurrency,
    STORE_FANOUT_CONCURRENCY,
}

// Backward compat aliases
export const storeCodeToSchema = branchIdToSchema
export const createStoreSchema = createBranchSchema
export const dropStoreSchema = dropBranchSchema

// Default export for backward compatibility
export default registryPrisma
