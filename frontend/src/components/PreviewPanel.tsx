import { useState } from "react";
import type { ApiError } from "../api";
import { CodePanel } from "./CodePanel";

type Props = {
  className: string;
  projectId: string;
  previewUrl: string;
  busy: boolean;
  filesVersion: number;
  onSessionExpired: (cause: ApiError) => void;
};

export function PreviewPanel({ className, projectId, previewUrl, busy, filesVersion, onSessionExpired }: Props) {
  const [tab, setTab] = useState<"preview" | "code">("preview");
  // changing the key makes react recreate the iframe, which reloads the page inside it
  const [reloadCount, setReloadCount] = useState(0);

  const tabClass = (name: "preview" | "code") => `rounded-md px-3 py-1 ${tab === name ? "bg-offwhite shadow-sm" : "text-muted hover:text-ink"}`;

  return (
    <section className={`flex-col min-h-0 min-w-0 bg-offwhite ${className}`}>
      <header className="flex items-center gap-2 border-b border-line px-4 py-2 text-sm">
        <div className="flex gap-1 rounded-lg bg-line p-1" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "preview"} className={tabClass("preview")} onClick={() => setTab("preview")}>Preview</button>
          <button type="button" role="tab" aria-selected={tab === "code"} className={tabClass("code")} onClick={() => setTab("code")}>Code</button>
        </div>

        {tab === "preview" && (
          <>
            <span className={`h-2 w-2 rounded-full ${previewUrl ? "bg-green-600" : "bg-ink/20"}`} />
            <span className="flex-1 truncate rounded-md bg-line px-3 py-1 text-muted">{previewUrl || "No preview yet"}</span>
            {previewUrl && (
              <>
                <button type="button" className="text-muted hover:text-ink" onClick={() => setReloadCount(reloadCount + 1)}>Refresh</button>
                <a className="text-muted hover:text-ink" href={previewUrl} target="_blank" rel="noreferrer">Open</a>
              </>
            )}
          </>
        )}
      </header>

      {/* the preview stays mounted while the code tab is open, so switching back doesn't reload the app */}
      <div className={`flex-1 min-h-0 flex-col ${tab === "preview" ? "flex" : "hidden"}`}>
        {previewUrl ? (
          <iframe
            key={reloadCount}
            title="App preview"
            src={previewUrl}
            sandbox="allow-scripts allow-forms allow-same-origin"
            className="flex-1 w-full"
          />
        ) : (
          <div className="m-auto p-4 text-center">
            <h2 className="font-semibold text-ink">Your app will show up here</h2>
            <p className="mt-1 text-sm text-muted">Send a request and Tyox will build a preview.</p>
          </div>
        )}
      </div>

      <div className={`flex-1 min-h-0 flex-col ${tab === "code" ? "flex" : "hidden"}`}>
        <CodePanel
          key={projectId}
          projectId={projectId}
          active={tab === "code"}
          busy={busy}
          filesVersion={filesVersion}
          onSessionExpired={onSessionExpired}
        />
      </div>
    </section>
  );
}
