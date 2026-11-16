/**
 * Docker Compose 部署的「页面内一键升级」:调用同一 compose 项目里的 updater 侧车。
 *
 * 为什么不在这里直接调 docker:
 * - 底座 API 只绑回环、不需要 Docker socket;把 socket 暴露给业务进程等于把宿主 root 交给页面。
 * - updater 只做一件事:按固定命令 pull / build 后重建 app 容器,命令里没有任何用户输入。
 *
 * 非 Docker 部署没有 VRA_UPDATER_URL,这里明确返回「不支持」,界面据此只显示手动升级步骤,
 * 不会给一个点了没反应的按钮。
 */
import { ServiceError } from "./service.ts";

export interface UpdaterStatus {
  busy: boolean;
  state: "idle" | "running" | "succeeded" | "failed";
  message: string | null;
  started_at: string | null;
  finished_at: string | null;
  log: string;
  mode: "source" | "image" | null;
}
export interface ApplyView {
  supported: boolean;
  reason: string | null;
  status: UpdaterStatus | null;
}
export interface SelfUpdateSupport { supported: boolean; reason: string | null }

const MAX_LOG_CHARS = 20_000;
const STATUS_TIMEOUT_MS = 4_000;
const APPLY_TIMEOUT_MS = 15_000;

function updaterUrl(env: NodeJS.ProcessEnv): string {
  return (env.VRA_UPDATER_URL ?? "").trim().replace(/\/+$/, "");
}

/** 支持判定和调用共用同一口径:缺地址或令牌都算不支持,原因说人话 */
export function selfUpdateSupport(env: NodeJS.ProcessEnv = process.env): SelfUpdateSupport {
  const raw = updaterUrl(env);
  if (!raw) {
    return { supported: false, reason: "当前不是 Docker Compose 部署，页面里不能直接升级；按更新说明手动操作。" };
  }
  let url: URL;
  try { url = new URL(raw); } catch { return { supported: false, reason: "更新服务地址 VRA_UPDATER_URL 不是合法地址。" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { supported: false, reason: "更新服务地址 VRA_UPDATER_URL 只能是 http:// 或 https://。" };
  }
  if ((env.VRA_UPDATE_TOKEN ?? "").trim().length < 8) {
    return { supported: false, reason: "更新令牌 VRA_UPDATE_TOKEN 未配置或短于 8 位；更新服务会拒绝请求。" };
  }
  return { supported: true, reason: null };
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function normalizeStatus(raw: unknown): UpdaterStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  // state 是契约的必填字段：看不懂就当没返回，不能把陌生服务的对象显示成「空闲」
  if (r.state !== "idle" && r.state !== "running" && r.state !== "succeeded" && r.state !== "failed") return null;
  const state = r.state;
  const mode = r.mode === "image" ? "image" : r.mode === "source" ? "source" : null;
  return {
    busy: r.busy === true || state === "running",
    state,
    message: str(r.message)?.slice(0, 500) ?? null,
    started_at: str(r.started_at),
    finished_at: str(r.finished_at),
    log: typeof r.log === "string" ? r.log.slice(-MAX_LOG_CHARS) : "",
    mode,
  };
}

function headers(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    Accept: "application/json",
    "X-VRA-Update-Token": (env.VRA_UPDATE_TOKEN ?? "").trim(),
  };
}

function unreachable(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "更新服务没有响应，稍后再试。";
  return `连不上更新服务：${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
}

async function readStatus(res: Response): Promise<ApplyView> {
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new ServiceError("updater_bad_response", "更新服务返回的内容看不懂"); }
  if (res.status === 401 || res.status === 403) throw new ServiceError("updater_unauthorized", "更新服务拒绝了请求：令牌不一致，请检查 VRA_UPDATE_TOKEN");
  if (!res.ok) {
    const message = body && typeof body === "object" && typeof (body as { message?: unknown }).message === "string"
      ? (body as { message: string }).message
      : `更新服务返回 ${res.status}`;
    throw new ServiceError("updater_error", message.slice(0, 300));
  }
  const status = normalizeStatus(body);
  if (!status) throw new ServiceError("updater_bad_response", "更新服务返回的状态看不懂");
  return { supported: true, reason: null, status };
}

/** GET /update/apply:读侧车状态。侧车暂时连不上也算「已配置」,把原因放在 reason 里,界面可重试 */
export async function applyStatus(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<ApplyView> {
  const support = selfUpdateSupport(env);
  if (!support.supported) return { ...support, status: null };
  try {
    const res = await fetchImpl(`${updaterUrl(env)}/status`, {
      headers: headers(env), redirect: "error", signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    return await readStatus(res);
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    return { supported: true, reason: unreachable(error), status: null };
  }
}

/** POST /update/apply:开始升级。侧车立即返回 202,真正的进度靠 GET /update/apply 轮询 */
export async function requestApply(
  env: NodeJS.ProcessEnv = process.env,
  body: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<ApplyView> {
  const support = selfUpdateSupport(env);
  if (!support.supported) throw new ServiceError("update_not_supported", support.reason ?? "当前部署不能从页面升级");
  const version = body.version;
  if (version !== undefined && (typeof version !== "string" || version.length > 40)) {
    throw new ServiceError("bad_update_version", "要升级的版本号看不懂");
  }
  try {
    const res = await fetchImpl(`${updaterUrl(env)}/apply`, {
      method: "POST",
      headers: { ...headers(env), "Content-Type": "application/json" },
      body: JSON.stringify(version === undefined ? {} : { version }),
      redirect: "error",
      signal: AbortSignal.timeout(APPLY_TIMEOUT_MS),
    });
    return await readStatus(res);
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError("updater_unreachable", unreachable(error));
  }
}
