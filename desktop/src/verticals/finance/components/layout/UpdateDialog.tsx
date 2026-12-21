import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckCircle2, LoaderCircle, RefreshCw, Rocket, X } from "lucide-react";
import { backend } from "@/lib/backend";
import {
  announceUpdate, applyStatusText, canStartUpdate, isUpToDate, unchangedVersionNotice, updateStatusText, upgradeSteps,
  type UpdateApplyView, type UpdateInfo,
} from "@/lib/update";

interface Props {
  open: boolean;
  onClose: () => void;
  info: UpdateInfo | null;
  onInfo: (u: UpdateInfo) => void;
}

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * 侧栏底部版本号点开的更新面板。
 *
 * Docker Compose 部署由后端代理到同项目的 updater 侧车：pull / build → 重建 app 容器。
 * 重建期间本页面会短暂断线，恢复后自动刷新，刷新后版本号来自新镜像里的 package.json。
 */
export function UpdateDialog({ open, onClose, info, onInfo }: Props) {
  const [apply, setApply] = useState<UpdateApplyView | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const applied = useRef(false);
  const infoRef = useRef<UpdateInfo | null>(info);
  const succeededAt = useRef<number | null>(null);
  const target = useRef<string | null>(null);
  infoRef.current = info;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    let timer: number | undefined;
    setErr("");
    const refresh = async () => {
      try {
        const [u, a] = await Promise.all([backend.update(), backend.updateApplyStatus()]);
        if (!alive) return;
        onInfo(u);
        setApply(a);
        if (a.status?.state === "succeeded" && applied.current) {
          succeededAt.current ??= Date.now();
          try {
            const h = await backend.health();
            if (!alive) return;
            // 新容器起来了：版本号变了才刷新，否则刷新只会回到同一个旧页面，永远看不出为什么没变
            if (infoRef.current && h.version !== infoRef.current.current) {
              window.location.reload();
              return;
            }
            if (Date.now() - (succeededAt.current ?? Date.now()) > 8_000) {
              applied.current = false;   // 更新跑完了但镜像没换：按钮恢复可点，让人能重试或去看日志
              setNotice(unchangedVersionNotice(target.current, infoRef.current?.current ?? null, h.version)
                ?? "更新完成，但页面版本号还没有变化。");
            } else {
              setNotice("更新完成，正在等待服务恢复并刷新页面…");
            }
          } catch {
            setNotice("更新完成，服务正在重启；页面恢复后会自动刷新…");
          }
        }
      } catch {
        if (alive && applied.current) setNotice("更新进行中，服务重启时这里会短暂断开…");
      }
      if (alive) timer = window.setTimeout(refresh, 2_500);
    };
    void refresh();
    return () => { alive = false; if (timer) window.clearTimeout(timer); };
  }, [open, onInfo]);

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, onClose]);

  if (!open) return null;

  const supported = apply?.supported ?? info?.self_update?.supported ?? false;
  const reason = apply?.reason ?? info?.self_update?.reason ?? null;
  const state = apply?.status?.state ?? "idle";
  const running = state === "running";
  const succeeded = state === "succeeded";
  const failed = state === "failed";
  const latest = isUpToDate(info);
  const canUpdate = !busy && canStartUpdate(info, apply, applied.current);

  const check = async () => {
    setBusy(true); setErr(""); setNotice("");
    try {
      onInfo(announceUpdate(await backend.updateAct("check")));
      setApply(await backend.updateApplyStatus());
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!canUpdate) return;
    setBusy(true); setErr(""); setNotice("正在通知更新服务…");
    try {
      const a = await backend.updateApply(info?.latest?.version);
      applied.current = true;
      succeededAt.current = null;
      target.current = info?.latest?.version ?? null;
      setApply(a);
      setNotice("更新已开始。源码模式要重新构建镜像，通常需要几分钟；完成后页面会自动刷新。");
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-start justify-center overflow-y-auto bg-black/50 p-4 pt-[8vh]"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="版本与更新"
        className="w-full max-w-lg rounded-xl border border-border bg-card p-5 text-sm shadow-2xl">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">版本与更新</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              当前版本 <strong className="font-mono text-foreground">v{info?.current ?? "…"}</strong>
              {info?.latest ? <>　GitHub 最新 <span className="font-mono">v{info.latest.version}</span></> : null}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭版本与更新" className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="text-xs text-muted-foreground">{info ? updateStatusText(info) : "正在读取版本信息…"}</p>

        {info?.latest && (
          <p className="mt-1 text-xs">
            <a href={info.latest.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">看看更新了什么</a>
          </p>
        )}

        {supported ? (
          <div className="mt-4 rounded-lg border border-border bg-muted/30 p-3">
            <p className="flex items-center gap-1.5 text-xs font-medium">
              <Rocket className="h-3.5 w-3.5 text-primary" />Docker Compose 部署可直接升级
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {latest ? "当前已是最新版本，无需更新。" : notice || applyStatusText(apply)} 更新会拉取或重建镜像并重建 app 容器；数据在挂载的 <span className="font-mono">vibe-data</span> 里，不会丢。
            </p>
            {running && <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-primary"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />更新进行中，请不要重复点击。</p>}
            {succeeded && applied.current && <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-success"><CheckCircle2 className="h-3.5 w-3.5" />更新完成，正在等待服务恢复并刷新页面。</p>}
            {failed && <p role="alert" className="mt-2 flex items-center gap-1.5 text-xs text-destructive"><AlertTriangle className="h-3.5 w-3.5" />{apply?.status?.message ?? "更新失败"}</p>}
            {notice && !running && <p className="mt-2 text-xs text-muted-foreground">{notice}</p>}
            {err && <p role="alert" className="mt-2 text-xs text-destructive">{err}</p>}
            {apply?.status?.log && (
              <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-border bg-background/60 p-2 text-[11px] leading-4 text-muted-foreground">{apply.status.log}</pre>
            )}
            <div className="mt-3 flex flex-wrap gap-2 text-xs">
              <button type="button" disabled={!canUpdate} onClick={() => void start()}
                title={latest ? "已是最新版本" : undefined}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:opacity-50">
                {running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : latest ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Rocket className="h-3.5 w-3.5" />}
                {latest ? "已是最新版本" : info?.latest ? `更新到 v${info.latest.version}` : "更新到最新版本"}
              </button>
              <button type="button" disabled={busy || running} onClick={() => void check()}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 hover:bg-muted disabled:opacity-50">
                <RefreshCw className="h-3.5 w-3.5" />重新检查
              </button>
              {succeeded && (
                <button type="button" onClick={() => window.location.reload()} className="rounded-md border border-border px-3 py-1.5 hover:bg-muted">立即刷新</button>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-4 rounded-lg border border-border bg-muted/30 p-3">
            <p className="text-xs text-muted-foreground">{reason ?? "当前部署不能从页面直接升级。"}</p>
            {info && <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{upgradeSteps(info.install)}</p>}
            <div className="mt-3 flex flex-wrap gap-2 text-xs">
              <button type="button" disabled={busy} onClick={() => void check()}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 hover:bg-muted disabled:opacity-50">
                {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}重新检查
              </button>
            </div>
            {err && <p role="alert" className="mt-2 text-xs text-destructive">{err}</p>}
          </div>
        )}

        <p className="mt-3 text-[11px] leading-4 text-muted-foreground">
          版本号来自镜像里的 <span className="font-mono">orchestrator/package.json</span>；升级重建后，这里会显示新版本。
        </p>
      </div>
    </div>,
    document.body,
  );
}
