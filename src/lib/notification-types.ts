import { BOSS_SUBMISSION_TYPES, bossSubmissionHref, type BossSubmissionCategory } from "./boss-submission-types";
export { announcementFeedbackHref, isAnnouncementRetellFeedback } from "./announcement-feedback";

// 通用消息类型，老板提交提醒由独立 related_type 识别。
// 复述打回/提交沿用「老板通知」，因此列表和未读角标都由现有筛选覆盖，不增删旧类型。
export const MESSAGE_CENTER_TYPES = ["工单指派", "工单完成", "待办指派", "待办完成", "规则更新", "老板通知", "problem_assigned", "problem_followup", "problem_accepted", "problem_rejected", "日报提醒", "日报风险", "会议提醒"] as const;

export const NOTIFICATION_CATEGORIES = ["工单", "待办", "问题", "老板通知", "请假/补签", "日报", "会议", "工资/提现", "客户站/订单", "其他"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];
export const NOTIFICATION_TABS = ["全部", ...NOTIFICATION_CATEGORIES] as const;
export type NotificationTab = (typeof NOTIFICATION_TABS)[number];

/** 按业务关联识别空类型提醒，员工提交也归入对应业务。 */
export function notificationCategory(notice: { type: string; related_type: string; related_id: string }): NotificationCategory {
  if (notice.related_type === "boss_submission") {
    const categories: Record<string, NotificationCategory> = {
      leave: "请假/补签", attendance: "请假/补签", notice: "老板通知", report: "日报",
      meeting: "会议", todo: "待办", problem: "问题", withdrawal: "工资/提现",
    };
    return categories[notice.related_id.split(":")[0]] || "其他";
  }
  if (notice.related_type === "order") return "客户站/订单";
  if (notice.type === "老板通知" || notice.related_type === "boss_supervision") return "老板通知";
  if (["工单指派", "工单完成", "issue_assigned"].includes(notice.type) || ["issue", "issue_update"].includes(notice.related_type)) return "工单";
  if (["待办指派", "待办完成"].includes(notice.type) || notice.related_type === "todo") return "待办";
  if (notice.type.startsWith("problem_") || notice.related_type === "problem") return "问题";
  if (["leave", "leave_review", "attendance", "attendance_review"].includes(notice.related_type) || ["leave_requested", "leave_overdue"].includes(notice.type)) return "请假/补签";
  if (notice.type.startsWith("日报") || ["work_report", "work_report_return"].includes(notice.related_type)) return "日报";
  if (notice.type === "会议提醒" || ["meeting", "meeting_reflection_review"].includes(notice.related_type)) return "会议";
  if (notice.type === "payslip" || ["payslip", "payslip_rejected", "payslip_paid", "withdrawal", "withdrawal_review"].includes(notice.related_type)) return "工资/提现";
  return "其他";
}

export const ISSUE_CHANGE_TITLES = ["工单负责人已变更", "工单状态已变更", "工单负责人和状态已变更"] as const;
export function isIssueChangeNotice(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "issue_update" && ISSUE_CHANGE_TITLES.some(title => title === notice.title);
}
export function issueNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isIssueChangeNotice(notice) && !["工单指派", "工单完成"].includes(notice.type)) return;
  const id = typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id)) ? notice.related_id : "invalid";
  return `/issues?open=${id}`;
}

// 审批反馈复用允许的空类型，以业务关联和标题识别，不改旧类型约束。
export const LEAVE_REVIEW_TITLES = ["请假审批通过", "请假审批驳回"] as const;
export function isLeaveReviewFeedback(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "leave_review" && LEAVE_REVIEW_TITLES.some(title => title === notice.title);
}
export function leaveReviewNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isLeaveReviewFeedback(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/internal/leave?leave=${notice.related_id}` : "/internal/leave?leave=invalid";
}

export const ATTENDANCE_REVIEW_TITLES = ["补签审批通过", "补签审批驳回"] as const;
export function isAttendanceReviewFeedback(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "attendance_review" && ATTENDANCE_REVIEW_TITLES.some(title => title === notice.title);
}
export function attendanceReviewNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isAttendanceReviewFeedback(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/internal?attendance_request=${notice.related_id}#attendance-requests` : "/internal?attendance_request=invalid#attendance-requests";
}

