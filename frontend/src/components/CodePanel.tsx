import { useEffect, useState } from "react";
import { ApiError, getJson } from "../api";
import type { FileContentResponse, ProjectFilesResponse } from "../types";
import { FileTree } from "./FileTree";

type Props = {
  projectId: string;
  // only fetch while the code tab is open
  active: boolean;
  busy: boolean;
  // goes up every time the agent finishes or pauses, so we reload the files
  filesVersion: number;
  onSessionExpired: (cause: ApiError) => void;
};

const DEFAULT_FILE = "src/App.tsx";

export function CodePanel({ projectId, active, busy, filesVersion, onSessionExpired }: Props) {
  const [project, setProject] = useState<ProjectFilesResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [file, setFile] = useState<FileContentResponse | null>(null);
  const [html, setHtml] = useState("");
  const [listError, setListError] = useState("");
  const [fileError, setFileError] = useState("");
  const [manualRefresh, setManualRefresh] = useState(0);

  const errorText = (cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) onSessionExpired(cause);
    return cause instanceof Error ? cause.message : String(cause);
  };

  // load the file list, then pick a file if nothing valid is selected
  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    getJson<ProjectFilesResponse>(`/api/v1/projects/${projectId}/files`)
      .then((result) => {
        if (cancelled) return;
        setProject(result);
        setListError("");
        setSelectedPath((current) => {
          const paths = result.files.map((item) => item.path);
          if (paths.includes(current)) return current;
          return paths.includes(DEFAULT_FILE) ? DEFAULT_FILE : paths[0] ?? "";
        });
      })
      .catch((cause) => {
        if (!cancelled) setListError(errorText(cause));
      });

    // if the user switches project or tab before the request finishes, ignore the old answer
    return () => {
      cancelled = true;
    };
  }, [active, projectId, filesVersion, manualRefresh]);

  // load and highlight the selected file. depends on filesVersion too, because the agent may have changed it
  useEffect(() => {
    if (!active || !selectedPath) return;
    let cancelled = false;
    setFileError("");

    const path = encodeURIComponent(selectedPath);
    getJson<FileContentResponse>(`/api/v1/projects/${projectId}/files/content?path=${path}`)
      .then(async (result) => {
        // a dynamic import, so shiki is only downloaded the first time someone opens a file
        const highlighted = result.kind === "text"
          ? await import("../highlight").then(({ highlightCode }) => highlightCode(result.content, result.path))
          : "";
        if (cancelled) return;
        setFile(result);
        setHtml(highlighted);
      })
      .catch((cause) => {
        if (cancelled) return;
        setFile(null);
        setFileError(errorText(cause));
      });

    return () => {
      cancelled = true;
    };
  }, [active, projectId, selectedPath, filesVersion, manualRefresh]);

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2 text-sm">
        <VersionBadge project={project} busy={busy} />
        <span className="flex-1" />
        <button type="button" className="text-muted hover:text-ink" onClick={() => setManualRefresh((count) => count + 1)}>Refresh</button>
      </div>

      {listError ? (
        <p className="m-auto p-4 text-center text-sm text-muted">{listError}</p>
      ) : !project ? (
        <p className="m-auto p-4 text-sm text-muted">Loading files...</p>
      ) : (
        <div className="flex flex-1 min-h-0 flex-col md:flex-row">
          <nav aria-label="Project files" className="max-h-48 shrink-0 overflow-auto border-b border-line bg-cream md:max-h-none md:w-56 md:border-b-0 md:border-r">
            <FileTree files={project.files} selectedPath={selectedPath} onSelect={setSelectedPath} />
          </nav>

          <div className="flex flex-1 min-w-0 min-h-0 flex-col bg-offwhite">
            <div className="truncate border-b border-line px-4 py-1.5 font-mono text-xs text-muted">{selectedPath || "No file selected"}</div>
            <FileView file={file} html={html} error={fileError} />
          </div>
        </div>
      )}
    </div>
  );
}

function FileView({ file, html, error }: { file: FileContentResponse | null; html: string; error: string }) {
  if (error) return <p className="m-auto p-4 text-sm text-muted">{error}</p>;
  if (!file) return <p className="m-auto p-4 text-sm text-muted">Loading...</p>;
  if (file.kind === "binary") return <p className="m-auto p-4 text-sm text-muted">This is a binary file ({formatSize(file.size)}).</p>;
  if (file.kind === "too_large") return <p className="m-auto p-4 text-sm text-muted">This file is too large to show ({formatSize(file.size)}).</p>;

  // shiki escapes the code, see highlight.ts
  return <div className="code-view flex-1 overflow-auto text-[13px]" dangerouslySetInnerHTML={{ __html: html }} />;
}

// tells the user whether they are looking at code that passed validation
function VersionBadge({ project, busy }: { project: ProjectFilesResponse | null; busy: boolean }) {
  if (busy) {
    return (
      <span className="flex items-center gap-2 text-muted">
        <span className="h-2 w-2 animate-pulse rounded-full bg-amber-500" />
        Agent is working, files may change
      </span>
    );
  }
  if (!project) return null;

  if (project.changedCount > 0) {
    return (
      <span className="flex items-center gap-2 text-amber-700" title="These changes have not passed tests and build yet">
        <span className="h-2 w-2 rounded-full bg-amber-500" />
        {project.changedCount} unvalidated {project.changedCount === 1 ? "change" : "changes"}
      </span>
    );
  }
  if (!project.lastCommit) return null;

  const { hash, message, committedAt } = project.lastCommit;
  return (
    <span className="flex min-w-0 items-center gap-2 text-green-700" title={`${message}\n${new Date(committedAt).toLocaleString()}`}>
      <span className="h-2 w-2 shrink-0 rounded-full bg-green-600" />
      <span className="truncate">Validated version <span className="font-mono">{hash}</span></span>
    </span>
  );
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
