/**
 * ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
 *  DỌN DRIVE THEO NĂM (05/12/2026) — chủ shop nhắn «dọn dẹp drive giùm, cái nào <năm> xoá hết» khi Drive đầy.
 *
 *  Hai bước tách hẳn:
 *   · lietKeTheoNam — CHỈ ĐỌC: mọi tệp CÒN SỐNG do tài khoản Drive của cửa hàng sở hữu, tạo (tải lên) trong năm đó THEO
 *     GIỜ VN; gộp theo thư mục («Cha / Con» + vài tên tệp mẫu để chủ shop nhận ra), theo loại, trong / ngoài cây video
 *     Kengi; kèm `xacNhan` = «số tệp/số byte» của phần SẼ bỏ.
 *   · boVaoThungRacTheoNam — CHO VÀO THÙNG RÁC đúng phần đó, CHỈ khi `xacNhan` khớp danh sách đọc lại ngay lúc chạy
 *     (khác ⇒ từ chối, xem lại). Mặc định chỉ VIDEO: tài liệu / ảnh nhẹ, bỏ đi không nhả được bao nhiêu mà có thể là
 *     chứng từ phải giữ.
 *
 *  KHÔNG có đường xoá hẳn: thùng rác Drive giữ 30 ngày (lấy lại được) rồi Google tự xoá; xoá hẳn / dọn thùng rác là
 *  việc CỦA CHỦ SHOP — cùng ranh giới với cron dọn video đóng hàng (cron/driveVideoCleanup). Lưu ý: rác VẪN tính dung
 *  lượng tới khi bị xoá hẳn ⇒ bỏ vào thùng rác KHÔNG làm Drive có chỗ ngay.
 *  Chạy lại được: tệp đã vào thùng rác không còn khớp câu hỏi ⇒ lượt sau chỉ làm phần còn lại.
 * ═════════════════════════════════════════════════════════════════════════════════════════════════════════════
 */
import { GOC_DRIVE, lietKeCay, moTaLoiGoogle, tenThuMucDrive, type KetNoiDrive, type NhomDungLuong } from './dungLuongDrive'

export type LoaiTep = 'video' | 'anh' | 'khac'
/** 'video' (mặc định) = chỉ bỏ video; 'tat-ca' = mọi loại tệp */
export type ChiBo = 'video' | 'tat-ca'
export type TepDrive = { id: string; name?: string | null; size?: string | number | null; mimeType?: string | null; parents?: string[] | null; createdTime?: string | null }

export function loaiTep(mime?: string | null): LoaiTep {
    const m = String(mime || '')
    return m.startsWith('video/') ? 'video' : m.startsWith('image/') ? 'anh' : 'khac'
}

/** [01/01/nam 00:00 giờ VN, 01/01/(nam+1) 00:00 giờ VN) — chuỗi RFC 3339 giờ UTC cho câu hỏi Drive. */
export function mocNamVN(nam: number): { tu: string; den: string } {
    const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
    return { tu: iso(Date.UTC(nam, 0, 1) - 7 * 3600_000), den: iso(Date.UTC(nam + 1, 0, 1) - 7 * 3600_000) }
}

export type ThuMucTheoNam = NhomDungLuong & {
    id: string
    ten: string | null
    cuNhat: string | null
    moiNhat: string | null
    /** phần của thư mục này SẼ vào thùng rác */
    seBo: NhomDungLuong
    trongCayKengi: boolean
    mau: string[]
}
export type GopTheoNam = {
    tong: NhomDungLuong
    theoLoai: Record<LoaiTep, NhomDungLuong>
    trongCayKengi: NhomDungLuong
    seBo: NhomDungLuong
    giuLai: NhomDungLuong
    /** lớn trước */
    thuMuc: ThuMucTheoNam[]
    /** «số tệp/số byte» của phần sẽ bỏ — bước bỏ phải gửi đúng chuỗi này */
    xacNhan: string
    chon: TepDrive[]
}

const rong = (): NhomDungLuong => ({ soTep: 0, bytes: 0 })
const them = (n: NhomDungLuong, b: number) => { n.soTep++; n.bytes += b }

/**
 * Thuần: gộp + chọn phần SẼ bỏ. Chọn khi tạo trong [tu, den) (soát lại dù câu hỏi Drive đã lọc), đúng loại (`chi`), và
 * thư mục cha không nằm trong `boQua`. Tệp thiếu / hỏng ngày tạo KHÔNG chọn (không đoán năm).
 */
