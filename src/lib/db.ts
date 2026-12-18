import { ensureCompanyArchiveSchema } from "./company-archive-schema";
import { ensureWorkspaceSchema } from "./workspace-schema";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import { initializeSyncSchema } from "./sync-schema";
import { ensureAccessSchema } from "./access-schema";
import { ensureWorkflowSchema } from "./workflow-schema";
import { ensureCustomerKitSchema } from "./customer-kit-schema";
import { ensureAgentSchema } from "./agent-schema";
import { ensureCommissionPayslipSchema } from "./commission-payslip-schema";
import { ensureCommissionSettingsSchema } from "./commission-settings-schema";
import { ensureRecurringTasksSchema } from "./recurring-tasks-schema";
import { ensureRecurringTaskCompletionsSchema } from "./recurring-task-completions-schema";
import { ensureCommissionSchema } from "./commission-schema";
import { ensureCommissionAdjustmentSchema } from "./commission-adjustment-schema";
import { ensureCommissionOverviewSchema } from "./commission-overview-schema";
import { ensureCommissionReceiptReviewSchema } from "./commission-receipt-review-schema";
import { ensureLineSchema } from "./line";
import { ensureReceivablesSchema } from "./receivables-schema";
import { ensureShopeeAftercareSchema } from "./shopee-aftercare-schema";
import { ensureBossSubmissionSchema } from "./boss-submissions";
import { ensureTodoSourceSchema } from "./todo-source-schema";
import { ensureLeavePaySchema } from "./leave-pay-schema";
import { expandLegacyCheck } from "./legacy-check-schema";
import { commercePilotEnabled, ensureCommerceSchema } from "./commerce-schema";
import { companyRegistrationSteps, tisiSteps, type StepTemplate } from "./business-steps";

import { databasePath } from "./runtime-config.cjs";
import { openChecked } from "./database-policy.cjs";

let db: Database.Database;

export function getDb(): Database.Database {
  if (!db) {
    // Validate the source read-only before opening a writable connection. A failed call
    // leaves no cached handle; repeated calls face the same missing/empty/identity guard.
    const database = openChecked(databasePath, "internal", process.env.ALLOW_EMPTY_DB === "1" || process.env.NODE_ENV === "test");
    try {
      database.pragma("journal_mode = DELETE");
      database.pragma("foreign_keys = ON");
      initTables(database);
      ensureShopeeAftercareSchema(database);
      ensureBossSubmissionSchema(database);
      ensureTodoSourceSchema(database);
      seedData(database);
      migrateInfluencersCheck(database);
      migrateEmployeeStatusCheck(database);
      ensureAccessSchema(database);
      ensureWorkspaceSchema(database);
      ensureCompanyArchiveSchema(database);
      ensureWorkflowSchema(database);
      ensureCustomerKitSchema(database);
      ensureAgentSchema(database);
      ensureCommissionSettingsSchema(database);
      ensureRecurringTasksSchema(database);
      ensureRecurringTaskCompletionsSchema(database);
      ensureCommissionSchema(database);
      ensureCommissionAdjustmentSchema(database);
      ensureCommissionOverviewSchema(database);
      ensureCommissionReceiptReviewSchema(database);
      ensureCommissionPayslipSchema(database);
      ensureLineSchema(database);
      ensureReceivablesSchema(database);
      if (commercePilotEnabled()) ensureCommerceSchema(database);
    } catch (error) {
      database.close();
      throw error;
    }

    db = database;
  }
  return db;
}

// 共享状态列表 — 所有建表/迁移统一使用此常量
const INFLUENCER_STATUS_LIST = "'待提交','待评估','已评估','已推荐给老板','不推荐','已联系','签约中','已签约','品牌孵化中','已完成','已停止','已入池','不签约'";

// influencers_new 的列顺序（迁移时按名字逐列搬运，不依赖顺序）
const INFLUENCER_COLUMNS = [
  "id", "name", "tiktok_link", "category", "contact", "contact_phone", "line_id",
  "monthly_gmv", "live_stream_ratio", "contact_time", "reply_status", "followers",
  "avg_views", "gmv_range", "notes", "status", "created_by", "created_at",
  "updated_at", "phase", "discovery_task_id", "code",
] as const;

const INFLUENCER_REPLY_STATUSES = ["待联系", "已联系", "已回复", "未回复", "不回复"];

/**
 * 运行时迁移：让 influencers 表的 CHECK 约束跟上 INFLUENCER_STATUS_LIST。
 *
 * 两个已修的坑：
 * 1. 触发条件原本硬编码判断 '待提交' / '不签约' 两个字符串，以后往状态列表里加新状态
 *    不会触发重建 → 新状态被旧 CHECK 拒绝，接口直接 500。现在改成比对完整列表。
 * 2. 搬运数据原本用 `INSERT INTO influencers_new SELECT * FROM influencers`，
 *    依赖两张表的列顺序完全一致。实测线上表的 code 在第 6 位、新表在最后一位，
 *    一旦触发会有 17 个字段整体错位（达人编号写进电话字段…）。
 *    现在改成显式列名，并且只搬两张表都有的列。
 */
let influencersCheckMigrated = false;
function migrateInfluencersCheck(database: Database.Database) {
  if (influencersCheckMigrated) return;
  influencersCheckMigrated = true;
  try {
    const oldSql = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='influencers'"
    ).get() as { sql: string } | undefined;
    if (!oldSql) return;

    // 逐个比对状态列表里的每个值是否都出现在现有 CHECK 里
    const wanted = INFLUENCER_STATUS_LIST.split(",").map(s => s.trim().replace(/^'|'$/g, ""));
    const missing = wanted.filter(s => !oldSql.sql.includes(`'${s}'`));
    if (missing.length === 0) return;

    // 只搬运两张表都存在的列，避免 SELECT * 的列顺序错位
    const existingCols = (database.prepare("PRAGMA table_info(influencers)").all() as { name: string }[])
      .map(c => c.name);
    const sharedCols = INFLUENCER_COLUMNS.filter(c => existingCols.includes(c));
    const colList = sharedCols.join(", ");

    const replyList = INFLUENCER_REPLY_STATUSES.map(s => `'${s}'`).join(",");

    database.pragma("foreign_keys = OFF");
    try {
      database.exec(`
        DROP TABLE IF EXISTS influencers_new;
        CREATE TABLE influencers_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL, tiktok_link TEXT DEFAULT '', category TEXT DEFAULT '',
          contact TEXT DEFAULT '', contact_phone TEXT DEFAULT '', line_id TEXT DEFAULT '',
          monthly_gmv TEXT DEFAULT '', live_stream_ratio TEXT DEFAULT '',
          contact_time TEXT DEFAULT '',
          reply_status TEXT DEFAULT '待联系' CHECK(reply_status IN (${replyList})),
          followers TEXT DEFAULT '', avg_views TEXT DEFAULT '', gmv_range TEXT DEFAULT '',
          notes TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT '待评估' CHECK(status IN (${INFLUENCER_STATUS_LIST})),
          created_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now')),
          phase TEXT NOT NULL DEFAULT 'discovery' CHECK(phase IN ('discovery','completed_discovery','contract','completed_contract','incubation','completed_incubation')),
          discovery_task_id INTEGER REFERENCES discovery_tasks(id),
          code TEXT DEFAULT ''
        );
        -- 先清洗脏数据，确保符合 CHECK 约束
        UPDATE influencers SET status = '待评估' WHERE status NOT IN (${INFLUENCER_STATUS_LIST}) OR status IS NULL OR status = '';
        UPDATE influencers SET reply_status = '待联系' WHERE reply_status NOT IN (${replyList}) OR reply_status IS NULL OR reply_status = '';
        INSERT INTO influencers_new (${colList}) SELECT ${colList} FROM influencers;
        DROP TABLE influencers;
        ALTER TABLE influencers_new RENAME TO influencers;
        CREATE INDEX IF NOT EXISTS idx_influencers_status ON influencers(status);
        CREATE INDEX IF NOT EXISTS idx_influencers_phase ON influencers(phase);
      `);
      console.log(`[DB] influencers CHECK 已更新（新增状态: ${missing.join("/")}），搬运 ${sharedCols.length} 列`);
    } finally {
      // 无论成功失败都要恢复外键，否则整个进程后续都跑在无外键保护状态
      database.pragma("foreign_keys = ON");
    }
  } catch (e) {
    console.error("[DB] influencers 迁移失败:", e);
  }
}

// 员工状态白名单（与 enums.ts 保持一致）
const EMPLOYEE_STATUS_LIST = "'在职','离职','试用期','待离职','停薪留职'";

// 离职交接清单默认事项（标记离职时逐项打勾）
export const RESIGNATION_HANDOVER_ITEMS = ["归还工牌", "交接客户", "工作内容交接", "结清工资"] as const;

// 入职资料清单默认事项
export const ONBOARDING_DOC_ITEMS = ["身份证复印件", "学历证书", "银行卡复印件", "体检报告"] as const;

// 员工表迁移时按名字逐列搬运（不依赖物理列顺序），新列 resignation_date/reason 也在此列
const EMPLOYEE_COLUMNS = [
  "id", "name", "email", "role", "password", "must_change_password", "auth_version",
  "failed_login_attempts", "locked_until", "status", "avatar", "chat_background",
  "base_salary", "diligence_bonus", "skill_allowance", "hire_date", "gender", "birth_date",
  "phone", "address", "id_number", "department", "position", "contract_term",
  "bank_name", "bank_account", "emergency_name", "emergency_phone", "emergency_relation",
  "education", "skills", "notes", "bazi", "fortune", "passport_number",
  "social_security_number", "tax_number", "work_permit_number", "work_permit_expiry",
  "visa_expiry", "resignation_date", "resignation_reason", "created_at",
] as const;

/**
 * 运行时迁移：让 employees 表的 status CHECK 跟上新状态（试用期/待离职/停薪留职）。
 * employees 被 commerce / customer-bridge / access-schema 等多张表引用，不能用
 * expandLegacyCheck（它遇到入向外键会拒绝），这里参照 migrateInfluencersCheck：
 * foreign_keys=OFF 下整表重建，按显式列名搬运，不依赖列顺序。
 */
let employeeStatusMigrated = false;
function migrateEmployeeStatusCheck(database: Database.Database) {
  if (employeeStatusMigrated) return;
  employeeStatusMigrated = true;
  try {
    const oldSql = (database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='employees'"
    ).get() as { sql: string } | undefined)?.sql;
    if (!oldSql) return;

    const wanted = ["试用期", "待离职", "停薪留职"];
    const missing = wanted.filter((s) => !oldSql.includes(`'${s}'`));
    if (missing.length === 0) return;

    const existingCols = (database.prepare("PRAGMA table_info(employees)").all() as { name: string }[])
      .map((c) => c.name);
    const sharedCols = EMPLOYEE_COLUMNS.filter((c) => existingCols.includes(c));
    const colList = sharedCols.join(", ");

    database.pragma("foreign_keys = OFF");
    try {
      database.exec(`
        DROP TABLE IF EXISTS employees_status_new;
        CREATE TABLE employees_status_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT DEFAULT '',
          role TEXT DEFAULT 'employee' CHECK(role IN ('admin','employee','client')),
          password TEXT DEFAULT '',
          must_change_password INTEGER NOT NULL DEFAULT 0,
          auth_version INTEGER NOT NULL DEFAULT 0,
          failed_login_attempts INTEGER NOT NULL DEFAULT 0,
          locked_until INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT '在职' CHECK(status IN (${EMPLOYEE_STATUS_LIST})),
          avatar TEXT DEFAULT '',
          chat_background TEXT DEFAULT '',
          base_salary REAL DEFAULT 0,
          diligence_bonus REAL,
          skill_allowance REAL DEFAULT 0,
          hire_date TEXT DEFAULT '',
          gender TEXT DEFAULT '',
          birth_date TEXT DEFAULT '',
          phone TEXT DEFAULT '',
          address TEXT DEFAULT '',
          id_number TEXT DEFAULT '',
          department TEXT DEFAULT '',
          position TEXT DEFAULT '',
          contract_term TEXT DEFAULT '',
          bank_name TEXT DEFAULT '',
          bank_account TEXT DEFAULT '',
          emergency_name TEXT DEFAULT '',
          emergency_phone TEXT DEFAULT '',
          emergency_relation TEXT DEFAULT '',
          education TEXT DEFAULT '',
          skills TEXT DEFAULT '',
          notes TEXT DEFAULT '',
          bazi TEXT DEFAULT '',
          fortune TEXT DEFAULT '',
          passport_number TEXT DEFAULT '',
          social_security_number TEXT DEFAULT '',
          tax_number TEXT DEFAULT '',
          work_permit_number TEXT DEFAULT '',
          work_permit_expiry TEXT DEFAULT '',
          visa_expiry TEXT DEFAULT '',
          resignation_date TEXT DEFAULT '',
          resignation_reason TEXT DEFAULT '',
          created_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO employees_status_new (${colList}) SELECT ${colList} FROM employees;
        DROP TABLE employees;
        ALTER TABLE employees_status_new RENAME TO employees;
      `);
      console.log(`[DB] employees.status CHECK 已更新（新增状态: ${missing.join("/")}）`);
    } finally {
      database.pragma("foreign_keys = ON");
    }
  } catch (e) {
    console.error("[DB] employees.status 迁移失败:", e);
  }
}


export function logOperation(actor: string, action: string, targetType: string, targetId: string, detail?: string, oldValue?: string, newValue?: string, fieldName?: string) {
  try {
    const d = getDb();
    d.prepare("INSERT INTO audit_logs (actor, action, target_type, target_id, detail, old_value, new_value, field_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      actor, action, targetType, targetId, detail || "", oldValue || "", newValue || "", fieldName || ""
    );
  } catch {}
}

/* ── 业务线步骤模板 ── */

