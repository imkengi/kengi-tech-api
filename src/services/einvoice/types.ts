// E-Invoice Provider Interface & Types
import type { DaiKyHieu } from '../../lib/kyHieuHoaDon'

export interface EInvoiceData {
    // Seller info
    sellerTaxCode: string
    sellerName: string
    sellerAddress?: string

    // Buyer info
    buyerName: string
    buyerTaxCode?: string
    /** Tên ĐƠN VỊ mua (khác họ tên người mua) — hồ sơ khách có thì VNPT ghi vào `Ten`;
     *  trống thì giữ cách cũ: có MST là `Ten` = buyerName. (09/10/2026) */
    buyerCompanyName?: string
    buyerAddress?: string
    buyerPhone?: string
    buyerEmail?: string
    /** CCCD/CMND người mua — HĐ cá nhân (TT78 <CCCDan>). Shopee VN trả qua national_id.
     *  Ghép lại từ bản đang chạy trên prod 21/08 — cây này ra đời trước nên thiếu. */
    buyerIdNo?: string

    // Invoice details
    templateId?: string
    serialNo?: string
    paymentMethod?: string  // TM, CK, TM/CK
    currencyCode?: string   // VND

    // Items
    items: EInvoiceItem[]

    // Totals
    subtotal: number
    vatRate: number         // 0, 5, 8, 10
    vatAmount: number
    total: number
    totalInWords?: string   // Bằng chữ

    // References
    transactionId: string
    receiptNumber: string
    /** Lúc có phiếu bán (tờ điều chỉnh, thay thế: lúc có hoá đơn gốc). Có từ năm trước thì hỏi VNPT trước khi gửi, xem VnptProvider.daGuiNamTruoc. */
    coTuLuc?: Date | string | null
}

export interface EInvoiceItem {
    name: string
    unit: string
    quantity: number
    unitPrice: number
    amount: number          // quantity * unitPrice
    vatRate?: number
    vatAmount?: number
    discount?: number
}

export interface IssueResult {
    success: boolean
    invoiceNumber?: string
    /** Ký hiệu ĐÃ GỬI (hoặc của tờ tra lại được), để ghi vào sổ. */
    invoiceSymbol?: string
    lookupCode?: string
    pdfUrl?: string
    xmlData?: string
    errorMessage?: string
    /** Hỏng vì nhà cung cấp KHÔNG TRẢ LỜI trong hạn (không phải họ từ chối) — lượt tự xuất đêm đếm để dừng sớm. */
    quaHan?: boolean
    /**
     * Nhà cung cấp ĐÃ có tờ này, thường đã cấp số, nhưng chưa phát hành xong (chưa có mã cơ quan thuế, hoặc hỏng lúc ký): khách chưa dùng được.
     * `success` là false mà vẫn kèm số, ký hiệu, mã đã có: sổ ghi lỗi nhưng GIỮ số để lần sau hỏi lại đúng tờ, không gửi thêm tờ nữa.
     */
    chuaPhatHanhXong?: boolean
    /** Năm trong ký hiệu khác năm của ngày lập ⇒ CHƯA gửi gì (lib/kyHieuHoaDon). Lỗi cấu hình, phiếu nào cũng vậy: đừng ghi thành phiếu xuất lỗi. */
    kyHieuSaiNam?: boolean
}

export interface CancelResult {
    success: boolean
    errorMessage?: string
}

export interface ConnectionTestResult {
    success: boolean
    message: string
    providerInfo?: string
    /** Các dải ký hiệu đã mở. null = hỏi rồi mà không đọc được câu trả lời (khác với mảng rỗng: chưa mở dải nào). Bỏ trống = nhà cung cấp này không liệt kê. */
    daiKyHieu?: DaiKyHieu[] | null
    /** Nhà cung cấp còn dải chưa liệt kê hết ở `daiKyHieu`. */
    daiChuaHet?: boolean
}

export interface EInvoiceProviderConfig {
    apiUrl: string
    apiKey: string
    apiSecret: string
    taxCode: string
    templateId?: string
    serialNo?: string
    extra?: string // JSON
}

export interface IEInvoiceProvider {
    name: string
    testConnection(config: EInvoiceProviderConfig): Promise<ConnectionTestResult>
    issueInvoice(config: EInvoiceProviderConfig, data: EInvoiceData): Promise<IssueResult>
    cancelInvoice(config: EInvoiceProviderConfig, invoiceNumber: string, reason: string): Promise<CancelResult>
}