export const MEETING_REFLECTION_REVIEW_TITLE = "会议心得退回";
export function isMeetingReflectionReview(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "meeting_reflection_review" && notice.title === MEETING_REFLECTION_REVIEW_TITLE;
}
export function meetingReflectionReviewHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isMeetingReflectionReview(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/meetings?reflection=${notice.related_id}` : "/meetings?reflection=invalid";
}

export const WORK_REPORT_RETURN_TITLE = "日报退回";
export function isWorkReportNotice(notice: { type: string; related_type: string; title: string }): boolean {
  return (notice.type === "" && notice.related_type === "work_report_return" && notice.title === WORK_REPORT_RETURN_TITLE)
    || (notice.type === "日报点评" && notice.related_type === "work_report");
}
export function workReportNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isWorkReportNotice(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/work-reports?report=${notice.related_id}` : "/work-reports?report=invalid";
}

export const IDEA_REVIEW_TITLES = ["想法已采纳", "想法已拒绝"] as const;
export function isIdeaReviewFeedback(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "idea_review" && IDEA_REVIEW_TITLES.some(title => title === notice.title);
}
export function ideaReviewNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isIdeaReviewFeedback(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/ideas?idea=${notice.related_id}` : "/ideas?idea=invalid";
}

export const WITHDRAWAL_REVIEW_TITLES = ["积分提现审批通过", "积分提现审批驳回"] as const;
export function isWithdrawalReviewFeedback(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "withdrawal_review" && WITHDRAWAL_REVIEW_TITLES.some(title => title === notice.title);
}
export function withdrawalReviewNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isWithdrawalReviewFeedback(notice)) return;
  return typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id))
    ? `/customers?withdrawal_result=${notice.related_id}` : "/customers?withdrawal_result=invalid";
}

export const PAYSLIP_REJECTED_TITLE = "员工打回了工资单";
export const PAYSLIP_PAID_TITLE = "工资实际付款已确认";
export function isPayslipNotice(notice: { type: string; related_type: string; title: string }): boolean {
  return (notice.type === "" && notice.related_type === "payslip_rejected" && notice.title === PAYSLIP_REJECTED_TITLE)
    || (notice.type === "" && notice.related_type === "payslip_paid" && notice.title === PAYSLIP_PAID_TITLE)
    || (notice.type === "payslip" && notice.related_type === "payslip" && notice.title === "工资单待确认");
}
export function payslipNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (!isPayslipNotice(notice)) return;
  const id = typeof notice.related_id === "string" && /^[1-9]\d*$/.test(notice.related_id) && Number.isSafeInteger(Number(notice.related_id)) ? notice.related_id : "invalid";
  return notice.related_type === "payslip_rejected" ? `/internal/payslips?payslip=${id}` : `/internal?payslip=${id}#my-payslips`;
}

// 客户站同步来的订单提醒（src/lib/order-alerts.ts 写入）。10-03 老板定：客户站新单、待分类待领取、
// 客户交资料、客户申请取消都要提醒员工。表上类型约束里没有这几类，写入时 type 为空（不动约束），
// 所以按「related_type=order + 这几个标题」认出来，一起放进消息中心。
// 10-15 加：内部商城新单（原来对上业务线的不提醒）、回传客户站一直失败（只发管理员）。
// 10-16 加：上一步办完提醒下一步的人「轮到你了」。
// 10-16 再加：证书快到期（到期前 60、30 天）、步骤超时（超过流程设置里的预计天数）、收入未到账（老板核对为未到账，告诉录入人和负责人）。
export const CUSTOMER_SITE_ALERT_TITLES = ["客户站新订单", "待分类订单待领取", "客户提交了资料", "客户申请取消", "商城新订单", "客户站同步失败", "轮到你了", "证书快到期", "步骤超时", "超时已升级", "收入未到账"] as const;

