/**
 * Kiểm CÔNG NỢ PHẢI TRẢ NCC — npx tsx scripts/check-cong-no-ncc.ts
 *
 * Một công thức cho mọi màn hình (lib/congNoNcc.ts):
 *     hiển thị = payable (SỐ DƯ ĐẦU KỲ) + Σ phiếu chưa trả, kẹp ≥ 0
 * và với NCC đồng bộ KiotViet: payable = kv.debt − Σ phiếu chưa trả (PHẦN DƯ).
 *
 * Vì sao có bộ này (HUTI 18/08/2026): đồng bộ/đối chiếu từng ghi payable = kv.debt (tổng nợ
 * hiện tại, đã gồm PO) rồi trang danh sách cộng thêm Σ phiếu ⇒ ĐẾM ĐÔI 40,49 tỷ = 20,15 +
 * 20,34 (khớp từng đồng) trong khi KiotViet nói 20,15 tỷ. Ai quay lại ghi payable = kv.debt
 * là ca 3/4 đỏ.
 */

import { conLaiPhieu, soDuDauKyTuKV, congNoChuaKep, congNoHienThi, neoNoTheoTongNcc, keHoachGachNo, docNoThatTheoPhieu, ganNoThat, noCuaPhieu, type PhieuNeo } from '../src/lib/congNoNcc'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}
const TY = 1_000_000_000

console.log('— Phiếu còn nợ bao nhiêu (cùng luật GET /suppliers) —')
ok('1. paid + paidAmount 0 (phiếu cũ) → 0, không phải totalCost', conLaiPhieu({ totalCost: 5_000_000, paidAmount: 0, paymentStatus: 'paid' }) === 0)
ok('2. unpaid, paidAmount 0 → totalCost', conLaiPhieu({ totalCost: 5_000_000, paidAmount: 0, paymentStatus: 'unpaid' }) === 5_000_000)
ok('2b. partial 2tr/5tr → 3tr', conLaiPhieu({ totalCost: 5_000_000, paidAmount: 2_000_000, paymentStatus: 'partial' }) === 3_000_000)
ok('2c. trả dư (paidAmount > total) → 0, không âm', conLaiPhieu({ totalCost: 5_000_000, paidAmount: 9_000_000, paymentStatus: 'partial' }) === 0)

console.log('— ĐẾM ĐÔI (Sunhouse-DGD HUTI: KV nói 4,37 tỷ, Σ phiếu chưa trả 4,33 tỷ) —')
const kv = 4.372238252 * TY, phieu = 4.329855675 * TY
const payableDung = soDuDauKyTuKV(kv, phieu)
ok('3. số dư đầu kỳ = KV − phiếu ≈ 42,4tr (không phải 4,37 tỷ)', Math.abs(payableDung - 42_382_577) <= 1, payableDung)
ok('4. hiển thị = payable + phiếu = ĐÚNG KV 4,37 tỷ (không phải 8,70 tỷ)', Math.abs(congNoHienThi(payableDung, phieu) - Math.round(kv)) <= 1, congNoHienThi(payableDung, phieu))
ok('4b. bản cũ (payable = KV) sẽ ra 8,70 tỷ — chính là ca đếm đôi', Math.abs(congNoHienThi(kv, phieu) - 8_702_093_927) <= 1)

console.log('— Phần dư ÂM (Cadivi: KV 1,12 tỷ, Σ phiếu 1,58 tỷ ⇒ 460tr đã trả chưa gắn phiếu) —')
const kvC = 1.119855855 * TY, phieuC = 1.578085855 * TY
const pC = soDuDauKyTuKV(kvC, phieuC)
ok('5. payable âm −458,2tr', pC < 0 && Math.abs(pC + 458_230_000) <= 1, pC)
ok('6. hiển thị vẫn = KV 1,12 tỷ (kẹp không cắt vì tổng dương)', Math.abs(congNoHienThi(pC, phieuC) - Math.round(kvC)) <= 1)
ok('7. so với KV phải dùng số CHƯA KẸP: chưa kẹp = KV → khớp', Math.abs(congNoChuaKep(pC, phieuC) - Math.round(kvC)) <= 1)

console.log('— KV nói NCC nợ ngược (đã trả trước) —')
const pT = soDuDauKyTuKV(-5_000_000, 0)
ok('8. hiển thị kẹp 0', congNoHienThi(pT, 0) === 0)
ok('9. nhưng chưa kẹp = −5tr = KV → đối chiếu KHÔNG báo lệch mãi', congNoChuaKep(pT, 0) === -5_000_000)

console.log('— NCC không có phiếu (Nikita: KV 216,8tr, 0 phiếu) —')
ok('10. payable = KV, hiển thị = KV', soDuDauKyTuKV(216_837_600, 0) === 216_837_600 && congNoHienThi(216_837_600, 0) === 216_837_600)

