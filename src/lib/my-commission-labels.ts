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
  orderTotal: "ยอดคำสั่งซื้อ / 订单金额",
  noRate: "ยังไม่ได้กำหนดสัดส่วน / 未设比例",
  empty: "ยังไม่มีรายการ / 暂无记录",
  loading: "กำลังโหลด / 加载中",
  denied: "ไม่มีสิทธิ์เข้าถึง / 没有权限",
  error: "โหลดไม่สำเร็จ กรุณาลองใหม่ / 加载失败，请重试",
  deleted: "คำสั่งซื้อถูกลบแล้ว / 订单已删除",
} as const;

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
