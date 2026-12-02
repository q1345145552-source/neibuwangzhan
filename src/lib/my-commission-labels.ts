export const myCommissionLabels = {
  title: "ค่าคอมมิชชั่นของฉัน / 我的返佣",
  closed: "ปิดการขายแล้ว / 已成交",
  estimated: "ค่าคอมมิชชั่นที่คาดว่าจะได้รับ / 预计返佣",
  included: "รวมในสลิปเงินเดือนแล้ว / 已进工资单",
  waiting: "รอรวมในสลิปเงินเดือน / 待进工资单",
  exchange: "รอกำหนดอัตราแลกเปลี่ยน / 待设汇率",
  unpaid: "ยังเก็บเงินไม่ครบ / 还没收齐款",
  received: "เก็บแล้ว / 已收",
  disabled: "คุณยังไม่ได้เข้าร่วมระบบค่าคอมมิชชั่น กรุณาติดต่อหัวหน้า / 你还没有参与返佣，请联系老板",
  order: "เลขที่คำสั่งซื้อ / 订单号",
  customer: "ลูกค้า / 客户",
  business: "สายธุรกิจ / 业务线",
  currency: "สกุลเงิน / 币种",
  amount: "จำนวนเงิน / 金额",
  type: "ประเภท / 类型",
  status: "สถานะ / 状态",
  total: "ยอดรวมประจำเดือน / 月合计",
  thisMonth: "ค่าคอมมิชชั่นเดือนนี้ / 本月返佣",
  receivable: "ยอดที่ต้องเก็บ / 应收",
  orderTotal: "ยอดคำสั่งซื้อ / 订单金额",
  noRate: "ยังไม่ได้กำหนดสัดส่วน / 未设比例",
  empty: "ยังไม่มีรายการ / 暂无记录",
  loading: "กำลังโหลด / 加载中",
  denied: "ไม่มีสิทธิ์เข้าถึง / 没有权限",
  error: "โหลดไม่สำเร็จ กรุณาลองใหม่ / 加载失败，请重试",
  deleted: "คำสั่งซื้อถูกลบแล้ว / 订单已删除",
  payments: "ประวัติการชำระเงิน / 付款记录",
  noReceipts: "ยังไม่มีการบันทึกการชำระเงิน / 还没录收款",
  pendingReceipts: "มีรายการรอหัวหน้าตรวจสอบ / 有收款等老板核对",
  partialReceipts: "ตรวจสอบแล้วแต่ยังเก็บเงินไม่ครบ / 已核对但还没收齐",
  storefrontUnpaid: "ลูกค้ายังไม่ได้ชำระเงินในระบบ / 网站单客户还没付款",
  recordedAt: "เวลาบันทึก / 录入时间",
  recordedBy: "ผู้บันทึก / 录入人",
  verifiedAt: "เวลาตรวจสอบ / 核对时间",
  notVerified: "ยังไม่ได้ตรวจสอบ / 尚未核对",
  unknown: "ไม่มีข้อมูล / 暂无信息",
  pendingReceipt: "รอตรวจสอบ / 待核对",
  arrived: "ได้รับเงินแล้ว / 已到账",
  notArrived: "ยังไม่ได้รับเงิน / 未到账",
  billTotal: "ยอดบิลก่อนส่วนลด / 账单金额",
  discount: "ส่วนลด / 折扣",
  net: "ยอดสุทธิหลังหักส่วนลด / 折后应付",
  billingStatus: "สถานะการชำระเงินในระบบ / 网站付款状态",
  billPaid: "ชำระเงินแล้ว / 已付款",
  billUnpaid: "ยังไม่ได้ชำระเงิน / 未付款",
  dealAt: "เวลาปิดการขาย / 成交时间",
  dealReceipt: "เวลาบันทึกรายการนี้ตรงกับเวลาปิดการขาย / 本笔录入时间对应成交时间",
  dealTimeRule: "ใช้เวลาบันทึกรายการที่ทำให้เก็บเงินครบ / 取收齐款那笔收款的录入时间",
  storefrontDealTime: "เวลาที่ระบบค่าคอมมิชชั่นตรวจพบว่าชำระเงินแล้วครั้งแรก / 返佣模块首次检查到已付款的时间",
} as const;

export function myCommissionReceiptStatus(value: string): string {
  return value === "paid" ? myCommissionLabels.arrived : value === "未到账" ? myCommissionLabels.notArrived
    : value === "待核对" ? myCommissionLabels.pendingReceipt : myCommissionLabels.unknown;
}
export function myCommissionPaymentState(value: import("./my-commissions").MyCommissionPaymentState): string {
  return ({ none: myCommissionLabels.noReceipts, pending: myCommissionLabels.pendingReceipts,
    partial: myCommissionLabels.partialReceipts, storefront_unpaid: myCommissionLabels.storefrontUnpaid })[value];
}

export function myCommissionType(value: string): string {
  return ({ "返佣": "ค่าคอมมิชชั่น / 返佣", "扣回": "เรียกคืน / 扣回", "补回": "คืนค่าคอมมิชชั่น / 补回", "手动调整": "ปรับด้วยตนเอง / 手动调整" })[value] ?? value;
}
export function myCommissionStatus(value: string): string {
  const month = /^已进(\d{4}-\d{2})工资单$/.exec(value)?.[1];
  return month ? `${myCommissionLabels.included} · ${month}` : value === "待设汇率" ? myCommissionLabels.exchange : myCommissionLabels.waiting;
}
export function myCommissionCurrency(value: "CNY" | "THB"): string {
  return value === "CNY" ? "หยวน / 人民币 · CNY" : "บาท / 泰铢 · THB";
}

export function myCommissionBusiness(value: string): string {
  const thai: Record<string, string> = {
    "公司注册": "จดทะเบียนบริษัท", "商标": "เครื่องหมายการค้า", "FDA认证": "การรับรอง อย.",
    "TISI": "การรับรอง มอก.", "DLD": "กรมปศุสัตว์", "清关": "พิธีการศุลกากร",
    "地址认证": "การรับรองที่อยู่", "Mall开店": "เปิดร้านค้าออนไลน์", "NBTC": "การรับรอง กสทช.",
    "工作签证": "วีซ่าทำงาน", "社保开户": "ขึ้นทะเบียนประกันสังคม", "待分类": "รอจัดประเภท",
  };
  return `${thai[value] ?? "สายธุรกิจ"} / ${value}`;
}
