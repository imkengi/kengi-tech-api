import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { getStorePrisma, registryPrisma } from '../lib/prisma'
import { getStoreStatus } from '../lib/storeStatusCache'
import { lyDoChanChuKhoa, lyDoChanKhoa, lyDoChanGhi, lyDoChanJwtKhoa } from '../lib/phamViKhoaApi'
import { lyDoChanTinhNang } from '../lib/tinhNangCuaHang'
import { TIEU_DE_VE, nhanVe, danhDauDaNhanVe, daNhanVe } from '../lib/goiNoiBo'
import { PrismaClient as StorePrisma } from '../generated/store-client'

const JWT_SECRET = process.env.JWT_SECRET || ''
if (!JWT_SECRET) {
    console.error('⚠️ JWT_SECRET environment variable is not set — auth middleware will reject all requests')
}

export interface AuthPayload {
    userId: string
    email: string
    role: string
    storeId?: string
    storeCode?: string
    branchId?: string
    branchSchema?: string   // branch_<branchId> — the PostgreSQL schema for this session
    storeSchema?: string    // legacy alias (same value as branchSchema)
    isMainBranch?: boolean
    apiKeyScopes?: string   // CHỈ có ở JWT đổi từ API key (POST /auth/token): scope của khoá — xem lyDoChanJwtKhoa
}

export interface AuthRequest extends Request {
    user?: AuthPayload
    storePrisma?: StorePrisma
}

// ─── Resolve schema from JWT payload ─────────────────────────────────────────
// Supports both new (branchSchema) and legacy (storeSchema) JWT formats
function resolveSchema(payload: AuthPayload): string | undefined {
    return payload.branchSchema || payload.storeSchema
}

// ─── Try to authenticate via X-API-Key header ─────────────────────────────────
// Supports two modes:
//   1. JWT + X-API-Key: schema resolved from JWT payload (original flow)
//   2. Standalone X-API-Key + X-Store-Code: schema resolved from registry DB
async function tryApiKeyAuth(req: AuthRequest): Promise<boolean> {
    const apiKey = req.headers['x-api-key'] as string | undefined
    if (!apiKey) return false

    // Resolve schema: prefer JWT payload, fall back to X-Store-Code header
    let schema = req.user ? resolveSchema(req.user) : undefined
    let storeId = req.user?.storeId
    let storeCode = req.user?.storeCode

    if (!schema) {
        // Standalone mode: resolve schema from X-Store-Code header via registry DB
        const headerStoreCode = req.headers['x-store-code'] as string | undefined
        if (!headerStoreCode) return false

        try {
            const normalizedCode = headerStoreCode.trim().toLowerCase()
            let store = await registryPrisma.store.findFirst({ where: { code: normalizedCode } })
            if (!store) {
                const stores: any[] = await registryPrisma.$queryRawUnsafe(
                    `SELECT * FROM "Store" WHERE LOWER(code) = $1 LIMIT 1`, normalizedCode
                )
                if (stores.length > 0) store = stores[0]
            }
            if (!store) return false

            schema = store.schema
            storeId = store.id
            storeCode = store.code
        } catch {
            return false
        }
    }

    if (!schema) return false

    try {
        const storePrisma = getStorePrisma(schema)
        // Key kiểu mới (2026-08-15) có dạng "<keyId>.<secret>" → tra thẳng theo keyId,
        // chỉ bcrypt-compare MỘT bản ghi thay vì quét hết (mỗi compare ~50-100ms;
        // store có nhiều key cho nhiều AI thì quét hết là chậm dần). Key cũ không
        // có dấu chấm vẫn đi đường quét như trước.
        const dot = apiKey.indexOf('.')
        const keyIdHint = dot > 0 ? apiKey.slice(0, dot) : null
        const keys = await storePrisma.apiKey.findMany({
            where: keyIdHint ? { isActive: true, keyId: keyIdHint } : { isActive: true },
            include: { user: true },
        })

        for (const key of keys) {
            if (key.expiresAt && key.expiresAt < new Date()) continue
            const valid = await bcrypt.compare(apiKey, key.secretHash)
            if (valid) {
                /* Khoá scope 'chatbot' (20/10/2026): CHỈ được gọi /api/chatbot/* — khoá này nằm trong n8n của chatbot
                 * trả lời KHÁCH; lộ ra cũng không đọc được khách hàng / doanh thu / giá vốn (key 'read' thường đọc
                 * được hết). Chặn NGAY TẠI ĐÂY nên mọi đường dùng API key (authMiddleware, optionalAuth, apiKeyAuth…)
                 * đều chịu; authMiddleware đọc cờ này để trả 403 kèm lý do. */
                const lyDoChan = lyDoChanChuKhoa(key.user) ?? lyDoChanKhoa(key.scopes, req.originalUrl)
                if (lyDoChan) {
                    ;(req as any).apiKeyBiChan = lyDoChan
                    return false
                }
                /* Chi nhánh chính của chủ khoá (06/12/2026). TRƯỚC ĐÂY nhánh X-API-Key không đặt isMainBranch ⇒ getBranchFilter
                 * lọc {branchId: chi nhánh của chủ khoá} ⇒ khoá của người ở chi nhánh chính chỉ thấy phiếu CÓ gắn chi nhánh,
                 * mất hết đơn sàn / hoá đơn KiotViet (branchId NULL — ở cửa hàng bán online là gần như mọi phiếu). Cùng khoá đó
                 * đổi qua POST /auth/token thì lại được isMainBranch: true ⇒ hai đường ra hai con số. Nay đặt giống lúc đăng
                 * nhập (`branch?.isMainBranch || false`). Đọc hỏng ⇒ false = giữ lọc theo chi nhánh (hẹp hơn, không lộ thêm). */
                let laChiNhanhChinh = false
                if (key.user.branchId) {
                    try {
                        const cn = await storePrisma.branch.findUnique({ where: { id: key.user.branchId }, select: { isMainBranch: true } })
                        laChiNhanhChinh = cn?.isMainBranch === true
                    } catch (e: any) {
                        console.error('[auth] khoá API: tra chi nhánh của chủ khoá lỗi — giữ lọc theo chi nhánh:', e?.message || e)
                    }
                }
                req.user = {
                    userId: key.user.id,
                    email: key.user.email,
                    role: key.user.role,
                    storeId,
                    storeCode,
                    branchId: key.user.branchId || undefined,
                    branchSchema: schema,
                    storeSchema: schema,  // alias
                    isMainBranch: laChiNhanhChinh,
                }
                req.storePrisma = storePrisma
                ;(req as any).viaApiKey = true
                ;(req as any).apiKeyScopes = key.scopes || 'read'
                ;(req as any).apiKeyTen = key.name || null   // để nhật ký nói được AI / máy nào làm
                storePrisma.apiKey.update({
                    where: { id: key.id },
                    data: { lastUsedAt: new Date() },
                }).catch(() => { })
                return true
            }
        }
    } catch {
        // API key lookup failed, fall through
    }
    return false
}

