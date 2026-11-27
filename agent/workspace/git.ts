import type { Sandbox } from "e2b";
import type { FileChange, LastCommit, ProjectFile, ProjectFilesResponse } from "../../shared/project-files";
import { IGNORED_PATTERNS, PROJECT_ROOT } from "../config";

// git keeps the version history inside the sandbox, and the s3 tarball carries .git along with
// the files. a commit means "this version passed tests, build and browser checks", so
// HEAD is always the last known good version and the working tree is the live code.

// the sandbox has no git user, and we never push, so a fixed local identity is enough
const GIT = "git -c user.name=Tyox -c user.email=agent@tyox.local";
// the commit message comes from the model, so it goes through a file instead of the command line.
// inside .git it is never committed, and the model can't write there (see executor.ts)
const MESSAGE_FILE = `${PROJECT_ROOT}/.git/TYOX_COMMIT_MSG`;
const MAX_SUBJECT_LENGTH = 72;

async function git(sandbox: Sandbox, command: string): Promise<string> {
    const result = await sandbox.commands.run(`${GIT} ${command}`, { cwd: PROJECT_ROOT });
    return result.stdout;
}

// called every time the agent connects to a sandbox. new projects and projects saved before
// git was added get a repo with their current files as the first commit
export async function ensureRepo(sandbox: Sandbox) {
    const isNew = !(await sandbox.files.exists(`${PROJECT_ROOT}/.git`));
    if (isNew) await git(sandbox, "init -q");

    // like a .gitignore, but it lives inside .git so the model never sees or edits it
    await sandbox.files.write(`${PROJECT_ROOT}/.git/info/exclude`, `${IGNORED_PATTERNS.join("\n")}\n`);

    if (isNew) await commitAll(sandbox, "Initial project");
}

// returns the short hash of the new commit, or null when nothing changed
// (for example the user only asked a question)
export async function commitAll(sandbox: Sandbox, message: string): Promise<string | null> {
    await git(sandbox, "add -A");

    // `git diff --quiet` exits with 1 when there are changes, and e2b throws on a non-zero exit,
    // so turn the exit code into text
    const staged = await sandbox.commands.run("git diff --cached --quiet && echo clean || echo changed", { cwd: PROJECT_ROOT });
    if (staged.stdout.trim() === "clean") return null;

    await sandbox.files.write(MESSAGE_FILE, commitMessage(message));
    await git(sandbox, `commit -q -F ${MESSAGE_FILE}`);
    return (await git(sandbox, "rev-parse --short HEAD")).trim();
}

export async function getProjectFiles(sandbox: Sandbox): Promise<ProjectFilesResponse> {
    const [listed, status, lastCommit] = await Promise.all([
        // tracked files plus new files, skipping everything in the exclude list
        git(sandbox, "ls-files -z --cached --others --exclude-standard"),
        // --no-optional-locks: don't take git's index lock just to read, so this can run
        // while tyox is committing at the end of a run
        git(sandbox, "--no-optional-locks status --porcelain=v1 -z --no-renames --untracked-files=all"),
        readLastCommit(sandbox),
    ]);

    const changes = parseStatus(status);
    const paths = new Set(listed.split("\0").filter(Boolean));

    const files: ProjectFile[] = [...paths]
        // a deleted file is still in git's index, but there is nothing to open
        .filter((path) => changes.get(path) !== "deleted")
        .sort()
        .map((path) => ({ path, change: changes.get(path) ?? null }));

    return { files, changedCount: changes.size, lastCommit };
}

async function readLastCommit(sandbox: Sandbox): Promise<LastCommit | null> {
    try {
        // %x1f is an invisible separator that can't appear in a normal commit subject
        const output = (await git(sandbox, "log -1 --format=%h%x1f%s%x1f%cI")).trim();
        const [hash, message, committedAt] = output.split("\x1f");
        if (!hash || message === undefined || !committedAt) return null;
        return { hash, message, committedAt };
    } catch {
        // a repo with no commits yet
        return null;
    }
}

// turns `git status --porcelain -z` output into path -> change.
// each entry is "XY path": X is the staged state, Y the unstaged one, "??" means untracked
export function parseStatus(output: string): Map<string, FileChange> {
    const changes = new Map<string, FileChange>();
    for (const entry of output.split("\0")) {
        if (entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const path = entry.slice(3);

        if (code === "??" || code.includes("A")) changes.set(path, "added");
        else if (code.includes("D")) changes.set(path, "deleted");
        else changes.set(path, "modified");
    }
    return changes;
}

// git convention: a short first line, then the details
export function commitMessage(text: string): string {
    const trimmed = text.trim() || "Update project";
    const firstLine = trimmed.split("\n")[0] ?? trimmed;
    const subject = firstLine.length > MAX_SUBJECT_LENGTH ? `${firstLine.slice(0, MAX_SUBJECT_LENGTH - 3)}...` : firstLine;
    return subject === trimmed ? `${subject}\n` : `${subject}\n\n${trimmed}\n`;
}