console.log('— Cửa hàng KHÔNG dùng KV: payable là số dư đầu kỳ nhập tay, cộng phiếu như cũ —')
ok('11. đầu kỳ 10tr + phiếu chưa trả 3tr → 13tr', congNoHienThi(10_000_000, 3_000_000) === 13_000_000)
ok('12. có thêm PO chưa nhận 2tr → 15tr', congNoHienThi(10_000_000, 3_000_000, 2_000_000) === 15_000_000)

/* ── TRẢ CHUNG, KHÔNG THEO PHIẾU (12/12/2026) ──────────────────────────────────────────────
 * Chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu». KV ghi trả NCC theo tổng ⇒ phiếu
 * Kengi «chưa trả» mãi; payable âm là dấu vết. Nợ thật từng phiếu = FIFO neo tổng nợ NCC. */
const TR = 1_000_000
const ph = (id: string, ngay: string, conLai: number, supplierId: string | null = 'N1', createdAt?: string): PhieuNeo =>
    ({ id, code: id, supplierId, ngay: new Date(`${ngay}T10:00:00+07:00`), createdAt: createdAt ? new Date(createdAt) : undefined, conLai })
const nam = [ph('A', '2026-05-18', 75 * TR), ph('B', '2026-06-25', 70 * TR), ph('C', '2026-08-12', 60 * TR), ph('D', '2026-09-30', 60 * TR), ph('E', '2026-11-11', 40 * TR)]   // Σ 305tr

console.log('— Neo nợ từng phiếu vào tổng nợ NCC —')
{
    const m = neoNoTheoTongNcc(nam, new Map([['N1', 0]]))
    ok('N1. payable 0 ⇒ mọi phiếu giữ nguyên số trên phiếu', nam.every(p => m.get(p.id) === p.conLai))
    const m2 = neoNoTheoTongNcc(nam, new Map([['N1', 10 * TR]]))
    ok('N1b. payable DƯƠNG (nợ ngoài phiếu) cũng không làm phiếu nào nhẹ đi', nam.every(p => m2.get(p.id) === p.conLai))
}
{
    // KV nói nợ 105tr, Σ phiếu 305tr ⇒ payable −200tr: 200tr đã trả chung, phủ phiếu CŨ trước
    const m = neoNoTheoTongNcc(nam, new Map([['N1', -200 * TR]]))
    ok('N2. phiếu MỚI giữ nợ: E 40tr, D 60tr', m.get('E') === 40 * TR && m.get('D') === 60 * TR, Object.fromEntries(m))
    ok('N2b. phiếu biên C còn 5tr (105 − 40 − 60)', m.get('C') === 5 * TR, m.get('C'))
    ok('N2c. phiếu cũ A, B = 0 — đã trả chung, KHÔNG còn đỏ quá hạn (đột biến «đi từ cũ» ra A 75tr)', m.get('A') === 0 && m.get('B') === 0)
    const tong = Array.from(m.values()).reduce((s, x) => s + x, 0)
    ok('N2d. Σ nợ thật = tổng nợ NCC (payable + Σ phiếu) = 105tr', tong === 105 * TR, tong)
    const tron = [nam[3], nam[0], nam[4], nam[2], nam[1]]
    const m3 = neoNoTheoTongNcc(tron, new Map([['N1', -200 * TR]]))
    ok('N3. thứ tự đầu vào không đổi kết quả (xếp theo NGÀY CHỨNG TỪ)', nam.every(p => m3.get(p.id) === m.get(p.id)))
}
{
    const m = neoNoTheoTongNcc(nam, new Map([['N1', -305 * TR]]))
    ok('N4. NCC đã trả hết (tổng = 0) ⇒ mọi phiếu 0', nam.every(p => m.get(p.id) === 0))
    const m2 = neoNoTheoTongNcc(nam, new Map([['N1', -400 * TR]]))
    ok('N4b. trả trước (tổng âm) ⇒ mọi phiếu 0, không âm', nam.every(p => m2.get(p.id) === 0))
}
{
    const le = ph('X', '2026-12-01', 9 * TR, null)
    const nccKhac = [ph('P', '2026-01-01', 10 * TR, 'N2'), ph('Q', '2026-02-01', 20 * TR, 'N2')]
    const m = neoNoTheoTongNcc([...nam, le, ...nccKhac], new Map([['N1', -200 * TR], ['N2', -10 * TR]]))
    ok('N5. phiếu không gắn NCC giữ nguyên', m.get('X') === 9 * TR)
    ok('N6. hai NCC neo riêng: N2 tổng 20tr ⇒ Q 20tr, P 0', m.get('Q') === 20 * TR && m.get('P') === 0 && m.get('E') === 40 * TR)
    const cungNgay = [ph('K1', '2026-03-03', 10 * TR, 'N3', '2026-03-03T01:00:00Z'), ph('K2', '2026-03-03', 10 * TR, 'N3', '2026-03-03T02:00:00Z')]
    const m4 = neoNoTheoTongNcc(cungNgay, new Map([['N3', -10 * TR]]))
    ok('N7. cùng ngày chứng từ ⇒ phiếu TẠO SAU là phiếu mới (K2 giữ nợ)', m4.get('K2') === 10 * TR && m4.get('K1') === 0)
    ok('N8. NCC không có trong map payable ⇒ coi 0, giữ nguyên', neoNoTheoTongNcc(nam, new Map()).get('A') === 75 * TR)
}