/** Câu trả kèm 503 khi chưa đọc được CSDL để biết phiên còn dùng được không — dùng chung với POST /auth/refresh. */
export const LOI_CHUA_KIEM_DUOC_PHIEN = 'Máy chủ đang bận, chưa kiểm tra được phiên đăng nhập. Thử lại sau ít phút.'

/**
 * Trạng thái cửa hàng của một JWT đã hợp lệ; undefined = đọc HỎNG và đã trả 503, người gọi dừng lại ở đó.
 * Trước 28/12/2026 CSDL chập chờn thì lỗi rơi vào catch «JWT không hợp lệ» ⇒ 401, app tưởng hết phiên và đá người dùng ra màn đăng nhập giữa
 * giờ bán. Vẫn KHÔNG cho qua: chưa biết cửa hàng có đang bị tạm dừng không.
 */
async function docTrangThaiCuaHang(storeId: string, res: Response): Promise<string | null | undefined> {
    try {
        return await getStoreStatus(storeId)
    } catch (e: any) {
        console.error('[auth] đọc trạng thái cửa hàng lỗi — trả 503:', e?.message || e)
        res.status(503).json({ success: false, error: LOI_CHUA_KIEM_DUOC_PHIEN })
        return undefined
    }
}

// ─── Main Auth Middleware (JWT first, then X-API-Key fallback) ───────────────
export const authMiddleware = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    /* VÉ NỘI BỘ (28/12/2026, lib/goiNoiBo): tool của cửa MCP bán hàng gọi lại đường web của chính máy chủ này. Có mang vé mà vé
     * không hợp lệ thì dừng luôn ở 401 — không rơi xuống các cách đăng nhập khác. */
    if (daNhanVe(req)) { next(); return }
    if (req.headers[TIEU_DE_VE] !== undefined) {
        const p = nhanVe(req.headers[TIEU_DE_VE], req.method, req.originalUrl, req.socket?.remoteAddress)
        if (!p) {
            res.status(401).json({ success: false, error: 'Vé nội bộ không hợp lệ' })
            return
        }
        req.user = { ...p.user }
        req.storePrisma = p.storePrisma
        ;(req as any).viaApiKey = true   // vẫn là máy, không phải người đăng nhập: các tuyến chặn khoá API chặn luôn
        ;(req as any).apiKeyScopes = 'read,write'
        danhDauDaNhanVe(req)
        const chanVe = await lyDoChanTinhNang(req.user.storeId, req.user.role, req.originalUrl)
        if (chanVe) {
            res.status(403).json({ success: false, error: chanVe.loi, code: 'TINH_NANG_TAT', tinhNang: chanVe.khoa })
            return
        }
        next()
        return
    }

    const authHeader = req.headers.authorization

    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1]
        try {
            const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as AuthPayload
            req.user = decoded

            const schema = resolveSchema(decoded)
            if (schema) {
                // Attach branch-specific Prisma client
                req.storePrisma = getStorePrisma(schema)

                // Check store suspension (skip for superadmin) — cached to avoid
                // hitting the registry on every authenticated request.
                if (decoded.storeId && decoded.role !== 'superadmin') {
                    const status = await docTrangThaiCuaHang(decoded.storeId, res)
                    if (status === undefined) return
                    if (status === 'suspended') {
                        res.status(403).json({
                            success: false,
                            error: 'Cửa hàng đã bị tạm dừng. Vui lòng liên hệ quản trị viên hệ thống.',
                            code: 'STORE_SUSPENDED',
                        })
                        return
                    }
                }
            }

            /* JWT đổi từ API key (POST /auth/token) mang scope của khoá (20/10/2026) ⇒ đúng luật nhánh X-API-Key bên dưới.
             * Trước đó JWT ấy không mang scope: khoá 'read' đổi token là ghi / sửa / xoá được hết. */
            const lyDoChanJwt = lyDoChanJwtKhoa(decoded, req.method, req.originalUrl)
            if (lyDoChanJwt) {
                res.status(403).json({ success: false, error: lyDoChanJwt })
                return
            }
            if (decoded.apiKeyScopes !== undefined) {
                // mcp.ts (tool.write) và zalo.ts (canGhi) đọc hai cờ này — token đổi từ khoá cùng phạm vi như gọi bằng X-API-Key
                ;(req as any).viaApiKey = true
                ;(req as any).apiKeyScopes = String(decoded.apiKeyScopes || 'read')
            }

            /* Tính năng quản trị Kengi đã TẮT cho cửa hàng (14/12/2026, lib/tinhNangCuaHang) — chỉ vài API riêng của
             * tính năng đó; đường khác trả null ngay, không đọc gì. Hàm không bao giờ ném. */
            const chanTinhNang = await lyDoChanTinhNang(decoded.storeId, decoded.role, req.originalUrl)
            if (chanTinhNang) {
                res.status(403).json({ success: false, error: chanTinhNang.loi, code: 'TINH_NANG_TAT', tinhNang: chanTinhNang.khoa })
                return
            }

            next()
            return
        } catch {
            // JWT invalid, try API key
        }
    }

    // Fallback: X-API-Key
    const authenticated = await tryApiKeyAuth(req)
    if (authenticated) {
        // Thực thi scope của API key: key chỉ-đọc (scope không chứa admin/write/*) KHÔNG được ghi
        // (POST/PUT/PATCH/DELETE), trừ /api/mcp — luật ở lib/phamViKhoaApi.ts, dùng chung với nhánh JWT ở trên.
        const lyDoChanGhiKhoa = lyDoChanGhi((req as any).apiKeyScopes, req.method, req.originalUrl)
        if (lyDoChanGhiKhoa) {
            res.status(403).json({ success: false, error: lyDoChanGhiKhoa })
            return
        }
        // Cùng luật tắt tính năng như nhánh JWT ở trên (khoá API của app ngoài / n8n cũng chịu)
        const chanTinhNangKhoa = await lyDoChanTinhNang(req.user?.storeId, req.user?.role, req.originalUrl)
        if (chanTinhNangKhoa) {
            res.status(403).json({ success: false, error: chanTinhNangKhoa.loi, code: 'TINH_NANG_TAT', tinhNang: chanTinhNangKhoa.khoa })
            return
        }
        next()
        return
    }

    // Khoá đúng nhưng sai phạm vi (khoá chatbot gọi ngoài /api/chatbot) ⇒ 403 nói rõ, không phải 401
    if ((req as any).apiKeyBiChan) {
        res.status(403).json({ success: false, error: (req as any).apiKeyBiChan })
        return
    }
    res.status(401).json({ success: false, error: 'Access token required' })
}

