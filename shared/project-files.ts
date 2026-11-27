// what the code viewer gets back from the agent. the agent, backend and frontend all import
// these types, so a change here shows up as a type error everywhere it matters

export type FileChange = "added" | "modified" | "deleted";

export type ProjectFile = {
    path: string;
    // null means the file is the same as in the last validated commit
    change: FileChange | null;
};

export type LastCommit = {
    hash: string;
    message: string;
    committedAt: string;
};

export type ProjectFilesResponse = {
    files: ProjectFile[];
    // files that differ from the last validated commit, including deleted ones
    changedCount: number;
    lastCommit: LastCommit | null;
};

export type FileContentResponse =
    | { path: string; kind: "text"; content: string; size: number }
    | { path: string; kind: "binary" | "too_large"; size: number };
