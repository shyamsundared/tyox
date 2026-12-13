import { useEffect, useState } from "react";
import { ApiError, getJson } from "../api";
import type { FileContentResponse, ProjectFilesResponse } from "../types";
import { CHANGE_LABEL, FileIcon, FileTree } from "./FileTree";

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

const LANGUAGE_NAMES: Record<string, string> = {
  tsx: "TypeScript JSX",
  ts: "TypeScript",
  jsx: "JavaScript JSX",
  js: "JavaScript",
  mjs: "JavaScript",
  css: "CSS",
  json: "JSON",
  html: "HTML",
  md: "Markdown",
};

// a read-only, vs code style view of the project: explorer on the left, open files as tabs,
// breadcrumbs, highlighted code and a status bar. nothing here can change the files
export function CodePanel({ projectId, active, busy, filesVersion, onSessionExpired }: Props) {
  const [project, setProject] = useState<ProjectFilesResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  // files the user opened, shown as tabs in the order they were opened
  const [openTabs, setOpenTabs] = useState<string[]>([]);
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
        const paths = result.files.map((item) => item.path);
        setProject(result);
        setListError("");
        // a tab whose file no longer exists closes itself
        setOpenTabs((tabs) => tabs.filter((path) => paths.includes(path)));
        setSelectedPath((current) => {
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

  // the selected file always has a tab
  useEffect(() => {
    if (selectedPath) setOpenTabs((tabs) => (tabs.includes(selectedPath) ? tabs : [...tabs, selectedPath]));
  }, [selectedPath]);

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

  // closing the active tab moves to its neighbour, like vs code
  const closeTab = (path: string) => {
    const index = openTabs.indexOf(path);
    const remaining = openTabs.filter((tab) => tab !== path);
    setOpenTabs(remaining);
    if (path === selectedPath) {
      setSelectedPath(remaining[Math.min(index, remaining.length - 1)] ?? "");
      setFile(null);
      setHtml("");
    }
  };

  const changeOf = (path: string) => project?.files.find((item) => item.path === path)?.change ?? null;

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-vsc-editor text-vsc-text">
      {listError ? (
        <p className="m-auto p-4 text-center text-sm text-vsc-muted">{listError}</p>
      ) : !project ? (
        <p className="m-auto p-4 text-sm text-vsc-muted">Loading files...</p>
      ) : (
        <div className="flex flex-1 min-h-0 flex-col md:flex-row">
          <nav aria-label="Project files" className="flex max-h-48 shrink-0 flex-col border-b border-vsc-border bg-vsc-sidebar md:max-h-none md:w-60 md:border-b-0 md:border-r">
            <div className="flex h-9 items-center justify-between px-5 text-[11px] tracking-wide text-vsc-text">
              <span>EXPLORER</span>
              <button
                type="button"
                title="Refresh files"
                aria-label="Refresh files"
                className="grid size-6 place-items-center rounded text-vsc-text hover:bg-vsc-hover"
                onClick={() => setManualRefresh((count) => count + 1)}
              >
                <RefreshIcon />
              </button>
            </div>
            <div className="px-2 pb-1 text-[11px] font-bold tracking-wide text-vsc-text">PROJECT</div>
            <div className="flex-1 overflow-auto [color-scheme:dark]">
              <FileTree files={project.files} selectedPath={selectedPath} onSelect={setSelectedPath} />
            </div>
          </nav>

          <div className="flex flex-1 min-w-0 min-h-0 flex-col">
            <div role="tablist" aria-label="Open files" className="flex h-9 shrink-0 overflow-x-auto bg-vsc-sidebar [color-scheme:dark]">
              {openTabs.map((path) => {
                const isActive = path === selectedPath;
                const change = changeOf(path);
                const name = path.split("/").pop() ?? path;
                return (
                  <div
                    key={path}
                    className={`group flex shrink-0 items-center gap-1.5 border-r border-vsc-sidebar pr-1 pl-3 text-[13px] ${isActive ? "border-t border-t-vsc-accent bg-vsc-editor text-white" : "border-t border-t-transparent bg-vsc-tab text-vsc-muted hover:text-vsc-text"}`}
                  >
                    <button type="button" role="tab" aria-selected={isActive} title={path} className="flex items-center gap-1.5 py-2" onClick={() => setSelectedPath(path)}>
                      <FileIcon name={name} />
                      <span className={change ? CHANGE_LABEL[change].className : ""}>{name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Close ${name}`}
                      className={`grid size-5 place-items-center rounded hover:bg-vsc-selected ${isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
                      onClick={() => closeTab(path)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            {selectedPath && <Breadcrumbs path={selectedPath} />}

            {selectedPath ? (
              <FileView file={file} html={html} error={fileError} />
            ) : (
              <div className="m-auto p-6 text-center text-sm text-vsc-muted">
                <p>No file open</p>
                <p className="mt-1">Pick a file in the explorer to read its code.</p>
              </div>
            )}
          </div>
        </div>
      )}

      <StatusBar project={project} busy={busy} file={file} />
    </div>
  );
}

function Breadcrumbs({ path }: { path: string }) {
  const parts = path.split("/");
  return (
    <nav aria-label="Breadcrumbs" className="flex h-6 shrink-0 items-center gap-1 overflow-hidden px-4 text-[12px] text-vsc-muted">
      {parts.map((part, index) => (
        <span key={index} className="flex shrink-0 items-center gap-1">
          {index > 0 && <span aria-hidden>›</span>}
          {index === parts.length - 1 ? <><FileIcon name={part} /><span className="text-vsc-text">{part}</span></> : part}
        </span>
      ))}
    </nav>
  );
}

function FileView({ file, html, error }: { file: FileContentResponse | null; html: string; error: string }) {
  if (error) return <p className="m-auto p-4 text-sm text-vsc-muted">{error}</p>;
  if (!file) return <p className="m-auto p-4 text-sm text-vsc-muted">Loading...</p>;
  if (file.kind === "binary") return <p className="m-auto p-4 text-sm text-vsc-muted">This is a binary file ({formatSize(file.size)}).</p>;
  if (file.kind === "too_large") return <p className="m-auto p-4 text-sm text-vsc-muted">This file is too large to show ({formatSize(file.size)}).</p>;

  // shiki escapes the code, see highlight.ts
  return <div className="code-view flex-1 overflow-auto text-[13px]" dangerouslySetInnerHTML={{ __html: html }} />;
}

// the blue bar at the bottom: which validated version this is, unvalidated changes, and file details
function StatusBar({ project, busy, file }: { project: ProjectFilesResponse | null; busy: boolean; file: FileContentResponse | null }) {
  const extension = file?.path.split(".").pop()?.toLowerCase() ?? "";
  const lines = file?.kind === "text" ? file.content.split("\n").length : null;
  const changed = project?.changedCount ?? 0;
  const commit = project?.lastCommit;

  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 bg-vsc-accent px-3 text-[12px] text-white">
      {busy ? (
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-3 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden />
          Agent is working, files may change
        </span>
      ) : commit ? (
        <span className="flex min-w-0 items-center gap-1.5" title={`${commit.message}\n${new Date(commit.committedAt).toLocaleString()}`}>
          <BranchIcon />
          <span className="truncate">Validated <span className="font-mono">{commit.hash}</span></span>
        </span>
      ) : (
        <span className="flex items-center gap-1.5"><BranchIcon />No validated version yet</span>
      )}
      {!busy && changed > 0 && (
        <span title="These changes have not passed tests and build yet">
          ● {changed} unvalidated {changed === 1 ? "change" : "changes"}
        </span>
      )}
      <span className="flex-1" />
      <span className="hidden items-center gap-4 sm:flex">
        {lines !== null && <span>{lines} {lines === 1 ? "line" : "lines"}</span>}
        <span>Read only</span>
        {file && <span>{LANGUAGE_NAMES[extension] ?? "Plain Text"}</span>}
      </span>
    </footer>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
      <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3" />
    </svg>
  );
}

function BranchIcon() {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
      <circle cx="5" cy="3.5" r="1.5" /><circle cx="5" cy="12.5" r="1.5" /><circle cx="11" cy="5.5" r="1.5" />
      <path d="M5 5v6M11 7c0 2.5-2 3.5-5 4" />
    </svg>
  );
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