const businessSteps: Record<number, StepTemplate[]> = {
  1: companyRegistrationSteps,
  2: [
    { name: "确认商标名称", assignee: "Ing" },
    { name: "查重/分类确认", assignee: "Ing" },
    { name: "收费开票", assignee: "Ing" },
    { name: "整理文件（图样+委托书+营业执照）", assignee: "Ing" },
    { name: "提交申请", assignee: "Fern" },
    { name: "缴费", assignee: "Pop" },
    { name: "拿TM标发给客户", assignee: "Ing" },
  ],
  3: [
    { name: "收集资料", assignee: "Ing" },
    { name: "送检", assignee: "Pop" },
    { name: "提交申请", assignee: "Bam" },
    { name: "缴费", assignee: "Eve" },
    { name: "拿证", assignee: "" },
  ],
  4: tisiSteps,
  5: [
    { name: "收集资料（产品名+标签+ISO+CFS+配方+工序+成分）", assignee: "Ing" },
    { name: "检查文件完整性", assignee: "Ing" },
    { name: "提交DLD官员审批", assignee: "Bam" },
    { name: "审批（需修改则退回，批准则下一步）", assignee: "" },
    { name: "现场检查场地（需货架+合规标识，官员上门）", assignee: "" },
  ],
  6: [
    { name: "收集资料（产品图+规格+公司证书+PP20+护照+地址+Invoice+PL）", assignee: "Fern" },
    { name: "发Next确认是否可进口（限制品需FDA许可）", assignee: "Fern" },
    { name: "确认客户是否需要中国退税", assignee: "Fern" },
    { name: "安排发货至泰国", assignee: "Fern" },
    { name: "泰国清关", assignee: "Next" },
    { name: "货物送达客户指定地址", assignee: "" },
  ],
  7: [
    { name: "收集资料", assignee: "Fern" },
    { name: "准备FDA系统开通申请资料", assignee: "Fern" },
    { name: "提交FDA系统开通申请", assignee: "Fern" },
    { name: "等待客户签署授权书和同意书", assignee: "Fern" },
    { name: "FDA系统开通申请通过", assignee: "" },
    { name: "准备场地确认资料（平面图+建筑图+地图等）", assignee: "Fern" },
    { name: "到客户仓库拍照", assignee: "Pop" },
    { name: "整理并收集所有资料", assignee: "Fern" },
    { name: "提交场地确认申请", assignee: "Fern" },
    { name: "等待官方审核", assignee: "" },
    { name: "如需修改资料或补充资料，协调客户处理", assignee: "Fern" },
    { name: "提交修改或补充资料", assignee: "Fern" },
    { name: "官方再次审核", assignee: "" },
    { name: "支付申请费用", assignee: "Pop" },
    { name: "官方到仓库现场检查", assignee: "Pop" },
    { name: "场地确认通过", assignee: "Bam" },
  ],
  8: [
    { name: "Bam收集资料（公司证书不超过6个月+法人护照+商标文件+PP20+银行账号+TK Mall链接+LazMall链接，所有文件法人蓝笔签名+盖章）", assignee: "Bam" },
    { name: "检查产品（每个商品有清晰品牌标识，商品类别与商标注册类别一致，准备产品图片和视频）", assignee: "Bam" },
    { name: "提交初步审核资料（公司邮箱电话+公司文件+商标文件+Mall店链接，提交Shopee）", assignee: "Bam" },
    { name: "等待审核（1-3天，Shopee发结果到邮箱）", assignee: "" },
    { name: "E-Tax审核（5-7个工作日，公司登入帮客户提交E-Tax，信息以PP20为准。合同从系统邮件下载泰英文各一份，公司协助填好发客户签字盖章。测试80分以上，客户可自己考也可公司代考）", assignee: "Bam" },
    { name: "等待Shopee联系（约15个工作日，Shopee打首次提交留的电话通知入驻事项）", assignee: "" },
    { name: "Bam联系K.Fai确认套餐和付款（约32,100泰铢，客户自己充Shopee系统，公司出操作指南协助。付完截图发K.Fai确认。每周三下午5点前付款，周四统一加Mall标签）", assignee: "Bam" },
    { name: "店铺上线", assignee: "" },
  ],
  9: [
    { name: "客户发产品图+规格书", assignee: "Fern" },
    { name: "Fern发送产品图+规格书给Khun Ja检查是否需要NBTC", assignee: "Fern" },
    { name: "Khun Ja确认可做，准备全套文件(ISO/CB/工厂文件/公司证书/PP20/护照)发送Khun Ja", assignee: "Fern" },
    { name: "NBTC网站注册登记", assignee: "Fern" },
    { name: "准备授权委托书", assignee: "Fern" },
    { name: "等NBTC官员联系补充文件", assignee: "Fern" },
    { name: "审批通过，协调Next获取HS-code准备清关", assignee: "Fern" },
    { name: "NSW系统获取NBTC进口单据", assignee: "Fern" },
    { name: "货物清关到达泰国，安排送至NBTC", assignee: "Fern" },
    { name: "官员送样品至实验室检测", assignee: "" },
    { name: "等待检测结果，Khun Ja通知下一步", assignee: "" },
    { name: "收到NBTC证书，总周期约3-4个月", assignee: "Fern" },
  ],
  10: [
    { name: "Pop收集公司文件（注册证明书+董事身份证/护照+BOJ2+BOJ3+BOJ5+公司地图+PP.01+PP.20+PP.09（如有）+社保缴费记录≥1个月+ภ.ง.ด.1≥1个月）", assignee: "Pop", notes: "📋 新公司只需要一个月的社保和税务记录，老公司需要三个月。公司成立满一年或快满一年的，必须先做好年度财务结算才能申请。泰国员工比例要求：四个泰国人对一个外国人，且社保至少要交过一个月。" },
    { name: "Pop收集外国人文件（护照每一页扫描件+毕业证/工作经历证明）", assignee: "Pop" },
    { name: "Pop安排场地拍照（公司大楼外观+招牌+办公室环境+泰国员工照+外国人与董事/员工合影）", assignee: "Pop" },
    { name: "Pop提交WP3工作证预批申请（前往就业厅一站式服务中心）", assignee: "Pop", notes: "📋 外国人现在持有的旅游签或免签必须剩余至少十五天有效期，推荐二十一天以上。护照每一页都要扫描，不能用复印件。" },
    { name: "等待WP3审批（约3-7个工作日）", assignee: "" },
    { name: "取得WP3批准函，发给外国人前往泰国驻外大使馆申请Non-B签证", assignee: "Pop", notes: "⚠️ 在签证审批期间严禁离境！一旦离境，申请直接作废。" },
    { name: "外国人持Non-B签证入境泰国（获得90天停留期）", assignee: "", notes: "📋 入境之后体检是客户自己去做的，不用公司陪。检查六种法定禁止疾病的医院必须是指定认可的，证明有效期一个月。" },
    { name: "Pop提交工作证申请WP.1（全套文件+体检报告+雇佣合同）", assignee: "Pop", notes: "📋 体检证明要先拿到手才能递交工作证申请，这两个是前后依赖的。" },
    { name: "取得工作证蓝本", assignee: "Pop" },
    { name: "Pop准备一年续签文件（更新公司文件+照片+工作证原件+雇佣合同+工资单+个税单+社保记录）", assignee: "Pop", notes: "📋 续签必须在Non-B签证到期前二十到三十天递交，晚了会被拒。税务文件需最新三个月的：ภ.ง.ด.1、社保缴费记录、ภ.พ.30。" },
    { name: "Pop提交续签申请至移民局", assignee: "Pop" },
    { name: "等待续签审批（约30天）", assignee: "" },
    { name: "取得一年签证章", assignee: "Pop", notes: "📋 工作证有效期可能是一次给一年、六个月或三个月，取决于合同期限和官员判断。拿到工作证后回移民局申请续签一年居留许可。如果初始工作证只给了不到一年，到期前需要再来一轮同样的续签流程。" },
  ],
  11: [
    { name: "收集公司资料（注册证明书、董事身份证复印件、户口本复印件、BOJ5股东名册、BOJ2&3设立文件、公司地址地图、公司实景照片含招牌门牌号、参保雇员身份证复印件带签字）", assignee: "Eve" },
    { name: "准备雇员信息表（Excel整理姓名、工资金额、入职日期）", assignee: "Eve" },
    { name: "填写社保局表格（SPS 1-01雇主登记、SPS 1-02雇主登记、SPS 1-03/1雇员入职申报、雇员名单表、授权委托书）", assignee: "Eve" },
    { name: "签字盖章（所有表格和公司文件复印件每页董事签字加公司公章）", assignee: "Eve" },
    { name: "垫付社保预缴金", assignee: "Pop" },
    { name: "前往社保局提交登记", assignee: "Eve" },
    { name: "当天审核拿雇主登记号", assignee: "Eve" },
    { name: "开通网上业务 e-Service（用雇主登记号申请，社保局发用户名密码到公司邮箱）", assignee: "Eve" },
    { name: "交付客户（收据和社保号码交客户，归档结案）", assignee: "Eve" },
  ],
};

export function getBusinessSteps(businessTypeId: number, subServiceType?: string): StepTemplate[] {
  // 客户站同步来的未匹配订单（映射无归属时打此标记）：归类步骤 + 办理并交付。
  // 员工确认业务线后改派（订单编辑改业务线时换成该线整套流程，见 orders/[id] PATCH）。放最前面，避免被下面按业务线 ID 的分支抢先；
  // 也不依赖业务线 ID，避免自增 ID 在不同环境的库里漂移。
  // 2026-10-03 老板定：加「办理并交付」——内部没有对应业务线的服务，点完归属不能就被自动标成已完成并告诉客户。
  if (subServiceType === "storefront-unclassified") {
    return [
      { name: "确认归属并派单（客户站同步单，未匹配业务线）", assignee: "" },
      { name: "办理并交付", assignee: "" },
    ];
  }
  // 公司变更（2026-09-22 裁决：变更类 9 个商品共用一套笼统流程）。
  // assignee 留空：不预设经办人，认领的员工自己填。
  if (businessTypeId === 1 && subServiceType === "change") {
    return [
      { name: "收齐变更资料", assignee: "" },
      { name: "递交官方办理变更", assignee: "" },
      { name: "办结交付客户", assignee: "" },
    ];
  }
  // 企业店入驻（2026-09-22 裁决：与 Mall 店分开，独立岗位，笼统三步；9-04 老板口径）。
  if (businessTypeId === 8 && subServiceType === "enterprise") {
    return [
      { name: "收齐入驻资料", assignee: "" },
      { name: "提交平台审核", assignee: "" },
      { name: "店铺上线交付", assignee: "" },
    ];
  }
  // 子服务分支必须限定在对应业务线内，避免不同业务线出现同名 key 时拿错模板
  if (businessTypeId === 2 && subServiceType === "international") return internationalTrademarkSteps;
  if (businessTypeId === 2 && subServiceType === "buy-r") return buyRTrademarkSteps;
  // FDA sub-services
  if (businessTypeId === 3 && subServiceType === "cosmetics") return [
    { name: "Ing收集资料并检查文件完整性", assignee: "Ing" },
    { name: "Ing整理资料", assignee: "Ing" },
    { name: "Ing提交资料给FDA系统", assignee: "Ing" },
    { name: "Pop支付备案申请费100泰铢", assignee: "Pop" },
    { name: "等待官方审核", assignee: "" },
    { name: "如需补资料或修改，Ing协调客户修改后重新提交", assignee: "Ing" },
    { name: "再次等待官方审核", assignee: "" },
    { name: "如果还未通过则重新注册", assignee: "Ing" },
    { name: "Pop再次支付备案申请费", assignee: "Pop" },
    { name: "再次等待官方审核", assignee: "" },
    { name: "审核通过后支付备案证书费", assignee: "Pop" },
    { name: "拿证，发给客户", assignee: "Ing" },
  ];
  if (businessTypeId === 3 && subServiceType === "food") return [
    { name: "Ing收集资料并检查文件完整性", assignee: "Ing" },
    { name: "Ing整理资料", assignee: "Ing" },
    { name: "把所有资料提交E-consult给官方审查", assignee: "Ing" },
    { name: "等待官方审核（约30个工作日）", assignee: "" },
    { name: "Ing提交资料正式注册FDA", assignee: "Ing" },
    { name: "Pop支付备案申请费", assignee: "Pop" },
    { name: "等待官方审核", assignee: "" },
    { name: "如需补资料、改资料或送测，Ing协调客户处理", assignee: "Ing" },
    { name: "Ing提交补充资料", assignee: "Ing" },
    { name: "再次等待官方审核", assignee: "" },
    { name: "审核通过后支付备案证书费", assignee: "Pop" },
    { name: "拿证，发给客户", assignee: "Ing" },
  ];
  if (businessTypeId === 3 && subServiceType === "hazard") return [
    { name: "Ing收集资料并检查文件完整性", assignee: "Ing" },
    { name: "Ing整理资料", assignee: "Ing" },
    { name: "把成分信息发给官方检查", assignee: "Ing" },
    { name: "Ing提交资料给FDA", assignee: "Ing" },
    { name: "Pop支付备案申请费", assignee: "Pop" },
    { name: "等待官方审核", assignee: "" },
    { name: "如需补资料、改资料或送测，Ing协调客户处理", assignee: "Ing" },
    { name: "Ing提交补充资料", assignee: "Ing" },
    { name: "再次等待官方审核", assignee: "" },
    { name: "如果还需补资料、改资料或送测，继续处理", assignee: "Ing" },
    { name: "如果还未通过则重新注册", assignee: "Ing" },
    { name: "再次等待官方审核", assignee: "" },
    { name: "审核通过后支付备案证书费", assignee: "Pop" },
    { name: "拿证，发给客户", assignee: "Ing" },
  ];
  // FDA代理：做下级代理的简单流程，7 步，负责人全是 Ing
  if (businessTypeId === 3 && subServiceType === "agency") return [
    { name: "检查资料", assignee: "Ing" },
    { name: "收费开票", assignee: "Ing" },
    { name: "整理资料和发给代表", assignee: "Ing" },
    { name: "给代理付款", assignee: "Ing" },
    { name: "搞授权书 + 对接客户改资料", assignee: "Ing" },
    { name: "代理安排注册", assignee: "Ing" },
    { name: "拿到备案发给客户", assignee: "Ing" },
  ];
  // DLD sub-services
  if (businessTypeId === 5 && subServiceType === "site") return [
    { name: "确认存储位置和进口位置分开（有货架+合规标识）", assignee: "" },
    { name: "准备场地平面图", assignee: "" },
    { name: "提交DLD场地检查申请", assignee: "" },
    { name: "等官员上门检查", assignee: "" },
  ];
  // Mall sub-services
  if (businessTypeId === 8 && subServiceType === "tiktok") return [
    { name: "Bam收集客户资料（企业店铺信息+商标资料+法人护照+公司证书不超过6个月+店铺账号密码+其他平台店铺链接），如无企业店铺可代办收500元", assignee: "Bam" },
    { name: "申请品牌认证（TikTok认WIPO商标信息，TM标只能品牌所有者提交不能授权，授权需等R标）", assignee: "Bam" },
    { name: "准备其他平台店铺资料（Instagram主页改品牌信息+上传产品图，粉丝需超1万）", assignee: "Pop" },
    { name: "商品添加品牌（审核通过后给商品打品牌标签，1-2个工作日）", assignee: "Bam" },
    { name: "提交TikTok审核", assignee: "" },
    { name: "审核通过，店铺上线", assignee: "" },
  ];
  if (businessTypeId === 8 && subServiceType === "lazada") return [
    { name: "Bam收集客户资料（公司证书不超过6个月+PP20+公司银行账户+法人护照，全部文件法人蓝笔签名+盖章，电话号码+邮箱密码。电器类必须提供自有TISI认证，不能挂靠别人）", assignee: "Bam" },
    { name: "提交公司资料和商标资料给平台审核（所有文件提交Lazada审核系统，5-7个工作日）", assignee: "" },
    { name: "添加仓库地址（以DBD泰国商务发展厅登记信息为准）", assignee: "" },
    { name: "店铺上线", assignee: "" },
  ];

  return businessSteps[businessTypeId] || [{ name: "待定", assignee: "" }];
}

export function getStepsWithAddressType(businessTypeId: number, subServiceType?: string, addressType?: string): StepTemplate[] {
  const base = getBusinessSteps(businessTypeId, subServiceType);
  if (businessTypeId === 7 && addressType === "xiangtai") {
    const result = [...base];
    result.splice(3, 0, { name: "签订租赁合同", assignee: "Pop" });
    result.splice(4, 0, { name: "收取首月租金", assignee: "Ing" });
    return result;
  }
  return base;
}

export interface StepTemplateWithDocs extends StepTemplate {
  docs: string[];
  /** 流程设置里设的预计天数（工作日）；程序里的流程没有 */
  expected_days?: number | null;
  /** 来自系统里哪个流程版本；程序里的流程没有 */
  template_version_id?: number | null;
  /** 客户看到的名字（流程设置第 4 期起每步都有）；程序里的流程没有，照旧按对照表算 */
  public_name?: string | null;
}

/** 一套流程的指纹：步骤名、经办人、资料、备注（流程清单合并、按指纹认系统里的流程都用它） */
export function templateSignature(tpl: StepTemplateWithDocs[]): string {
  return JSON.stringify(tpl.map((s) => [s.name, s.assignee, s.docs, s.notes || ""]));
}

/**
 * 系统里有这套流程（流程设置导入过）就用系统里正在用的版本，没有就返回 null（照旧用程序里的）。
 * 第 4 期起步骤名、步骤数、顺序可以跟程序里不一样（流程设置里改的），但这样的版本每一步都必须有「客户看到的名字」、
 * 第一步必须还是「方案确认」，否则照旧用程序里的（防止半截数据把客户看到的名字弄丢）。
 */
function resolveTemplateFromDb(legacy: StepTemplateWithDocs[]): StepTemplateWithDocs[] | null {
  if (!db) return null;
  try {
    const row = db.prepare(
      "SELECT t.current_version_id AS vid FROM workflow_templates t WHERE t.legacy_signature = ? AND t.current_version_id IS NOT NULL"
    ).get(templateSignature(legacy)) as { vid: number } | undefined;
    if (!row) return null;
    const steps = db.prepare(
      "SELECT name, assignee, notes, docs_json, expected_days, public_name FROM workflow_template_steps WHERE version_id = ? ORDER BY step_order"
    ).all(row.vid) as { name: string; assignee: string; notes: string; docs_json: string; expected_days: number | null; public_name: string | null }[];
    const renamed = steps.length !== legacy.length || steps.some((s, i) => s.name !== legacy[i].name);
    if (renamed && (steps[0]?.name !== legacy[0]?.name || steps.some((s) => !(s.public_name || "").trim()))) return null;
    return steps.map((s) => ({
      name: s.name,
      assignee: s.assignee,
      ...(s.notes ? { notes: s.notes } : {}),
      docs: JSON.parse(s.docs_json || "[]") as string[],
      expected_days: s.expected_days,
      template_version_id: row.vid,
      public_name: (s.public_name || "").trim() || null,
    }));
  } catch (error) {
    console.error("[workflow] 读系统里的流程失败，照旧用程序里的:", error);
    return null;
  }
}

/**
 * 订单创建用：返回步骤模板 + 每步所需文件清单。
 * 文件清单先按"基础模板"的步骤序号取，再插入湘泰地址的额外步骤，
 * 保证插入步骤后文件清单不会错位。
 */
export function getOrderStepsWithDocs(businessTypeId: number, subServiceType?: string, addressType?: string): StepTemplateWithDocs[] {
  const legacy = getLegacyOrderStepsWithDocs(businessTypeId, subServiceType, addressType);
  return resolveTemplateFromDb(legacy) ?? legacy;
}

/** 写在程序里的流程（流程设置导入前的原样；导入、比对都以它为准） */
export function getLegacyOrderStepsWithDocs(businessTypeId: number, subServiceType?: string, addressType?: string): StepTemplateWithDocs[] {
  const base = getBusinessSteps(businessTypeId, subServiceType);
  const docsMap = getStepDocs(businessTypeId, subServiceType);
  // 所有业务线流程最前面加「方案确认」第一步：负责人留空（谁都能操作），
  // 后续步骤序号整体后移。方案确认步骤可传附件（不强制），完成前后面的步骤点不了开始。
  const withDocs: StepTemplateWithDocs[] = [
    { name: "方案确认", assignee: "", docs: [] },
    ...base.map((s, i) => ({ ...s, docs: docsMap[i + 1] || [] })),
  ];
  if (businessTypeId === 7 && addressType === "xiangtai") {
    // 湘泰地址的额外两步：原本插在原第 3 步后，方案确认前置后整体后移一位
    withDocs.splice(4, 0, { name: "签订租赁合同", assignee: "Pop", docs: ["租赁合同"] });
    withDocs.splice(5, 0, { name: "收取首月租金", assignee: "Ing", docs: ["租金收款凭证"] });
  }
  return withDocs;
}


