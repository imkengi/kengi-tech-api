// ═══════════════════════════════════════════════════════════════════════════════
//  DRIVE VIDEOS — ghép video đóng gói / mở hàng hoàn với đơn sàn theo mã vận đơn
//
//  Mỗi cửa hàng tự cấu hình driveFolderId trong Store Settings rồi share thư
//  mục cho service account. Route quét CẢ THƯ MỤC CON (đệ quy), rút mã vận
//  đơn từ tên file, ghép sang OnlineOrder / ReturnOrder, trả về nhóm theo ngày.
//
//  Quy ước tên file:
//    Đóng hàng : DON_<tracking>_<timestamp>.webm
//    Hoàn hàng : HOANTRAHANG_<tracking>_<timestamp>.webm  (hoặc RETURN_)
//
//  Xác thực Drive: ADC trên Cloud Run — service account đã được share thư mục.
//  Cache riêng biệt theo từng folderId, TTL 5 phút.
// ═══════════════════════════════════════════════════════════════════════════════

import { Router, Response } from 'express'
import type { drive_v3 } from 'googleapis'
import { errMsg } from '../lib/errorResponse'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { mapWithConcurrency } from '../lib/prisma'

const router = Router()

const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly']
const CACHE_TTL_MS = 5 * 60 * 1000
// Quá 5 phút vẫn trả bản liệt kê cũ (≤ 6 giờ) rồi làm mới ngầm
const STALE_MAX_MS = 6 * 60 * 60 * 1000
// Trần cho bản LIỆT KÊ (trang duyệt video). Thư mục KENGISTORE có 23.610 video (đo
// 03/10/2026) — liệt kê đủ mất ~60s nên vẫn giữ trần, nhưng KHÔNG im lặng nữa: trả
// `biCatTran` + ngày video cũ nhất còn thấy. Tra theo MÃ đi đường tìm thẳng, không dính trần.
const MAX_FILES = 5000

// ─── Kiểu dữ liệu ───────────────────────────────────────────────────────────────

interface DriveVideoFile {
    id: string
    name: string
    webViewLink: string | null
    webContentLink: string | null
    thumbnailLink: string | null
    createdTime: string | null
    mimeType: string | null
    size: number | null
}

interface MatchedOrder {
    id: string
    orderNumber: string
    customerName: string
    total: number
    status: string
    platform: string | null
}

interface MatchedReturn {
    id: string
    code: string
    customerName: string
    status: string
    refundAmount: number
    reason: string
}

interface VideoWithOrder {
    videoId: string
    videoName: string
    videoUrl: string | null
    thumbnailUrl: string | null
    trackingNumber: string | null
    matchedOrder: MatchedOrder | null
    matchedReturn: MatchedReturn | null
    createdTime: string | null
    dateGroup: string // YYYY-MM-DD
    videoType: 'packing' | 'return' // đóng hàng hoặc mở hàng hoàn
}

// ─── Google Drive client (ADC, khởi tạo 1 lần) ──────────────────────────────────

let driveClient: drive_v3.Drive | null = null

function getDrive(): drive_v3.Drive {
    if (!driveClient) {
        const { google } = require('googleapis') as typeof import('googleapis')
        const auth = new google.auth.GoogleAuth({ scopes: DRIVE_SCOPES })
        driveClient = google.drive({ version: 'v3', auth })
    }
    return driveClient
}

// ─── Per-folder cache ──────────────────────────────────────────────────────────

const folderCaches = new Map<string, { at: number; files: DriveVideoFile[]; capped: boolean }>()
const folderInFlight = new Map<string, Promise<DriveVideoFile[]>>()

/** Ngày Việt Nam (YYYY-MM-DD, UTC+7) của một mốc ISO; mốc rỗng / hỏng ⇒ null */
export function ngayVNCua(iso: string | null | undefined): string | null {
    const t = iso ? Date.parse(iso) : NaN
    return Number.isFinite(t) ? new Date(t + 7 * 3600_000).toISOString().slice(0, 10) : null
}

/** Bản liệt kê có bị trần MAX_FILES cắt không, và video cũ nhất còn thấy là ngày nào */
function thongTinTran(folderId: string): { biCatTran: boolean; videoCuNhatTrongDanhSach: string | null } {
    const c = folderCaches.get(folderId)
    return { biCatTran: !!c?.capped, videoCuNhatTrongDanhSach: c?.files[c.files.length - 1]?.createdTime ?? null }
}

/** Lấy folderId của cửa hàng từ StoreSettings */
async function getStoreFolderId(prisma: NonNullable<AuthRequest['storePrisma']>): Promise<string | null> {
    const s = await prisma.storeSettings.findFirst({ select: { driveFolderId: true } as any }) as any
    return s?.driveFolderId || null
}

/** Thư mục con TRỰC TIẾP của một thư mục */
async function listDirectSubfolders(drive: drive_v3.Drive, parentId: string): Promise<string[]> {
    const ids: string[] = []
    let pageToken: string | undefined
    do {
        const resp = await drive.files.list({
            q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
            fields: 'nextPageToken, files(id)',
            pageSize: 1000,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            pageToken,
        })
        for (const f of resp.data.files || []) {
            if (f.id) ids.push(f.id)
        }
        pageToken = resp.data.nextPageToken || undefined
    } while (pageToken)
    return ids
}

/** Mọi thư mục con (đệ quy) — duyệt THEO TẦNG, mỗi tầng hỏi song song. Đo 03/10/2026:
 *  24 thư mục con hỏi tuần tự mất 10,5–11s, và lượt tra video nào hết cache cũng trả
 *  khoản đó (cộng liệt kê = 21–25s/lượt, quá hạn 15s của web). */
async function listSubfolderIds(drive: drive_v3.Drive, rootId: string): Promise<string[]> {
    const all: string[] = []
    let tang = [rootId]
    for (let sau = 0; tang.length > 0 && sau < 10; sau++) {
        tang = (await mapWithConcurrency(tang, id => listDirectSubfolders(drive, id), 6)).flat()
        all.push(...tang)
    }
    return all
}

// Thư mục con hiếm khi đổi — giữ 10 phút, quá hạn thì vẫn dùng bản cũ và làm mới ngầm.
const SUBFOLDER_TTL_MS = 10 * 60 * 1000
const subfolderCaches = new Map<string, { at: number; ids: string[] }>()
const subfolderInFlight = new Map<string, Promise<string[]>>()

async function getSubfolderIds(drive: drive_v3.Drive, folderId: string): Promise<string[]> {
    const lamMoi = () => {
        let p = subfolderInFlight.get(folderId)
        if (!p) {
            p = listSubfolderIds(drive, folderId)
                .then(ids => { subfolderCaches.set(folderId, { at: Date.now(), ids }); return ids })
                .finally(() => { subfolderInFlight.delete(folderId) })
            subfolderInFlight.set(folderId, p)
        }
        return p
    }
    const c = subfolderCaches.get(folderId)
    if (!c) return lamMoi()
    if (Date.now() - c.at > SUBFOLDER_TTL_MS) lamMoi().catch(err => console.error('Drive subfolder refresh error:', err))
    return c.ids
}

const parentsClause = (folderId: string, subIds: string[]) =>
    `(${[folderId, ...subIds].map(id => `'${id}' in parents`).join(' or ')})`

/** Quét video trong root + tất cả subfolder */
async function fetchDriveVideos(folderId: string): Promise<{ files: DriveVideoFile[]; capped: boolean }> {
    const drive = getDrive()
    const subIds = await getSubfolderIds(drive, folderId)
    const query = `${parentsClause(folderId, subIds)} and mimeType contains 'video' and trashed = false`

    const files: DriveVideoFile[] = []
    let pageToken: string | undefined

    do {
        const resp = await drive.files.list({
            q: query,
            fields: 'nextPageToken, files(id, name, mimeType, webViewLink, webContentLink, thumbnailLink, createdTime, size)',
            pageSize: 1000,
            orderBy: 'createdTime desc',
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            pageToken,
        })

        for (const f of resp.data.files || []) {
            if (!f.id || !f.name) continue
            files.push({
                id: f.id,
                name: f.name,
                webViewLink: f.webViewLink || null,
                webContentLink: f.webContentLink || null,
                thumbnailLink: f.thumbnailLink || null,
                createdTime: f.createdTime || null,
                mimeType: f.mimeType || null,
                size: f.size != null ? Number(f.size) : null,
            })
        }

        pageToken = resp.data.nextPageToken || undefined
    } while (pageToken && files.length < MAX_FILES)

    return { files, capped: !!pageToken }
}

