import { CO_DAU, KHONG_DAU, boDauTim } from './danhSachTonKho'

/** Quá ngần này khách khớp thì câu gõ còn quá ngắn, danh sách trả về chỉ hiện vài chục dòng đầu. */
const TOI_DA = 500

/**
 * Khách có tên khớp câu gõ KHÔNG DẤU (28/12/2026): thu ngân gõ «tuan» phải ra «Anh Tuấn». `contains` + `insensitive` của Prisma chỉ
 * bỏ qua hoa thường. Câu có dấu thì người gõ đã nói rõ, không tìm thêm ở đây. CSDL prod không có unaccent nên dùng translate(),
 * cùng bảng chữ với tìm hàng trong kho (lib/danhSachTonKho). Đọc hỏng thì trả rỗng, phần tìm chính vẫn chạy.
 * translate() soi từng chữ của mọi khách nên chậm hơn LIKE cả chục lần: lọc thô trước bằng mẫu để trống ($4) các chữ có thể mang dấu.
 */
export async function idKhachKhongDau(prisma: any, tim: string): Promise<string[]> {
    const cau = String(tim || '').trim().toLowerCase()
    if (cau.length < 2 || cau.length > 80 || !/[a-z]/.test(cau) || boDauTim(cau) !== cau) return []
    const mau = `%${cau.replace(/[\\%_]/g, '\\$&')}%`
    const khop = (cot: string) => `(lower(${cot}) LIKE $4 AND translate(lower(${cot}), $1, $2) LIKE $3)`
    try {
        const ds: { id: string }[] = await prisma.$queryRawUnsafe(
            `SELECT id FROM "Customer" WHERE ${khop('name')} OR ${khop('"invoiceCompanyName"')} ORDER BY "createdAt" DESC, id LIMIT ${TOI_DA}`,
            CO_DAU, KHONG_DAU, mau, mau.replace(/[aeiouyd]/g, '_'),
        )
        return ds.map(d => d.id)
    } catch (e: any) {
        console.error('[khách] tìm không dấu lỗi, chỉ tìm theo đúng chữ gõ:', e?.message || e)
        return []
    }
}
