import { CO_DAU, KHONG_DAU, boDauTim } from './danhSachTonKho'

/** Quá ngần này khách khớp thì câu gõ còn quá ngắn, danh sách trả về chỉ hiện vài chục dòng đầu. */
const TOI_DA = 500

/**
 * Khách có tên khớp câu gõ KHÔNG DẤU (28/12/2026): thu ngân gõ «tuan» phải ra «Anh Tuấn». `contains` + `insensitive` của Prisma chỉ
 * bỏ qua hoa thường. Câu có dấu thì người gõ đã nói rõ, không tìm thêm ở đây. CSDL prod không có unaccent nên dùng translate(),
 * cùng bảng chữ với tìm hàng trong kho (lib/danhSachTonKho). Đọc hỏng thì trả rỗng, phần tìm chính vẫn chạy.
 */
export async function idKhachKhongDau(prisma: any, tim: string): Promise<string[]> {
    const cau = String(tim || '').trim().toLowerCase()
    if (cau.length < 2 || cau.length > 80 || !/[a-z]/.test(cau) || boDauTim(cau) !== cau) return []
    const mau = `%${cau.replace(/[\\%_]/g, '\\$&')}%`
    try {
        const ds: { id: string }[] = await prisma.$queryRawUnsafe(
            `SELECT id FROM "Customer" WHERE translate(lower(name), $1, $2) LIKE $3 OR translate(lower(coalesce("invoiceCompanyName", '')), $1, $2) LIKE $3 ORDER BY "createdAt" DESC, id LIMIT ${TOI_DA}`,
            CO_DAU, KHONG_DAU, mau,
        )
        return ds.map(d => d.id)
    } catch (e: any) {
        console.error('[khách] tìm không dấu lỗi, chỉ tìm theo đúng chữ gõ:', e?.message || e)
        return []
    }
}
