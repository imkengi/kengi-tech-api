/**
 * Lỗi mạng của fetch: lời gọi CHẮC CHẮN CHƯA TỚI máy bên kia, hay có thể đã tới (tách khỏi lib/zaloGui.ts 19/12/2026 để proxy sàn dùng chung).
 *
 * Nhóm dưới đây là chưa nối xong (tường lửa bỏ rơi gói = hết 10 giây chờ kết nối, cổng từ chối, không phân giải được tên miền, không có
 * đường mạng) ⇒ gửi lại không thể làm lệnh chạy hai lần. ECONNRESET / UND_ERR_SOCKET ("other side closed") KHÔNG thuộc nhóm này: kết nối
 * đã mở, lệnh có thể đã tới rồi mới đứt.
 */
const MA_CHUA_TOI = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'])

/** "fetch failed" của Node ⇒ mã thật trong cause (AggregateError khi thử nhiều địa chỉ: mọi lần đều phải chưa tới) */
export function phanLoaiLoiMang(e: any): { ma: string | null; chuaToi: boolean } {
    const c = e?.cause
    if (!c || typeof c !== 'object') return { ma: null, chuaToi: false }
    if (Array.isArray(c.errors) && c.errors.length) {
        const ma = c.errors.map((x: any) => String(x?.code || '?'))
        // ETIMEDOUT trong AggregateError = từng địa chỉ hết hạn KẾT NỐI (net.connect thử lần lượt), chưa gửi gì
        return { ma: [...new Set(ma)].join('+'), chuaToi: ma.every((m: string) => MA_CHUA_TOI.has(m) || m === 'ETIMEDOUT') }
    }
    const ma = c.code ? String(c.code) : null
    return { ma, chuaToi: !!ma && (MA_CHUA_TOI.has(ma) || (ma === 'ETIMEDOUT' && c.syscall === 'connect')) }
}
