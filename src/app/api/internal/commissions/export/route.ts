import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { CommissionInputError, commissionQuery, readCommissionOverview } from "@/lib/commission-overview";
import { toThaiTime } from "@/lib/time";
import * as XLSX from "xlsx";

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "只有管理员可以导出返佣" }, { status: 403 });
  try {
    const { month, employeeId } = commissionQuery(req.nextUrl.searchParams);
    const data = readCommissionOverview(month, employeeId), wb = XLSX.utils.book_new();
    const summary = [
      ["月份", month, "每月汇率（1 CNY = THB）", data.exchange_rate_units === null ? "本月汇率未设置，人民币返佣暂时无法换成泰铢" : data.exchange_rate_units / 10000],
      ["姓名", "笔数（流水）", "人民币返佣合计 (CNY)", "泰铢返佣合计 (THB)", "人民币折泰铢 (THB)"],
      ...data.summary.map(s => [s.employee_name, s.count, s.cny_cents / 100, s.thb_cents / 100, s.converted_thb_cents === null ? "未设置汇率" : s.converted_thb_cents / 100]),
      ["合计", data.details.length, data.summary.reduce((a, s) => a + s.cny_cents, 0) / 100, data.summary.reduce((a, s) => a + s.thb_cents, 0) / 100, data.exchange_rate_units === null ? "未设置汇率" : data.summary.reduce((a, s) => a + (s.converted_thb_cents ?? 0), 0) / 100],
    ];
    const detail = [["订单号", "客户", "业务线", "子服务", "拿返佣的人", "币种", "实收", "比例（%）", "返佣金额", "成交时间（曼谷）", "类型", "计入月份", "记账时间（曼谷）", "调整历史（操作人 / 时间 / 原因 / 人员 / 金额）"],
      ...data.details.map(d => [d.order_id, d.customer_name, d.business_type_name, d.sub_service_name, d.employee_name, d.currency, d.received_cents / 100, d.rate_units === null ? "" : d.rate_units / 100,
        d.commission_cents / 100, toThaiTime(d.deal_at), d.record_type, d.month, toThaiTime(d.created_at),
        d.history.map(h => `${h.actor} / ${toThaiTime(h.created_at)} / ${h.reason} / ${h.employee_name} / ${(h.commission_cents / 100).toFixed(2)} ${d.currency}`).join("\n")])];
    for (const [name, rows] of [["汇总", summary], ["明细", detail]] as const) {
      const ws = XLSX.utils.aoa_to_sheet(rows);
      ws["!cols"] = name === "汇总" ? [24, 18, 30, 30, 60].map(wch => ({ wch })) : [24, 24, 20, 24, 20, 12, 18, 16, 18, 24, 18, 16, 24, 85].map(wch => ({ wch }));
      ws["!autofilter"] = { ref: XLSX.utils.encode_range({ r: name === "汇总" ? 1 : 0, c: 0 }, { r: rows.length - 1, c: name === "汇总" ? 4 : 13 }) };
      for (const [address, cell] of Object.entries(ws)) {
        if (address.startsWith("!") || !cell || typeof cell !== "object" || !("t" in cell) || cell.t !== "n") continue;
        const { r, c } = XLSX.utils.decode_cell(address);
        cell.z = name === "汇总" && c === 1 ? "0" : name === "汇总" && r === 0 ? "0.0000" : "#,##0.00;[Red](#,##0.00);0.00";
      }
      XLSX.utils.book_append_sheet(wb, ws, name);
    }
    return new NextResponse(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), { headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="commissions-${month}.xlsx"`, "Cache-Control": "no-store",
    } });
  } catch (error) {
    if (error instanceof CommissionInputError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("[commissions] 导出失败", error);
    return NextResponse.json({ error: "导出失败，请重试" }, { status: 500 });
  }
}
