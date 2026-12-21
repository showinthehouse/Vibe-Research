/**
 * 新版提示(后端 GET/POST /update)。后端每天去 GitHub 查一次最新正式发布(没查成隔一小时再试);
 * 这里只负责把「有新版」说成人话:免安装包和源码安装的升级做法不一样。
 */
export interface UpdateInfo {
  current: string;
  install: "portable" | "source";
  enabled: boolean;
  env_disabled: boolean;
  skip_version: string | null;
  checked_at: string | null;
  latest: { version: string; url: string; published_at: string | null } | null;
  error: string | null;
  update_available: boolean;
  /** Docker Compose 部署时后端会带上侧车能力；老后端没有这个字段，按不支持处理 */
  self_update?: { supported: boolean; reason: string | null };
}

export interface UpdateApplyStatus {
  busy: boolean;
  state: "idle" | "running" | "succeeded" | "failed";
  message: string | null;
  started_at: string | null;
  finished_at: string | null;
  log: string;
  mode: "source" | "image" | null;
}

export interface UpdateApplyView {
  supported: boolean;
  reason: string | null;
  status: UpdateApplyStatus | null;
}

export type UpdateActionName = "disable" | "enable" | "skip" | "check";

/** 顶部提示条和设置页各拿一份状态:任一边改了开关就广播新状态,另一边跟着变,不用刷新页面 */
export const UPDATE_CHANGED = "vr:update-changed";
export function announceUpdate(u: UpdateInfo): UpdateInfo {
  window.dispatchEvent(new CustomEvent<UpdateInfo>(UPDATE_CHANGED, { detail: u }));
  return u;
}
export function onUpdateChanged(fn: (u: UpdateInfo) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<UpdateInfo>).detail);
  window.addEventListener(UPDATE_CHANGED, h);
  return () => window.removeEventListener(UPDATE_CHANGED, h);
}

/** 升级做法:免安装包 = 下载新包解压到新文件夹再搬 .local;源码 = git pull 后重跑 setup */
export function upgradeSteps(install: UpdateInfo["install"]): string {
  return install === "portable"
    ? "下载新的免安装包，解压到一个新文件夹，把旧文件夹里的 .local 整个复制过去，再双击新文件夹里的启动文件。你的设置和记录都在 .local 里（Mac 的访达默认不显示以点开头的文件夹，按 Command+Shift+. 就能看到）。"
    : "先备份 .local，在仓库目录运行 git pull，再重新运行一次 setup（scripts/setup，Windows 用 scripts\\setup-windows.cmd）。";
}

/** 设置页的状态一句话:关着 / 没查过 / 查失败 / 已是最新 / 有新版 / 这一版已跳过 */
export function updateStatusText(u: UpdateInfo): string {
  if (u.env_disabled) return "已用环境变量 VRA_UPDATE_CHECK=0 关掉，不会联网检查。";
  if (!u.enabled) return "已关掉，不会联网检查。";
  if (u.error) return `上次检查没成功：${u.error}`;
  if (!u.checked_at || !u.latest) return "还没检查过。";
  if (u.update_available) return `有新版本 v${u.latest.version}。`;
  if (u.skip_version && u.latest.version === u.skip_version) return `v${u.latest.version} 已设为不再提示。`;
  return "已是最新版本。";
}

/** "v2.1.0" / "2.1.0" → [2,1,0]；带预发布后缀或看不懂的一律 null */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec((v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a 比 b 新 */
export function isNewer(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    const xa = x[i] ?? 0, ya = y[i] ?? 0;
    if (xa !== ya) return xa > ya;
  }
  return false;
}

/**
 * 已经是最新版本，页面内更新按钮应置灰。
 *
 * 按版本号比，不看 update_available：后者在「这一版已设为不再提示」和「关掉了联网检查」时也是 false，
 * 那时人其实还在旧版本上，说「已是最新」就是骗人。
 */
export function isUpToDate(u: UpdateInfo | null): boolean {
  return !!u?.latest && !isNewer(u.latest.version, u.current);
}

/**
 * 更新按钮能不能点。侧车状态是常驻的：上次成功会一直停在 succeeded，
 * 不区分「本次会话刚触发」的话，更新过一次之后按钮就永久变灰。
 */
export function canStartUpdate(u: UpdateInfo | null, a: UpdateApplyView | null, triggeredHere: boolean): boolean {
  const state = a?.status?.state ?? "idle";
  if (state === "running") return false;
  if (state === "succeeded" && triggeredHere) return false;
  return !isUpToDate(u);
}

/**
 * 更新成功但版本号没变：registry 里那个 tag 还是旧镜像。
 * 这时刷新页面只会回到同一个旧版本，再点一次也是同样结果，所以要把原因直接说出来。
 */
export function unchangedVersionNotice(target: string | null, before: string | null, after: string | null): string | null {
  if (!target || !before || !after) return null;
  if (!isNewer(target, before)) return null;   // 本来就没有更新可做
  if (after !== before) return null;           // 真的换上了新版本
  return `更新已执行，但版本仍是 v${after}：registry 里的镜像 tag 还没有 v${target}，需要先构建并推送该版本镜像。`;
}

/** 页面内升级：侧车状态的一句话。running / failed 的日志由对话框单独展示 */
export function applyStatusText(a: UpdateApplyView | null): string {
  if (!a) return "正在读取更新服务…";
  if (!a.supported) return a.reason ?? "当前部署不能从页面升级。";
  if (a.reason) return a.reason;
  const s = a.status;
  if (!s) return "更新服务还没有返回状态。";
  if (s.state === "running") return s.message ?? "正在更新…";
  if (s.state === "succeeded") return s.message ?? "更新完成，服务正在重启。";
  if (s.state === "failed") return s.message ?? "更新失败，日志见下方。";
  return s.message ?? "还没有触发过页面内更新。";
}
