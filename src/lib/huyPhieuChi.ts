/**
 * HUỶ PHIẾU CHI (tách khỏi routes/expenses 29/12/2026) — MỘT hàm cho nút «Huỷ phiếu» trên web và đường quản trị huỷ
 * phiếu ghi trùng, để hai nơi không bao giờ đảo sổ khác nhau. Huỷ phiếu + bút toán đảo + dòng ngân hàng cùng một khối
 * (20/08/2026): hỏng một bước thì phiếu vẫn còn hiệu lực.
 *
 * DÒNG NGÂN HÀNG (29/12/2026): chỉ bù lại dòng tiền ra do CHÍNH phiếu này chép sang — phiếu lập tay trả từ tài khoản, khoá
 * `EXP-<id>`. Phiếu sinh từ sao kê (`BANK-<id dòng>`), hoá đơn đã nối một dòng sao kê, khoản trả thẻ: tiền đã ra thật, huỷ
 * phiếu không làm tiền quay về. Bản cũ cứ thấy bankAccountId là ghi «tiền vào» ⇒ sao kê có một khoản thu không có thật.
 *
 * GHI TRÙNG (`thayBang`): một lần chi mà sổ có hai phiếu — phiếu hoá đơn bóc từ hộp thư, và phiếu tự sinh từ dòng sao kê
 * trả chính hoá đơn đó. Huỷ phiếu thừa, nối dòng sao kê sang phiếu được giữ, phiếu được giữ chưa vào sổ thì ghi sổ luôn:
 * ra đúng trạng thái của một hoá đơn trả bằng chuyển khoản (lib/ghiKhoanChi, ganPhieu).
 */
import { postExpenseJournal, refsOfExpense, reverseJournalRefs, traNccDaCoTrenSo } from './autoJournalPurchase'
import { expensePayload } from './duyetPhieuChi'
import { cacheDel } from './cache'
import { khoaSoChan } from './periodLock'
import { ngayButToan } from './vnTime'
import { emitEntityEvent } from './webhookDispatch'

/** Hoá đơn ra cùng ngày hoặc vài ngày quanh lần chuyển tiền; xa hơn thì nhiều khả năng là hai lần mua khác nhau. */
export const LECH_NGAY_TRUNG = 7

const loi = (status: number, chu: string) => Object.assign(new Error(chu), { status })
const tienCua = (e: any) => Math.round(Number(e?.amount) || 0)
const hoaDonCua = (e: any): string | null => e?.invoiceNo ? [e.supplierTaxCode, e.invoiceSymbol, e.invoiceNo].filter(Boolean).join('|') : null

export interface PhieuGon { id: string; ngay: string; tien: number; loai: string; trangThai: string; hoaDon: string | null; moTa: string }
export interface KetQuaSoatTrung {
    bo: PhieuGon | null
    giu: PhieuGon | null
    /** Dòng sao kê đang nối vào phiếu bỏ — sẽ nối sang phiếu giữ */
    dongSaoKe: Array<{ id: string; ngay: string; tien: number; moTa: string }>
    /** Số bút toán của phiếu bỏ sẽ đảo */
    daoButToan: number
    /** Phiếu giữ chưa vào sổ ⇒ ghi sổ cùng lúc */
    ghiButToan: boolean
    /** Lý do KHÔNG làm được; rỗng = làm được */
    chan: string[]
}