// 老板监督复用空类型通知，按独立 related_type + 明确标题白名单识别，不改旧类型约束。
export const SUPERVISION_ALERT_TITLES = ["监督关键逾期", "监督每日汇总"] as const;
export function isSupervisionAlert(notice: { type: string; related_type: string; title: string }): boolean {
  return notice.type === "" && notice.related_type === "boss_supervision" && SUPERVISION_ALERT_TITLES.some(title => title === notice.title);
}

export function bossSubmissionNoticeHref(notice: { type: string; related_type: string; title: string; related_id: string }): string | undefined {
  if (notice.type !== "" || notice.related_type !== "boss_submission") return;
  const [category, id] = notice.related_id.split(":");
  if (!Object.hasOwn(BOSS_SUBMISSION_TYPES, category) || !/^\d+$/.test(id || "")) return;
  const key = category as BossSubmissionCategory;
  if (notice.title !== BOSS_SUBMISSION_TYPES[key].title) return;
  return bossSubmissionHref(key, id);
}

/** 消息中心的筛选条件：列表和侧栏未读角标共用，保证两边口径一致 */
export function messageCenterFilter(includeSupervision = true): { sql: string; params: string[] } {
  const types = MESSAGE_CENTER_TYPES.map(() => "?").join(",");
  const titles = CUSTOMER_SITE_ALERT_TITLES.map(() => "?").join(",");
  return {
    sql: `(type IN (${types}) OR (type = '' AND related_type = 'order' AND title IN (${titles})) OR (type = '' AND related_type = 'leave_review' AND title IN (${LEAVE_REVIEW_TITLES.map(() => "?").join(",")})) OR (type = '' AND related_type = 'attendance_review' AND title IN (${ATTENDANCE_REVIEW_TITLES.map(() => "?").join(",")})) OR (type = '' AND related_type = 'meeting_reflection_review' AND title = ?) OR (type = '' AND related_type = 'work_report_return' AND title = ?) OR (type = '日报点评' AND related_type = 'work_report') OR (type = '' AND related_type = 'idea_review' AND title IN (${IDEA_REVIEW_TITLES.map(() => "?").join(",")})) OR (type = '' AND related_type = 'withdrawal_review' AND title IN (${WITHDRAWAL_REVIEW_TITLES.map(() => "?").join(",")})) OR (type = '' AND related_type = 'payslip_rejected' AND title = ?) OR (type = '' AND related_type = 'payslip_paid' AND title = ?) OR (type = '' AND related_type = 'issue_update' AND title IN (${ISSUE_CHANGE_TITLES.map(() => "?").join(",")})) OR (type = 'payslip' AND related_type = 'payslip' AND title = '工资单待确认') ${includeSupervision ? `OR (type = '' AND related_type = 'boss_supervision' AND title IN (${SUPERVISION_ALERT_TITLES.map(() => "?").join(",")})) OR (type = '' AND related_type = 'boss_submission' AND title IN (${Object.values(BOSS_SUBMISSION_TYPES).map(() => "?").join(",")}))` : ""})`,
    params: [...MESSAGE_CENTER_TYPES, ...CUSTOMER_SITE_ALERT_TITLES, ...LEAVE_REVIEW_TITLES, ...ATTENDANCE_REVIEW_TITLES, MEETING_REFLECTION_REVIEW_TITLE, WORK_REPORT_RETURN_TITLE, ...IDEA_REVIEW_TITLES, ...WITHDRAWAL_REVIEW_TITLES, PAYSLIP_REJECTED_TITLE, PAYSLIP_PAID_TITLE, ...ISSUE_CHANGE_TITLES, ...(includeSupervision ? [...SUPERVISION_ALERT_TITLES, ...Object.values(BOSS_SUBMISSION_TYPES).map(type => type.title)] : [])],
  };
}
