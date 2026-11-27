import { FileType } from "e2b";
import { posix } from "node:path";
import type { FileContentResponse, ProjectFilesResponse } from "../../shared/project-files";
import { IGNORED_PATTERNS, PROJECT_ROOT } from "../config";
import { safePath } from "../tools/executor";
import { getProjectFiles } from "./git";
import { getProjectSandbox } from "./manager";

// read-only access to the project for the code viewer. the path comes from the browser,
// so it is untrusted the same way the model's tool arguments are

// big enough for any real source file, small enough that one request can't stall the agent
const MAX_VIEW_BYTES = 200_000;

export class ViewerPathError extends Error {}

export async function listProjectFiles(projectId: string): Promise<ProjectFilesResponse> {
    const sandbox = await getProjectSandbox(projectId);
    return getProjectFiles(sandbox);
}

export async function readProjectFile(projectId: string, path: string): Promise<FileContentResponse> {
    let fullPath: string;
    try {
        fullPath = safePath(path);
    } catch (error) {
        throw new ViewerPathError(error instanceof Error ? error.message : String(error));
    }
    // the file list never shows these, but someone could still ask for .env directly
    if (isHidden(posix.relative(PROJECT_ROOT, fullPath))) {
        throw new ViewerPathError("This file can't be viewed");
    }

    const sandbox = await getProjectSandbox(projectId);
    const info = await sandbox.files.getInfo(fullPath);
    if (info.type !== FileType.FILE) throw new ViewerPathError("Only files can be viewed");
    if (info.size > MAX_VIEW_BYTES) return { path, kind: "too_large", size: info.size };

    const bytes = await sandbox.files.read(fullPath, { format: "bytes" });
    if (looksBinary(bytes)) return { path, kind: "binary", size: info.size };
    return { path, kind: "text", content: new TextDecoder().decode(bytes), size: info.size };
}

// true when any part of the path matches the ignore list or is git's own folder
export function isHidden(relativePath: string): boolean {
    return relativePath.split("/").some((segment) =>
        segment === ".git" || IGNORED_PATTERNS.some((pattern) => matches(segment, pattern)),
    );
}

// only the three pattern shapes the ignore list uses: "name", "*.ext" and "name.*"
function matches(segment: string, pattern: string): boolean {
    if (pattern.startsWith("*.")) return segment.endsWith(pattern.slice(1));
    if (pattern.endsWith(".*")) return segment.startsWith(pattern.slice(0, -1));
    return segment === pattern;
}

// text files don't contain zero bytes, images and fonts almost always do near the start
function looksBinary(bytes: Uint8Array): boolean {
    return bytes.subarray(0, 8000).includes(0);
}
