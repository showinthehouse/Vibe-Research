import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { applyStatusText, type UpdateApplyView } from "../src/verticals/finance/lib/update.ts";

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

test("版本号入口在侧栏底部,点开是更新面板", () => {
  const layout = fs.readFileSync(new URL("../src/verticals/finance/components/layout/Layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /import \{ VersionBadge \} from "\.\/VersionBadge"/);
  assert.match(layout, /<VersionBadge compact=\{compact\} \/>/);
  const badge = fs.readFileSync(new URL("../src/verticals/finance/components/layout/VersionBadge.tsx", import.meta.url), "utf8");
  assert.match(badge, /data-testid="version-badge"/);
  assert.match(badge, /<UpdateDialog open=\{open\}/);
  assert.match(badge, /backend\.health\(\)/);
});
