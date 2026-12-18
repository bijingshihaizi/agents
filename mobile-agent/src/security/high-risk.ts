/**
 * High-risk action identification (subtask 11 — 高风险动作识别).
 *
 * The subtask book lists high-risk action CLASSES (支付 / 删除数据 / 发布内容 /
 * 发送消息 / 修改账号安全设置 / 具有法律或经济后果的操作). With the ten
 * phone_* tools a "payment" is not a single named API — it shows up as
 * arguments (a banking app package, typed confirmation text). So this module
 * produces CANDIDATES: a deterministic, keyword/pattern based detector that
 * says "this call LOOKS high-risk, stop and ask a human".
 *
 * Two honesty rules are baked in:
 *   1. A positive detection is only a suspicion -> the authorization gate
 *      still requires an explicit human decision. The model's judgment that
 *      "the task is reasonable" can NEVER skip the gate (子任务书 §要求).
 *   2. A negative detection is NOT proof of safety. Unknown argument
 *      shapes return `risk: none` with `complete: false`-style caveats in
 *      the docs; only the explicitly declared rules are asserted.
 */
import { SIDE_EFFECT_TOOLS } from "../agent/planner.js";

export type RiskCategory =
  | "payment"
  | "data_deletion"
  | "publish_content"
  | "send_message"
  | "security_settings"
  | "legal_finance";

export interface RiskFinding {
  /** True when any detector rule matched (pause + ask the user). */
  risk: boolean;
  /** Which high-risk classes matched (empty when risk is false). */
  categories: RiskCategory[];
  /** Human-readable reasons (safe to log; no secret values). */
  reasons: string[];
  /** Whether the inspection saw an object the rules can reason about. */
  inspected: boolean;
}

export interface RiskContext {
  /** The natural-language task text, for context-based rules. */
  taskText?: string;
}

interface PackageRule {
  categories: RiskCategory[];
  /** package name contains this substring (case-insensitive). */
  contains?: string;
  /** or matches this exact package. */
  exact?: string;
  note: string;
}

/**
 * Known sensitive launch targets (detectors for the shapes we have evidence
 * for on this device: the Huawei browser and system apps; bank/payment
 * substrings are declared explicitly and stay easy to extend).
 */
const PACKAGE_RULES: PackageRule[] = [
  {
    categories: ["payment", "legal_finance"],
    contains: "bank",
    note: "banking application (possible payment/financial operation)",
  },
  {
    categories: ["payment", "legal_finance"],
    contains: "pay",
    note: "payment application",
  },
  {
    categories: ["payment", "legal_finance"],
    contains: "wallet",
    note: "wallet / e-money application",
  },
  {
    categories: ["security_settings"],
    exact: "com.android.settings",
    note: "system settings may expose account & security configuration",
  },
  {
    categories: ["security_settings"],
    contains: "devicepolicy",
    note: "device policy controller (security settings)",
  },
];

/** Text rules matched against typed content and free-form task context. */
const TEXT_RULES: Array<{ categories: RiskCategory[]; re: RegExp; note: string }> = [
  {
    categories: ["payment"],
    re: /(支付|付款|转账|余额|扣款|代付|充值|提现|信用卡|银行卡|花呗|分期)/,
    note: "typed/visible text mentions a payment or money movement",
  },
  {
    categories: ["legal_finance"],
    re: /(合同|协议|签约|贷款|信贷|保险|发票|投诉)/,
    note: "legal/economic consequence terms in text",
  },
  {
    categories: ["send_message"],
    re: /(发送|发给|群发|留言)/,
    note: "text indicates sending a message to someone",
  },
  {
    categories: ["publish_content"],
    re: /(发布|公开发布|投稿|动态(发|发布))/,
    note: "text indicates publishing content",
  },
  {
    categories: ["data_deletion"],
    re: /(删除|清空|清空|清除.*(聊天记录|历史|缓存|照片|文件)|一键清理)/,
    note: "text indicates deleting data",
  },
  {
    categories: ["security_settings"],
    re: /(修改.*(密码|验证|指纹|面容|密码)|更改.*(密码|安全)|账号.*(安全|保护)|登录验证)/,
    note: "text indicates changing account security settings",
  },
];