async function getDriveVideos(folderId: string, forceRefresh = false): Promise<DriveVideoFile[]> {
    const cached = folderCaches.get(folderId)
    if (!forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.files

    if (!folderInFlight.has(folderId)) {
        const p = fetchDriveVideos(folderId)
            .then(({ files, capped }) => {
                folderCaches.set(folderId, { at: Date.now(), files, capped })
                return files
            })
            .finally(() => { folderInFlight.delete(folderId) })
        folderInFlight.set(folderId, p)
    }

    // Có bản liệt kê chưa quá STALE_MAX_MS thì trả NGAY, làm mới ngầm — trước đây cứ
    // 5 phút người dùng lại phải chờ một lượt liệt kê 20s+ (quá hạn 15s của web).
    if (!forceRefresh && cached && Date.now() - cached.at < STALE_MAX_MS) {
        folderInFlight.get(folderId)!.catch(err => console.error('Drive list refresh error:', err))
        return cached.files
    }

    try {
        return await folderInFlight.get(folderId)!
    } catch (err) {
        if (cached) {
            console.error('Drive list error, serving stale cache:', err)
            return cached.files
        }
        throw err
    }
}

/** Tra THẲNG trên Drive theo một mã — không liệt kê cả thư mục (03/10/2026).
 *  Đường liệt kê cũ: 21–25s mỗi lượt hết cache (quá hạn 15s của web ⇒ dòng video ở vụ
 *  trả biến mất) và chỉ thấy 5.000 video mới nhất (thư mục có 23.610 ⇒ mọi video trước
 *  07/09 coi như không có). Đo: `name contains` ra đúng file trong ~0,5–0,8s, bắt được
 *  cả mã dính chữ thừa phía trước (vVNGH80400469901); `fullText contains` thì hụt. */
async function timVideoTheoMa(folderId: string, ma: string): Promise<DriveVideoFile[]> {
    const drive = getDrive()
    const subIds = await getSubfolderIds(drive, folderId)
    const resp = await drive.files.list({
        q: `${parentsClause(folderId, subIds)} and name contains '${ma}' and mimeType contains 'video' and trashed = false`,
        fields: 'files(id, name, mimeType, webViewLink, webContentLink, thumbnailLink, createdTime, size)',
        pageSize: 50,
        orderBy: 'createdTime desc',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
    })
    const can = ma.toUpperCase()
    const daCo = new Set<string>()
    const files: DriveVideoFile[] = []
    for (const f of resp.data.files || []) {
        // Cùng nghĩa "chứa chuỗi" như đường liệt kê; tên trùng (máy quay tải 2 lần) lấy bản mới nhất
        if (!f.id || !f.name || !f.name.toUpperCase().includes(can) || daCo.has(f.name)) continue
        daCo.add(f.name)
        files.push({
            id: f.id,
            name: f.name,
            webViewLink: f.webViewLink || null,
            webContentLink: f.webContentLink || null,
            thumbnailLink: f.thumbnailLink || null,
            createdTime: f.createdTime || null,
            mimeType: f.mimeType || null,
            size: f.size != null ? Number(f.size) : null,
        })
    }
    return files
}

/** MỘT video trong thư mục Drive CỦA CỬA HÀNG NÀY (28/12/2026, tool video_frames của AI). Tài khoản dịch vụ đọc được thư mục của nhiều
 *  cửa hàng ⇒ phải soát tệp nằm trong thư mục (hoặc thư mục con) của đúng cửa hàng đang hỏi; ngoài ra ⇒ null như không có. */
export async function videoCuaCuaHang(prisma: NonNullable<AuthRequest['storePrisma']>, videoId: string): Promise<{ drive: drive_v3.Drive; id: string; ten: string; bytes: number; laVideoHoan: boolean; luc: string | null } | null> {
    if (!/^[A-Za-z0-9_-]{10,120}$/.test(videoId)) return null
    const goc = await getStoreFolderId(prisma)
    if (!goc) return null
    const drive = getDrive()
    let f: drive_v3.Schema$File
    try {
        f = (await drive.files.get({ fileId: videoId, fields: 'id, name, mimeType, parents, size, trashed, createdTime', supportsAllDrives: true })).data
    } catch (e: any) {
        if (Number(e?.code ?? e?.response?.status) === 404) return null
        throw e
    }
    if (f.trashed || !String(f.mimeType || '').includes('video')) return null
    const trong = new Set([goc, ...await getSubfolderIds(drive, goc)])
    if (!(f.parents || []).some(p => trong.has(p))) return null
    return { drive, id: String(f.id), ten: String(f.name || ''), bytes: Number(f.size || 0), laVideoHoan: isReturnVideo(String(f.name || '')), luc: f.createdTime || null }
}

// ─── Phân loại video: đóng hàng vs mở hàng hoàn ─────────────────────────────────

// "HOAN_<mã>_<giờ>.webm" là tên máy quay đặt cho video mở hàng hoàn (đo 03/10/2026)
const RETURN_PREFIXES = /^(HOANTRAHANG|HOAN|RETURN|HTH|UNBOX)/i

function isReturnVideo(filename: string): boolean {
    const base = filename.replace(/\.[a-z0-9]{2,5}$/i, '')
    return RETURN_PREFIXES.test(base)
}

// ─── Rút mã vận đơn từ tên file ─────────────────────────────────────────────────

// Chữ trong tên file không bao giờ là mã vận đơn (tiền tố máy quay đặt)
const TU_KHONG_PHAI_MA = new Set(['HOANTRAHANG', 'DONGHANG', 'DONGGOI', 'MOHANG', 'UNBOXING'])

/* Tên file máy quay đặt: DON_<mã>_<người đóng>_<giờ quay ms>.webm. Đo 03/10/2026:
 *  - Mã GHN có khi TOÀN CHỮ (GYRBCRLA — đơn SPE-261001G3J7U1DX). Bản cũ bắt mã phải có
 *    chữ số ⇒ bỏ mất mã, chỉ còn giờ quay 1790932751647 ⇒ màn hình hiện số đó thay mã,
 *    "Chưa match" (8 video/3 ngày).
 *  - Mã dính một chữ thường thừa phía trước (vVNGH80400469901 — gõ/quét lỗi) ⇒ thêm
 *    bản bỏ chữ đó (VNGH80400469901 = đơn TIK-586362264440898959).
 *  - Giờ quay (13 số, epoch ms) vẫn giữ làm ứng viên nhưng xếp CUỐI, để mã thật đứng đầu
 *    (ứng viên đầu là mã hiện ra khi chưa ghép được). */
export function extractTrackingCandidates(filename: string): string[] {
    const base = filename.replace(/\.[a-z0-9]{2,5}$/i, '')
    const upper = base.toUpperCase()
    const out: string[] = []
    const cuoi: string[] = []
    const push = (v: string) => { if (v && !out.includes(v)) out.push(v) }

    for (const m of upper.matchAll(/SPXVN[A-Z0-9]+/g)) push(m[0])
    for (const m of upper.matchAll(/\bVN\d{6,}\b/g)) push(m[0])

    for (const token of upper.split(/[^A-Z0-9]+/)) {
        if (token.length < 8) continue
        if (/^\d{8}$/.test(token) && /^(19|20)\d{6}$/.test(token)) continue // yyyymmdd
        if (/^1[5-9]\d{11}$/.test(token)) { cuoi.push(token); continue } // giờ quay epoch ms (2017–2033)
        if (!/\d/.test(token) && (token.length > 20 || TU_KHONG_PHAI_MA.has(token))) continue
        push(token)
    }
    // Chữ thường thừa dính đầu mã: "vVNGH80400469901" ⇒ thêm "VNGH80400469901"
    for (const m of base.matchAll(/(?:^|[^A-Za-z0-9])[a-z]([A-Z0-9]{8,})(?=[^A-Za-z0-9]|$)/g)) push(m[1])
    for (const t of cuoi) push(t)

    return out
}

// ─── Ghép video ↔ đơn hàng / hoàn hàng ─────────────────────────────────────────

async function matchVideosWithOrders(
    prisma: NonNullable<AuthRequest['storePrisma']>,
    files: DriveVideoFile[],
): Promise<VideoWithOrder[]> {
    const candidatesByFile = new Map<string, string[]>()
    const allCandidates = new Set<string>()

    for (const f of files) {
        const cands = extractTrackingCandidates(f.name)
        candidatesByFile.set(f.id, cands)
        for (const c of cands) {
            allCandidates.add(c)
            allCandidates.add(c.toLowerCase())
        }
    }

    // Match đơn hàng
    const orderByTracking = new Map<string, MatchedOrder>()
    if (allCandidates.size > 0) {
        const orders = await prisma.onlineOrder.findMany({
            where: { trackingNumber: { in: Array.from(allCandidates) } },
            select: {
                id: true, orderNumber: true, customerName: true,
                total: true, status: true, platform: true, trackingNumber: true,
            },
            orderBy: { createdAt: 'desc' },
        })
        for (const o of orders) {
            const key = String(o.trackingNumber || '').toUpperCase()
            if (!key || orderByTracking.has(key)) continue
            orderByTracking.set(key, {
                id: o.id, orderNumber: o.orderNumber,
                customerName: o.customerName, total: o.total,
                status: o.status, platform: o.platform ?? null,
            })
        }
    }

    // Match theo MÃ VẬN ĐƠN TRẢ — video mở hàng hoàn đặt tên theo mã của CHUYẾN
    // HÀNG KHÁCH GỬI VỀ, không phải mã gửi đi, nên dò OnlineOrder.trackingNumber
    // không bao giờ trúng → cả đám nằm ở "Chưa match". Mã trả nằm trong notes
    // phiếu trả dạng "Tracking: X" (returnSync ghi/làm tươi).
    // Ít ứng viên (tra theo mã) ⇒ hỏi đúng mã đó; nhiều (trang duyệt) ⇒ lấy mọi phiếu có mã
    // trả. Bỏ `take: 1500` cũ — trần cắt âm thầm (đang có 589 phiếu, sẽ vượt).
    const returnByTracking = new Map<string, MatchedReturn>()
    if (allCandidates.size > 0) {
        try {
            const maHoa = [...new Set([...allCandidates].map(c => c.toUpperCase()))]
            const rets = await prisma.returnOrder.findMany({
                where: maHoa.length <= 40
                    ? { OR: maHoa.map(c => ({ notes: { contains: `Tracking: ${c}`, mode: 'insensitive' as const } })) }
                    : { notes: { contains: 'Tracking: ' } },
                select: {
                    id: true, code: true, customerName: true,
                    status: true, refundAmount: true, reason: true, notes: true,
                },
                orderBy: { createdAt: 'desc' },
            })
            for (const r of rets) {
                const m = /(?:^|\n)\s*Tracking:\s*(.+?)\s*(?:\n|$)/i.exec(r.notes || '')
                const trk = m?.[1]?.trim().toUpperCase()
                if (!trk || trk === 'N/A' || returnByTracking.has(trk)) continue
                returnByTracking.set(trk, {
                    id: r.id, code: r.code, customerName: r.customerName,
                    status: r.status, refundAmount: r.refundAmount, reason: r.reason,
                })
            }
        } catch { /* ReturnOrder table might not exist */ }
    }

    // Match hoàn hàng — dò ReturnOrder theo originalInvoice (= orderNumber) của đơn đã match
    const returnByOrderNumber = new Map<string, MatchedReturn>()
    const matchedOrderNumbers = [...orderByTracking.values()].map(o => o.orderNumber)
    if (matchedOrderNumbers.length > 0) {
        try {
            const returns = await prisma.returnOrder.findMany({
                where: { originalInvoice: { in: matchedOrderNumbers } },
                select: {
                    id: true, code: true, customerName: true,
                    status: true, refundAmount: true, reason: true, originalInvoice: true,
                },
                orderBy: { createdAt: 'desc' },
            })
            for (const r of returns) {
                if (!returnByOrderNumber.has(r.originalInvoice)) {
                    returnByOrderNumber.set(r.originalInvoice, {
                        id: r.id, code: r.code, customerName: r.customerName,
                        status: r.status, refundAmount: r.refundAmount, reason: r.reason,
                    })
                }
            }
        } catch { /* ReturnOrder table might not exist */ }
    }

    return files.map(f => {
        const cands = candidatesByFile.get(f.id) || []
        const hit = cands.find(c => orderByTracking.has(c))
        const matchedOrder = hit ? orderByTracking.get(hit)! : null
        // Không trúng đơn gửi đi → thử mã vận đơn TRẢ. Trúng thì đây chắc chắn
        // là video mở hàng hoàn, bất kể tên file có đánh dấu hay không.
        const retHit = !matchedOrder ? cands.find(c => returnByTracking.has(c.toUpperCase())) : undefined
        const matchedByReturnTracking = retHit ? returnByTracking.get(retHit.toUpperCase())! : null
        const matchedReturn = matchedByReturnTracking
            || (matchedOrder ? returnByOrderNumber.get(matchedOrder.orderNumber) || null : null)
        const videoType = (matchedByReturnTracking || isReturnVideo(f.name)) ? 'return' as const : 'packing' as const

        // dateGroup = NGÀY VIỆT NAM (YYYY-MM-DD) của giờ quay — bản cũ cắt chuỗi ISO (giờ UTC) nên video quay
        // trước 7 giờ sáng rơi sang hôm trước, lọc «Hôm nay» trên trang Video Đóng Hàng hụt mất (03/12/2026)
        const dateGroup = ngayVNCua(f.createdTime) ?? 'unknown'

        return {
            videoId: f.id,
            videoName: f.name,
            videoUrl: f.webViewLink,
            thumbnailUrl: f.thumbnailLink,
            trackingNumber: hit || retHit || cands[0] || null,
            matchedOrder,
            matchedReturn: videoType === 'return' ? matchedReturn : null,
            createdTime: f.createdTime,
            dateGroup,
            videoType,
        }
    })
}

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/drive-videos/videos — danh sách video kèm đơn đã ghép
// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
//  KẾT NỐI GOOGLE DRIVE BẰNG TÀI KHOẢN CHỦ SHOP
//  Cần cho việc TỰ DỌN VIDEO: file My Drive chỉ chủ sở hữu xoá được.
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/drive-videos/oauth/status — đã kết nối chưa, tài khoản nào
router.get('/oauth/status', authMiddleware, requirePermission('settings.view', 'online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const { driveOAuthConfigured, driveRedirectUri } = await import('../lib/driveOAuth')
        const st = await (req.storePrisma as any).storeSettings
            .findFirst({ select: { driveOauthEmail: true, driveOauthAt: true, driveFolderId: true } as any })
            .catch(() => null) as any
        res.json({
            success: true,
            data: {
                daCauHinh: driveOAuthConfigured(),
                daKetNoi: !!st?.driveOauthEmail,
                email: st?.driveOauthEmail || null,
                ketNoiLuc: st?.driveOauthAt || null,
                coThuMuc: !!st?.driveFolderId,
                redirectUri: driveRedirectUri(),
            },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/drive-videos/oauth/url — lấy link đưa chủ shop sang Google đồng ý
/* Kết nối / ngắt Google Drive của CỬA HÀNG = đổi nơi cất video đóng gói của mọi máy ⇒ chỉ người sửa được thông tin cửa
 * hàng (settings.edit_store: chủ, quản lý). Trước 03/12/2026 ba đường dưới nhận cả settings.view (OR) ⇒ ai XEM được
 * Cài đặt cũng gắn được Drive của mình vào cửa hàng hoặc ngắt Drive đang chạy. */
router.get('/oauth/url', authMiddleware, requirePermission('settings.edit_store'), async (req: AuthRequest, res: Response) => {
    try {
        const { driveOAuthConfigured, buildDriveAuthUrl } = await import('../lib/driveOAuth')
        if (!driveOAuthConfigured()) {
            return res.status(503).json({
                success: false,
                error: 'Chưa cấu hình Google OAuth trên máy chủ (GOOGLE_OAUTH_CLIENT_ID/SECRET) — báo Kengi bật giúp.',
            })
        }
        // state chỉ để chống lạc trang, KHÔNG dùng để quyết định lưu token vào
        // cửa hàng nào — cửa hàng được lấy từ PHIÊN ĐĂNG NHẬP ở bước /oauth/complete.
        const state = Buffer.from(JSON.stringify({ t: Date.now() })).toString('base64url')
        res.json({ success: true, data: { url: buildDriveAuthUrl(state) } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/drive-videos/oauth/callback — Google gọi lại sau khi chủ shop đồng ý.
//
// ⚠ CALLBACK NÀY TUYỆT ĐỐI KHÔNG GHI TOKEN. Nó chỉ chuyển mã về web, y như
// callback Shopee/TikTok trong routes/onlineOrders.ts. Lý do (lỗ hổng đã suýt
// phát hành 06/08/2026): callback công khai không mang phiên đăng nhập, nếu lấy
// mã cửa hàng từ 'state' thì kẻ xấu tự dựng liên kết với state trỏ cửa hàng
// khác, rồi:
//   • tự đăng nhập Google của hắn → ghi đè kết nối của cửa hàng nạn nhân, hoặc
//   • gửi liên kết cho chủ shop nạn nhân → refresh_token TOÀN QUYỀN DRIVE của
//     nạn nhân rơi vào cửa hàng của hắn, cron đêm dọn video Drive cá nhân nạn nhân.
// Cách chặn: cửa hàng nhận token LUÔN lấy từ PHIÊN ĐĂNG NHẬP ở /oauth/complete,
// không bao giờ từ tham số trên URL.
router.get('/oauth/callback', async (req, res: Response) => {
    const webBase = process.env.PUBLIC_WEB_URL || 'https://kengi.vn'
    if (req.query.error) {
        return res.redirect(`${webBase}/dashboard-settings?driveOauth=loi&msg=${encodeURIComponent(`Bạn đã từ chối cấp quyền (${req.query.error})`)}`)
    }
    const code = String(req.query.code || '')
    if (!code) {
        return res.redirect(`${webBase}/dashboard-settings?driveOauth=loi&msg=${encodeURIComponent('Thiếu mã xác thực từ Google')}`)
    }
    // Trả mã về web; web đang có phiên đăng nhập sẽ gọi /oauth/complete để đổi
    // token và lưu vào ĐÚNG cửa hàng của người đang đăng nhập.
    return res.redirect(`${webBase}/dashboard-settings?driveCode=${encodeURIComponent(code)}`)
})

// POST /api/drive-videos/oauth/complete { code } — đổi mã lấy token và lưu vào
// cửa hàng CỦA NGƯỜI ĐANG ĐĂNG NHẬP (req.storePrisma từ JWT). Đây là chỗ duy
// nhất được ghi token Drive.
router.post('/oauth/complete', authMiddleware, requirePermission('settings.edit_store'), async (req: AuthRequest, res: Response) => {
    try {
        const code = String(req.body?.code || '').trim()
        if (!code) return res.status(400).json({ success: false, error: 'Thiếu mã xác thực' })
        const { driveOAuthConfigured, exchangeDriveCode } = await import('../lib/driveOAuth')
        if (!driveOAuthConfigured()) {
            return res.status(503).json({ success: false, error: 'Máy chủ chưa cấu hình Google OAuth' })
        }
        const { refreshToken, email } = await exchangeDriveCode(code)

        const sp = req.storePrisma as any
        // Cột có thể chưa migrate ở schema cũ → tự vá rồi ghi
        await sp.$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthToken" TEXT`).catch(() => { })
        await sp.$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthEmail" TEXT`).catch(() => { })
        await sp.$executeRawUnsafe(`ALTER TABLE "StoreSettings" ADD COLUMN IF NOT EXISTS "driveOauthAt" TIMESTAMP(3)`).catch(() => { })
        const cur = await sp.storeSettings.findFirst({ select: { id: true } }).catch(() => null)
        if (cur) {
            await sp.storeSettings.update({
                where: { id: cur.id },
                data: { driveOauthToken: refreshToken, driveOauthEmail: email, driveOauthAt: new Date() } as any,
            })
        } else {
            await sp.storeSettings.create({
                data: { id: 'default', driveOauthToken: refreshToken, driveOauthEmail: email, driveOauthAt: new Date() } as any,
            })
        }
        // KHÔNG log refresh_token — chỉ email để đối chiếu
        console.log(`[DriveOAuth] ${req.user?.storeCode}: đã kết nối tài khoản ${email}`)
        res.json({ success: true, data: { email } })
    } catch (err: any) {
        console.error('[DriveOAuth complete]', err?.message || err)
        res.status(500).json({ success: false, error: String(err?.message || 'Kết nối thất bại').slice(0, 200) })
    }
})

// POST /api/drive-videos/oauth/disconnect — gỡ kết nối (xoá token đã lưu)
router.post('/oauth/disconnect', authMiddleware, requirePermission('settings.edit_store'), async (req: AuthRequest, res: Response) => {
    try {
        const sp = req.storePrisma as any
        const cur = await sp.storeSettings.findFirst({ select: { id: true } }).catch(() => null)
        if (cur) {
            await sp.storeSettings.update({
                where: { id: cur.id },
                data: { driveOauthToken: null, driveOauthEmail: null, driveOauthAt: null } as any,
            })
        }
        res.json({ success: true })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

router.get('/videos', authMiddleware, requirePermission('online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma
        if (!prisma) {
            res.status(400).json({ success: false, error: 'Store context required' })
            return
        }

        const folderId = await getStoreFolderId(prisma)
        if (!folderId) {
            res.json({
                success: true,
                data: { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0, dateGroups: [], configured: false },
            })
            return
        }

        const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1)
        const limitRaw = parseInt(String(req.query.limit ?? '20'), 10) || 20
        const limit = Math.min(200, Math.max(1, limitRaw))
        const matchedFilter = String(req.query.matched ?? 'all').toLowerCase()
        const typeFilter = String(req.query.type ?? 'all').toLowerCase() // all | packing | return
        const dateFilter = String(req.query.date ?? '').trim() // YYYY-MM-DD
        const search = String(req.query.search ?? '').trim().toLowerCase()
        const forceRefresh = ['1', 'true'].includes(String(req.query.refresh ?? '').toLowerCase())

        // Tra theo MÃ (dòng video ở vụ trả / khiếu nại gửi exact=1; ô tìm của trang gõ mã)
        // ⇒ tìm thẳng trên Drive: mọi video, không trần, ~1s. Trang gõ mã mà Drive không ra
        // (gõ dở giữa mã, gõ mã ĐƠN…) ⇒ rơi về đường liệt kê như cũ; exact=1 thì thôi.
        const exact = ['1', 'true'].includes(String(req.query.exact ?? '').toLowerCase())
        const searchRaw = String(req.query.search ?? '').trim()
        let files: DriveVideoFile[] | null = null
        let timThang = false
        if (/^[A-Za-z0-9]{6,40}$/.test(searchRaw) && !forceRefresh) {
            const thay = await timVideoTheoMa(folderId, searchRaw)
            if (thay.length || exact) { files = thay; timThang = true }
        }
        if (!files) files = await getDriveVideos(folderId, forceRefresh)
        let items = await matchVideosWithOrders(prisma, files)

        // Filters
        // "Đã match" gồm cả video trúng PHIẾU TRẢ (matchedOrder=null nhưng
        // matchedReturn có) — video mở hàng hoàn khớp mã vận đơn trả là match thật.
        if (matchedFilter === 'matched') items = items.filter(v => v.matchedOrder !== null || v.matchedReturn !== null)
        else if (matchedFilter === 'unmatched') items = items.filter(v => v.matchedOrder === null && v.matchedReturn === null)

        if (typeFilter === 'packing') items = items.filter(v => v.videoType === 'packing')
        else if (typeFilter === 'return') items = items.filter(v => v.videoType === 'return')

        if (search) {
            items = items.filter(v =>
                v.videoName.toLowerCase().includes(search) ||
                (v.trackingNumber || '').toLowerCase().includes(search) ||
                (v.matchedOrder?.orderNumber || '').toLowerCase().includes(search)
            )
        }

        // Các ngày cho ô chọn ngày — đếm TRƯỚC khi lọc ngày: bản cũ đếm sau nên chọn một ngày xong
        // ô chỉ còn đúng ngày đó, muốn sang ngày khác phải về «Tất cả ngày» trước (03/12/2026)
        const dateGroups = [...new Set(items.map(v => v.dateGroup))].sort().reverse()

        if (dateFilter) items = items.filter(v => v.dateGroup === dateFilter)

        const total = items.length
        const totalPages = Math.ceil(total / limit) || 1
        const paged = items.slice((page - 1) * limit, page * limit)

        const fc = folderCaches.get(folderId)
        res.json({
            success: true,
            data: {
                items: paged,
                total,
                page,
                pageSize: limit,
                totalPages,
                dateGroups,
                configured: true,
                cachedAt: timThang ? null : fc ? new Date(fc.at).toISOString() : null,
                timThang,
                ...(timThang ? { biCatTran: false, videoCuNhatTrongDanhSach: null } : thongTinTran(folderId)),
            },
        })
    } catch (err) {
        console.error('Get drive videos error:', err)
        res.status(500).json({ success: false, error: errMsg(err, 'Không lấy được danh sách video từ Google Drive') })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/drive-videos/videos/:videoId/stream — link xem/nhúng video
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/videos/:videoId/stream', authMiddleware, requirePermission('online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const videoId = String(req.params.videoId || '').trim()
        if (!videoId) {
            res.status(400).json({ success: false, error: 'Thiếu videoId' })
            return
        }

        const drive = getDrive()
        const resp = await drive.files.get({
            fileId: videoId,
            fields: 'id, name, mimeType, parents, webViewLink, webContentLink, thumbnailLink, size',
            supportsAllDrives: true,
        })
        const file = resp.data

        res.json({
            success: true,
            data: {
                videoId: file.id,
                videoName: file.name,
                mimeType: file.mimeType || null,
                embedUrl: `https://drive.google.com/file/d/${file.id}/preview`,
                webViewLink: file.webViewLink || null,
                webContentLink: file.webContentLink || null,
                thumbnailUrl: file.thumbnailLink || null,
                size: file.size != null ? Number(file.size) : null,
            },
        })
    } catch (err: any) {
        if (err?.code === 404 || err?.response?.status === 404) {
            res.status(404).json({ success: false, error: 'Không tìm thấy video' })
            return
        }
        console.error('Get drive video stream error:', err)
        res.status(500).json({ success: false, error: errMsg(err, 'Không lấy được link video') })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  GET /api/drive-videos/stats — tổng hợp số video / đã ghép / chưa ghép
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/stats', authMiddleware, requirePermission('online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma
        if (!prisma) {
            res.status(400).json({ success: false, error: 'Store context required' })
            return
        }

        const folderId = await getStoreFolderId(prisma)
        if (!folderId) {
            res.json({
                success: true,
                data: { totalVideos: 0, matched: 0, unmatched: 0, packingVideos: 0, returnVideos: 0, configured: false },
            })
            return
        }

        const files = await getDriveVideos(folderId)
        const items = await matchVideosWithOrders(prisma, files)
        const matched = items.filter(v => v.matchedOrder !== null || v.matchedReturn !== null).length
        const packingVideos = items.filter(v => v.videoType === 'packing').length
        const returnVideos = items.filter(v => v.videoType === 'return').length

        const fc = folderCaches.get(folderId)
        res.json({
            success: true,
            data: {
                totalVideos: items.length,
                matched,
                unmatched: items.length - matched,
                packingVideos,
                returnVideos,
                folderId,
                configured: true,
                cachedAt: fc ? new Date(fc.at).toISOString() : null,
                ...thongTinTran(folderId),
            },
        })
    } catch (err) {
        console.error('Get drive videos stats error:', err)
        res.status(500).json({ success: false, error: errMsg(err, 'Không lấy được thống kê video') })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  BỘ ĐO CHỈ ĐỌC (03/10/2026) — gọi từ GET /api/admin/do-video-dong-hang
//  Trả lời bằng số: tên file còn mang mã vận đơn không, ghép được bao nhiêu đơn
//  theo từng ngày, trần MAX_FILES có cắt mất video cũ không, quét Drive tốn bao
//  lâu, và với từng mã cho trước: file nào chứa nó, đứng thứ mấy, ghép ra đơn nào.
// ═══════════════════════════════════════════════════════════════════════════════

const ngayVN = (t: string | null) => ngayVNCua(t) ?? 'khong-ro'

export async function doVideoDongHang(
    prisma: NonNullable<AuthRequest['storePrisma']>,
    opts: { soNgay: number; ma: string[] },
) {
    const folderId = await getStoreFolderId(prisma)
    if (!folderId) return { configured: false }
    const drive = getDrive()

    const t0 = Date.now()
    const subIds = await listSubfolderIds(drive, folderId)
    const msThuMucCon = Date.now() - t0
    const q = `(${[folderId, ...subIds].map(id => `'${id}' in parents`).join(' or ')}) and mimeType contains 'video' and trashed = false`

    // Đếm ĐỦ, không trần — để biết MAX_FILES có đang cắt video cũ không.
    const t1 = Date.now()
    const tatCa: { id: string; name: string; createdTime: string | null }[] = []
    let pageToken: string | undefined
    let soTrang = 0
    do {
        const resp = await drive.files.list({
            q, fields: 'nextPageToken, files(id, name, createdTime)', pageSize: 1000, orderBy: 'createdTime desc',
            supportsAllDrives: true, includeItemsFromAllDrives: true, pageToken,
        })
        for (const f of resp.data.files || []) if (f.id && f.name) tatCa.push({ id: f.id, name: f.name, createdTime: f.createdTime || null })
        pageToken = resp.data.nextPageToken || undefined
        soTrang++
    } while (pageToken && soTrang < 40)
    const msLietKe = Date.now() - t1

    const moc = Date.now() - opts.soNgay * 86_400_000
    const trongKhung = tatCa.filter(f => f.createdTime && new Date(f.createdTime).getTime() >= moc)
    const asFile = (f: typeof tatCa[number]): DriveVideoFile => ({
        id: f.id, name: f.name, createdTime: f.createdTime,
        webViewLink: null, webContentLink: null, thumbnailLink: null, mimeType: null, size: null,
    })
    const ghep = await matchVideosWithOrders(prisma, trongKhung.map(asFile))

    const theoNgay: Record<string, { tong: number; khongMa: number; coMaKhongKhop: number; khop: number; videoTra: number }> = {}
    const mauKhongMa: { ten: string; luc: string | null }[] = []
    const khongKhop: { ten: string; luc: string | null; ma: string[] }[] = []
    for (let i = 0; i < ghep.length; i++) {
        const v = ghep[i], f = trongKhung[i]
        const d = (theoNgay[ngayVN(f.createdTime)] ??= { tong: 0, khongMa: 0, coMaKhongKhop: 0, khop: 0, videoTra: 0 })
        d.tong++
        if (v.videoType === 'return') d.videoTra++
        const ma = extractTrackingCandidates(f.name)
        if (v.matchedOrder || v.matchedReturn) d.khop++
        else if (!ma.length) { d.khongMa++; if (mauKhongMa.length < 25) mauKhongMa.push({ ten: f.name, luc: f.createdTime }) }
        else { d.coMaKhongKhop++; khongKhop.push({ ten: f.name, luc: f.createdTime, ma }) }
    }

    // Video có mã mà không ghép được: dò xem mã đó là MÃ ĐƠN (quét nhầm mã) hay mã
    // vận đơn gần giống (rớt/đọc sai ký tự) — mỗi mẫu một truy vấn, tuần tự (pool 1).
    const p: any = prisma
    const chonDon = { orderNumber: true, trackingNumber: true, platform: true, status: true, createdAt: true, shippedAt: true }
    const doKhongKhop: any[] = []
    const daDo = new Set<string>()
    for (const k of khongKhop) {
        if (doKhongKhop.length >= 20) break
        const goc = k.ma[0]
        if (daDo.has(goc)) continue // video trùng tên (tải 2 lần) chỉ đo một lần
        daDo.add(goc)
        const theoMaDon = await p.onlineOrder.findFirst({ where: { orderNumber: { in: k.ma } }, select: chonDon })
        const gan = goc.length >= 6
            ? await p.onlineOrder.findMany({ where: { trackingNumber: { startsWith: goc.slice(0, goc.length - 1), mode: 'insensitive' } }, select: chonDon, take: 3 })
            : []
        const chua = goc.length >= 6
            ? await p.onlineOrder.findFirst({ where: { trackingNumber: { contains: goc, mode: 'insensitive' } }, select: chonDon })
            : null
        doKhongKhop.push({ ...k, laMaDon: theoMaDon, maVanDonGanGiong: gan, maVanDonChuaMa: chua })
    }

    // Đơn MỚI (3 ngày) chưa có mã vận đơn, theo sàn + trạng thái — đơn vừa đóng mà sync
    // chưa kéo mã về thì video hôm nay chưa ghép được.
    const donMoi = await p.onlineOrder.findMany({
        where: { createdAt: { gte: new Date(Date.now() - 3 * 86_400_000) } },
        select: chonDon,
        orderBy: { createdAt: 'desc' },
        take: 5000,
    })
    const donMoiThieuMa: Record<string, { tong: number; thieuMa: number }> = {}
    const mauDonMoiThieuMa: any[] = []
    for (const o of donMoi) {
        const r = (donMoiThieuMa[`${o.platform || 'khac'}:${o.status}`] ??= { tong: 0, thieuMa: 0 })
        r.tong++
        if (!String(o.trackingNumber || '').trim()) { r.thieuMa++; if (mauDonMoiThieuMa.length < 10) mauDonMoiThieuMa.push(o) }
    }

    // Tìm THẲNG trên Drive theo mã (không liệt kê cả thư mục) — đo xem Drive có
    // tách tên theo dấu "_" để name/fullText contains bắt được mã không, và mất bao lâu.
    const thuTimDrive: any[] = []
    for (const ma of opts.ma.slice(0, 5)) {
        const sach = ma.replace(/[^A-Za-z0-9]/g, '')
        if (!sach) continue
        const ketQua: any = { ma: sach }
        for (const kieu of ['name', 'fullText'] as const) {
            const t = Date.now()
            try {
                const resp = await drive.files.list({
                    q: `(${[folderId, ...subIds].map(id => `'${id}' in parents`).join(' or ')}) and ${kieu} contains '${sach}' and trashed = false`,
                    fields: 'files(id, name, createdTime)', pageSize: 10,
                    supportsAllDrives: true, includeItemsFromAllDrives: true,
                })
                ketQua[kieu] = { ms: Date.now() - t, so: resp.data.files?.length || 0, ten: (resp.data.files || []).slice(0, 3).map(f => f.name) }
            } catch (e: any) {
                ketQua[kieu] = { ms: Date.now() - t, loi: String(e?.message || e).slice(0, 200) }
            }
        }
        // Đúng đường route GET /videos?exact=1 dùng: timVideoTheoMa + ghép đơn
        const t = Date.now()
        try {
            const thay = await timVideoTheoMa(folderId, sach)
            const ghepThay = await matchVideosWithOrders(prisma, thay)
            ketQua.duongRoute = {
                ms: Date.now() - t,
                video: ghepThay.map(v => ({ ten: v.videoName, ma: v.trackingNumber, don: v.matchedOrder?.orderNumber ?? null, tra: v.matchedReturn?.code ?? null, loai: v.videoType })),
            }
        } catch (e: any) {
            ketQua.duongRoute = { ms: Date.now() - t, loi: String(e?.message || e).slice(0, 200) }
        }
        thuTimDrive.push(ketQua)
    }

    // Mã cho trước (vd mã vận đơn của vụ khiếu nại không thấy video)
    const doMa: any[] = []
    for (const ma of opts.ma.slice(0, 10)) {
        const m = ma.toUpperCase()
        const viTri = tatCa.findIndex(f => f.name.toUpperCase().includes(m))
        const don = await p.onlineOrder.findFirst({
            where: { OR: [{ trackingNumber: { equals: ma, mode: 'insensitive' } }, { orderNumber: ma }] },
            select: chonDon,
        })
        const donGanGiong = don ? [] : await p.onlineOrder.findMany({
            where: { trackingNumber: { startsWith: ma.slice(0, Math.max(5, ma.length - 2)), mode: 'insensitive' } },
            select: chonDon, take: 3,
        })
        doMa.push({
            ma,
            file: viTri >= 0 ? { ten: tatCa[viTri].name, luc: tatCa[viTri].createdTime, thuTuMoiNhat: viTri + 1, trongTran: viTri < MAX_FILES, maRutDuoc: extractTrackingCandidates(tatCa[viTri].name) } : null,
            fileGanGiong: viTri >= 0 ? null : tatCa.filter(f => f.name.toUpperCase().includes(m.slice(0, Math.max(8, m.length - 4)))).slice(0, 3).map(f => f.name),
            don,
            donGanGiong,
        })
    }

    // Đơn đã gửi trong khung mà KHÔNG có mã vận đơn — không có mã thì không ghép được video nào.
    const daGui = await p.onlineOrder.findMany({
        where: { shippedAt: { gte: new Date(moc) } },
        select: { platform: true, trackingNumber: true },
        take: 20_000,
    })
    const donThieuMa: Record<string, { daGui: number; thieuMa: number }> = {}
    for (const o of daGui) {
        const r = (donThieuMa[o.platform || 'khac'] ??= { daGui: 0, thieuMa: 0 })
        r.daGui++
        if (!String(o.trackingNumber || '').trim()) r.thieuMa++
    }
    const phieuTraCoMa = await p.returnOrder.count({ where: { notes: { contains: 'Tracking: ' } } }).catch(() => null)

    return {
        configured: true,
        folderId,
        soThuMucCon: subIds.length,
        doDaiTruyVan: q.length,
        msThuMucCon,
        msLietKe,
        tongVideo: tatCa.length,
        danhDuLietKe: !pageToken,
        tranMaxFiles: MAX_FILES,
        biCatBoiTran: Math.max(0, tatCa.length - MAX_FILES),
        videoCuNhatTrongTran: tatCa[Math.min(tatCa.length, MAX_FILES) - 1]?.createdTime ?? null,
        videoCuNhat: tatCa[tatCa.length - 1]?.createdTime ?? null,
        khungNgay: opts.soNgay,
        theoNgay: Object.fromEntries(Object.entries(theoNgay).sort((a, b) => b[0].localeCompare(a[0]))),
        mauKhongMa,
        tongCoMaKhongKhop: khongKhop.length,
        doKhongKhop,
        maKhongKhop: [...daDo],
        maKhongKhopTatCa: [...new Set(khongKhop.map(k => k.ma[0]))],
        doMa,
        donThieuMa,
        donMoiThieuMa,
        mauDonMoiThieuMa,
        thuTimDrive,
        phieuTraCoMa,
        tranPhieuTra: 1500,
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  ĐO TỐC ĐỘ TẢI VIDEO LÊN DRIVE (04/12/2026 — chủ shop: "kiểm tra xem sao load video lên lâu").
//  CHỈ ĐỌC. Trạm quay đặt tên file kèm giờ QUAY XONG (epoch ms): `DON_<mã>_<người>_<ms>.webm`,
//  `HOAN_<mã>_<ms>.webm`; `createdTime` của Drive là lúc file tải xong ⇒ hiệu hai mốc = từ lúc bấm
//  dừng tới lúc video nằm trên Drive (xin quyền + chờ lượt + tải). Kèm dung lượng, độ dài
//  (videoMediaMetadata — Drive chỉ có sau khi xử lý xong file), tên trùng (MỘT lần quay mà lên Drive
//  nhiều bản) và số lượt tải chồng lên nhau (cùng lúc tranh đường mạng của cửa hàng).
//  Phần 1 / phần 2 / bản ghép của video hoàn mang giờ BẮT ĐẦU quay phần 1 ⇒ không tính độ trễ;
//  giờ máy trạm lệch thì độ trễ lệch theo ⇒ trả kèm số file "lên Drive trước cả giờ quay".
// ═══════════════════════════════════════════════════════════════════════════════
export type VideoDoTai = { name: string; createdTime: string; size: number | null; durationMs: number | null }

const MOC_TEN = /_(\d{13})(_partial|_GD1|_GD2)?\.[a-z0-9]{2,5}$/i

export function tomTatTocDoTai(ds: VideoDoTai[]) {
    const MB = 1048576
    const sapXep = (a: number[]) => [...a].sort((x, y) => x - y)
    const phanVi = (a: number[], p: number) => {
        if (!a.length) return null
        const s = sapXep(a)
        return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]
    }
    const lam = (v: number | null, so = 1) => (v == null ? null : Math.round(v * 10 ** so) / 10 ** so)
    const gioVN = (iso: string) => new Date(Date.parse(iso) + 7 * 3600_000).getUTCHours()

    // Tên trùng = một lần quay mà có nhiều bản trên Drive (vòng tải lại chạy đè lượt tải đang dở…)
    const theoTen = new Map<string, VideoDoTai[]>()
    for (const f of ds) {
        const a = theoTen.get(f.name)
        if (a) a.push(f)
        else theoTen.set(f.name, [f])
    }
    let tenTrung = 0, banThua = 0, mbThua = 0
    const cachNhauGiay: number[] = []
    for (const a of theoTen.values()) {
        if (a.length < 2) continue
        tenTrung++
        banThua += a.length - 1
        const t = sapXep(a.map(f => Date.parse(f.createdTime)))
        cachNhauGiay.push((t[t.length - 1] - t[0]) / 1000)
        for (const f of a.slice(1)) mbThua += (f.size || 0) / MB
    }

    type Dong = { loai: string; nguoi: string; tre: number | null; mb: number | null; giay: number | null; batDau: number | null; xong: number; gio: number; ten: string }
    const dong: Dong[] = []
    let khongMoc = 0, lechGio = 0, treBatThuong = 0, mocBatDau = 0, khanCap = 0
    for (const a of theoTen.values()) {
        const f = a.reduce((x, y) => (Date.parse(y.createdTime) < Date.parse(x.createdTime) ? y : x))
        const loai = /^DON_/i.test(f.name) ? 'DON' : /^HOAN/i.test(f.name) ? 'HOAN' : 'KHAC'
        const m = MOC_TEN.exec(f.name)
        const xong = Date.parse(f.createdTime)
        let tre: number | null = null
        let batDau: number | null = null
        if (!m) khongMoc++
        else if (m[2] && /GD/i.test(m[2])) mocBatDau++
        else {
            if (m[2]) khanCap++
            tre = (xong - Number(m[1])) / 1000
            if (tre < -5) { lechGio++; tre = null }
            else if (loai === 'HOAN' && tre > 3 * 3600) { treBatThuong++; tre = null }   // bản ghép mang giờ phần 1
            else { tre = Math.max(0, tre); batDau = Number(m[1]) }
        }
        const nguoi = loai === 'DON' ? (/^DON_[^_]+_(.+)_\d{13}/i.exec(f.name)?.[1] || '(không tên)') : '(video hoàn)'
        dong.push({
            loai, nguoi, tre, xong, batDau, gio: gioVN(f.createdTime), ten: f.name,
            mb: f.size != null ? f.size / MB : null,
            giay: f.durationMs != null && f.durationMs > 0 ? f.durationMs / 1000 : null,
        })
    }

    // Lượt tải chồng nhau: khoảng [quay xong → lên Drive] của file này cắt bao nhiêu khoảng khác
    const khoang = dong.filter(d => d.batDau != null) as (Dong & { batDau: number })[]
    for (const d of khoang) (d as any).chong = khoang.filter(k => k !== d && k.batDau < d.xong && k.xong > d.batDau).length

    const tomNhom = (ds2: Dong[]) => {
        const tre = ds2.map(d => d.tre).filter((x): x is number => x != null)
        const mb = ds2.map(d => d.mb).filter((x): x is number => x != null)
        const giay = ds2.map(d => d.giay).filter((x): x is number => x != null)
        const mbps = ds2.filter(d => d.mb != null && d.giay != null && d.giay > 1).map(d => (d.mb! * 8 * 1.048576) / d.giay!)
        const tocDo = ds2.filter(d => d.mb != null && d.tre != null && d.tre > 0).map(d => (d.mb! * 60) / d.tre!)
        const chong = ds2.map(d => (d as any).chong).filter((x: any): x is number => typeof x === 'number')
        return {
            so: ds2.length,
            mbTong: lam(mb.reduce((s, x) => s + x, 0)),
            mb: { trungVi: lam(phanVi(mb, 0.5)), p90: lam(phanVi(mb, 0.9)), max: lam(phanVi(mb, 1)) },
            giayVideo: { coSo: giay.length, trungVi: lam(phanVi(giay, 0.5)), p90: lam(phanVi(giay, 0.9)) },
            mbpsVideo: { trungVi: lam(phanVi(mbps, 0.5), 2), p90: lam(phanVi(mbps, 0.9), 2) },
            treGiay: {
                coSo: tre.length, min: lam(phanVi(tre, 0)), trungVi: lam(phanVi(tre, 0.5)), p75: lam(phanVi(tre, 0.75)),
                p90: lam(phanVi(tre, 0.9)), max: lam(phanVi(tre, 1)),
                tren1Phut: tre.filter(x => x > 60).length, tren5Phut: tre.filter(x => x > 300).length, tren30Phut: tre.filter(x => x > 1800).length,
            },
            mbMoiPhutThucTe: { trungVi: lam(phanVi(tocDo, 0.5)), p10: lam(phanVi(tocDo, 0.1)) },
            luotChong: { trungVi: phanVi(chong, 0.5), p90: phanVi(chong, 0.9), max: phanVi(chong, 1) },
        }
    }

    const nhomTheo = (khoa: (d: Dong) => string) => {
        const m = new Map<string, Dong[]>()
        for (const d of dong) {
            const k = khoa(d)
            const a = m.get(k)
            if (a) a.push(d)
            else m.set(k, [d])
        }
        return m
    }
    const theoGio = [...nhomTheo(d => String(d.gio).padStart(2, '0')).entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([gio, a]) => {
            const t = tomNhom(a)
            return { gio, so: t.so, mbTong: t.mbTong, treTrungVi: t.treGiay.trungVi, treP90: t.treGiay.p90, chongTrungVi: t.luotChong.trungVi }
        })
    const theoNguoi = [...nhomTheo(d => d.nguoi).entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 12)
        .map(([nguoi, a]) => {
            const t = tomNhom(a)
            return { nguoi, so: t.so, mbTrungVi: t.mb.trungVi, treMin: t.treGiay.min, treTrungVi: t.treGiay.trungVi, treP90: t.treGiay.p90 }
        })

    return {
        soFile: ds.length,
        soLanQuay: theoTen.size,
        tatCa: tomNhom(dong),
        theoLoai: Object.fromEntries([...nhomTheo(d => d.loai).entries()].map(([k, a]) => [k, tomNhom(a)])),
        theoGio,
        theoNguoi,
        trung: {
            tenTrung, banThua, mbThua: lam(mbThua),
            cachNhauGiay: { trungVi: lam(phanVi(cachNhauGiay, 0.5)), max: lam(phanVi(cachNhauGiay, 1)) },
        },
        khongTinhTre: { khongMoc, mocBatDauPhan1: mocBatDau, lenDriveTruocGioQuay: lechGio, treBatThuongVideoHoan: treBatThuong },
        banKhanCap: khanCap,
        chamNhat: dong.filter(d => d.tre != null).sort((a, b) => b.tre! - a.tre!).slice(0, 12)
            .map(d => ({ ten: d.ten, treGiay: lam(d.tre), mb: lam(d.mb), giayVideo: lam(d.giay), chong: (d as any).chong ?? null })),
    }
}

export async function doTocDoTaiVideo(prisma: NonNullable<AuthRequest['storePrisma']>, opts: { soGio: number }) {
    const folderId = await getStoreFolderId(prisma)
    if (!folderId) return { configured: false as const }
    const drive = getDrive()
    const subIds = await listSubfolderIds(drive, folderId)
    const tu = new Date(Date.now() - opts.soGio * 3600_000).toISOString()
    const q = `${parentsClause(folderId, subIds)} and mimeType contains 'video' and trashed = false and createdTime > '${tu}'`
    const ds: VideoDoTai[] = []
    let pageToken: string | undefined
    let soTrang = 0
    do {
        const resp = await drive.files.list({
            q, fields: 'nextPageToken, files(name, createdTime, size, videoMediaMetadata(durationMillis))',
            pageSize: 1000, orderBy: 'createdTime desc', supportsAllDrives: true, includeItemsFromAllDrives: true, pageToken,
        })
        for (const f of resp.data.files || []) {
            if (!f.name || !f.createdTime) continue
            const ms = f.videoMediaMetadata?.durationMillis
            ds.push({ name: f.name, createdTime: f.createdTime, size: f.size != null ? Number(f.size) : null, durationMs: ms != null ? Number(ms) : null })
        }
        pageToken = resp.data.nextPageToken || undefined
        soTrang++
    } while (pageToken && soTrang < 20)
    return { configured: true as const, tu, soThuMucCon: subIds.length, danhDu: !pageToken, ...tomTatTocDoTai(ds) }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  TÊN VIDEO MỞ HÀNG HOÀN (09/10/2026) — cho "Việc cần làm › Hàng hoàn chưa nhận".
//  MỘT lượt liệt kê theo tiền tố tên (HOAN… / RETURN / HTH / UNBOX) thay vì tra từng
//  mã: Drive `name contains` khớp theo tiền tố, nên 'HOAN' bắt cả HOAN_ lẫn
//  HOANTRAHANG_. Có video HOAN_<mã vận đơn> = kiện đã về và đã mở (quy trình quay video
//  mở hàng của shop). null = cửa hàng chưa cấu hình thư mục Drive. Lỗi Drive thì NÉM để
//  người gọi ghi "không đọc được" — tuyệt đối không coi là "chưa có video".
// ═══════════════════════════════════════════════════════════════════════════════
const hoanCaches = new Map<string, { at: number; ten: string[] }>()

export async function tenVideoHoanTu(prisma: any, tuNgay: Date): Promise<string[] | null> {
    const folderId = await getStoreFolderId(prisma)
    if (!folderId) return null
    const ngay = tuNgay.toISOString().slice(0, 10)
    const khoa = `${folderId}|${ngay}`
    const c = hoanCaches.get(khoa)
    if (c && Date.now() - c.at < CACHE_TTL_MS) return c.ten

    const drive = getDrive()
    const subIds = await getSubfolderIds(drive, folderId)
    const q = `${parentsClause(folderId, subIds)} and (name contains 'HOAN' or name contains 'RETURN' or name contains 'HTH' or name contains 'UNBOX')`
        + ` and mimeType contains 'video' and trashed = false and createdTime > '${ngay}T00:00:00'`
    const ten: string[] = []
    let pageToken: string | undefined
    let soTrang = 0
    do {
        const resp = await drive.files.list({
            q, fields: 'nextPageToken, files(name)', pageSize: 1000,
            supportsAllDrives: true, includeItemsFromAllDrives: true, pageToken,
        }, { timeout: 30_000 })
        for (const f of resp.data.files || []) if (f.name && isReturnVideo(f.name)) ten.push(f.name.toUpperCase())
        pageToken = resp.data.nextPageToken || undefined
        soTrang++
    } while (pageToken && soTrang < 20)
    hoanCaches.set(khoa, { at: Date.now(), ten })
    return ten
}

// ═════════════════════════════════════════════════
//  TẢI VIDEO ĐÓNG HÀNG / HÀNG HOÀN LÊN DRIVE CỦA CỬA HÀNG — cho app PC
//
//  Công cụ web quay video tải qua Apps Script (địa chỉ nhớ trong trình duyệt).
//  App PC không có địa chỉ đó; cửa hàng đã KẾT NỐI DRIVE bằng tài khoản chủ shop
//  (oauth ở trên) + có driveFolderId thì máy chủ mở hộ một PHIÊN tải nối tiếp
//  rồi trả URL phiên — app PUT thẳng byte lên Google, không đi xuyên Cloud Run
//  (thân yêu cầu trần 32MB). URL phiên chỉ ghi được ĐÚNG MỘT tệp đã khai tên,
//  không lộ token.
// ═════════════════════════════════════════════════

/** Chỉ nhận đúng khuôn tên máy quay đặt: DON_<mã>[_<người>]_<ms>.webm / HOAN_<mã>_<ms>[_GD1|_GD2].webm */
export function tenVideoDongHangHopLe(ten: unknown): ten is string {
    if (typeof ten !== 'string' || ten.length > 180) return false
    if (/[\\/:*?"<>|\u0000-\u001f]/.test(ten)) return false
    return /^(DON|HOAN)_[^_\s][^\n]{0,140}_\d{10,14}(_GD[12])?\.webm$/.test(ten)
}

const TRAN_VIDEO_BYTE = 2 * 1024 * 1024 * 1024

// POST /api/drive-videos/phien-tai-len { ten, co } → { uploadUrl }
// GET /api/drive-videos/dung-luong[?lamMoi=1][&chiTiet=1] — hạn mức Google Drive của cửa hàng (05/12/2026: Drive đầy làm
// tắc CẢ trạm quay video đóng hàng lẫn máy dựng video Media). Một lời gọi about.get, đệm 5 phút. `chiTiet=1` liệt kê cả
// cây thư mục video (sống + thùng rác, ~vài chục giây, đệm 30 phút) để biết Kengi đang để gì trong đó. CHỈ ĐỌC.
router.get('/dung-luong', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const { docDungLuongDrive, cauDriveDay, kieuDriveDay, phanTichDriveCoDem, cheEmail } = await import('../lib/dungLuongDrive')
        const lamMoi = req.query.lamMoi === '1'
        const q = await docDungLuongDrive(req.storePrisma, { lamMoi })
        // kieuDay: 'ha-han-muc' (gói Google One hết hạn — dọn thùng rác KHÔNG đủ) / 'don-thung-rac' / 'can-them' — trang chọn việc theo đó
        const data: any = { ...q, cau: q.docDuoc && q.day ? cauDriveDay(q) : null, kieuDay: q.docDuoc && q.day ? kieuDriveDay(q) : null }
        if (req.query.chiTiet === '1') {
            const pt: any = await phanTichDriveCoDem(req.storePrisma, { lamMoi })
            // tài khoản đã kết nối là của chính cửa hàng ⇒ để nguyên; tài khoản khác (vd tài khoản chạy Apps Script) thì che
            const cuaMinh = q.docDuoc ? q.email : null
            if (Array.isArray(pt?.nguoiSoHuu)) pt.nguoiSoHuu = pt.nguoiSoHuu.map((x: any) => ({ ...x, email: x.email && x.email === cuaMinh ? x.email : cheEmail(x.email) }))
            data.chiTiet = pt
        }
        res.json({ success: true, data })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

/** Đọc cài đặt cửa hàng HỎNG ≠ chưa khai thư mục / chưa nối Drive (28/12/2026): 409 là trạm ngừng tải và mời chủ shop nối Drive, còn 503 là trạm
 *  giữ video lại rồi tự thử lại. Thiếu cột (P2022) vẫn là chưa khai. */
const traDangBan = (res: Response, e: any) => {
    console.error('[drive-videos] phiên tải lên: không đọc được cài đặt Drive của cửa hàng:', e?.message || e)
    return res.status(503).json({ success: false, error: 'Máy chủ đang bận, chưa đọc được cài đặt Google Drive của cửa hàng. Thử lại sau ít phút.', code: 'DANG_BAN' })
}

router.post('/phien-tai-len', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const ten = req.body?.ten
        const co = Number(req.body?.co)
        if (!tenVideoDongHangHopLe(ten)) return res.status(400).json({ success: false, error: 'Tên tệp video không đúng khuôn DON_… / HOAN_… .webm' })
        if (!Number.isFinite(co) || co <= 0 || co > TRAN_VIDEO_BYTE) return res.status(400).json({ success: false, error: 'Cỡ tệp video không hợp lệ (tối đa 2GB)' })
        let st: any = null
        try {
            st = await (req.storePrisma as any).storeSettings.findFirst({ select: { driveFolderId: true } as any })
        } catch (e: any) {
            if (e?.code !== 'P2022') return traDangBan(res, e)
        }
        const thuMuc = String(st?.driveFolderId || '').trim()
        if (!thuMuc) return res.status(409).json({ success: false, error: 'Cửa hàng chưa khai thư mục Google Drive chứa video (Cài đặt → Video đóng hàng)', code: 'CHUA_CO_THU_MUC' })
        const { layTokenGhiDrive } = await import('../lib/driveOAuth')
        const q = await layTokenGhiDrive(req.storePrisma, { docHongThiNem: true })
        // Service account không có dung lượng riêng ⇒ tệp nó tạo trong My Drive của chủ shop bị Google từ chối.
        if (q.nguon !== 'chu-shop') return res.status(409).json({ success: false, error: 'Cửa hàng chưa kết nối Google Drive bằng tài khoản chủ shop (web kengi.vn → Video đóng hàng → Kết nối Drive)', code: 'CHUA_KET_NOI_DRIVE' })
        const mo = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${q.token}`,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': 'video/webm',
                'X-Upload-Content-Length': String(Math.trunc(co)),
            },
            body: JSON.stringify({ name: ten, parents: [thuMuc] }),
        })
        const uploadUrl = mo.headers.get('location')
        if (!mo.ok || !uploadUrl) {
            const chiTiet = (await mo.text().catch(() => '')).slice(0, 300)
            console.error('[drive-videos] mở phiên tải lên hỏng:', mo.status, chiTiet)
            /* HẾT DUNG LƯỢNG (05/12/2026): «kết nối lại Drive» là sai hướng — kết nối lại không thêm được byte nào. Trả 507
             * + câu nói phải làm gì; trạm quay giữ video trong máy và thử lại sau. */
            const { laLoiDriveDay, danhDauDriveDay, docDungLuongDrive, cauDriveDay } = await import('../lib/dungLuongDrive')
            if (laLoiDriveDay(chiTiet)) {
                await docDungLuongDrive(req.storePrisma, { lamMoi: true }).catch(() => null)
                const dl = danhDauDriveDay(req.storePrisma)
                return res.status(507).json({ success: false, code: 'DRIVE_DAY', error: cauDriveDay(dl), dungLuong: dl })
            }
            return res.status(502).json({ success: false, error: `Google Drive từ chối mở phiên tải lên (HTTP ${mo.status}) — chủ shop thử kết nối lại Drive` })
        }
        res.json({ success: true, data: { uploadUrl } })
    } catch (err: any) {
        if (err?.code === 'DANG_BAN') return traDangBan(res, err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/drive-videos/mo-chia-se { fileId } — mở "ai có link đều xem được" cho video vừa tải (để gửi khách / gửi sàn),
// như bước setSharing của Apps Script. Chỉ đụng tệp ĐÚNG khuôn tên video và nằm ngay trong thư mục của cửa hàng.
router.post('/mo-chia-se', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        const fileId = String(req.body?.fileId || '')
        if (!/^[A-Za-z0-9_-]{10,100}$/.test(fileId)) return res.status(400).json({ success: false, error: 'Thiếu mã tệp' })
        const st = await (req.storePrisma as any).storeSettings
            .findFirst({ select: { driveFolderId: true } as any })
            .catch(() => null) as any
        const thuMuc = String(st?.driveFolderId || '').trim()
        if (!thuMuc) return res.status(409).json({ success: false, error: 'Cửa hàng chưa khai thư mục Google Drive' })
        const { getStoreDriveWriter } = await import('../lib/driveOAuth')
        const { drive } = await getStoreDriveWriter(req.storePrisma)
        const f = await drive.files.get({ fileId, fields: 'id,name,parents', supportsAllDrives: true })
        if (!tenVideoDongHangHopLe(f.data?.name) || !(f.data?.parents || []).includes(thuMuc)) {
            return res.status(403).json({ success: false, error: 'Tệp này không phải video đóng hàng của cửa hàng' })
        }
        await drive.permissions.create({ fileId, requestBody: { role: 'reader', type: 'anyone' }, supportsAllDrives: true })
        res.json({ success: true, data: { fileId } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