console.log('— Trả tiền NCC không chọn phiếu: kế hoạch gạch nợ —')
{
    const neo = neoNoTheoTongNcc(nam, new Map([['N1', -200 * TR]]))
    const k = keHoachGachNo(34 * TR, nam, neo, -200 * TR)
    ok('G1. gạch phiếu còn nợ THẬT, cũ trước: C 5tr rồi D 29tr', k.gach.length === 2 && k.gach[0].code === 'C' && k.gach[0].tra === 5 * TR && k.gach[1].code === 'D' && k.gach[1].tra === 29 * TR, k.gach)
    ok('G1b. không đụng phiếu đã trả chung (A, B)', !k.gach.some(g => g.code === 'A' || g.code === 'B'))
    ok('G1c. tổng nợ trước = payable + Σ phiếu = 105tr; không trả vượt', k.tongNoTruoc === 105 * TR && k.traVuot === 0 && k.truNgoaiPhieu === 0)
    const v = keHoachGachNo(120 * TR, nam, neo, -200 * TR)
    ok('G2. trả 120tr khi nợ 105tr ⇒ gạch đủ 105tr, traVuot 15tr (người gọi quyết)', v.gach.reduce((s, g) => s + g.tra, 0) === 105 * TR && v.traVuot === 15 * TR, v)
}
{
    const hai = [ph('X', '2026-10-01', 20 * TR, 'N9'), ph('Y', '2026-11-01', 30 * TR, 'N9')]
    const neo = neoNoTheoTongNcc(hai, new Map([['N9', 10 * TR]]))
    const k = keHoachGachNo(55 * TR, hai, neo, 10 * TR)
    ok('G3. có nợ ngoài phiếu 10tr: gạch X 20 + Y 30, phần dư 5tr trừ nợ ngoài phiếu', k.gach.map(g => `${g.code}${g.tra / TR}`).join(',') === 'X20,Y30' && k.truNgoaiPhieu === 5 * TR && k.traVuot === 0, k)
    ok('G4. số tiền 0 / âm ⇒ không gạch gì', keHoachGachNo(0, hai, neo, 10 * TR).gach.length === 0 && keHoachGachNo(-5, hai, neo, 10 * TR).gach.length === 0)
}

/* Prisma giả THEO where/select (memory: prisma giả phải theo select — trả thừa cột là che lỗi quên chọn cột). */
const pick = (o: any, sel: any) => Object.fromEntries(Object.keys(sel).filter(k => sel[k]).map(k => [k, o[k]]))
function khop(o: any, where: any): boolean {
    for (const [k, v] of Object.entries<any>(where || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
            if ('notIn' in v && v.notIn.includes(o[k])) return false
            if ('in' in v && !v.in.includes(o[k])) return false
            if ('not' in v && o[k] === v.not) return false
        } else if (o[k] !== v) return false
    }
    return true
}
const giaSp = (phieuDb: any[], nccDb: any[], hong = false) => ({
    importReceipt: { findMany: async (a: any) => { if (hong) throw new Error('mất kết nối'); return phieuDb.filter(p => khop(p, a.where)).slice(0, a.take).map(p => pick(p, a.select)) } },
    supplier: { findMany: async (a: any) => nccDb.filter(n => khop(n, a.where)).map(n => pick(n, a.select)) },
})
const dongDb = (id: string, ngay: string, tong: number, daTra = 0, extra: any = {}) => ({
    id, code: `PN-${id}`, supplierId: 'N1', totalCost: tong, paidAmount: daTra, paymentStatus: daTra ? 'partial' : 'unpaid',
    status: 'completed', transactionDate: new Date(`${ngay}T10:00:00+07:00`), createdAt: new Date('2026-12-01T00:00:00Z'), ...extra,
})

