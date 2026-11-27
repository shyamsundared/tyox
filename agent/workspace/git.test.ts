import { describe, expect, test } from "bun:test";
import { runTool } from "../tools/executor";
import { isHidden } from "./files";
import { commitMessage, parseStatus } from "./git";

describe("parseStatus", () => {
    test("reads modified, added, untracked and deleted files", () => {
        const output = [" M src/App.tsx", "A  src/new.ts", "?? src/Card.tsx", " D src/old.tsx", "MM src/index.css"].join("\0") + "\0";

        expect(Object.fromEntries(parseStatus(output))).toEqual({
            "src/App.tsx": "modified",
            "src/new.ts": "added",
            "src/Card.tsx": "added",
            "src/old.tsx": "deleted",
            "src/index.css": "modified",
        });
    });

    test("keeps spaces in file names", () => {
        expect([...parseStatus(" M src/my file.tsx\0").keys()]).toEqual(["src/my file.tsx"]);
    });

    test("returns nothing for a clean tree", () => {
        expect(parseStatus("").size).toBe(0);
    });
});

describe("commitMessage", () => {
    test("uses a single line as is", () => {
        expect(commitMessage("Added a pricing page")).toBe("Added a pricing page\n");
    });

    test("puts the first line as the subject and keeps the full text as the body", () => {
        expect(commitMessage("Added a pricing page\n\nIt has three plans.")).toBe("Added a pricing page\n\nAdded a pricing page\n\nIt has three plans.\n");
    });

    test("shortens a long subject", () => {
        const subject = commitMessage("x".repeat(100)).split("\n")[0]!;
        expect(subject).toHaveLength(72);
        expect(subject.endsWith("...")).toBe(true);
    });
});

describe("isHidden", () => {
    test("hides git, dependencies and secrets from the code viewer", () => {
        expect(isHidden(".git/config")).toBe(true);
        expect(isHidden("node_modules/react/index.js")).toBe(true);
        expect(isHidden(".env")).toBe(true);
        expect(isHidden(".env.local")).toBe(true);
        expect(isHidden("debug.log")).toBe(true);
    });

    test("shows normal source files", () => {
        expect(isHidden("src/App.tsx")).toBe(false);
        expect(isHidden("src/environment.ts")).toBe(false);
        expect(isHidden(".github/workflows/ci.yml")).toBe(false);
    });
});

// these are rejected before the sandbox is touched, so no e2b connection is needed
describe("the model can't change version history", () => {
    test("blocks git commands", async () => {
        for (const commands of ["git reset --hard HEAD~1", "rm -rf .git", "cd src && git commit -am x"]) {
            const result = await runTool("Bash_Tool", { commands }, "project-1", Date.now() + 60_000);
            expect(result.success).toBe(false);
            expect(result.output).toContain("Do not run git");
        }
    });

    test("blocks writes into .git", async () => {
        const result = await runTool("Write_File", { path: ".git/hooks/pre-commit", content: "exit 0" }, "project-1", Date.now() + 60_000);
        expect(result).toEqual({ success: false, output: "The .git folder is managed by Tyox and can't be written" });
    });
});