export function gopTheoNam(tep: TepDrive[], o: { tu: string; den: string; chi: ChiBo; cay: Set<string>; boQua?: Set<string> }): GopTheoNam {
    const tuMs = Date.parse(o.tu), denMs = Date.parse(o.den)
    const tong = rong(), trongCay = rong(), seBo = rong(), giuLai = rong()
    const theoLoai: Record<LoaiTep, NhomDungLuong> = { video: rong(), anh: rong(), khac: rong() }
    const nhom = new Map<string, ThuMucTheoNam>()
    const chon: TepDrive[] = []
    for (const f of tep) {
        const t = f.createdTime ? Date.parse(String(f.createdTime)) : NaN
        if (!f.id || !Number.isFinite(t) || t < tuMs || t >= denMs) continue
        const b = Number(f.size) || 0
        const loai = loaiTep(f.mimeType)
        const cha = String(f.parents?.[0] || GOC_DRIVE)
        const iso = new Date(t).toISOString()
        them(tong, b); them(theoLoai[loai], b)
        let n = nhom.get(cha)
        if (!n) {
            n = { id: cha, ten: null, ...rong(), cuNhat: null, moiNhat: null, seBo: rong(), trongCayKengi: o.cay.has(cha), mau: [] }
            nhom.set(cha, n)
        }
        them(n, b)
        if (n.trongCayKengi) them(trongCay, b)
        if (!n.cuNhat || iso < n.cuNhat) n.cuNhat = iso
        if (!n.moiNhat || iso > n.moiNhat) n.moiNhat = iso
        if (n.mau.length < 3 && f.name) n.mau.push(String(f.name).slice(0, 80))
        if ((o.chi === 'tat-ca' || loai === 'video') && !o.boQua?.has(cha)) {
            them(seBo, b); them(n.seBo, b); chon.push(f)
        } else them(giuLai, b)
    }
    const thuMuc = [...nhom.values()].sort((a, b) => b.bytes - a.bytes)
    return { tong, theoLoai, trongCayKengi: trongCay, seBo, giuLai, thuMuc, xacNhan: `${seBo.soTep}/${seBo.bytes}`, chon }
}

/** Chạy `f` trên từng phần tử, tối đa `song` việc cùng lúc. */
async function chayTung<T>(ds: T[], song: number, f: (x: T) => Promise<void>): Promise<void> {
    let i = 0
    await Promise.all(Array.from({ length: Math.min(song, ds.length) }, async () => {
        while (i < ds.length) await f(ds[i++])
    }))
}

async function moDrive(storePrisma: any, ketNoi?: () => Promise<KetNoiDrive>): Promise<KetNoiDrive | { loi: string }> {
    try {
        const kn = ketNoi ? await ketNoi() : await (await import('./driveOAuth')).getStoreDriveWriter(storePrisma)
        // tài khoản dịch vụ là một Drive KHÁC (của máy chủ) — không bao giờ dọn ở đó thay cho Drive của chủ shop
        if (kn.nguon !== 'chu-shop') return { loi: 'Cửa hàng chưa kết nối Google Drive bằng tài khoản chủ shop' }
        return kn
    } catch (e) {
        return { loi: moTaLoiGoogle(e) }
    }
}

export type DocTheoNam = GopTheoNam & { nam: number; chi: ChiBo; tu: string; den: string; biCatTran: boolean; ms: number }
type TuyChon = { nam: number; chi?: ChiBo; boQua?: string[]; hanMs?: number; tranTep?: number; ketNoi?: () => Promise<KetNoiDrive> }