/** Hai phiếu có đúng là MỘT lần chi không. Chỉ đọc. Không chắc thì chặn, để người xem quyết. */
export async function soatPhieuTrung(prisma: any, boId: string, giuId: string): Promise<KetQuaSoatTrung> {
    const ds: any[] = await prisma.expense.findMany({ where: { id: { in: [boId, giuId] } } })
    const bo = ds.find(e => e.id === boId), giu = ds.find(e => e.id === giuId)
    const gon = (e: any): PhieuGon | null => e ? {
        id: e.id, ngay: ngayButToan(e.date), tien: tienCua(e), loai: String(e.category || ''), trangThai: String(e.status || ''),
        hoaDon: hoaDonCua(e), moTa: String(e.description || '').slice(0, 120),
    } : null
    const kq: KetQuaSoatTrung = { bo: gon(bo), giu: gon(giu), dongSaoKe: [], daoButToan: 0, ghiButToan: false, chan: [] }
    const chan = kq.chan
    if (boId === giuId) chan.push('hai mã phiếu giống nhau')
    if (!bo) chan.push('không thấy phiếu cần huỷ')
    if (!giu) chan.push('không thấy phiếu được giữ')
    if (chan.length) return kq

    if (bo.status !== 'active') chan.push(`phiếu cần huỷ không còn hiệu lực (${bo.status})`)
    if (giu.status !== 'active') chan.push(`phiếu được giữ không có hiệu lực (${giu.status})`)
    // Trả nhà cung cấp đã gạch vào từng phiếu nhập: huỷ phiếu chi không trả lại phần đã gạch
    if ([bo, giu].some(e => e.category === 'supplier_payment')) chan.push('phiếu trả nhà cung cấp đã gạch vào công nợ — xử lý ở trang công nợ')
    if (tienCua(bo) !== tienCua(giu)) chan.push(`số tiền khác nhau (${tienCua(bo)}đ và ${tienCua(giu)}đ)`)
    if (Math.abs(new Date(bo.date).getTime() - new Date(giu.date).getTime()) > LECH_NGAY_TRUNG * 86400_000) chan.push(`hai phiếu cách nhau hơn ${LECH_NGAY_TRUNG} ngày`)
    const hdBo = hoaDonCua(bo), hdGiu = hoaDonCua(giu)
    if (hdBo && !hdGiu) chan.push('phiếu cần huỷ mới là phiếu có hoá đơn — đổi lại hai phiếu')
    if (hdBo && hdGiu && hdBo !== hdGiu) chan.push('hai hoá đơn khác nhau')

    const dong: any[] = await prisma.bankTransaction.findMany({
        where: { matchedExpenseId: { in: [boId, giuId] } }, select: { id: true, matchedExpenseId: true, amount: true, date: true, description: true },
    })
    kq.dongSaoKe = dong.filter(d => d.matchedExpenseId === boId)
        .map(d => ({ id: d.id, ngay: ngayButToan(d.date), tien: tienCua(d), moTa: String(d.description || '').slice(0, 120) }))
    const tuSaoKe = (e: any) => String(e.sourceRef || '').startsWith('BANK-') || dong.some(d => d.matchedExpenseId === e.id)
    if (tuSaoKe(bo) && tuSaoKe(giu)) chan.push('mỗi phiếu có một lần chuyển tiền riêng — không phải ghi trùng')

    const refBo = refsOfExpense(boId), refGiu = refsOfExpense(giuId), dao = (r: string[]) => r.map(x => `VOID-${x}`)
    const but = new Set<string>((await prisma.journalEntry.findMany({
        where: { reference: { in: [...refBo, ...refGiu, ...dao(refBo), ...dao(refGiu)] } }, select: { reference: true },
    })).map((x: any) => String(x.reference)))
    if ([...dao(refBo), ...dao(refGiu)].some(r => but.has(r))) chan.push('có bút toán của hai phiếu này đã bị đảo từ trước — xem sổ trước đã')
    kq.daoButToan = refBo.filter(r => but.has(r)).length
    kq.ghiButToan = !refGiu.some(r => but.has(r)) && tienCua(giu) > 0 && !traNccDaCoTrenSo(giu)
    if (kq.ghiButToan) {
        const khoa = await khoaSoChan(prisma, giu.branchId, ngayButToan(giu.date))
        if (khoa) chan.push(`kỳ của phiếu được giữ đã khoá sổ tới ${khoa.lockDate}`)
    }
    return kq
}