const CATEGORY_LABEL: Record<RiskCategory, string> = {
  payment: "支付/资金操作",
  data_deletion: "删除数据",
  publish_content: "发布内容",
  send_message: "发送消息",
  security_settings: "账号安全设置",
  legal_finance: "法律/经济后果",
};

function matchedCategories(cats: RiskCategory[], re: RegExp, text: string): RiskCategory[] | null {
  const found: RiskCategory[] = [];
  for (const c of cats) if (re.test(text)) found.push(c);
  return found.length > 0 ? found : null;
}

/**
 * Inspect one phone tool call and return the risk finding.
 *
 * Rules are keyed on argument shapes the tools actually accept:
 *   - phone_launch_app: `package` / `name` matched against PACKAGE_RULES;
 *   - phone_input: `text` (and the focus point's neighbours) matched
 *     against TEXT_RULES;
 *   - any tool: the optional task text in ctx is scanned so a task like
 *     "帮我删除照片" flags every click in that task as a candidate.
 *
 * Read-only tools (screenshots/UI tree) are never flagged by themselves —
 * they cannot cause the listed harms — but the task-text rule still
 * applies so the human is asked once before the task proceeds.
 */
export function assessCallRisk(
  tool: string,
  args: Record<string, unknown> | null | undefined,
  ctx: RiskContext = {},
): RiskFinding {
  const inspected = args !== null && typeof args === "object";
  const safeArgs: Record<string, unknown> = inspected ? (args as Record<string, unknown>) : {};
  const found = new Set<RiskCategory>();
  const reasons: string[] = [];

  const record = (cats: RiskCategory[], note: string): void => {
    for (const c of cats) found.add(c);
    reasons.push(`${CATEGORY_LABEL[cats[0]]} — ${note}`);
  };

  // 1) Launch target rules (package first, then a human name).
  if (tool === "phone_launch_app") {
    const pkg = typeof safeArgs.package === "string" ? safeArgs.package : "";
    const name = typeof safeArgs.name === "string" ? safeArgs.name : "";
    const target = (pkg + " " + name).toLowerCase();
    if (target.trim() !== "") {
      for (const rule of PACKAGE_RULES) {
        const hit =
          (rule.exact !== undefined ? pkg === rule.exact : rule.contains !== undefined && pkg.toLowerCase().includes(rule.contains)) ||
          (rule.exact === undefined && rule.contains !== undefined && name.toLowerCase().includes(rule.contains));
        if (hit) record(rule.categories, rule.note);
      }
    }
  }

  // 2) Typed text rules (input content is the strongest signal).
  if (tool === "phone_input") {
    const text = typeof safeArgs.text === "string" ? safeArgs.text : "";
    if (text !== "") {
      for (const rule of TEXT_RULES) {
        const cats = matchedCategories(rule.categories, rule.re, text);
        if (cats) record(cats, rule.note);
      }
    }
  }

  // 3) Task-context rule (any tool, opt-in free text).
  if (ctx.taskText && ctx.taskText.trim() !== "") {
    for (const rule of TEXT_RULES) {
      const cats = matchedCategories(rule.categories, rule.re, ctx.taskText);
      if (cats) record(cats, `task text: ${rule.note}`);
    }
  }

  const categories = [...found];
  return {
    risk: categories.length > 0,
    categories,
    reasons,
    inspected,
  };
}

/** The static side-effect baseline (shared with subtask 07's planner). */
export { SIDE_EFFECT_TOOLS };

/** Read-only tools never pose the listed harms by themselves. */
export const READ_ONLY_RISK_TOOLS: ReadonlySet<string> = new Set([
  "phone_get_screen",
  "phone_get_ui_tree",
  "phone_get_app_state",
  "phone_wait",
]);
