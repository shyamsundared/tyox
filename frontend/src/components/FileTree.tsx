import { useState } from "react";
import type { FileChange, ProjectFile } from "../types";

type TreeNode = {
  name: string;
  path: string;
  change: FileChange | null;
  // only folders have children
  children?: TreeNode[];
};

type Props = {
  files: ProjectFile[];
  selectedPath: string;
  onSelect: (path: string) => void;
};

// the same letters and colours vs code uses for git changes
export const CHANGE_LABEL: Record<FileChange, { letter: string; className: string; title: string }> = {
  added: { letter: "A", className: "text-vsc-added", title: "New since the last validated version" },
  modified: { letter: "M", className: "text-vsc-modified", title: "Changed since the last validated version" },
  deleted: { letter: "D", className: "text-vsc-deleted line-through", title: "Deleted since the last validated version" },
};

export function FileTree({ files, selectedPath, onSelect }: Props) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const toggle = (path: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const indent = { paddingLeft: `${depth * 12 + 8}px` };

    if (node.children) {
      const isOpen = !collapsed.has(node.path);
      return (
        <li key={node.path}>
          <button type="button" style={indent} className="flex h-[22px] w-full items-center gap-1 pr-2 text-left hover:bg-vsc-hover focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-vsc-accent" onClick={() => toggle(node.path)} aria-expanded={isOpen}>
            <Chevron open={isOpen} />
            <span className={`flex-1 truncate ${node.change ? "text-vsc-modified" : ""}`}>{node.name}</span>
            {node.change && <span className="size-1.5 rounded-full bg-vsc-modified" title="Contains unvalidated changes" />}
          </button>
          {isOpen && <ul>{node.children.map((child) => renderNode(child, depth + 1))}</ul>}
        </li>
      );
    }

    const label = node.change ? CHANGE_LABEL[node.change] : null;
    const selected = node.path === selectedPath;
    return (
      <li key={node.path}>
        <button
          type="button"
          style={{ paddingLeft: `${depth * 12 + 22}px` }}
          className={`flex h-[22px] w-full items-center gap-1.5 pr-2 text-left focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-vsc-accent ${selected ? "bg-vsc-selected text-white" : "hover:bg-vsc-hover"}`}
          onClick={() => onSelect(node.path)}
          aria-current={selected ? "true" : undefined}
        >
          <FileIcon name={node.name} />
          <span className={`flex-1 truncate ${label?.className ?? ""}`}>{node.name}</span>
          {label && <span className={`text-xs font-semibold ${label.className}`} title={label.title}>{label.letter}</span>}
        </button>
      </li>
    );
  };

  return <ul className="pb-2 text-[13px] text-vsc-text">{buildTree(files).map((node) => renderNode(node, 0))}</ul>;
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className={`size-4 shrink-0 text-vsc-text transition-transform ${open ? "rotate-90" : ""}`} fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <path d="m6 4 4 4-4 4" />
    </svg>
  );
}

// a small coloured glyph per file type, in the spirit of vs code's default (seti) icons
const ICONS: Record<string, { glyph: string; className: string }> = {
  tsx: { glyph: "⚛", className: "text-[#61dafb] text-[13px]" },
  jsx: { glyph: "⚛", className: "text-[#61dafb] text-[13px]" },
  ts: { glyph: "TS", className: "text-[#519aba] text-[9px] font-bold" },
  js: { glyph: "JS", className: "text-[#cbcb41] text-[9px] font-bold" },
  mjs: { glyph: "JS", className: "text-[#cbcb41] text-[9px] font-bold" },
  css: { glyph: "#", className: "text-[#519aba] text-[13px] font-bold" },
  json: { glyph: "{}", className: "text-[#cbcb41] text-[10px] font-bold" },
  html: { glyph: "<>", className: "text-[#e37933] text-[10px] font-bold" },
  md: { glyph: "M↓", className: "text-[#519aba] text-[9px] font-bold" },
};

export function FileIcon({ name }: { name: string }) {
  const icon = ICONS[name.split(".").pop()?.toLowerCase() ?? ""];
  return (
    <span className={`inline-flex w-4 shrink-0 justify-center leading-none ${icon?.className ?? "text-vsc-muted text-[11px]"}`} aria-hidden>
      {icon?.glyph ?? "≡"}
    </span>
  );
}

// git gives us a flat list like "src/components/Card.tsx", the tree needs nested folders
function buildTree(files: ProjectFile[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", change: null, children: [] };

  for (const file of files) {
    const parts = file.path.split("/");
    let folder = root;

    parts.forEach((name, index) => {
      const path = parts.slice(0, index + 1).join("/");
      const isFile = index === parts.length - 1;
      let node = folder.children!.find((child) => child.name === name);

      if (!node) {
        node = isFile ? { name, path, change: file.change } : { name, path, change: null, children: [] };
        folder.children!.push(node);
      }
      // mark every parent folder so a collapsed folder still shows it has changes
      if (!isFile && file.change) node.change = file.change;
      if (!isFile) folder = node;
    });
  }

  sortTree(root);
  return root.children!;
}

// folders first, then files, both alphabetical, like vs code
function sortTree(node: TreeNode) {
  node.children?.sort((a, b) => {
    if (Boolean(a.children) !== Boolean(b.children)) return a.children ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  node.children?.forEach(sortTree);
}