// ─── Optional Auth ─────────────────────────────────────────────────────────────
export const optionalAuth = async (req: AuthRequest, _res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.headers.authorization

    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1]
        try {
            const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as AuthPayload
            req.user = decoded
            const schema = resolveSchema(decoded)
            if (schema) req.storePrisma = getStorePrisma(schema)
        } catch {
            // Token invalid — optional, continue
        }
    }

    if (!req.user) await tryApiKeyAuth(req)
    next()
}

// ─── API Key Only Middleware ──────────────────────────────────────────────────
export const apiKeyAuth = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const authenticated = await tryApiKeyAuth(req)
    if (authenticated) { next(); return }
    res.status(401).json({ success: false, error: 'Valid X-API-Key header required' })
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function getStoreId(req: AuthRequest): string {
    const storeId = req.user?.storeId
    if (!storeId) throw new Error('Store context required')
    return storeId
}

export function getBranchId(req: AuthRequest): string | undefined {
    return req.user?.branchId || undefined
}

// Branch filter: main branch sees all data, sub-branches see only their own
// In the new per-branch schema model this is less needed (each branch has its own schema),
// but kept for backward compat with shared schema scenarios
export function getBranchFilter(req: AuthRequest): Record<string, any> {
    if (req.user?.isMainBranch) return {}
    return req.user?.branchId ? { branchId: req.user.branchId } : {}
}

