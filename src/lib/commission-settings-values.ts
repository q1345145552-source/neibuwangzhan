export const COMMISSION_PERCENT_ERROR = "比例要填 0 到 100 之间的数字，最多两位小数";
export const COMMISSION_EXCHANGE_ERROR = "汇率要填大于 0、不超过 1000 的数字，最多四位小数";

/** 先校验原始文本，再按十进制位拼成整数，避免浮点运算和空白被当成 0。 */
export function parseCommissionUnits(value: unknown, decimals: number, max: number): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const raw = String(value);
  if (!new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`).test(raw)) return undefined;
  const [whole, fraction = ""] = raw.split(".");
  const units = Number(whole + fraction.padEnd(decimals, "0"));
  return Number.isSafeInteger(units) && units <= max ? units : undefined;
}

export function formatCommissionUnits(units: number, decimals: number): string {
  const digits = String(units).padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : "");
}

export function commissionRateLabel(rate: number | null, parent?: number | null): string {
  if (rate === null) {
    if (parent !== undefined) return parent === null ? "用业务线比例（未设置）" : `用业务线比例 ${formatCommissionUnits(parent, 2)}${parent === 0 ? "（不返佣）" : ""}`;
    return "未设置";
  }
  return rate === 0 ? "不返佣" : `${formatCommissionUnits(rate, 2)}%`;
}

export interface CommissionSettings {
  businessLines: { id: number; name: string; rate: number | null; subServices: { key: string; label: string; rate: number | null }[] }[];
  monthlyRates: { month: string; rate: number }[];
  participants: { id: number; name: string; role: string; status: string; enabled: boolean }[];
}
