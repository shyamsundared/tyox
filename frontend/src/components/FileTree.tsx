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

const CHANGE_LABEL: Record<FileChange, { letter: string; className: string; title: string }> = {
  added: { letter: "A", className: "text-green-700", title: "New since the last validated version" },
  modified: { letter: "M", className: "text-amber-600", title: "Changed since the last validated version" },
  deleted: { letter: "D", className: "text-red-600", title: "Deleted since the last validated version" },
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
          <button type="button" style={indent} className="flex w-full items-center gap-1 py-0.5 pr-2 text-left hover:bg-line" onClick={() => toggle(node.path)} aria-expanded={isOpen}>
            <span className="w-3 text-muted">{isOpen ? "▾" : "▸"}</span>
            <span className="flex-1 truncate">{node.name}</span>
            {node.change && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title="Contains unvalidated changes" />}
          </button>
          {isOpen && <ul>{node.children.map((child) => renderNode(child, depth + 1))}</ul>}
        </li>
      );
    }

    const label = node.change ? CHANGE_LABEL[node.change] : null;
    return (
      <li key={node.path}>
        <button
          type="button"
          style={indent}
          className={`flex w-full items-center gap-1 py-0.5 pr-2 text-left ${node.path === selectedPath ? "bg-line font-medium" : "hover:bg-line/60"}`}
          onClick={() => onSelect(node.path)}
          aria-current={node.path === selectedPath ? "true" : undefined}
        >
          <span className="w-3" />
          <span className={`flex-1 truncate ${label?.className ?? ""}`}>{node.name}</span>
          {label && <span className={`text-xs font-semibold ${label.className}`} title={label.title}>{label.letter}</span>}
        </button>
      </li>
    );
  };

  return <ul className="py-2 font-mono text-[13px] text-ink">{buildTree(files).map((node) => renderNode(node, 0))}</ul>;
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