// Ownership check for single-record (`/:id`) reads on branch-scoped models.
// Mirrors getBranchFilter semantics so that `findUnique` lookups can't be used
// to read another branch's record by guessing its id:
//   - admin / manager / superadmin see every branch
//   - main-branch users see every branch
//   - users with no branch context behave like the list filter (see everything)
//   - everyone else may only access records belonging to their own branch
// Returns true when access is allowed.
export function canAccessBranch(req: AuthRequest, recordBranchId: string | null | undefined): boolean {
    if (diDuocMoiChiNhanh(req)) return true
    return recordBranchId === req.user?.branchId
}

/** Ba ý đầu của canAccessBranch: người đi được MỌI chi nhánh — chủ shop / quản lý / superadmin, người ở chi nhánh chính,
 *  người chưa gắn chi nhánh. Ô lọc «Tất cả chi nhánh» chỉ thật sự là tất cả với những người này. */
export function diDuocMoiChiNhanh(req: AuthRequest): boolean {
    const role = req.user?.role
    if (role === 'admin' || role === 'manager' || role === 'superadmin') return true
    if (req.user?.isMainBranch) return true
    return !req.user?.branchId
}

// ─── SSE Auth: auto-refresh for long-lived streaming connections ────────────
// SSE (EventSource) cannot set custom headers and tokens expire while streams
// are alive. This middleware transparently refreshes expired access tokens when
// a valid refresh token is supplied via query param (?rt=<refreshToken>).

type SseRefreshFn = (rt: string) => Promise<{ token: string; payload: AuthPayload } | null>
let _sseRefreshFn: SseRefreshFn | null = null

/** Called by auth routes at startup to wire in the internal refresh logic. */
export function registerSseRefresh(fn: SseRefreshFn): void { _sseRefreshFn = fn }

/**
 * SSE-specific auth middleware:
 * 1. Extracts token from ?token= query param (EventSource can't set headers)
 * 2. On expired JWT + ?rt= present, auto-refreshes transparently
 * 3. Sets X-New-Token response header so clients can update their stored token
 */
export const sseAuthMiddleware = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    // EventSource can't set headers — accept token from query param
    if (req.query.token && !req.headers.authorization) {
        req.headers.authorization = `Bearer ${req.query.token}`
    }

    const authHeader = req.headers.authorization

    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1]
        try {
            const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as AuthPayload
            req.user = decoded

            const schema = resolveSchema(decoded)
            if (schema) {
                req.storePrisma = getStorePrisma(schema)

                if (decoded.storeId && decoded.role !== 'superadmin') {
                    const status = await docTrangThaiCuaHang(decoded.storeId, res)
                    if (status === undefined) return
                    if (status === 'suspended') {
                        res.status(403).json({ success: false, error: 'Store suspended', code: 'STORE_SUSPENDED' })
                        return
                    }
                }
            }

            next()
            return
        } catch (err: any) {
            // If token expired and we have a refresh token, try auto-refresh
            if (err.name === 'TokenExpiredError' && req.query.rt && _sseRefreshFn) {
                try {
                    const result = await _sseRefreshFn(String(req.query.rt))
                    if (result) {
                        req.user = result.payload
                        const schema = resolveSchema(result.payload)
                        if (schema) req.storePrisma = getStorePrisma(schema)
                        // Tell client about the new token via response header
                        res.setHeader('X-New-Token', result.token)
                        next()
                        return
                    }
                } catch { /* fall through to 401 */ }
            }
            // JWT invalid and no refresh — try API key
        }
    }

    // Fallback: X-API-Key
    const authenticated = await tryApiKeyAuth(req)
    if (authenticated) { next(); return }

    res.status(401).json({ success: false, error: 'Access token required' })
}
