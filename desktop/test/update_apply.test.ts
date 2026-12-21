import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  applyStatusText, canStartUpdate, isNewer, isUpToDate, parseVersion, unchangedVersionNotice,
  type UpdateApplyView, type UpdateInfo,
} from "../src/verticals/finance/lib/update.ts";

const view = (patch: Partial<UpdateApplyView> = {}): UpdateApplyView => ({
  supported: true, reason: null,
  status: { busy: false, state: "idle", message: null, started_at: null, finished_at: null, log: "", mode: "source" },
  ...patch,
});

test("页面内升级状态:运行 / 成功 / 失败 / 不支持都说清楚", () => {
  assert.match(applyStatusText(null), /正在读取/);
  assert.match(applyStatusText(view({ supported: false, reason: "当前不是 Docker Compose 部署" })), /不是 Docker Compose/);
  assert.match(applyStatusText(view({ reason: "连不上更新服务" })), /连不上更新服务/);
  assert.match(applyStatusText(view()), /还没有触发/);
  assert.match(applyStatusText(view({ status: { busy: true, state: "running", message: "正在重建镜像", started_at: null, finished_at: null, log: "", mode: "source" } })), /正在重建镜像/);
  assert.match(applyStatusText(view({ status: { busy: false, state: "succeeded", message: "更新完成", started_at: null, finished_at: null, log: "", mode: "source" } })), /更新完成/);
  assert.match(applyStatusText(view({ status: { busy: false, state: "failed", message: "git pull 失败", started_at: null, finished_at: null, log: "", mode: "source" } })), /git pull 失败/);
});

const info = (patch: Partial<UpdateInfo> = {}): UpdateInfo => ({
  current: "2.3.0", install: "source", enabled: true, env_disabled: false,
  skip_version: null, checked_at: "2026-12-16T00:00:00Z",
  latest: { version: "2.3.0", url: "https://example.com/release", published_at: null },
  error: null, update_available: false, ...patch,
});

test("版本号比较只认 x.y.z", () => {
  assert.deepEqual(parseVersion("v2.3.1"), [2, 3, 1]);
  assert.deepEqual(parseVersion("2.3.0"), [2, 3, 0]);
  assert.equal(parseVersion("2.3.1-rc1"), null);
  assert.equal(parseVersion(null), null);
  assert.equal(isNewer("2.3.1", "2.3.0"), true);
  assert.equal(isNewer("2.3.0", "2.3.1"), false);
  assert.equal(isNewer("2.3.0", "2.3.0"), false);
  assert.equal(isNewer("2.10.0", "2.9.9"), true);
});

test("已是最新版本时更新动作应禁用", () => {
  assert.equal(isUpToDate(info()), true);
  assert.equal(isUpToDate(info({ update_available: true, current: "2.2.8", latest: { version: "2.3.1", url: "", published_at: null } })), false);
  assert.equal(isUpToDate(info({ latest: null })), false);
  assert.equal(isUpToDate(null), false);
  const dialog = fs.readFileSync(new URL("../src/verticals/finance/components/layout/UpdateDialog.tsx", import.meta.url), "utf8");
  assert.match(dialog, /const latest = isUpToDate\(info\)/);
  assert.match(dialog, /disabled=\{!canUpdate\}/);
  assert.match(dialog, /已是最新版本/);
});

test("有新版但被跳过 / 关掉检查时不能说成已是最新", () => {
  // update_available 在「这一版不再提示」和「关掉联网检查」时都是 false，人其实还在旧版本上
  const skipped = info({ current: "2.3.0", update_available: false, skip_version: "2.3.1", latest: { version: "2.3.1", url: "", published_at: null } });
  assert.equal(isUpToDate(skipped), false, "跳过提示不等于已是最新");
  const disabled = info({ current: "2.3.0", enabled: false, update_available: false, latest: { version: "2.3.1", url: "", published_at: null } });
  assert.equal(isUpToDate(disabled), false, "关掉检查不等于已是最新");
});

test("上次更新成功不会让按钮永久变灰", () => {
  const newer = info({ current: "2.3.0", latest: { version: "2.3.1", url: "", published_at: null } });
  const done: UpdateApplyView = view({ status: { busy: false, state: "succeeded", message: "更新完成", started_at: null, finished_at: null, log: "", mode: "image" } });
  assert.equal(canStartUpdate(newer, done, false), true, "别人的成功记录不该锁住本次的按钮");
  assert.equal(canStartUpdate(newer, done, true), false, "本次刚成功，等页面刷新期间不重复触发");
  assert.equal(canStartUpdate(newer, view(), false), true);
  assert.equal(canStartUpdate(newer, null, false), true);
  const running: UpdateApplyView = view({ status: { busy: true, state: "running", message: "正在更新", started_at: null, finished_at: null, log: "", mode: "image" } });
  assert.equal(canStartUpdate(newer, running, false), false, "正在跑的时候不能重复点");
  assert.equal(canStartUpdate(info(), view(), false), false, "真的已是最新就别点");
});

test("更新跑完但版本没变要说明是镜像 tag 没更新", () => {
  assert.match(unchangedVersionNotice("2.3.1", "2.3.0", "2.3.0") ?? "", /镜像 tag 还没有 v2\.3\.1/);
  assert.equal(unchangedVersionNotice("2.3.1", "2.3.0", "2.3.1"), null, "真的升级了就不用提示");
  assert.equal(unchangedVersionNotice("2.3.0", "2.3.0", "2.3.0"), null, "本来就没有更新可做");
  assert.equal(unchangedVersionNotice(null, "2.3.0", "2.3.0"), null);
});

test("版本号入口在侧栏底部,点开是更新面板", () => {
  const layout = fs.readFileSync(new URL("../src/verticals/finance/components/layout/Layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /import \{ VersionBadge \} from "\.\/VersionBadge"/);
  assert.match(layout, /<VersionBadge compact=\{compact\} \/>/);
  const badge = fs.readFileSync(new URL("../src/verticals/finance/components/layout/VersionBadge.tsx", import.meta.url), "utf8");
  assert.match(badge, /data-testid="version-badge"/);
  assert.match(badge, /<UpdateDialog open=\{open\}/);
  assert.match(badge, /backend\.health\(\)/);
});