/* ── 达人流程 19 步模板 ── */

export interface InfluencerStepTemplate {
  name: string;
  assignee: string;
  phase: "discovery" | "contract" | "incubation";
}

export function getInfluencerSteps(): InfluencerStepTemplate[] {
  return [
    // 一、达人发现 (5 步)
    { name: "刷 TikTok 直播找达人，录入系统建基础档案", assignee: "全员", phase: "discovery" },
    { name: "无合适人选则 Facebook 发帖或 TikTok 关键词搜索", assignee: "全员", phase: "discovery" },
    { name: "从 Kalodata 拉取数据评估打分", assignee: "Ploy", phase: "discovery" },
    { name: "筛选 A 级达人推送老板审批", assignee: "Prae / Namcha", phase: "discovery" },
    { name: "老板确认联系 or 否决", assignee: "老板", phase: "discovery" },
    // 二、签约跟进 (12 步)
    { name: "联系达人沟通报价方案", assignee: "Prae / Namcha", phase: "contract" },
    { name: "老板审批后开具发票", assignee: "Yuanli", phase: "contract" },
    { name: "确认达人尺码、身高、地址等细节", assignee: "Prae / Namcha", phase: "contract" },
    { name: "客户寄样品并创建 TAP 推广方案", assignee: "Yuanli / Ploy", phase: "contract" },
    { name: "确定佣金比例并指导客户操作", assignee: "Ploy / Yuanli", phase: "contract" },
    { name: "收样检查并登记产品信息", assignee: "Ploy", phase: "contract" },
    { name: "起草合同安排达人线上签署", assignee: "Prae / Namcha", phase: "contract" },
    { name: "寄送样品并催产出", assignee: "Ploy", phase: "contract" },
    { name: "跟进第一期的直播和视频数据", assignee: "Namcha / Ploy", phase: "contract" },
    { name: "向达人支付第一期款项", assignee: "Namcha", phase: "contract" },
    { name: "跟进第二期的直播和视频数据", assignee: "Namcha / Ploy", phase: "contract" },
    { name: "向达人支付第二期款项", assignee: "Namcha", phase: "contract" },
    // 三、品牌孵化 (5 步)
    { name: "从达人池筛选适合做品牌的达人", assignee: "Namcha / Yuanli", phase: "incubation" },
    { name: "趁送样时机口聊品牌合作意向，留联系方式", assignee: "Prae / Namcha", phase: "incubation" },
    { name: "对接中国工厂洽谈低 MOQ 条件", assignee: "Yuanli", phase: "incubation" },
    { name: "打样确认，拿参考品，跟达人一起看实物", assignee: "Yuanli / Namcha", phase: "incubation" },
    { name: "正式下生产单，跟踪生产、质检、物流全过程", assignee: "Yuanli / Namcha", phase: "incubation" },
  ];
}

export function seedInfluencerSteps(db: Database.Database, influencerId: number, phase?: string) {
  const allSteps = getInfluencerSteps();
  const steps = phase ? allSteps.filter(s => s.phase === phase) : allSteps;
  const insert = db.prepare(
    "INSERT INTO influencer_steps (influencer_id, step_name, step_order, phase, status, assignee) VALUES (?, ?, ?, ?, '待处理', ?)"
  );
  steps.forEach((step, i) => {
    insert.run(influencerId, step.name, i + 1, step.phase, step.assignee);
  });
}

import { stepRequiredDocs, subServices, getStepDocs, internationalTrademarkSteps, buyRTrademarkSteps } from "./constants";
export { stepRequiredDocs, subServices };

/* ── 动态 UPDATE 的字段白名单（防止请求体字段名拼进 SQL 造成列名注入） ── */

export const INFLUENCER_UPDATABLE_FIELDS = new Set([
  "name", "tiktok_link", "category", "contact", "code", "contact_phone", "line_id",
  "monthly_gmv", "live_stream_ratio", "contact_time", "reply_status", "followers",
  "avg_views", "gmv_range", "notes", "status", "phase", "created_by", "discovery_task_id",
]);

export const FACTORY_UPDATABLE_FIELDS = new Set([
  "name", "category", "moq", "contact", "code", "contact_phone", "address", "notes", "phase",
]);

export const CONTRACT_UPDATABLE_FIELDS = new Set([
  "base_salary", "commission", "live_sessions", "live_duration", "video_count",
  "contract_url", "payment_status", "start_date", "end_date", "notes",
  "actual_live_sessions", "actual_live_duration", "actual_video_count", "phase",
]);

/* ── 建表 ── */

