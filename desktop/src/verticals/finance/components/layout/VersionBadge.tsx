import { useEffect, useState } from "react";
import { backend } from "@/lib/backend";
import { onUpdateChanged, type UpdateInfo } from "@/lib/update";
import { cn } from "@/lib/utils";
import { UpdateDialog } from "./UpdateDialog";

/** 侧栏底部的版本号：点开是更新面板。有新版时带一个圆点，不用先看顶部提示条 */
export function VersionBadge({ compact = false }: { compact?: boolean }) {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [healthVersion, setHealthVersion] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    // /health 是本地接口，先拿版本号；/update 可能要去 GitHub 查最新版，慢一点不影响这里显示
    backend.health().then((h) => { if (alive) setHealthVersion(h.version); }).catch(() => { /* 读不到就显示 … */ });
    backend.update().then((u) => { if (alive) setInfo(u); }).catch(() => { /* 只是提示，不打扰 */ });
    const off = onUpdateChanged((u) => setInfo(u));
    return () => { alive = false; off(); };
  }, []);
  const current = info?.current ?? healthVersion ?? "…";
  const available = Boolean(info?.update_available);
  return (
    <>
      <button type="button" data-testid="version-badge" onClick={() => setOpen(true)}
        aria-label={`版本 ${current}${available ? "，有新版本" : ""}`}
        title={available ? "有新版本，点击更新" : "版本与更新"}
        className={cn("inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded text-xs text-primary hover:bg-muted/50", compact && "justify-center gap-1 px-1 text-[10px]")}>
        <span className="font-mono tabular-nums">v{current}</span>
        {available && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary" />}
      </button>
      <UpdateDialog open={open} onClose={() => setOpen(false)} info={info} onInfo={setInfo} />
    </>
  );
}