;(async () => {
    console.log('— Đọc CSDL một lượt (docNoThatTheoPhieu / ganNoThat) —')
    const db = [
        dongDb('A', '2026-05-18', 75 * TR), dongDb('B', '2026-06-25', 70 * TR), dongDb('C', '2026-08-12', 60 * TR),
        dongDb('D', '2026-09-30', 70 * TR, 10 * TR), dongDb('E', '2026-11-11', 40 * TR),
        dongDb('F', '2026-12-01', 99 * TR, 0, { status: 'cancelled' }), dongDb('G', '2026-12-02', 99 * TR, 0, { status: 'draft' }),
        dongDb('H', '2026-12-03', 99 * TR, 0, { paymentStatus: 'paid' }),
    ]
    const ncc = [{ id: 'N1', payable: -200 * TR }]
    const kq = await docNoThatTheoPhieu(giaSp(db, ncc), ['N1'])
    ok('D1. bỏ phiếu huỷ / nháp / đã trả; neo như N2', kq.theoPhieu.get('E') === 40 * TR && kq.theoPhieu.get('D') === 60 * TR && kq.theoPhieu.get('C') === 5 * TR && kq.theoPhieu.get('A') === 0 && !kq.theoPhieu.has('F') && !kq.theoPhieu.has('G') && !kq.theoPhieu.has('H'), Object.fromEntries(kq.theoPhieu))
    const n1 = kq.theoNcc.get('N1')!
    ok('D2. tổng NCC: Σ trên phiếu 305tr (D đã trả 10tr), tổng nợ 105tr, đã trả chung 3 phiếu 200tr', n1.phieuChuaTra === 305 * TR && n1.tongNo === 105 * TR && n1.daTraChung.so === 3 && n1.daTraChung.tien === 200 * TR && n1.soPhieuNoThat === 3, n1)
    ok('D3. tra theo mã cũng được (màn hình chỉ chọn code)', kq.theoMa.get('PN-C') === 5 * TR)
    const dong: any[] = [{ code: 'PN-A', supplierId: 'N1', totalCost: 75 * TR, paidAmount: 0, paymentStatus: 'unpaid' }, { code: 'PN-Z', supplierId: null, totalCost: 7 * TR, paidAmount: 0, paymentStatus: 'unpaid' }]
    await ganNoThat(giaSp(db, ncc), dong)
    ok('D4. ganNoThat: phiếu cũ đã trả chung ⇒ noThat 0 ⇒ noCuaPhieu 0', dong[0].noThat === 0 && noCuaPhieu(dong[0]) === 0)
    ok('D5. dòng không gắn NCC ⇒ không gắn noThat, rơi về số trên phiếu 7tr', dong[1].noThat === undefined && noCuaPhieu(dong[1]) === 7 * TR)
    const rong = await docNoThatTheoPhieu({ importReceipt: { findMany: async () => { throw new Error('không được đọc') } } }, [])
    ok('D6. danh sách NCC rỗng ⇒ không đọc CSDL, kết quả rỗng', rong.theoPhieu.size === 0)
    let nem = false
    try { await docNoThatTheoPhieu(giaSp(db, ncc, true), ['N1']) } catch { nem = true }
    ok('D7. đọc hỏng ⇒ NÉM (không lặng lẽ dùng số trên phiếu báo thừa)', nem)
    // Bản đầu khoá theo id: dòng KHÔNG có id cùng rơi vào khoá undefined ⇒ phiếu này nhận nợ của phiếu kia
    // (check-cash-forecast bắt được: phiếu 40tr ra 7tr). Mỗi dòng phải giữ nợ của chính nó.
    const khongId = [
        { code: 'PN-X', supplierId: 'N2', totalCost: 40 * TR, paidAmount: 0, paymentStatus: 'unpaid', transactionDate: new Date('2026-11-01T03:00:00Z'), createdAt: new Date('2026-11-01T03:00:00Z') },
        { code: 'PN-Y', supplierId: 'N3', totalCost: 7 * TR, paidAmount: 0, paymentStatus: 'unpaid', transactionDate: new Date('2026-12-01T03:00:00Z'), createdAt: new Date('2026-12-01T03:00:00Z') },
    ]
    const boQuaSelect = { importReceipt: { findMany: async () => khongId.map(x => ({ ...x })) }, supplier: { findMany: async () => [{ id: 'N2' }] } }
    const kqKhongId = await docNoThatTheoPhieu(boQuaSelect, ['N2', 'N3'])
    ok('D8. dòng thiếu id KHÔNG dùng chung ô nợ: PN-X 40tr, PN-Y 7tr', kqKhongId.theoMa.get('PN-X') === 40 * TR && kqKhongId.theoMa.get('PN-Y') === 7 * TR, Object.fromEntries(kqKhongId.theoMa))
    const dongKhongId: any[] = khongId.map(x => ({ ...x }))
    await ganNoThat(boQuaSelect, dongKhongId)
    ok('D9. ganNoThat dòng thiếu id ⇒ tra theo mã, đúng phiếu', dongKhongId[0].noThat === 40 * TR && dongKhongId[1].noThat === 7 * TR, dongKhongId.map(d => d.noThat))

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
})()