async function docTheoNam(drive: any, storePrisma: any, o: TuyChon, coTen: boolean): Promise<DocTheoNam | { loi: string }> {
    const batDau = Date.now()
    if (!Number.isInteger(o.nam) || o.nam < 2000 || o.nam > 2100) return { loi: 'Năm không hợp lệ' }
    const chi: ChiBo = o.chi === 'tat-ca' ? 'tat-ca' : 'video'
    const st = await storePrisma.storeSettings.findFirst({ select: { driveFolderId: true } as any }).catch(() => null) as any
    const goc = String(st?.driveFolderId || '').trim()
    const cay = new Set(goc ? await lietKeCay(drive, goc) : [])
    const { tu, den } = mocNamVN(o.nam)
    const han = o.hanMs ?? 150_000
    const tran = o.tranTep ?? 50_000
    const tep: TepDrive[] = []
    let biCatTran = false
    let pageToken: string | undefined
    // Lọc năm TẠI CHỖ (gopTheoNam soát [tu, den) theo giờ VN), không đặt createdTime vào câu hỏi Drive: một chỗ duy nhất
    // quyết định tệp thuộc năm nào. Đọc hết tệp còn sống của tài khoản — cùng câu hỏi với phanTichNgoaiCayKengi (~40 giây
    // cho ~10 nghìn tệp). (05/12/2026 từng nghi Drive lọc createdTime trả thiếu — SAI: tệp vắng vì vừa bị xoá khỏi Drive.)
    do {
        if (Date.now() - batDau > han || tep.length >= tran) { biCatTran = true; break }
        const r = await drive.files.list({
            q: `'me' in owners and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
            fields: 'nextPageToken, files(id, name, size, mimeType, parents, createdTime)',
            pageSize: 1000, pageToken,
        }, { timeout: 60_000 })
        tep.push(...(r.data?.files || []))
        pageToken = r.data?.nextPageToken || undefined
    } while (pageToken)
    const gop = gopTheoNam(tep, { tu, den, chi, cay, boQua: new Set(o.boQua || []) })
    if (coTen) await chayTung(gop.thuMuc.slice(0, 300), 5, async n => { n.ten = await tenThuMucDrive(drive, n.id) })
    return { ...gop, nam: o.nam, chi, tu, den, biCatTran, ms: Date.now() - batDau }
}

/** Xem trước — CHỈ ĐỌC. */
export async function lietKeTheoNam(storePrisma: any, o: TuyChon): Promise<DocTheoNam | { loi: string }> {
    const kn = await moDrive(storePrisma, o.ketNoi)
    if ('loi' in kn) return kn
    return docTheoNam(kn.drive, storePrisma, o, true)
}

/** Một tệp vào thùng rác; Google bảo chậm lại (429 / 403 rateLimit / 5xx) thì đợi rồi thử lại tối đa 3 lần. */
async function boMot(drive: any, id: string): Promise<'ok' | string> {
    for (let lan = 0; ; lan++) {
        try {
            await drive.files.update({ fileId: id, requestBody: { trashed: true }, fields: 'id' }, { timeout: 30_000 })
            return 'ok'
        } catch (e: any) {
            const ma = Number(e?.code || e?.response?.status) || 0
            const lyDo = String(e?.errors?.[0]?.reason || e?.response?.data?.error?.errors?.[0]?.reason || '')
            const thuLai = ma === 429 || ma >= 500 || (ma === 403 && /rateLimit/i.test(lyDo))
            if (!thuLai || lan >= 3) return moTaLoiGoogle(e)
            await new Promise(r => setTimeout(r, 1000 * 2 ** lan))
        }
    }
}

export type KetQuaBo = {
    daBo: NhomDungLuong
    soLoi: number
    /** tối đa 50 tệp lỗi đầu, kèm tên tệp. (KHÔNG đặt tên `loi`: `loi` là lời TỪ CHỐI của cả lượt — bên gọi soát `kq.loi`) */
    tepLoi: { id: string; ten: string | null; loi: string }[]
    conLai: number
    dungSom: 'het-gio' | 'loi-lien-tiep' | null
    ms: number
}

/**
 * Cho vào thùng rác đúng phần xem trước — đọc lại danh sách NGAY lúc chạy, `xacNhan` phải khớp từng tệp từng byte.
 * Danh sách đọc dở (quá trần / quá giờ) ⇒ từ chối, không bỏ nửa vời theo phần đọc được. 20 lỗi liền ⇒ dừng.
 */
export async function boVaoThungRacTheoNam(storePrisma: any, o: TuyChon & { xacNhan: string }): Promise<KetQuaBo | { loi: string; xacNhanMoi?: string }> {
    const batDau = Date.now()
    const kn = await moDrive(storePrisma, o.ketNoi)
    if ('loi' in kn) return kn
    const ds = await docTheoNam(kn.drive, storePrisma, { ...o, hanMs: 150_000 }, false)
    if ('loi' in ds) return ds
    if (ds.biCatTran) return { loi: 'Danh sách quá dài, đọc chưa hết — không bỏ theo phần đọc dở' }
    if (!o.xacNhan || o.xacNhan !== ds.xacNhan) {
        return { loi: `Danh sách đã khác lúc xem trước (${o.xacNhan || '—'} ≠ ${ds.xacNhan}) — xem lại rồi xác nhận lại`, xacNhanMoi: ds.xacNhan }
    }
    const han = o.hanMs ?? 600_000
    const daBo = rong()
    const tepLoi: KetQuaBo['tepLoi'] = []
    let soLoi = 0, lienTiep = 0
    let dungSom: KetQuaBo['dungSom'] = null
    await chayTung(ds.chon, 4, async f => {
        if (dungSom) return
        if (Date.now() - batDau > han) { dungSom = 'het-gio'; return }
        const kq = await boMot(kn.drive, f.id)
        if (kq === 'ok') { them(daBo, Number(f.size) || 0); lienTiep = 0; return }
        soLoi++
        if (tepLoi.length < 50) tepLoi.push({ id: f.id, ten: f.name ? String(f.name).slice(0, 80) : null, loi: kq })
        if (++lienTiep >= 20) dungSom = 'loi-lien-tiep'
    })
    return { daBo, soLoi, tepLoi, conLai: ds.seBo.soTep - daBo.soTep, dungSom, ms: Date.now() - batDau }
}