function initTables(database: Database.Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT DEFAULT '',
      role TEXT DEFAULT 'employee' CHECK(role IN ('admin','employee','client')),
      password TEXT DEFAULT '',
      must_change_password INTEGER NOT NULL DEFAULT 0,
      auth_version INTEGER NOT NULL DEFAULT 0,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '在职' CHECK(status IN ('在职','离职','试用期','待离职','停薪留职')),
      avatar TEXT DEFAULT '',
      chat_background TEXT DEFAULT '',
      base_salary REAL DEFAULT 0,
      diligence_bonus REAL,
      skill_allowance REAL DEFAULT 0,
      hire_date TEXT DEFAULT '',
      gender TEXT DEFAULT '',
      birth_date TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      id_number TEXT DEFAULT '',
      department TEXT DEFAULT '',
      position TEXT DEFAULT '',
      contract_term TEXT DEFAULT '',
      bank_name TEXT DEFAULT '',
      bank_account TEXT DEFAULT '',
      emergency_name TEXT DEFAULT '',
      emergency_phone TEXT DEFAULT '',
      emergency_relation TEXT DEFAULT '',
      education TEXT DEFAULT '',
      skills TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      bazi TEXT DEFAULT '',
      fortune TEXT DEFAULT '',
      passport_number TEXT DEFAULT '',
      social_security_number TEXT DEFAULT '',
      tax_number TEXT DEFAULT '',
      work_permit_number TEXT DEFAULT '',
      work_permit_expiry TEXT DEFAULT '',
      visa_expiry TEXT DEFAULT '',
      resignation_date TEXT DEFAULT '',
      resignation_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- 员工记过/记优点记录：type=demerit 记过(扣分)，type=merit 记优点(加分)，points 为正数分值
    CREATE TABLE IF NOT EXISTS employee_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'merit' CHECK(type IN ('demerit','merit')),
      points INTEGER NOT NULL DEFAULT 0,
      content TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employee_records_employee ON employee_records(employee_id);

    -- 员工记过（严重处分）：内容 + 警告函文件；记过两次提醒管理员可标记离职
    CREATE TABLE IF NOT EXISTS demerits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      file_name TEXT DEFAULT '',
      original_name TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      mime_type TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_demerits_employee ON demerits(employee_id);

    -- 员工档案文件：合同/错误承认书/其他
    CREATE TABLE IF NOT EXISTS employee_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT '其他' CHECK(category IN ('合同','错误承认书','其他')),
      filename TEXT NOT NULL,
      original_name TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      mime_type TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employee_files_employee ON employee_files(employee_id);

    -- 离职交接清单：员工离职时逐项打勾（归还工牌/交接客户/结清工资等）
    CREATE TABLE IF NOT EXISTS resignation_handover (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      item TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, item)
    );
    CREATE INDEX IF NOT EXISTS idx_resignation_handover_employee ON resignation_handover(employee_id);

    -- 员工自助信息变更申请：电话/地址/紧急联系人，管理员审核通过后才生效
    CREATE TABLE IF NOT EXISTS employee_info_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL DEFAULT '',
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      emergency_name TEXT DEFAULT '',
      emergency_phone TEXT DEFAULT '',
      emergency_relation TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待审核' CHECK(status IN ('待审核','已通过','已驳回')),
      reject_reason TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      reviewed_by TEXT DEFAULT '',
      reviewed_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_eic_employee ON employee_info_changes(employee_id);
    CREATE INDEX IF NOT EXISTS idx_eic_status ON employee_info_changes(status);

    -- 员工教育履历：多条学历记录（层次/学校/专业/毕业年份）
    CREATE TABLE IF NOT EXISTS employee_educations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      level TEXT DEFAULT '',
      school TEXT DEFAULT '',
      major TEXT DEFAULT '',
      grad_year TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employee_educations_employee ON employee_educations(employee_id);

    -- 员工入职资料清单：逐项勾选已收集/未收集
    CREATE TABLE IF NOT EXISTS employee_onboarding_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      item TEXT NOT NULL,
      collected INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, item)
    );
    CREATE INDEX IF NOT EXISTS idx_employee_onboarding_employee ON employee_onboarding_docs(employee_id);

    -- 员工个人情况记录（仅管理员可见）：家庭/感情/父母/工作四方面
    CREATE TABLE IF NOT EXISTS employee_personal_notes (
      employee_id INTEGER PRIMARY KEY,
      family_composition TEXT DEFAULT '',
      family_relationship TEXT DEFAULT '',
      family_economy TEXT DEFAULT '',
      relationship_status TEXT DEFAULT '',
      relationship_stability TEXT DEFAULT '',
      relationship_affect TEXT DEFAULT '',
      parents_alive TEXT DEFAULT '',
      parents_health TEXT DEFAULT '',
      parents_care TEXT DEFAULT '',
      work_status TEXT DEFAULT '',
      work_pressure TEXT DEFAULT '',
      work_mentality TEXT DEFAULT '',
      work_adaptation TEXT DEFAULT '',
      family_factors TEXT DEFAULT '',
      relationship_factors TEXT DEFAULT '',
      health_factors TEXT DEFAULT '',
      other_factors TEXT DEFAULT '',
      family_factor_remark TEXT DEFAULT '',
      relationship_factor_remark TEXT DEFAULT '',
      health_factor_remark TEXT DEFAULT '',
      other_factor_remark TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    -- 员工个人情况跟进记录（仅管理员）：带日期和内容，按时间排历史
    CREATE TABLE IF NOT EXISTS employee_personal_followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      follow_date TEXT DEFAULT '',
      content TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employee_personal_followups_employee ON employee_personal_followups(employee_id);

    -- 请假 AI 分析缓存：同一条请假不重复分析
    CREATE TABLE IF NOT EXISTS leave_ai_analyses (
      leave_id INTEGER PRIMARY KEY,
      judgment TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      detail TEXT DEFAULT '',
      analyzed_at TEXT DEFAULT (datetime('now'))
    );

    -- 员工 AI 状态评估缓存：同一员工不重复分析
    CREATE TABLE IF NOT EXISTS employee_status_assessments (
      employee_id INTEGER PRIMARY KEY,
      level TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      analyzed_at TEXT DEFAULT (datetime('now'))
    );

    -- 病假补交四合一就医凭证：结构化信息 + 四张照片
    CREATE TABLE IF NOT EXISTS leave_medical_proofs (
      leave_id INTEGER PRIMARY KEY,
      institution TEXT DEFAULT '',
      doctor TEXT DEFAULT '',
      cert_number TEXT DEFAULT '',
      issue_date TEXT DEFAULT '',
      sick_days INTEGER DEFAULT 0,
      photo1 TEXT DEFAULT '',
      photo2 TEXT DEFAULT '',
      photo3 TEXT DEFAULT '',
      photo4 TEXT DEFAULT '',
      authorization TEXT DEFAULT '',
      review_status TEXT DEFAULT '待核查',
      review_reason TEXT DEFAULT '',
      reviewed_by TEXT DEFAULT '',
      reviewed_at TEXT DEFAULT '',
      warning_sent INTEGER DEFAULT 0,
      created_by TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- 员工体检记录（转正前一次）：敏感信息，仅管理员可见
    CREATE TABLE IF NOT EXISTS employee_medical_exams (
      employee_id INTEGER PRIMARY KEY,
      exam_date TEXT DEFAULT '',
      result TEXT DEFAULT '',
      file_name TEXT DEFAULT '',
      original_name TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      mime_type TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS business_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      business_type_id INTEGER NOT NULL REFERENCES business_types(id),
      sub_service_type TEXT DEFAULT '',
      address_type TEXT DEFAULT 'client',
      monthly_rent REAL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待处理',
      responsible_person TEXT DEFAULT '',
      description TEXT DEFAULT '',
      total_amount REAL DEFAULT 0,
      currency TEXT DEFAULT 'CNY' CHECK(currency IN ('CNY','THB')),
      trademark_name TEXT DEFAULT '',
      cancel_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      phase TEXT NOT NULL DEFAULT 'discovery' CHECK(phase IN ('discovery','completed_discovery','contract','completed_contract','incubation','completed_incubation'))
    );

    CREATE TABLE IF NOT EXISTS order_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id),
      step_name TEXT NOT NULL,
      step_order INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT '待处理',
      assignee TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      approval_status TEXT DEFAULT '',
      submission_count INTEGER DEFAULT 0,
      deadline TEXT DEFAULT '',
      logistics_status TEXT DEFAULT '',
      step_data TEXT DEFAULT '{}',
      completed_at TEXT,
      started_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      file_type TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待审核',
      direction TEXT DEFAULT 'client_to_us' CHECK(direction IN ('client_to_us', 'us_to_client')),
      file_url TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS finances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id),
      type TEXT NOT NULL CHECK(type IN ('income','expense')),
      amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      description TEXT DEFAULT '',
      payment_method TEXT DEFAULT '',
      slip_number TEXT DEFAULT '',
      slip_file TEXT DEFAULT '',
      currency TEXT DEFAULT 'CNY' CHECK(currency IN ('CNY','THB')),
      verify_by TEXT DEFAULT '',
      verify_at TEXT DEFAULT '',
      verify_note TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      step_id INTEGER NOT NULL REFERENCES order_steps(id),
      order_id TEXT NOT NULL REFERENCES orders(id),
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS step_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      step_id INTEGER NOT NULL REFERENCES order_steps(id),
      order_id TEXT NOT NULL REFERENCES orders(id),
      document_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('uploaded','pending')),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS certificates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id),
      certificate_number TEXT DEFAULT '',
      product_name TEXT DEFAULT '',
      issue_date TEXT DEFAULT '',
      expiry_date TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid','expiring','expired')),
      nsw_registration TEXT DEFAULT '',
      nsw_download_status TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      file_url TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      assignee TEXT DEFAULT '',
      priority TEXT DEFAULT 'medium' CHECK(priority IN ('low','medium','high')),
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','in_progress','completed')),
      business_line TEXT DEFAULT '',
      deadline TEXT DEFAULT '',
      order_id TEXT REFERENCES orders(id),
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS shopee_stores (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      store_code TEXT NOT NULL DEFAULT '',
      store_name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'Shopee' CHECK(platform IN ('Shopee','TikTok')),
      source TEXT NOT NULL DEFAULT '自营' CHECK(source IN ('自营','外购')),
      supplier TEXT DEFAULT '',
      cost REAL DEFAULT 0,
      purchase_date TEXT DEFAULT '',
      sell_price REAL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '可售' CHECK(status IN ('可售','等待扫描','被封','售后')),
      sold TEXT NOT NULL DEFAULT '未出售' CHECK(sold IN ('已出售','未出售')),
      aftercare_order_id INTEGER REFERENCES shopee_orders(id) ON DELETE RESTRICT,
      ban_reason TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_shopee_stores_status ON shopee_stores(status);
  `);

  // 老库迁移：给 shopee_stores 补平台/来源/外购字段（SQLite ALTER 不支持加 CHECK，由接口白名单兜底）
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN platform TEXT NOT NULL DEFAULT 'Shopee'"); } catch {}
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN source TEXT NOT NULL DEFAULT '自营'"); } catch {}
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN supplier TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN cost REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN purchase_date TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE shopee_stores ADD COLUMN sell_price REAL DEFAULT 0"); } catch {}

  database.exec(`
    CREATE TABLE IF NOT EXISTS sim_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_no TEXT NOT NULL DEFAULT '',
      total_qty INTEGER NOT NULL DEFAULT 0,
      remaining_qty INTEGER NOT NULL DEFAULT 0,
      stock_date TEXT DEFAULT '',
      remark TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sim_batches_lot ON sim_batches(lot_no);

    CREATE TABLE IF NOT EXISTS sim_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES sim_batches(id),
      type TEXT NOT NULL DEFAULT '入库' CHECK(type IN ('入库','出库')),
      qty INTEGER NOT NULL DEFAULT 0,
      purpose TEXT DEFAULT '',
      customer TEXT DEFAULT '',
      operator TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sim_transactions_batch ON sim_transactions(batch_id);
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS email_stock (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      remaining_qty INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    INSERT OR IGNORE INTO email_stock (id, remaining_qty) VALUES (1, 0);

    CREATE TABLE IF NOT EXISTS email_flows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT '增加' CHECK(type IN ('增加','减少')),
      qty INTEGER NOT NULL DEFAULT 0,
      note TEXT DEFAULT '',
      operator TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_email_flows_created ON email_flows(created_at);

    CREATE TABLE IF NOT EXISTS scan_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      qty INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      qty INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shopee_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_date TEXT DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT '',
      store_qty INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '有可售店铺' CHECK(status IN ('有可售店铺','等待扫描验证资料','暂无可售店铺')),
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_shopee_orders_status ON shopee_orders(status);

    CREATE TABLE IF NOT EXISTS shopee_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES shopee_orders(id),
      store_id INTEGER NOT NULL REFERENCES shopee_stores(id),
      store_code TEXT DEFAULT '',
      store_name TEXT DEFAULT '',
      process_status TEXT NOT NULL DEFAULT '等待处理' CHECK(process_status IN ('等待处理','正在准备资料','已交付','保修期限')),
      ban_status TEXT NOT NULL DEFAULT '' CHECK(ban_status IN ('','可以处理','无法处理','已处理','已更换店铺')),
      ban_reason TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_shopee_order_items_order ON shopee_order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_shopee_order_items_store ON shopee_order_items(store_id);

    CREATE TABLE IF NOT EXISTS shop_fees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fee_type TEXT NOT NULL DEFAULT '收入' CHECK(fee_type IN ('收入','支出')),
      business_type TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'CNY' CHECK(currency IN ('CNY','THB')),
      note TEXT DEFAULT '',
      screenshot TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待处理' CHECK(status IN ('待核对','待处理','已到账','未到账')),
      reviewed_by TEXT DEFAULT '',
      reviewed_at TEXT DEFAULT '',
      review_note TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_shop_fees_status ON shop_fees(status);
    CREATE INDEX IF NOT EXISTS idx_shop_fees_type ON shop_fees(fee_type);
  `);

  // 想法记录（好点子）：老板记想法、员工提点子
  database.exec(`
    CREATE TABLE IF NOT EXISTS ideas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT DEFAULT '',
      category TEXT NOT NULL DEFAULT '产品功能' CHECK(category IN ('产品功能','业务改进','新业务','其他')),
      source TEXT DEFAULT '',
      is_boss INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '待评估' CHECK(status IN ('待评估','已采纳','已拒绝','进行中','已实现')),
      bonus_amount REAL DEFAULT 0,
      currency TEXT DEFAULT 'CNY',
      related_feature TEXT DEFAULT '',
      implementation_bonus_amount REAL DEFAULT NULL,
      implementation_bonus_currency TEXT DEFAULT NULL CHECK(implementation_bonus_currency IN ('THB','CNY')),
      rejection_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ideas_status ON ideas(status);
    CREATE INDEX IF NOT EXISTS idx_ideas_is_boss ON ideas(is_boss);
  `);
  const ideaColumns = new Set((database.pragma("table_info(ideas)") as { name: string }[]).map(column => column.name));
  for (const [name, definition] of [
    ["implementation_bonus_amount", "REAL DEFAULT NULL"],
    ["implementation_bonus_currency", "TEXT DEFAULT NULL CHECK(implementation_bonus_currency IN ('THB','CNY'))"],
    ["rejection_reason", "TEXT DEFAULT ''"],
  ]) {
    if (!ideaColumns.has(name)) database.exec(`ALTER TABLE ideas ADD COLUMN ${name} ${definition}`);
  }


  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT DEFAULT '',
      detail TEXT DEFAULT '',
      old_value TEXT DEFAULT '',
      new_value TEXT DEFAULT '',
      field_name TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS influencers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      tiktok_link TEXT DEFAULT '',
      category TEXT DEFAULT '',
      contact TEXT DEFAULT '',
      code TEXT DEFAULT '',
      contact_phone TEXT DEFAULT '',
      line_id TEXT DEFAULT '',
      monthly_gmv TEXT DEFAULT '',
      live_stream_ratio TEXT DEFAULT '',
      contact_time TEXT DEFAULT '',
      reply_status TEXT DEFAULT '待联系' CHECK(reply_status IN ('待联系','已联系','已回复','未回复','不回复')),
      followers TEXT DEFAULT '',
      avg_views TEXT DEFAULT '',
      gmv_range TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待评估' CHECK(status IN (${INFLUENCER_STATUS_LIST})),
      created_by TEXT DEFAULT '',
      deleted INTEGER DEFAULT 0,
      deleted_at TEXT,
      deleted_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      phase TEXT NOT NULL DEFAULT 'discovery' CHECK(phase IN ('discovery','completed_discovery','contract','completed_contract','incubation','completed_incubation'))
    );

    CREATE TABLE IF NOT EXISTS influencer_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      influencer_id INTEGER NOT NULL REFERENCES influencers(id),
      gmv TEXT DEFAULT '',
      live_stream_ratio TEXT DEFAULT '',
      rating TEXT DEFAULT '' CHECK(rating IN ('','A','B','C','D')),
      content_quality TEXT DEFAULT '',
      brand_fit TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      evaluated_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS factories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT DEFAULT '',
      moq TEXT DEFAULT '',
      contact TEXT DEFAULT '',
      code TEXT DEFAULT '',
      contact_phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      phase TEXT NOT NULL DEFAULT 'discovery' CHECK(phase IN ('discovery','completed_discovery','contract','completed_contract','incubation','completed_incubation'))
    );

    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      influencer_id INTEGER REFERENCES influencers(id),
      base_salary TEXT DEFAULT '',
      commission TEXT DEFAULT '',
      live_sessions TEXT DEFAULT '',
      live_duration TEXT DEFAULT '',
      video_count TEXT DEFAULT '',
      contract_url TEXT DEFAULT '',
      payment_status TEXT DEFAULT '未付' CHECK(payment_status IN ('未付','部分付','已付')),
      start_date TEXT DEFAULT '',
      end_date TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      phase TEXT NOT NULL DEFAULT 'discovery' CHECK(phase IN ('discovery','completed_discovery','contract','completed_contract','incubation','completed_incubation'))
    );
  `);

  try { database.exec("ALTER TABLE contracts ADD COLUMN actual_live_sessions TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN actual_live_duration TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN actual_video_count TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN created_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN deleted INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN deleted_at TEXT"); } catch {}
  try { database.exec("ALTER TABLE contracts ADD COLUMN deleted_by TEXT DEFAULT ''"); } catch {}

  database.exec(`
    CREATE TABLE IF NOT EXISTS influencer_factories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      influencer_id INTEGER NOT NULL REFERENCES influencers(id),
      factory_id INTEGER NOT NULL REFERENCES factories(id),
      relationship TEXT DEFAULT '合作' CHECK(relationship IN ('合作','考察','已终止')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS influencer_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      influencer_id INTEGER NOT NULL REFERENCES influencers(id),
      step_name TEXT NOT NULL,
      step_order INTEGER NOT NULL,
      phase TEXT DEFAULT 'discovery' CHECK(phase IN ('discovery','contract','incubation')),
      status TEXT NOT NULL DEFAULT '待处理',
      assignee TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      stop_reason TEXT DEFAULT '',
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS influencer_step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      step_id INTEGER NOT NULL REFERENCES influencer_steps(id),
      influencer_id INTEGER NOT NULL REFERENCES influencers(id),
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 内部管理 - 问题工单
  database.exec(`
    CREATE TABLE IF NOT EXISTS issue_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_number TEXT DEFAULT '',
      ref_id TEXT DEFAULT '',
      ref_type TEXT DEFAULT '',
      description TEXT NOT NULL,
      description_zh TEXT DEFAULT '',
      priority TEXT DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
      status TEXT DEFAULT '待处理' CHECK(status IN ('待处理','处理中','已解决')),
      assignee TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      resolved_by TEXT DEFAULT '',
      resolved_at TEXT,
      withdrawn_by TEXT DEFAULT '',
      withdrawn_at TEXT,
      images TEXT DEFAULT '[]',
      resolve_screenshot TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 内部管理 - 考勤打卡
  database.exec(`
    CREATE TABLE IF NOT EXISTS attendance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      date TEXT NOT NULL,
      check_in TEXT DEFAULT '',
      check_out TEXT DEFAULT '',
      work_hours REAL DEFAULT 0,
      type TEXT DEFAULT '正常' CHECK(type IN ('正常','补签','请假')),
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      check_in_ip TEXT DEFAULT '',
      check_out_ip TEXT DEFAULT '',
      check_in_photo TEXT DEFAULT '',
      check_out_photo TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 补卡申请表
  database.exec(`
    CREATE TABLE IF NOT EXISTS attendance_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      date TEXT NOT NULL,
      time TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '补签',
      reason TEXT DEFAULT '',
      photo TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '待审批' CHECK(status IN ('待审批','已通过','已驳回')),
      approved_by TEXT DEFAULT '',
      approved_at TEXT DEFAULT '',
      rejection_reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 内部管理 - 通知中心
  database.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT DEFAULT '' CHECK(type IN ('','issue_assigned','leave_requested','contract_overdue','eval_done','mention','leave_overdue','problem_assigned','problem_followup','problem_accepted','problem_rejected','payslip','工单指派','工单完成','待办指派','待办完成','规则更新','老板通知','日报提醒','日报风险','会议提醒','资产到期提醒','日报点评')),
      title TEXT DEFAULT '',
      body TEXT DEFAULT '',
      recipient TEXT DEFAULT '',
      related_id TEXT DEFAULT '',
      related_type TEXT DEFAULT '',
      is_read INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 老板监督提醒：仅新增状态表；实际推送去重复用现有 reminder_log。
  database.exec(`
    CREATE TABLE IF NOT EXISTS supervision_reminder_state (
      item_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
      last_seen_at TEXT NOT NULL
    );
  `);

  // 通知/规则：独立于旧通知的落实流程；仅增表，保留旧数据。
  database.exec(`
    CREATE TABLE IF NOT EXISTS notice_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('通知','规则')),
      publisher_id INTEGER NOT NULL REFERENCES employees(id),
      publisher_name TEXT NOT NULL,
      published_at TEXT NOT NULL DEFAULT (datetime('now')),
      recipient_mode TEXT NOT NULL CHECK(recipient_mode IN ('all','selected')),
      recipient_ids TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS notice_rule_implementations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      notice_id INTEGER NOT NULL REFERENCES notice_rules(id),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      employee_name TEXT NOT NULL,
      printed INTEGER NOT NULL DEFAULT 0 CHECK(printed IN (0,1)),
      photos TEXT NOT NULL DEFAULT '[]',
      statement TEXT NOT NULL DEFAULT '',
      boss_comment TEXT NOT NULL DEFAULT '',
      review_status TEXT NOT NULL DEFAULT '还没处理' CHECK(review_status IN ('通过','打回','还没处理')),
      printed_at TEXT,
      photos_uploaded_at TEXT,
      statement_at TEXT,
      submitted_at TEXT,
      reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(notice_id, employee_id)
    );
    CREATE INDEX IF NOT EXISTS idx_notice_rules_published ON notice_rules(published_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_notice_implementations_employee ON notice_rule_implementations(employee_id, notice_id);
  `);

  // 通知（老板向下发工作交代）：通知本身 + 每个接收员工一条记录
  database.exec(`
    CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      attachments TEXT DEFAULT '[]',
      type TEXT NOT NULL DEFAULT '短通知' CHECK(type IN ('长通知','短通知')),
      deadline TEXT DEFAULT '',
      recalled INTEGER NOT NULL DEFAULT 0,
      rule_id INTEGER DEFAULT NULL,
      converted_rule_id INTEGER DEFAULT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS announcement_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      announcement_id INTEGER NOT NULL REFERENCES announcements(id),
      employee_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '待读' CHECK(status IN ('待读','已读待复述','已复述待确认','已确认','需重述','逾期')),
      retell_content TEXT DEFAULT '',
      retell_th TEXT DEFAULT '',
      retell_zh TEXT DEFAULT '',
      reject_comment TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(announcement_id, employee_name)
    );
    CREATE INDEX IF NOT EXISTS idx_announcement_recipients_announcement ON announcement_recipients(announcement_id);
    CREATE INDEX IF NOT EXISTS idx_announcement_recipients_employee ON announcement_recipients(employee_name);
  `);

  // 通知逾期闭环：员工逾期 → 生成的管理员待办映射（同一员工+同一通知只生成一次）
  database.exec(`
    CREATE TABLE IF NOT EXISTS announcement_overdue_todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      announcement_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      todo_id INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(announcement_id, employee_name)
    );
    CREATE INDEX IF NOT EXISTS idx_announcement_overdue_todos_announcement ON announcement_overdue_todos(announcement_id);
    CREATE INDEX IF NOT EXISTS idx_announcement_overdue_todos_todo ON announcement_overdue_todos(todo_id);
  `);

  // 规则库：长通知可转成规则；规则可更新覆盖（旧内容存历史）
  database.exec(`
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS rule_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_id INTEGER NOT NULL REFERENCES rules(id),
      title TEXT DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      changed_by TEXT DEFAULT '',
      changed_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_rule_history_rule_id ON rule_history(rule_id);
  `);

  // 每日工作记录（日报）：每人每天一份，可补交昨天，老板可退回
  database.exec(`
    CREATE TABLE IF NOT EXISTS work_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      report_date TEXT NOT NULL,
      completed_items TEXT NOT NULL DEFAULT '[]',
      completed_items_zh TEXT NOT NULL DEFAULT '',
      summary TEXT DEFAULT '',
      summary_zh TEXT NOT NULL DEFAULT '',
      tomorrow_plan TEXT DEFAULT '',
      tomorrow_plan_zh TEXT NOT NULL DEFAULT '',
      problems TEXT DEFAULT '',
      problems_zh TEXT NOT NULL DEFAULT '',
      related_objects TEXT NOT NULL DEFAULT '[]',
      ai_label TEXT DEFAULT '',
      ai_comment TEXT DEFAULT '',
      boss_rating INTEGER NOT NULL DEFAULT 0,
      boss_comment TEXT DEFAULT '',
      rejection_reason TEXT NOT NULL DEFAULT '',
      risk_flag INTEGER NOT NULL DEFAULT 0,
      risk_desc TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT '已提交' CHECK(status IN ('已提交','退回')),
      is_backfill INTEGER NOT NULL DEFAULT 0,
      submitted_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_name, report_date)
    );
    CREATE INDEX IF NOT EXISTS idx_work_reports_employee ON work_reports(employee_name);
    CREATE INDEX IF NOT EXISTS idx_work_reports_date ON work_reports(report_date);
  `);

  // 工作记录迁移：关联业务对象（项目/客户/订单）
  const workReportColumns = database.prepare("PRAGMA table_info(work_reports)").all() as { name: string }[];
  for (const column of ["completed_items_zh", "summary_zh", "tomorrow_plan_zh", "problems_zh", "rejection_reason"]) {
    if (!workReportColumns.some((existing) => existing.name === column)) {
      database.exec(`ALTER TABLE work_reports ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }
  try { database.exec("ALTER TABLE work_reports ADD COLUMN related_objects TEXT NOT NULL DEFAULT '[]'"); } catch {}
  // 工作记录迁移：AI 质量标签/简评 + 老板星级/点评
  try { database.exec("ALTER TABLE work_reports ADD COLUMN ai_label TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE work_reports ADD COLUMN ai_comment TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE work_reports ADD COLUMN boss_rating INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE work_reports ADD COLUMN boss_comment TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE work_reports ADD COLUMN risk_flag INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE work_reports ADD COLUMN risk_desc TEXT DEFAULT ''"); } catch {}

  // 工作记录提醒去重表：同一员工 + 同一天 + 同类提醒（补交待办 / 下午催交通知）只生成一次
  database.exec(`
    CREATE TABLE IF NOT EXISTS work_report_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      report_date TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('todo','notify')),
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_name, report_date, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_work_report_reminders_date ON work_report_reminders(report_date);
  `);

  // 会议记录（会议通知）：参会人存员工名 JSON 数组，发起人是管理员
  database.exec(`
    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      meeting_date TEXT NOT NULL,
      topics TEXT NOT NULL DEFAULT '[]',
      story TEXT NOT NULL DEFAULT '',
      meeting_time TEXT DEFAULT '',
      agenda TEXT DEFAULT '',
      participants TEXT NOT NULL DEFAULT '[]',
      creator TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_meetings_date ON meetings(meeting_date);
    CREATE INDEX IF NOT EXISTS idx_meetings_creator ON meetings(creator);
  `);
  const meetingColumns = database.prepare("PRAGMA table_info(meetings)").all() as { name: string }[];
  if (!meetingColumns.some((column) => column.name === "topics")) {
    database.exec("ALTER TABLE meetings ADD COLUMN topics TEXT NOT NULL DEFAULT '[]'");
  }
  if (!meetingColumns.some((column) => column.name === "story")) {
    database.exec("ALTER TABLE meetings ADD COLUMN story TEXT NOT NULL DEFAULT ''");
  }

  // 会议心得：同一场会议员工可提交多条，图片存 JSON 数组
  database.exec(`
    CREATE TABLE IF NOT EXISTS meeting_reflections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      content_zh TEXT NOT NULL DEFAULT '',
      rejection_reason TEXT NOT NULL DEFAULT '',
      images TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '已提交' CHECK(status IN ('已提交','退回')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_reflections_meeting ON meeting_reflections(meeting_id);
    CREATE INDEX IF NOT EXISTS idx_meeting_reflections_employee ON meeting_reflections(employee_name);
  `);
  const reflectionColumns = database.prepare("PRAGMA table_info(meeting_reflections)").all() as { name: string }[];
  if (!reflectionColumns.some((column) => column.name === "content_zh")) {
    database.exec("ALTER TABLE meeting_reflections ADD COLUMN content_zh TEXT NOT NULL DEFAULT ''");
  }
  if (!reflectionColumns.some((column) => column.name === "rejection_reason")) {
    database.exec("ALTER TABLE meeting_reflections ADD COLUMN rejection_reason TEXT NOT NULL DEFAULT ''");
  }

  // 会议提醒去重表：同一员工 + 同一场会议 + 同类提醒（下午催交通知 / 第二天补交待办）只生成一次
  database.exec(`
    CREATE TABLE IF NOT EXISTS meeting_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meeting_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('todo','notify')),
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(meeting_id, employee_name, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_meeting_reminders_meeting ON meeting_reminders(meeting_id);
  `);

  // 资产台账：账号/密码/证件/设备等登记簿，敏感字段（账号/密码/手机号/证件号/收款账号）加密存储
  database.exec(`
    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_type TEXT NOT NULL,
      asset_subtype TEXT DEFAULT '',
      name TEXT DEFAULT '',
      account TEXT DEFAULT '',
      password TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      id_number TEXT DEFAULT '',
      payment_account TEXT DEFAULT '',
      url TEXT DEFAULT '',
      ownership TEXT NOT NULL DEFAULT '公司自有',
      customer_name TEXT DEFAULT '',
      expiry_date TEXT DEFAULT '',
      device_type TEXT DEFAULT '',
      brand_model TEXT DEFAULT '',
      serial_number TEXT DEFAULT '',
      device_owner TEXT DEFAULT '',
      device_status TEXT DEFAULT '',
      remark TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_assets_type ON assets(asset_type);
    CREATE INDEX IF NOT EXISTS idx_assets_uploaded_by ON assets(uploaded_by);
  `);

  // 资产查看留痕：谁在什么时间查看了/复制了哪条资产的哪个敏感字段
  database.exec(`
    CREATE TABLE IF NOT EXISTS asset_view_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL,
      viewer TEXT DEFAULT '',
      action TEXT DEFAULT '',
      field_name TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_asset_view_logs_asset ON asset_view_logs(asset_id);
  `);

  // 资产到期提醒去重表：同一资产 + 同一到期时间只提醒一次
  database.exec(`
    CREATE TABLE IF NOT EXISTS asset_expiry_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL,
      expiry_date TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(asset_id, expiry_date)
    );
  `);

  // 资产子分类：全员共用，可新增/删/改
  database.exec(`
    CREATE TABLE IF NOT EXISTS asset_subcategories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 通知接收人迁移：复述内容拆成泰语/中文两份
  try { database.exec("ALTER TABLE announcement_recipients ADD COLUMN retell_th TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE announcement_recipients ADD COLUMN retell_zh TEXT DEFAULT ''"); } catch {}
  // 通知迁移：撤回标记（管理员撤回后员工看到「已撤回」）
  try { database.exec("ALTER TABLE announcements ADD COLUMN recalled INTEGER NOT NULL DEFAULT 0"); } catch {}
  // 通知迁移：规则库关联（rule_id=该通知是某规则的待覆盖更新；converted_rule_id=该长通知已转成的规则）
  try { database.exec("ALTER TABLE announcements ADD COLUMN rule_id INTEGER DEFAULT NULL"); } catch {}
  try { database.exec("ALTER TABLE announcements ADD COLUMN converted_rule_id INTEGER DEFAULT NULL"); } catch {}

  // Already-current tables are untouched; old CHECK extensions are atomic across workers.
  // 2026-10-03 合并：远端新增的问题跟踪四类与工资单通知类型也走这里（远端原写法每次启动改名重建并吞错）。
  expandLegacyCheck(database, "notifications", "type", ["leave_overdue", "problem_assigned", "problem_followup", "problem_accepted", "problem_rejected", "payslip", "demerit_resign", "info_change_request", "工单指派", "工单完成", "待办指派", "待办完成", "规则更新", "老板通知", "日报提醒", "日报风险", "会议提醒", "资产到期提醒", "日报点评"]);

  // 消息中心迁移：隐藏字段 + 旧「工单指派」类型统一改成中文值
  try { database.exec("ALTER TABLE notifications ADD COLUMN hidden INTEGER DEFAULT 0"); } catch {}
  database.prepare("UPDATE notifications SET type = '工单指派' WHERE type = 'issue_assigned'").run();

  // 模板库
  database.exec(`
    CREATE TABLE IF NOT EXISTS templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('contract','evaluation','finance')),
      category TEXT DEFAULT '',
      data_json TEXT DEFAULT '{}',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // 内部管理 - 请假
  database.exec(`
    CREATE TABLE IF NOT EXISTS leave_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      leave_type TEXT DEFAULT '事假' CHECK(leave_type IN ('事假','病假','年假','调休','法定假日','其他')),
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      destination TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      status TEXT DEFAULT '待审批' CHECK(status IN ('待审批','已通过','已驳回')),
      approved_by TEXT DEFAULT '',
      approved_at TEXT,
      rejection_reason TEXT DEFAULT '',
      start_time TEXT DEFAULT '09:00',
      end_time TEXT DEFAULT '17:00',
      images TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // leave_requests 迁移：补列
  try { database.exec("ALTER TABLE leave_requests ADD COLUMN images TEXT DEFAULT '[]'"); } catch {}
  try { database.exec("ALTER TABLE leave_requests ADD COLUMN destination TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_requests ADD COLUMN rejection_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_requests ADD COLUMN start_time TEXT DEFAULT '09:00'"); } catch {}
  try { database.exec("ALTER TABLE leave_requests ADD COLUMN end_time TEXT DEFAULT '17:00'"); } catch {}
  expandLegacyCheck(database, "leave_requests", "leave_type", ["调休", "法定假日"]);
  ensureLeavePaySchema(database);


  // 泰国法定假日表（每年13天固定假日）
  database.exec(`
    CREATE TABLE IF NOT EXISTS thai_holidays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      date TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  // 确保 year+date 唯一索引，防止模块热重载时重复写入
  try { database.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_thai_holidays_year_date ON thai_holidays(year, date)"); } catch {}
  // 写入 2026 年泰国法定假日（13天），INSERT OR IGNORE 防重复
  try {
    const holidayInsert = database.prepare("INSERT OR IGNORE INTO thai_holidays (year, date, name) VALUES (?, ?, ?)");
    const holidays2026 = [
      ["2026-01-01", "元旦 (วันขึ้นปีใหม่)"],
      ["2026-03-03", "万佛节 (วันมาฆบูชา)"],
      ["2026-04-06", "扎克里王朝纪念日 (วันจักรี)"],
      ["2026-04-13", "宋干节·泼水节 (วันสงกรานต์)"],
      ["2026-04-14", "宋干节·家庭日 (วันสงกรานต์)"],
      ["2026-04-15", "宋干节·敬老日 (วันสงกรานต์)"],
      ["2026-05-01", "劳动节 (วันแรงงานแห่งชาติ)"],
      ["2026-05-04", "国王加冕纪念日 (วันฉัตรมงคล)"],
      ["2026-05-24", "佛诞节 (วันวิสาขบูชา)"],
      ["2026-07-28", "国王诞辰 (วันเฉลิมพระชนมพรรษา)"],
      ["2026-08-12", "母亲节 (วันแม่แห่งชาติ)"],
      ["2026-10-13", "拉玛九世纪念日 (วันคล้ายวันสวรรคต)"],
      ["2026-12-05", "父亲节 (วันพ่อแห่งชาติ)"],
    ];
    for (const h of holidays2026) holidayInsert.run(2026, h[0], h[1]);
  } catch {}

  // 奖惩制度 - 积分规则表
  database.exec(`
    CREATE TABLE IF NOT EXISTS points_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_name TEXT NOT NULL,
      rule_key TEXT NOT NULL UNIQUE,
      points INTEGER NOT NULL,
      rule_type TEXT DEFAULT 'auto' CHECK(rule_type IN ('auto','manual')),
      description TEXT DEFAULT '',
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 奖惩制度 - 积分记录表
  database.exec(`
    CREATE TABLE IF NOT EXISTS points_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      points INTEGER NOT NULL,
      reason TEXT NOT NULL,
      rule_key TEXT DEFAULT '',
      ref_id TEXT DEFAULT '',
      ref_type TEXT DEFAULT '',
      is_manual INTEGER DEFAULT 0,
      is_appealed INTEGER DEFAULT 0,
      appeal_reason TEXT DEFAULT '',
      appeal_status TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // ── 以下表在开发过程中逐步新增，补充在此确保部署时自动建表 ──
  database.exec(`
    CREATE TABLE IF NOT EXISTS peer_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      voter TEXT NOT NULL,
      nominee TEXT NOT NULL,
      reason TEXT DEFAULT '',
      month TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS client_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      responsible_person TEXT DEFAULT '',
      overall INTEGER NOT NULL DEFAULT 3 CHECK(overall BETWEEN 1 AND 5),
      attitude INTEGER NOT NULL DEFAULT 3 CHECK(attitude BETWEEN 1 AND 5),
      speed INTEGER NOT NULL DEFAULT 3 CHECK(speed BETWEEN 1 AND 5),
      professionalism INTEGER NOT NULL DEFAULT 3 CHECK(professionalism BETWEEN 1 AND 5),
      comment TEXT DEFAULT '',
      feedback_type TEXT DEFAULT 'client' CHECK(feedback_type IN ('client','internal')),
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 迁移旧 client_feedback 表（如果是从旧结构升级）
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN comment TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN overall INTEGER NOT NULL DEFAULT 3 CHECK(overall BETWEEN 1 AND 5)"); } catch {}
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN attitude INTEGER NOT NULL DEFAULT 3 CHECK(attitude BETWEEN 1 AND 5)"); } catch {}
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN speed INTEGER NOT NULL DEFAULT 3 CHECK(speed BETWEEN 1 AND 5)"); } catch {}
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN professionalism INTEGER NOT NULL DEFAULT 3 CHECK(professionalism BETWEEN 1 AND 5)"); } catch {}

  database.exec(`
    CREATE TABLE IF NOT EXISTS feedback_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      order_id TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT (datetime('now')),
      submitted INTEGER NOT NULL DEFAULT 0,
      submitted_at TEXT DEFAULT ''
    );
  `);
  // 这三张表原先只在各自路由文件里用 ensureTable() 首次访问才建，
  // 导致别处（如客户删除的级联清理）引用时可能"no such table"。统一在这里建。
  database.exec(`
    CREATE TABLE IF NOT EXISTS wht_step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      step_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS wht_record_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      file_url TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS vat_step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      step_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 50ทวิ 证书需要「收入额」和「税率」：wht_records.amount 是应扣税额（对账表里进 tax_payable），
  // 之前证书把它当成收入额再乘 3% 算税，数字整个是错的
  // WHT amount/rate columns are created/migrated after wht_records exists (below).

  // 一次性数据订正：阶段完成后的达人状态。
  // 旧代码三个阶段完成一律写「已入池」，签约走完的达人被标成"回池子里了"，业务含义正好相反。
  // 只订正那些明确是"阶段完成"且状态还停在已入池的记录，不动其他状态（可能是人工改过的）。
  try {
    const fixed = database.prepare(
      "UPDATE influencers SET status = '已签约' WHERE phase = 'completed_contract' AND status = '已入池'"
    ).run();
    const fixed2 = database.prepare(
      "UPDATE influencers SET status = '已完成' WHERE phase = 'completed_incubation' AND status = '已入池'"
    ).run();
    if (fixed.changes || fixed2.changes) {
      console.log(`[DB] 订正阶段完成状态：签约完成 ${fixed.changes} 条 → 已签约，孵化完成 ${fixed2.changes} 条 → 已完成`);
    }
  } catch (e) {
    console.error("[DB] 订正达人阶段状态失败:", e);
  }

  // 客户端口账号 → 可见客户公司 的显式映射。
  //
  // 之前外部接口是拿「登录账号的姓名」去匹配 orders.customer_name：
  //   WHERE o.customer_name = payload.name
  // 两个问题：同名客户会互相看到对方的订单；账号改名就立刻失联。
  // 而且 customers 表是销售客户池（潜在/跟进中/已合作），并不是客户注册表——
  // 实测 14 个订单里只有 1 个能在池子里找到同名记录，所以也不能靠它做关联。
  // 这里用一张显式映射表：一个客户账号可以关联多个公司名，管理员维护。
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_account_customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      customer_name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, customer_name)
    );
    CREATE INDEX IF NOT EXISTS idx_cac_employee ON client_account_customers(employee_id);
  `);

  // ── 性能索引 ──
  // 2026-09-11 修复全新空库初始化必炸的问题：这个索引块原本排在建表语句中间，
  // 而 vat_records / wht_records / influencer_documents 等表在它之后才创建——
  // 老库表早就存在所以从不发作，空库第一次 initTables 就在这里抛
  // "no such table"，建表半途中断。整块移到 initTables 末尾（所有表之后），
  // 语句一字未改，对存量库无影响（全部 IF NOT EXISTS）。
  // 建库之初只有 4 个索引，53 张表里绝大多数外键列都在裸奔，每次按 order_id /
  // record_id / influencer_id 查子表都是全表扫描。数据量小的时候看不出来，
  // vat_step_documents 已经 792 行、vat_record_steps 768 行，再涨就会明显卡。
  //
  // 索引不是照着外键无脑建的，是按实际查询模式来的（统计自 API 里的 WHERE 子句）：
  //   customer_id + year_month  出现 20 次 → 建复合索引，它同时也能服务单独按
  //                                           customer_id 查的场景（最左前缀）
  //   record_id / order_id / influencer_id   是各自子表最主要的过滤列
  //   employee_name + date      考勤查询的固定组合
  //
  // 全部 IF NOT EXISTS，重复执行无副作用；线上容器重启会自动补上，不需要停机。
  // 验证方式：EXPLAIN QUERY PLAN 应显示 SEARCH 而不是 SCAN（见 scripts/test-flows.js）
  // （本块已移至 initTables 末尾，紧跟建表语句之后）



  // ── 内部聊天 ──
  // 会话表：1 对 1 私聊（跟谁聊）。约定 user_a < user_b，配合 UNIQUE 防止同一对产生重复会话。
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_a TEXT NOT NULL,
      user_b TEXT NOT NULL,
      last_message_at TEXT DEFAULT '',
      last_message_preview TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_a, user_b)
    );
  `);

  // 群聊表：存群
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      owner TEXT DEFAULT '',
      description TEXT DEFAULT '',
      background TEXT DEFAULT '',
      announcement TEXT DEFAULT '',
      avatar TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 群成员表：存群里有哪些人
  database.exec(`
    CREATE TABLE IF NOT EXISTS group_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id INTEGER NOT NULL REFERENCES chat_groups(id),
      member TEXT NOT NULL,
      role TEXT DEFAULT 'member' CHECK(role IN ('owner','member')),
      muted INTEGER DEFAULT 0,
      joined_at TEXT DEFAULT (datetime('now')),
      UNIQUE(group_id, member)
    );
  `);

  // 消息表：存每条消息（发送人/接收人/内容/时间/已读未读）
  // conversation_id = 私聊会话，group_id = 群聊，二者互斥（其一为空，另一个有值）
  database.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER,
      group_id INTEGER,
      sender TEXT NOT NULL,
      receiver TEXT DEFAULT '',
      content TEXT NOT NULL,
      image_url TEXT DEFAULT '',
      order_id TEXT DEFAULT '',
      is_read INTEGER DEFAULT 0,
      read_at TEXT,
      recalled INTEGER DEFAULT 0,
      reply_to INTEGER,
      reply_preview TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // messages 迁移：补 image_url / order_id / recalled / reply_to / reply_preview 列
  try { database.exec("ALTER TABLE messages ADD COLUMN image_url TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE messages ADD COLUMN order_id TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE messages ADD COLUMN recalled INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE messages ADD COLUMN reply_to INTEGER"); } catch {}
  try { database.exec("ALTER TABLE messages ADD COLUMN reply_preview TEXT DEFAULT ''"); } catch {}

  // chat_groups 迁移：补 background / announcement / avatar 列（群背景 / 群公告 / 群头像）
  try { database.exec("ALTER TABLE chat_groups ADD COLUMN background TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE chat_groups ADD COLUMN announcement TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE chat_groups ADD COLUMN avatar TEXT DEFAULT ''"); } catch {}

  // group_members 迁移：补 muted 列（成员对单个群的免打扰，各设各的）
  try { database.exec("ALTER TABLE group_members ADD COLUMN muted INTEGER DEFAULT 0"); } catch {}

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_conversations_user_a ON conversations(user_a);
    CREATE INDEX IF NOT EXISTS idx_conversations_user_b ON conversations(user_b);
    CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_messages_group_id ON messages(group_id);
    CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
    CREATE INDEX IF NOT EXISTS idx_group_members_group_id ON group_members(group_id);
    CREATE INDEX IF NOT EXISTS idx_group_members_member ON group_members(member);
  `);

  // 群聊已读回执：记录每个成员读了哪条群消息（发送人发送时自动计入已读）
  database.exec(`
    CREATE TABLE IF NOT EXISTS message_reads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      member TEXT NOT NULL,
      read_at TEXT DEFAULT (datetime('now')),
      UNIQUE(message_id, member)
    );
    CREATE INDEX IF NOT EXISTS idx_message_reads_message_id ON message_reads(message_id);
  `);

  // 群聊 @提醒：记录每条群消息 @ 了哪些成员，及该成员是否已读（看完提醒即消）
  database.exec(`
    CREATE TABLE IF NOT EXISTS message_mentions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      member TEXT NOT NULL,
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(message_id, member)
    );
    CREATE INDEX IF NOT EXISTS idx_message_mentions_member ON message_mentions(member);
  `);

  // 聊天 AI 总结缓存：同一会话 + 同一时间段只总结一次，结果落库复用
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key TEXT NOT NULL,
      from_at TEXT NOT NULL,
      to_at TEXT NOT NULL,
      topics TEXT NOT NULL DEFAULT '',
      conclusions TEXT NOT NULL DEFAULT '',
      todos TEXT NOT NULL DEFAULT '',
      commitments TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(scope_key, from_at, to_at)
    );
  `);

  // 会话置顶：每个用户各自置顶自己的会话（scope_key 形如 direct:姓名 / group:群id）
  database.exec(`
    CREATE TABLE IF NOT EXISTS pinned_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_name TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      pinned_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_name, scope_key)
    );
  `);

  // 消息翻译缓存：同一条消息 + 目标语言只翻译一次
  database.exec(`
    CREATE TABLE IF NOT EXISTS message_translations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      target TEXT NOT NULL,
      translated TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(message_id, target)
    );
  `);

  // 消息表情反应：某人对某条消息加了某个表情（同一人同一消息同一表情只一条）
  database.exec(`
    CREATE TABLE IF NOT EXISTS message_reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL,
      user_name TEXT NOT NULL,
      emoji TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(message_id, user_name, emoji)
    );
  `);

  // 打字状态：某人在某个会话/群里正在输入（记录最近一次打字时间）
  database.exec(`
    CREATE TABLE IF NOT EXISTS typing_status (
      user_name TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_name, scope_key)
    );
  `);

  // ── 强制修改初始密码 ──
  // 种子数据给所有账号设的都是 123456，而系统原本连改密码的接口都没有，
  // 所以"通知大家自己改"根本无从改起。这里加一个标记：还在用初始密码的账号
  // 登录后必须先改密码才能进系统。
  let addedMustChange = false;
  try { database.exec("ALTER TABLE employees ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0"); addedMustChange = true; } catch {}
  // 每次改密/重置都递增。JWT 内的版本必须与数据库一致，旧凭证因此立即失效。
  try { database.exec("ALTER TABLE employees ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN locked_until INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN status TEXT NOT NULL DEFAULT '在职' CHECK(status IN ('在职','离职','试用期','待离职','停薪留职'))"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN avatar TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN chat_background TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN base_salary REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN diligence_bonus REAL"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN skill_allowance REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN hire_date TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN gender TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN birth_date TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN phone TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN address TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN id_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN department TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN position TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN contract_term TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN bank_name TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN bank_account TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN emergency_name TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN emergency_phone TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN emergency_relation TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN education TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN skills TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN notes TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN bazi TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN fortune TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN passport_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN social_security_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN tax_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN work_permit_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN work_permit_expiry TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN visa_expiry TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN resignation_date TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN resignation_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_ai_analyses ADD COLUMN detail TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN authorization TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN review_status TEXT DEFAULT '待核查'"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN review_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN reviewed_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN reviewed_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE leave_medical_proofs ADD COLUMN warning_sent INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN family_factors TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN relationship_factors TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN health_factors TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN other_factors TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN family_factor_remark TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN relationship_factor_remark TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN health_factor_remark TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employee_personal_notes ADD COLUMN other_factor_remark TEXT DEFAULT ''"); } catch {}
  // 一次性回填：仅在「列首次新增」时，把还在用 123456 的账号标记为待改密。
  // 之后每次启动都不重跑——否则会覆盖管理员重置/止血对 must_change_password 的修改，
  // 导致「清掉标志 → 重启又变回 1 → 反复掉线」。
  if (addedMustChange) {
    try {
      const users = database.prepare("SELECT id, password FROM employees").all() as { id: number; password: string }[];
      const mark = database.prepare("UPDATE employees SET must_change_password = 1 WHERE id = ?");
      for (const u of users) {
        if (u.password && bcrypt.compareSync("123456", u.password)) mark.run(u.id);
      }
    } catch { /* 首次建表时可能还没有数据，忽略 */ }
  }

  // 手动改过状态的客户不再被自动流转规则覆盖
  try { database.exec("ALTER TABLE customers ADD COLUMN status_locked INTEGER NOT NULL DEFAULT 0"); } catch {}

  // VAT/WHT 客户改为软删除：物理删除会让已归档申报记录的 customer_id 悬空，
  // 而列表用的是 INNER JOIN，历史记录会彻底查不到（还得为此全局关外键）
  // Additive soft-delete migration runs only after BOTH customer tables exist (below).

  // ref_type 区分评价对象：'order' = 业务订单（order_id 形如 ORD-xxx）
  // 'vat' = VAT 申报记录（order_id 形如 VAT-12，加前缀避免与订单号撞 UNIQUE 约束）
  try { database.exec("ALTER TABLE feedback_tokens ADD COLUMN ref_type TEXT NOT NULL DEFAULT 'order'"); } catch {}
  try { database.exec("ALTER TABLE client_feedback ADD COLUMN ref_type TEXT NOT NULL DEFAULT 'order'"); } catch {}


  database.exec(`
    CREATE TABLE IF NOT EXISTS vat_customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT NOT NULL,
      tax_id TEXT DEFAULT '',
      contact TEXT DEFAULT '',
      deleted INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '启用' CHECK(status IN ('启用','暂停','已终止')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS vat_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES vat_customers(id),
      year_month TEXT NOT NULL,
      progress TEXT NOT NULL DEFAULT '收资料',
      notes TEXT DEFAULT '',
      amount REAL DEFAULT 0,
      assignee TEXT DEFAULT '',
      file_paths TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS vat_record_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL REFERENCES vat_records(id),
      step_name TEXT NOT NULL,
      step_order INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT '待处理',
      assignee TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      payment_status TEXT DEFAULT '',
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS vat_reconciliation (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES vat_customers(id),
      year_month TEXT NOT NULL,
      tax_payable REAL DEFAULT 0,
      tax_paid REAL DEFAULT 0,
      tax_unpaid REAL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS vat_step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      step_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vat_step_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      step_id INTEGER NOT NULL,
      record_id INTEGER NOT NULL,
      document_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('uploaded','pending'))
    );

    CREATE TABLE IF NOT EXISTS vat_record_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      file_url TEXT DEFAULT '',
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vat_record_finances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'income' CHECK(type IN ('income','expense')),
      amount REAL NOT NULL DEFAULT 0,
      description TEXT DEFAULT '',
      payment_method TEXT DEFAULT '',
      slip_number TEXT DEFAULT '',
      slip_file TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'paid' CHECK(status IN ('paid','pending','cancelled')),
      currency TEXT DEFAULT 'CNY',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);


  // VAT 第二轮迁移
  try { database.exec("ALTER TABLE vat_record_steps ADD COLUMN started_at TEXT"); } catch {}
  try { database.exec("ALTER TABLE vat_record_steps ADD COLUMN payment_status TEXT DEFAULT ''"); } catch {}

  // 触发自动积分规则
  try { seedPointsRulesZ(database); } catch {}


  // Migrations for existing databases
  try { database.exec("ALTER TABLE finances ADD COLUMN payment_method TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN slip_number TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE documents ADD COLUMN direction TEXT DEFAULT 'client_to_us' CHECK(direction IN ('client_to_us', 'us_to_client'))"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN email TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN role TEXT DEFAULT 'employee' CHECK(role IN ('admin','employee','client'))"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN api_key TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN type TEXT DEFAULT '正常' CHECK(type IN ('正常','补签','请假'))"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN ip_address TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN user_agent TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN check_in_ip TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN check_out_ip TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN check_in_photo TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance ADD COLUMN check_out_photo TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance_requests ADD COLUMN photo TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE attendance_requests ADD COLUMN rejection_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE employees ADD COLUMN password TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN slip_file TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN verify_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN verify_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN verify_note TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN created_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE documents ADD COLUMN file_url TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE certificates ADD COLUMN file_url TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE orders ADD COLUMN currency TEXT DEFAULT 'CNY' CHECK(currency IN ('CNY','THB'))"); } catch {}
  try { database.exec("ALTER TABLE finances ADD COLUMN currency TEXT DEFAULT 'CNY' CHECK(currency IN ('CNY','THB'))"); } catch {}
  // Migration: make documents.order_id nullable (drop FK constraint)
  // Only runs once: checks if order_id still has NOT NULL (notnull=1 in PRAGMA table_info)
  try {
    const docsCols = database.prepare("PRAGMA table_info(documents)").all() as { name: string; notnull: number }[];
    const orderIdCol = docsCols.find(c => c.name === "order_id");
    if (orderIdCol && orderIdCol.notnull === 1) {
      database.exec(`
        PRAGMA foreign_keys = OFF;
        CREATE TABLE documents_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id TEXT DEFAULT '',
          name TEXT NOT NULL,
          file_type TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT '待审核',
          direction TEXT DEFAULT 'client_to_us' CHECK(direction IN ('client_to_us','us_to_client')),
          file_url TEXT DEFAULT '',
          uploaded_by TEXT DEFAULT '',
          created_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO documents_new SELECT * FROM documents;
        DROP TABLE documents;
        ALTER TABLE documents_new RENAME TO documents;
        PRAGMA foreign_keys = ON;
      `);
    }
  } catch {}
  try { database.exec("ALTER TABLE orders ADD COLUMN trademark_name TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE orders ADD COLUMN cancel_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE audit_logs ADD COLUMN old_value TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE audit_logs ADD COLUMN new_value TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE audit_logs ADD COLUMN field_name TEXT DEFAULT ''"); } catch {}
  // Migration: influencer module tables (added 2026-07)
  try { database.exec("CREATE TABLE IF NOT EXISTS influencer_steps (id INTEGER PRIMARY KEY AUTOINCREMENT, influencer_id INTEGER NOT NULL REFERENCES influencers(id), step_name TEXT NOT NULL, step_order INTEGER NOT NULL, phase TEXT DEFAULT 'discovery' CHECK(phase IN ('discovery','contract','incubation')), status TEXT NOT NULL DEFAULT '待处理', assignee TEXT DEFAULT '', notes TEXT DEFAULT '', stop_reason TEXT DEFAULT '', completed_at TEXT, created_at TEXT DEFAULT (datetime('now')))"); } catch {}
  try { database.exec("CREATE TABLE IF NOT EXISTS influencer_step_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, step_id INTEGER NOT NULL REFERENCES influencer_steps(id), influencer_id INTEGER NOT NULL REFERENCES influencers(id), content TEXT NOT NULL, created_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))"); } catch {}
  try { database.exec("ALTER TABLE influencer_steps ADD COLUMN stop_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE order_steps ADD COLUMN started_at TEXT"); } catch {}
  try { database.exec("ALTER TABLE influencer_steps ADD COLUMN started_at TEXT"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN line_id TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN monthly_gmv TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN live_stream_ratio TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN contact_time TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN reply_status TEXT DEFAULT '待联系' CHECK(reply_status IN ('待联系','已联系','已回复','未回复','不回复'))"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN phase TEXT DEFAULT 'discovery'"); } catch {}
  try { database.exec("CREATE TABLE IF NOT EXISTS influencer_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, influencer_id INTEGER NOT NULL REFERENCES influencers(id), name TEXT NOT NULL, file_type TEXT DEFAULT '', file_url TEXT DEFAULT '', status TEXT DEFAULT '已审核', uploaded_by TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))"); } catch {}
  try { database.exec("CREATE TABLE IF NOT EXISTS influencer_finances (id INTEGER PRIMARY KEY AUTOINCREMENT, influencer_id INTEGER NOT NULL REFERENCES influencers(id), type TEXT NOT NULL CHECK(type IN ('income','expense')), amount REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', description TEXT DEFAULT '', payment_method TEXT DEFAULT '', slip_number TEXT DEFAULT '', slip_file TEXT DEFAULT '', currency TEXT DEFAULT 'CNY', created_at TEXT DEFAULT (datetime('now')))"); } catch {}
  try { database.exec("CREATE TABLE IF NOT EXISTS influencer_certificates (id INTEGER PRIMARY KEY AUTOINCREMENT, influencer_id INTEGER NOT NULL REFERENCES influencers(id), certificate_number TEXT DEFAULT '', product_name TEXT DEFAULT '', issue_date TEXT DEFAULT '', expiry_date TEXT DEFAULT '', status TEXT DEFAULT 'valid', notes TEXT DEFAULT '', file_url TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))"); } catch {}
  try { database.exec("CREATE TABLE IF NOT EXISTS discovery_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_number TEXT NOT NULL, category TEXT DEFAULT '', creator TEXT DEFAULT '', status TEXT DEFAULT 'active' CHECK(status IN ('active','completed')), created_at TEXT DEFAULT (datetime('now')), completed_at TEXT)"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN discovery_task_id INTEGER REFERENCES discovery_tasks(id)"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN gmv_amount TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN gmv_tier TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN gmv_score INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN live_duration_tier TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN live_duration_score INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN live_frequency_tier TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN live_frequency_score INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN professionalism_tier TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN professionalism_score INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN total_score INTEGER DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN final_rating TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencer_evaluations ADD COLUMN live_gmv TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE influencers ADD COLUMN code TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE points_records ADD COLUMN status TEXT DEFAULT '有效' CHECK(status IN ('有效','已救回','已撤销'))"); } catch {}
  try { database.exec("ALTER TABLE points_records ADD COLUMN undone_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE points_records ADD COLUMN undone_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE issue_tickets ADD COLUMN resolve_screenshot TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE issue_tickets ADD COLUMN description_zh TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE customers ADD COLUMN claimed_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE customers ADD COLUMN need_more_contact INTEGER NOT NULL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE customer_follow_ups ADD COLUMN images TEXT NOT NULL DEFAULT '[]'"); } catch {}
  try { database.exec("ALTER TABLE wht_records ADD COLUMN amount REAL DEFAULT 0"); } catch {}

  // 迁移：统一达人状态 — '评估中' → '待评估'
  try {
    const cnt = database.prepare("SELECT COUNT(*) as c FROM influencers WHERE status = '评估中'").get() as { c: number };
    if (cnt.c > 0) {
      database.prepare("UPDATE influencers SET status = '待评估', updated_at = datetime('now') WHERE status = '评估中'").run();
      console.log(`[DB] 已将 ${cnt.c} 条达人状态从 '评估中' 统一为 '待评估'`);
    }
  } catch {}

  /* ── 客户管理 ── */
  database.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT NOT NULL UNIQUE,
      industry TEXT DEFAULT '',
      company_type TEXT DEFAULT '',
      founded_at TEXT DEFAULT '',
      source_channel TEXT DEFAULT '',
      owner_name TEXT DEFAULT '',
      owner_wechat TEXT DEFAULT '',
      handler_name TEXT DEFAULT '',
      handler_wechat TEXT DEFAULT '',
      willingness TEXT DEFAULT '',
      demand_tags TEXT DEFAULT '',
      status TEXT DEFAULT '潜在' CHECK(status IN ('潜在','跟进中','已合作','沉睡')),
      claimed_by TEXT DEFAULT '',
      need_more_contact INTEGER NOT NULL DEFAULT 0,
      total_deal_amount REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS customer_follow_ups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      employee_name TEXT DEFAULT '',
      content TEXT DEFAULT '',
      images TEXT NOT NULL DEFAULT '[]',
      next_contact_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS customer_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT DEFAULT '',
      point_type TEXT NOT NULL CHECK(point_type IN ('跟进','认领','激活','升级','成交')),
      points INTEGER DEFAULT 0,
      customer_id INTEGER REFERENCES customers(id),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS point_withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      amount INTEGER NOT NULL,
      status TEXT DEFAULT '待审核' CHECK(status IN ('待审核','已通过','已驳回')),
      reviewed_by TEXT DEFAULT '',
      review_note TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      reviewed_at TEXT DEFAULT ''
    );
  `);

  /* ── 预扣税申报 ── */
  database.exec(`
    CREATE TABLE IF NOT EXISTS wht_customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company_name TEXT NOT NULL,
      tax_id TEXT DEFAULT '',
      contact TEXT DEFAULT '',
      deleted INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '启用' CHECK(status IN ('启用','暂停','已终止')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wht_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES wht_customers(id),
      year_month TEXT NOT NULL,
      subtype TEXT NOT NULL CHECK(subtype IN ('ภ.ง.ด.1','ภ.ง.ด.53')),
      progress TEXT NOT NULL DEFAULT '收资料',
      notes TEXT DEFAULT '',
      reminded INTEGER DEFAULT 0,
      amount REAL DEFAULT 0,
      income_amount REAL NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 3,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wht_record_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL REFERENCES wht_records(id),
      step_order INTEGER NOT NULL,
      step_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '待处理' CHECK(status IN ('待处理','进行中','已完成','已跳过')),
      assignee TEXT DEFAULT 'Eve',
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Both tables now exist even on the first startup. Do not swallow a missing table
  // and accidentally defer the required columns until a second process restart.
  for (const table of ["vat_customers", "wht_customers"]) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some(column => column.name === "deleted")) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`);
    }
  }

  const whtColumns = new Set((database.prepare("PRAGMA table_info(wht_records)").all() as { name: string }[]).map(column => column.name));
  if (!whtColumns.has("income_amount")) database.exec("ALTER TABLE wht_records ADD COLUMN income_amount REAL NOT NULL DEFAULT 0");
  if (!whtColumns.has("tax_rate")) database.exec("ALTER TABLE wht_records ADD COLUMN tax_rate REAL NOT NULL DEFAULT 3");

  database.exec(`
    CREATE TABLE IF NOT EXISTS wht_reconciliation (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES wht_customers(id),
      year_month TEXT NOT NULL,
      tax_payable REAL DEFAULT 0,
      tax_paid REAL DEFAULT 0,
      tax_unpaid REAL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // ── 物流板块 ──
  database.exec(`
    CREATE TABLE IF NOT EXISTS shipping_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cabinet_number TEXT NOT NULL,
      warehouse TEXT NOT NULL CHECK(warehouse IN ('义乌','深圳','广州','东莞','揭阳')),
      progress TEXT NOT NULL DEFAULT '待处理',
      creator TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipping_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES shipping_orders(id),
      step_name TEXT NOT NULL,
      step_order INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT '待处理' CHECK(status IN ('待处理','进行中','已完成','已跳过')),
      assignee TEXT DEFAULT '可爱',
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipping_step_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES shipping_orders(id),
      step_id INTEGER NOT NULL REFERENCES shipping_steps(id),
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipping_order_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES shipping_orders(id),
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 物流话术模板：分类 → 问题 → 话术 三层结构
  database.exec(`
    CREATE TABLE IF NOT EXISTS logistics_script_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS logistics_script_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      category_id INTEGER NOT NULL REFERENCES logistics_script_categories(id),
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS logistics_scripts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_id INTEGER NOT NULL REFERENCES logistics_script_questions(id),
      version_name TEXT NOT NULL DEFAULT '标准版',
      content TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_logistics_script_questions_category ON logistics_script_questions(category_id);
    CREATE INDEX IF NOT EXISTS idx_logistics_scripts_question ON logistics_scripts(question_id);

    CREATE TABLE IF NOT EXISTS logistics_script_pins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      script_id INTEGER NOT NULL REFERENCES logistics_scripts(id),
      user_name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(script_id, user_name)
    );
    CREATE INDEX IF NOT EXISTS idx_logistics_script_pins_user ON logistics_script_pins(user_name);

    CREATE TABLE IF NOT EXISTS logistics_script_copy_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      script_id INTEGER NOT NULL REFERENCES logistics_scripts(id),
      user_name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_logistics_script_copy_logs_script ON logistics_script_copy_logs(script_id);
    CREATE INDEX IF NOT EXISTS idx_logistics_script_copy_logs_user ON logistics_script_copy_logs(user_name);

    CREATE TABLE IF NOT EXISTS logistics_script_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      script_id INTEGER NOT NULL REFERENCES logistics_scripts(id),
      user_name TEXT NOT NULL,
      reason TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(script_id, user_name)
    );
    CREATE INDEX IF NOT EXISTS idx_logistics_script_feedback_script ON logistics_script_feedback(script_id);
  `);

  // 物流话术模板迁移：补最后更新人/时间字段
  try { database.exec("ALTER TABLE logistics_script_categories ADD COLUMN updated_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE logistics_script_categories ADD COLUMN updated_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE logistics_script_questions ADD COLUMN updated_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE logistics_script_questions ADD COLUMN updated_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE logistics_scripts ADD COLUMN updated_by TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE logistics_scripts ADD COLUMN updated_at TEXT DEFAULT ''"); } catch {}

  // shipping_steps 补充 started_at 列（按实际计时需要）
  try { database.exec("ALTER TABLE shipping_steps ADD COLUMN started_at TEXT"); } catch {}

  // 迁移：把备注表里 step_id=0 的订单级文件（格式 [文件] name | url）搬到独立文件表。
  // 只搬不删，原备注原样保留。用 user_version=1 标记只跑一次，避免重复迁移或复活已删除文件。
  try {
    const ver = database.pragma("user_version", { simple: true }) as number;
    if (ver < 1) {
      const notes = database.prepare(
        "SELECT id, order_id, content, created_by, created_at FROM shipping_step_notes WHERE step_id = 0"
      ).all() as { order_id: number; content: string; created_by: string; created_at: string }[];
      const insert = database.prepare(
        "INSERT INTO shipping_order_files (order_id, name, url, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?)"
      );
      let moved = 0;
      for (const n of notes) {
        const m = (n.content || "").match(/^\[文件\]\s*(.+?)\s*\|\s*(.+)$/);
        if (m) {
          insert.run(n.order_id, m[1].trim(), m[2].trim(), n.created_by || "", n.created_at);
          moved++;
        }
      }
      database.pragma("user_version = 1");
      if (moved) console.log(`[DB] 已迁移 ${moved} 条订单级文件到 shipping_order_files`);
    }
  } catch (e) { console.error("[DB] 迁移订单级文件失败:", e); }

  // 系统设置（键值对，用于全局开关等）
  database.exec(`
    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );
  `);

  // ── 问题跟踪 ──
  database.exec(`
    CREATE TABLE IF NOT EXISTS problems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_number TEXT NOT NULL UNIQUE,
      company_name TEXT NOT NULL,
      problem_type TEXT NOT NULL DEFAULT '税务问题' CHECK(problem_type IN ('税务问题','证件问题','地址变更问题','年审问题','代持问题','合同问题','金额问题')),
      status TEXT NOT NULL DEFAULT '待处理' CHECK(status IN ('待处理','跟进中','已解决','老板验收','搁置')),
      assignee TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT '普通' CHECK(priority IN ('紧急','普通','不急')),
      source TEXT NOT NULL DEFAULT '客户反馈' CHECK(source IN ('客户反馈','内部发现')),
      description TEXT DEFAULT '',
      customer_requirement TEXT DEFAULT '',
      deadline TEXT DEFAULT '',
      resolve_note TEXT DEFAULT '',
      resolved_at TEXT DEFAULT '',
      suspend_reason TEXT DEFAULT '',
      order_id TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS problem_follow_ups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL REFERENCES problems(id),
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS problem_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL REFERENCES problems(id),
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_problem_follow_ups_problem_id ON problem_follow_ups(problem_id);
    CREATE INDEX IF NOT EXISTS idx_problem_attachments_problem_id ON problem_attachments(problem_id);

    CREATE TABLE IF NOT EXISTS todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      content_zh TEXT NOT NULL DEFAULT '',
      content_zh_key TEXT NOT NULL DEFAULT '',
      assignee TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT '普通' CHECK(priority IN ('紧急','普通','不急')),
      status TEXT NOT NULL DEFAULT '未完成' CHECK(status IN ('未完成','已完成')),
      completed_at TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      seen_at TEXT DEFAULT '',
      category_id INTEGER DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS todo_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_todo_categories_created_by ON todo_categories(created_by);

    CREATE TABLE IF NOT EXISTS todo_follow_ups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      todo_id INTEGER NOT NULL REFERENCES todos(id),
      content TEXT NOT NULL,
      content_zh TEXT NOT NULL DEFAULT '',
      content_zh_key TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 0,
      images TEXT DEFAULT '[]',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS todo_images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      todo_id INTEGER NOT NULL REFERENCES todos(id),
      url TEXT NOT NULL,
      uploaded_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_todo_follow_ups_todo_id ON todo_follow_ups(todo_id);
    CREATE INDEX IF NOT EXISTS idx_todo_images_todo_id ON todo_images(todo_id);

    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      assignee TEXT DEFAULT '',
      current_phase TEXT DEFAULT '构思',
      status TEXT NOT NULL DEFAULT '孵化中' CHECK(status IN ('孵化中','已孵化为业务线','已搁置')),
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS project_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      content TEXT NOT NULL,
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS project_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id),
      phase TEXT DEFAULT '',
      conclusion TEXT DEFAULT '',
      lesson TEXT DEFAULT '',
      adjustment TEXT DEFAULT '',
      created_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_project_progress_project_id ON project_progress(project_id);
    CREATE INDEX IF NOT EXISTS idx_project_summaries_project_id ON project_summaries(project_id);
  `);

  // todo_follow_ups 迁移：补图片列（跟进记录可选多张图片）
  try { database.exec("ALTER TABLE todo_follow_ups ADD COLUMN images TEXT DEFAULT '[]'"); } catch {}
  // todos 迁移：补分类列（分类表 todo_categories 建表见上）
  try { database.exec("ALTER TABLE todos ADD COLUMN category_id INTEGER DEFAULT NULL"); } catch {}

  // 跟进修改版本：修改图片或文字后，防止旧翻译请求重新写回缓存。
  const followUpColumns = database.prepare("PRAGMA table_info(todo_follow_ups)").all() as { name: string }[];
  if (!followUpColumns.some(column => column.name === "revision")) {
    database.exec("ALTER TABLE todo_follow_ups ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
  }

  // 待办跟进翻译缓存：兼容旧表，保留所有原有跟进和图片。
  const followUpTranslationColumns = database.prepare("PRAGMA table_info(todo_follow_ups)").all() as { name: string }[];
  for (const column of ["content_zh", "content_zh_key"]) {
    if (!followUpTranslationColumns.some(existing => existing.name === column)) {
      database.exec(`ALTER TABLE todo_follow_ups ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }

  // 待办正文翻译缓存：按列检查兼容旧表，不改动原正文、状态和业务记录。
  const todoTranslationColumns = database.prepare("PRAGMA table_info(todos)").all() as { name: string }[];
  for (const column of ["content_zh", "content_zh_key"]) {
    if (!todoTranslationColumns.some(existing => existing.name === column)) {
      database.exec(`ALTER TABLE todos ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }

  // 工资单：每个员工每月一张
  // 收入 = 底薪 + 勤奋奖 + 技能津贴 + 奖金 + 佣金 + 加班费
  // 扣除 = 社保 + 迟到 + 事假 + 病假 + 预扣税；净收入 = 收入 - 扣除
  database.exec(`
    CREATE TABLE IF NOT EXISTS payslips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      employee_name TEXT DEFAULT '',
      month TEXT NOT NULL,
      base_salary REAL DEFAULT 0,
      diligence_bonus REAL DEFAULT 0,
      skill_allowance REAL DEFAULT 0,
      bonus REAL DEFAULT 0,
      commission REAL DEFAULT 0,
      overtime REAL DEFAULT 0,
      merit_income REAL DEFAULT 0,
      social_security REAL DEFAULT 0,
      late_deduction REAL DEFAULT 0,
      personal_leave_deduction REAL DEFAULT 0,
      sick_leave_deduction REAL DEFAULT 0,
      absence_deduction REAL DEFAULT 0,
      demerit_deduction REAL DEFAULT 0,
      withholding_tax REAL DEFAULT 0,
      status TEXT DEFAULT '草稿' CHECK(status IN ('草稿','待确认','已确认','已发放','打回')),
      reject_reason TEXT DEFAULT '',
      summary TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, month)
    );
    CREATE INDEX IF NOT EXISTS idx_payslips_month ON payslips(month);
  `);
  // payslips 迁移：补扣除列（社保/迟到/事假/病假/预扣税）、流程列（状态/打回意见）、考勤汇总（summary）
  try { database.exec("ALTER TABLE payslips ADD COLUMN social_security REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN late_deduction REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN personal_leave_deduction REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN sick_leave_deduction REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN absence_deduction REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN merit_income REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN demerit_deduction REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN withholding_tax REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN status TEXT DEFAULT '草稿' CHECK(status IN ('草稿','待确认','已确认','已发放','打回'))"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN reject_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE payslips ADD COLUMN summary TEXT DEFAULT '{}'"); } catch {}

  // 工资条锁（第37轮）：2026-10 及以前的工资条锁住；解锁/修改/锁上记录只增不删。判断逻辑在 src/lib/payslip-lock.ts。
  // 触发器兜底：锁住的不能改不能删；解锁中的只能改 奖金/佣金/加班费/预扣税，其余字段（含状态）一律不能动。
  // <payslip-lock-schema>
  database.exec(`
    CREATE TABLE IF NOT EXISTS payslip_lock_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payslip_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      employee_name TEXT DEFAULT '',
      action TEXT NOT NULL CHECK(action IN ('解锁','修改','锁上')),
      actor_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      field TEXT NOT NULL DEFAULT '',
      field_label TEXT NOT NULL DEFAULT '',
      old_value REAL,
      new_value REAL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_payslip_lock_logs_payslip ON payslip_lock_logs(payslip_id, id);
    -- 先删再建：以后改触发器定义（比如锁止月份），已有的库也能拿到新版本
    DROP TRIGGER IF EXISTS payslip_lock_logs_no_update;
    DROP TRIGGER IF EXISTS payslip_lock_logs_no_delete;
    DROP TRIGGER IF EXISTS payslips_locked_no_delete;
    DROP TRIGGER IF EXISTS payslips_locked_no_update;
    CREATE TRIGGER payslip_lock_logs_no_update BEFORE UPDATE ON payslip_lock_logs
    BEGIN SELECT RAISE(ABORT, '工资条锁记录不能修改'); END;
    CREATE TRIGGER payslip_lock_logs_no_delete BEFORE DELETE ON payslip_lock_logs
    BEGIN SELECT RAISE(ABORT, '工资条锁记录不能删除'); END;
    CREATE TRIGGER payslips_locked_no_delete BEFORE DELETE ON payslips
    WHEN OLD.month < '2026-11'
    BEGIN SELECT RAISE(ABORT, '10 月及以前的工资条已锁住，不能删除'); END;
    CREATE TRIGGER payslips_locked_no_update BEFORE UPDATE ON payslips
    WHEN OLD.month < '2026-11' AND (
      (SELECT action FROM payslip_lock_logs WHERE payslip_id = OLD.id AND action IN ('解锁','锁上') ORDER BY id DESC LIMIT 1) IS NOT '解锁'
      OR NEW.id IS NOT OLD.id OR NEW.employee_id IS NOT OLD.employee_id OR NEW.employee_name IS NOT OLD.employee_name OR NEW.month IS NOT OLD.month
      OR NEW.base_salary IS NOT OLD.base_salary OR NEW.diligence_bonus IS NOT OLD.diligence_bonus OR NEW.skill_allowance IS NOT OLD.skill_allowance
      OR NEW.merit_income IS NOT OLD.merit_income OR NEW.social_security IS NOT OLD.social_security OR NEW.late_deduction IS NOT OLD.late_deduction
      OR NEW.personal_leave_deduction IS NOT OLD.personal_leave_deduction OR NEW.sick_leave_deduction IS NOT OLD.sick_leave_deduction
      OR NEW.absence_deduction IS NOT OLD.absence_deduction OR NEW.demerit_deduction IS NOT OLD.demerit_deduction
      OR NEW.status IS NOT OLD.status OR NEW.reject_reason IS NOT OLD.reject_reason OR NEW.summary IS NOT OLD.summary OR NEW.created_at IS NOT OLD.created_at
    )
    BEGIN SELECT RAISE(ABORT, '10 月及以前的工资条已锁住，不能修改'); END;
  `);
  // </payslip-lock-schema>

  // 考勤汇总：每个员工每月一份，出勤天数 + 迟到明细 + 早退明细 + 请假明细 + 工作时间 + 缺勤天数
  database.exec(`
    CREATE TABLE IF NOT EXISTS attendance_summaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      employee_name TEXT DEFAULT '',
      month TEXT NOT NULL,
      attendance_days INTEGER DEFAULT 0,
      expected_days REAL DEFAULT 0,
      late_details TEXT DEFAULT '[]',
      early_details TEXT DEFAULT '[]',
      leave_details TEXT DEFAULT '[]',
      work_hours REAL DEFAULT 0,
      absence_days REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(employee_id, month)
    );
    CREATE INDEX IF NOT EXISTS idx_attendance_summaries_month ON attendance_summaries(month);
  `);

  // attendance_summaries 迁移：补早退明细 / 工作时间 / 缺勤天数 / 应出勤天数
  try { database.exec("ALTER TABLE attendance_summaries ADD COLUMN early_details TEXT DEFAULT '[]'"); } catch {}
  try { database.exec("ALTER TABLE attendance_summaries ADD COLUMN work_hours REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE attendance_summaries ADD COLUMN absence_days REAL DEFAULT 0"); } catch {}
  try { database.exec("ALTER TABLE attendance_summaries ADD COLUMN expected_days REAL DEFAULT 0"); } catch {}

  // problems 表迁移：补充 来源/客户需求/截止日期 列，并把紧急程度从 2 档扩到 3 档（加"不急"）
  try { database.exec("ALTER TABLE problems ADD COLUMN source TEXT NOT NULL DEFAULT '客户反馈'"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN customer_requirement TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN deadline TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN resolve_note TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN resolved_at TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN suspend_reason TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE problems ADD COLUMN order_id TEXT DEFAULT ''"); } catch {}
  // todos 表迁移：补完成时间列
  try { database.exec("ALTER TABLE todos ADD COLUMN completed_at TEXT DEFAULT ''"); } catch {}
  // todos 表迁移：补 seen_at 列（未读提醒）；老待办一次性回填为「已看过」，避免一上线全变未读
  let addedTodoSeenAt = false;
  try { database.exec("ALTER TABLE todos ADD COLUMN seen_at TEXT DEFAULT ''"); addedTodoSeenAt = true; } catch {}
  if (addedTodoSeenAt) {
    try { database.exec("UPDATE todos SET seen_at = datetime('now') WHERE seen_at = ''"); } catch {}
  }
  // project_summaries 迁移：把总结内容拆成 结论/经验教训/方向调整
  try { database.exec("ALTER TABLE project_summaries ADD COLUMN conclusion TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE project_summaries ADD COLUMN lesson TEXT DEFAULT ''"); } catch {}
  try { database.exec("ALTER TABLE project_summaries ADD COLUMN adjustment TEXT DEFAULT ''"); } catch {}
  try {
    const p = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='problems'").get() as { sql: string } | undefined;
    if (p && !p.sql.includes("'不急'")) {
      database.exec(`
        ALTER TABLE problems RENAME TO problems_old;
        CREATE TABLE problems (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          problem_number TEXT NOT NULL UNIQUE,
          company_name TEXT NOT NULL,
          problem_type TEXT NOT NULL DEFAULT '税务问题' CHECK(problem_type IN ('税务问题','证件问题','地址变更问题','年审问题','代持问题','合同问题','金额问题')),
          status TEXT NOT NULL DEFAULT '待处理' CHECK(status IN ('待处理','跟进中','已解决','老板验收','搁置')),
          assignee TEXT DEFAULT '',
          priority TEXT NOT NULL DEFAULT '普通' CHECK(priority IN ('紧急','普通','不急')),
          source TEXT NOT NULL DEFAULT '客户反馈' CHECK(source IN ('客户反馈','内部发现')),
          description TEXT DEFAULT '',
          customer_requirement TEXT DEFAULT '',
          deadline TEXT DEFAULT '',
          resolve_note TEXT DEFAULT '',
          resolved_at TEXT DEFAULT '',
          suspend_reason TEXT DEFAULT '',
          order_id TEXT DEFAULT '',
          created_by TEXT DEFAULT '',
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO problems (id, problem_number, company_name, problem_type, status, assignee, priority, source, description, customer_requirement, deadline, resolve_note, resolved_at, suspend_reason, order_id, created_by, created_at, updated_at)
          SELECT id, problem_number, company_name, problem_type, status, assignee, priority, source, description, customer_requirement, deadline, resolve_note, resolved_at, suspend_reason, order_id, created_by, created_at, updated_at FROM problems_old;
        DROP TABLE problems_old;
      `);
      console.log("[DB] problems 表已升级：新增来源/客户需求/截止日期，紧急程度扩展为 3 档");
    }
  } catch (e) { console.error("[DB] problems 迁移失败:", e); }

  // 问题截止日期历史：在旧 problems 重建迁移之后建表，避免外键被改指向 problems_old。
  database.exec(`
    CREATE TABLE IF NOT EXISTS problem_deadline_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
      old_deadline TEXT NOT NULL DEFAULT '',
      new_deadline TEXT NOT NULL DEFAULT '',
      changed_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_problem_deadline_history_problem_time
      ON problem_deadline_history(problem_id, created_at DESC, id DESC);
  `);

  // ── 性能索引（原位于建表语句中间，2026-09-11 移到所有表之后——
  //    空库首次初始化时前面的表尚不存在，CREATE INDEX 会抛 "no such table" 并中断建表）──
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_vat_records_customer_id_year_month ON vat_records(customer_id, year_month);
    CREATE INDEX IF NOT EXISTS idx_vat_reconciliation_customer_id_year_month ON vat_reconciliation(customer_id, year_month);
    CREATE INDEX IF NOT EXISTS idx_wht_records_customer_id_year_month ON wht_records(customer_id, year_month);
    CREATE INDEX IF NOT EXISTS idx_wht_reconciliation_customer_id_year_month ON wht_reconciliation(customer_id, year_month);
    CREATE INDEX IF NOT EXISTS idx_vat_record_steps_record_id ON vat_record_steps(record_id);
    CREATE INDEX IF NOT EXISTS idx_vat_step_documents_record_id ON vat_step_documents(record_id);
    CREATE INDEX IF NOT EXISTS idx_vat_step_documents_step_id ON vat_step_documents(step_id);
    CREATE INDEX IF NOT EXISTS idx_vat_step_notes_record_id ON vat_step_notes(record_id);
    CREATE INDEX IF NOT EXISTS idx_vat_record_documents_record_id ON vat_record_documents(record_id);
    CREATE INDEX IF NOT EXISTS idx_vat_record_finances_record_id ON vat_record_finances(record_id);
    CREATE INDEX IF NOT EXISTS idx_wht_record_steps_record_id ON wht_record_steps(record_id);
    CREATE INDEX IF NOT EXISTS idx_wht_step_notes_record_id ON wht_step_notes(record_id);
    CREATE INDEX IF NOT EXISTS idx_wht_record_documents_record_id ON wht_record_documents(record_id);
    CREATE INDEX IF NOT EXISTS idx_order_steps_order_id ON order_steps(order_id);
    CREATE INDEX IF NOT EXISTS idx_step_documents_order_id ON step_documents(order_id);
    CREATE INDEX IF NOT EXISTS idx_step_documents_step_id ON step_documents(step_id);
    CREATE INDEX IF NOT EXISTS idx_step_notes_order_id ON step_notes(order_id);
    CREATE INDEX IF NOT EXISTS idx_documents_order_id ON documents(order_id);
    CREATE INDEX IF NOT EXISTS idx_finances_order_id ON finances(order_id);
    CREATE INDEX IF NOT EXISTS idx_certificates_order_id ON certificates(order_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_order_id ON tasks(order_id);
    CREATE INDEX IF NOT EXISTS idx_client_feedback_order_id ON client_feedback(order_id);
    CREATE INDEX IF NOT EXISTS idx_orders_business_type_id ON orders(business_type_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_influencer_steps_influencer_id_phase ON influencer_steps(influencer_id, phase);
    CREATE INDEX IF NOT EXISTS idx_influencer_evaluations_influencer_id ON influencer_evaluations(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_contracts_influencer_id ON contracts(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_influencer_documents_influencer_id ON influencer_documents(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_influencer_finances_influencer_id ON influencer_finances(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_influencer_certificates_influencer_id ON influencer_certificates(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_influencer_step_notes_influencer_id ON influencer_step_notes(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_influencer_factories_influencer_id ON influencer_factories(influencer_id);
    CREATE INDEX IF NOT EXISTS idx_attendance_employee_name_date ON attendance(employee_name, date);
    CREATE INDEX IF NOT EXISTS idx_leave_requests_employee_name ON leave_requests(employee_name);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient);
    CREATE INDEX IF NOT EXISTS idx_points_records_employee_name ON points_records(employee_name);
    CREATE INDEX IF NOT EXISTS idx_customer_follow_ups_customer_id ON customer_follow_ups(customer_id);
    CREATE INDEX IF NOT EXISTS idx_vat_customers_status ON vat_customers(status);
    CREATE INDEX IF NOT EXISTS idx_issue_tickets_status ON issue_tickets(status);
  `);

  // Buyer identity, integer allocations and old inbox schema upgrades must succeed together.
  // Failure is fatal to initialization: never run with partially upgraded access controls.
  initializeSyncSchema(database);

  // 进度回传事件队列：同步单的公开进度（状态+步骤名）变化时入队，
  // 由 flushProgress 推回客户站。payload 是显式白名单字段，绝不包含
  // 步骤备注/费用/负责人等内部字段（业务规则 13）。
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS sync_progress_outbox (
        id TEXT PRIMARY KEY,
        inbox_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT DEFAULT 'pending',
        created_at TEXT DEFAULT (datetime('now')),
        sent_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sync_progress_outbox_inbox_id ON sync_progress_outbox(inbox_id);
      CREATE INDEX IF NOT EXISTS idx_sync_progress_outbox_status ON sync_progress_outbox(status);
    `);
    const columns = new Set((database.prepare('PRAGMA table_info(sync_progress_outbox)').all() as {name:string}[]).map(c => c.name));
    if (!columns.has('attempts')) database.exec('ALTER TABLE sync_progress_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('next_attempt_at')) database.exec('ALTER TABLE sync_progress_outbox ADD COLUMN next_attempt_at TEXT');
    if (!columns.has('last_error')) database.exec('ALTER TABLE sync_progress_outbox ADD COLUMN last_error TEXT');
  } catch (e) { console.error("[DB] sync_progress_outbox 创建失败:", e); throw e; }

  // 「待分类」业务线的种子已移到 seedData 里业务线计数种子之后——
  // 若放在这里的 initTables，会把 btCount.c 变成非 0，11 条基础业务线种子会被整体跳过。
}

/* ── 系统设置读写 ── */
export function getSystemSetting(key: string): string {
  const row = getDb().prepare("SELECT value FROM system_settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value || "";
}

export function setSystemSetting(key: string, value: string): void {
  getDb().prepare(
    "INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

/** 机构业务总开关是否开启（默认关闭） */
export function isAgencyEnabled(): boolean {
  return getSystemSetting("agency_enabled") === "1";
}

/** 生成问题编号：Q + 4 位数字（按现有最大 id 递增），每个唯一 */
export function generateProblemNumber(): string {
  const row = getDb().prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM problems").get() as { next: number };
  return `Q${String(row.next).padStart(4, "0")}`;
}

/** 发送站内通知（recipient 为员工姓名） */
export function sendNotification(
  type: string,
  title: string,
  body: string,
  recipient: string,
  relatedId = "",
  relatedType = ""
): void {
  getDb().prepare(
    "INSERT INTO notifications (type, title, body, recipient, related_id, related_type) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(type, title, body, recipient, relatedId, relatedType);
}

/** 给所有管理员（老板）各发一条站内通知 */
export function notifyAdmins(type: string, title: string, body: string, relatedId = "", relatedType = ""): void {
  const admins = getDb().prepare("SELECT name FROM employees WHERE role = 'admin'").all() as { name: string }[];
  for (const a of admins) {
    if (a.name) sendNotification(type, title, body, a.name, relatedId, relatedType);
  }
}

/* ── 积分规则种子 ── */
let pointsRulesSeeded = false;

function seedPointsRulesZ(database: Database.Database) {
  if (pointsRulesSeeded) return;
  const rules = [
    ["迟到扣分", "late", -3, "auto", "迟到一次扣3分"],
    ["缺勤扣分", "absent", -10, "auto", "缺勤一天扣10分"],
    ["请假扣分", "leave", -1, "auto", "请假一天扣1分"],
    ["全勤奖励", "full_attendance", 5, "auto", "当月无迟到奖励5分"],
    ["步骤逾期扣分", "step_overdue", -5, "auto", "订单步骤到期未完成扣5分"],
    ["步骤提前完成加分", "step_early", 2, "auto", "订单步骤提前完成加2分"],
    ["工单超时扣分", "issue_overdue", -3, "auto", "工单超过2天未处理扣3分"],
    ["工单解决加分", "issue_resolved", 3, "auto", "解决一个工单加3分"],
    ["达人A级评估加分", "influencer_a_grade", 5, "auto", "评估出一个A级达人加5分"],
    ["客户跟进加分", "customer_followup", 2, "auto", "写一条客户跟进日志加2分"],
    ["客户认领加分", "customer_claim", 5, "auto", "认领一个客户加5分"],
    ["客户激活加分", "customer_activate", 8, "auto", "激活一个沉睡客户加8分"],
    ["客户升级加分", "customer_upgrade", 10, "auto", "客户从潜在升级到已合作加10分"],
    ["销售成交加分", "customer_deal", 10, "auto", "成交一单关联客户加10分"],
  ];
  const stmt = database.prepare(
    "INSERT OR IGNORE INTO points_rules (rule_name, rule_key, points, rule_type, description) VALUES (?, ?, ?, ?, ?)"
  );
  for (const r of rules) {
    stmt.run(r[0], r[1], r[2], r[3], r[4]);
  }
  pointsRulesSeeded = true;
}

/* ── 种子数据 ── */


function seedData(database: Database.Database) {
  const empCount = database.prepare("SELECT COUNT(*) as c FROM employees").get() as { c: number };
  if (empCount.c === 0) {
    const insert = database.prepare("INSERT INTO employees (name, email, role, password, must_change_password) VALUES (?, ?, ?, ?, 1)");
    const teamEmps: [string, string][] = [
      ["Bam","bam@xiangtai.com"], ["Fern","fern@xiangtai.com"], ["Ing","ing@xiangtai.com"],
      ["Pop","pop@xiangtai.com"], ["Eve","eve@xiangtai.com"],
      ["Ploy","ploy@xiangtai.com"], ["Yuanli","yuanli@xiangtai.com"],
      ["Prae","prae@xiangtai.com"], ["Namcha","namcha@xiangtai.com"]
    ];
    for (const [name, email] of teamEmps) insert.run(name, email, "employee", bcrypt.hashSync("123456", 10));
    insert.run("张三", "zhangsan@xiangtai.com", "admin", bcrypt.hashSync("123456", 10));
    insert.run("李四", "lisi@client.com", "client", bcrypt.hashSync("123456", 10));
  }

  const btCount = database.prepare("SELECT COUNT(*) as c FROM business_types").get() as { c: number };
  if (btCount.c === 0) {
    const insert = database.prepare("INSERT INTO business_types (name) VALUES (?)");
    for (const name of ["公司注册","商标","FDA认证","TISI","DLD","清关","地址认证","Mall开店","NBTC","工作签证","社保开户"]) insert.run(name);
  }

  // 迁移：确保工作签证业务线存在（已有数据的服务器不会走到上面的种子逻辑）
  // 重要：插入顺序必须与种子保持一致 — 工作签证(ID 10), 社保开户(ID 11)
  // 这样 businessSteps[10] 才会对应工作签证、businessSteps[11] 对应社保开户
  try {
    const workVisaExists = database.prepare("SELECT 1 FROM business_types WHERE name = '工作签证'").get();
    if (!workVisaExists) {
      database.prepare("INSERT INTO business_types (name) VALUES ('工作签证')").run();
      console.log("[DB] 已插入工作签证业务线");
    }
  } catch {}

  // 迁移：确保社保开户业务线存在
  try {
    const ssExists = database.prepare("SELECT 1 FROM business_types WHERE name = '社保开户'").get();
    if (!ssExists) {
      database.prepare("INSERT INTO business_types (name) VALUES ('社保开户')").run();
      console.log("[DB] 已插入社保开户业务线");
    }
  } catch {}

  // 迁移：确保「待分类」业务线存在（客户站同步单匹配不到映射时落入，业务规则 6）。
  // 注意必须放在上面的计数种子之后：提前插入会让 btCount.c 非 0，
  // 11 条基础业务线的种子会被整体跳过（2026-09-11 本地测试踩过这个坑）。
  try {
    const unclassifiedExists = database.prepare("SELECT 1 FROM business_types WHERE name = '待分类'").get();
    if (!unclassifiedExists) {
      database.prepare("INSERT INTO business_types (name) VALUES ('待分类')").run();
      console.log("[DB] 已插入待分类业务线");
    }
  } catch {}

  // 迁移：员工名字统一化 — 元丽 → Yuanli
  try {
    const emp = database.prepare("SELECT 1 FROM employees WHERE name = '元丽'").get();
    if (emp) {
      database.prepare("UPDATE employees SET name = 'Yuanli' WHERE name = '元丽'").run();
      // order_steps: assignee 字段可能含 "元丽"（单独或组合如 "元丽 / Namcha"）
      database.prepare("UPDATE order_steps SET assignee = REPLACE(assignee, '元丽', 'Yuanli') WHERE assignee LIKE '%元丽%'").run();
      // influencer_steps
      database.prepare("UPDATE influencer_steps SET assignee = REPLACE(assignee, '元丽', 'Yuanli') WHERE assignee LIKE '%元丽%'").run();
      // influencer_step_notes: created_by
      database.prepare("UPDATE influencer_step_notes SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      // influencer_evaluations: evaluated_by
      database.prepare("UPDATE influencer_evaluations SET evaluated_by = 'Yuanli' WHERE evaluated_by = '元丽'").run();
      // influencers: created_by
      database.prepare("UPDATE influencers SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      // contracts: created_by
      database.prepare("UPDATE contracts SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      // step_notes: created_by
      database.prepare("UPDATE step_notes SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      // audit_logs: actor
      database.prepare("UPDATE audit_logs SET actor = 'Yuanli' WHERE actor = '元丽'").run();
      // issue_tickets: created_by, assignee, resolved_by
      database.prepare("UPDATE issue_tickets SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      database.prepare("UPDATE issue_tickets SET assignee = REPLACE(assignee, '元丽', 'Yuanli') WHERE assignee LIKE '%元丽%'").run();
      database.prepare("UPDATE issue_tickets SET resolved_by = 'Yuanli' WHERE resolved_by = '元丽'").run();
      // attendance: created_by
      database.prepare("UPDATE attendance SET created_by = 'Yuanli' WHERE created_by = '元丽'").run();
      console.log("[DB] 已将员工 元丽 更新为 Yuanli，并同步所有关联表");
    }
  } catch {}

}
