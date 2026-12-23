/**
 * DUYỆT PHIẾU CHI ĐANG CHỜ (tách khỏi routes/expenses 23/12/2026) — MỘT hàm cho nút «Duyệt» trên web và đường quản
 * trị duyệt cả danh sách, để hai nơi không bao giờ ghi sổ khác nhau.
 *
 * Duyệt = xác nhận nghiệp vụ ⇒ GHI SỔ NGAY, cùng một khối (08/12/2026). Bản cũ chỉ đổi trạng thái: phiếu chi bóc từ
 * hộp thư duyệt xong hiện ở thống kê nhưng sổ kế toán KHÔNG có Nợ 64x / Có 111|112 cho tới khi ai đó bấm «Ghi bù».
 * VAT khấu trừ theo loại hình như đường Ghi bù (HKD/cá nhân ⇒ không tách 1331). Kỳ đã khoá sổ ⇒ PERIOD_LOCKED, phiếu
 * vẫn CHỜ. Đổi trạng thái kiểu so-rồi-đổi: hai lần bấm cùng lúc chỉ một lần qua.
 */
import { postExpenseJournal, traNccDaCoTrenSo } from './autoJournalPurchase'
import { cacheDel } from './cache'
import { emitEntityEvent } from './webhookDispatch'

/** Payload gọn cho webhook phiếu chi */
export const expensePayload = (e: any) => ({
    id: e?.id, amount: e?.amount, category: e?.category, description: e?.description,
    paidBy: e?.paidBy ?? null, status: e?.status ?? null, date: e?.date, branchId: e?.branchId ?? null,
})

/** Loại hình của cửa hàng — đọc một lần cho cả lượt duyệt. Đọc hỏng ⇒ 'company' như trước. */
export async function loaiHinhCuaHang(prisma: any): Promise<string> {
    return (await prisma.storeSettings.findFirst({ select: { businessType: true } }).catch(() => null))?.businessType || 'company'
}

const loi400 = (chu: string) => Object.assign(new Error(chu), { status: 400 })

/**
 * Trả về phiếu sau duyệt. Ném lỗi status 400 (phiếu không ở trạng thái chờ), code 'PERIOD_LOCKED' (kỳ đã khoá), hoặc lỗi
 * thường khi không ghi được bút toán — trong mọi trường hợp ném lỗi, phiếu VẪN CHỜ.
 */
export async function duyetPhieuChi(prisma: any, id: string, o: {
    userId?: string | null; loaiHinh: string; schema?: string | null
}): Promise<any> {
    const expense = await prisma.$transaction(async (t: any) => {
        const doi = await t.expense.updateMany({ where: { id, status: 'pending' }, data: { status: 'active' } })
        if (!doi.count) throw loi400('Phiếu không ở trạng thái chờ duyệt')
        const row = await t.expense.findUnique({ where: { id } })
        const but = await postExpenseJournal(t, row as any, {
            branchId: row.branchId || null,
            userId: o.userId || null,
            vatKhauTru: !(o.loaiHinh === 'household' || o.loaiHinh === 'individual'),
        })
        /* Không ra bút toán nào ⇒ DỪNG. ghi() nuốt lỗi rồi trả false; trong một khối Postgres, câu ghi hỏng làm cả khối
         * bị huỷ và COMMIT lặng lẽ thành ROLLBACK — nơi gọi vẫn báo «đã duyệt» trong khi phiếu còn chờ. */
        if (!but.created.length && Math.round(Number(row.amount) || 0) > 0 && !traNccDaCoTrenSo(row)) {
            throw new Error('Không ghi được bút toán của phiếu chi — phiếu vẫn chờ duyệt')
        }
        return row
    })
    cacheDel(`${o.schema || 'default'}:expenses:*`).catch(() => {})
    emitEntityEvent(prisma, 'expense.approved', expensePayload(expense), o.schema || undefined).catch(() => {})
    return expense
}