/**
 * Trả về phiếu sau khi huỷ. Ném lỗi có `status` (404 không thấy, 400 đã huỷ, 409 không huỷ được) hoặc lỗi thường khi
 * không đảo / ghi được sổ — trong mọi trường hợp ném lỗi, KHÔNG có gì thay đổi.
 */
export async function huyPhieuChi(prisma: any, id: string, o: {
    lyDo?: string | null; userId?: string | null; schema?: string | null
    /** Phiếu được giữ, khi hai phiếu là một lần chi (soatPhieuTrung phải thông) */
    thayBang?: string | null
    /** Dùng khi ghi sổ phiếu được giữ: hộ / cá nhân không tách thuế đầu vào */
    loaiHinh?: string
} = {}): Promise<any> {
    const expense = await prisma.$transaction(async (t: any) => {
        const cu = await t.expense.findUnique({ where: { id } })
        if (!cu) throw loi(404, 'Không tìm thấy phiếu chi')
        if (cu.status === 'cancelled') throw loi(400, 'Phiếu chi đã bị hủy trước đó')
        const trung = o.thayBang ? await soatPhieuTrung(t, id, o.thayBang) : null
        if (trung?.chan.length) throw loi(409, `Chưa huỷ được: ${trung.chan.join('; ')}`)

        // So-rồi-đổi: hai lần bấm cùng lúc chỉ một lần qua, không sinh hai dòng bù
        const doi = await t.expense.updateMany({
            where: { id, status: cu.status },
            data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: String(o.lyDo ?? '').trim() || null },
        })
        if (doi.count !== 1) throw loi(409, 'Phiếu vừa đổi trạng thái — tải lại trang rồi thử lại')

        const dongChep = cu.bankAccountId
            ? await t.bankTransaction.findFirst({ where: { reference: `EXP-${id}` }, select: { id: true } }) : null
        if (dongChep) {
            await t.bankTransaction.create({
                data: {
                    bankAccountId: cu.bankAccountId,
                    type: 'credit',   // tiền quay lại (xem ghi chú ở cashReceipts.ts)
                    amount: cu.amount,
                    description: `Hủy phiếu chi: ${cu.description}`,
                    reference: `EXP-CANCEL-${id}`,
                    date: new Date(),
                },
            })
        }

        // Bút toán ĐẢO, không xoá bút toán cũ — sổ sửa bằng bút toán đảo mới giữ được dấu vết kiểm toán
        await reverseJournalRefs(t, refsOfExpense(id), { branchId: cu.branchId || null, userId: o.userId || null })

        if (o.thayBang) {
            await t.bankTransaction.updateMany({ where: { matchedExpenseId: id }, data: { matchedExpenseId: o.thayBang } })
            const cuGiu = await t.expense.findUnique({ where: { id: o.thayBang } })
            const giu = cu.bankAccountId && !cuGiu.bankAccountId
                ? await t.expense.update({ where: { id: o.thayBang }, data: { paidBy: 'bank', bankAccountId: cu.bankAccountId } }) : cuGiu
            if (trung!.ghiButToan) {
                const but = await postExpenseJournal(t, giu, {
                    branchId: giu.branchId || null, userId: o.userId || null,
                    vatKhauTru: !(o.loaiHinh === 'household' || o.loaiHinh === 'individual'),
                })
                if (!but.created.length) throw new Error('Không ghi được bút toán của phiếu được giữ — chưa huỷ phiếu nào')
            }
        }

        /* Đọc lại TRONG khối: ghi() của autoJournalPurchase nuốt lỗi SQL, mà câu ghi hỏng làm cả khối Postgres bị huỷ và
         * COMMIT lặng lẽ thành ROLLBACK. Câu đọc này sẽ báo lỗi thay vì trả về «đã huỷ» trong khi phiếu còn nguyên. */
        return await t.expense.findUnique({ where: { id } })
    })
    cacheDel(`${o.schema || 'default'}:expenses:*`).catch(() => {})
    emitEntityEvent(prisma, 'expense.cancelled', expensePayload(expense), o.schema || undefined).catch(() => {})
    return expense
}
