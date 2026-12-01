import { Sandbox, SandboxNotFoundError } from "e2b";
import { PROJECT_ROOT } from "../config";
import { timed, timeLeft } from "../utils";
import { ensureRepo } from "./git";
import { LUCIDE_VERSION, reactStarterFiles } from "./starter-files";
import { restoreProjectSnapshot } from "./storage";

const SANDBOX_TIMEOUT_MS = 30 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 120_000;
// lucide-react is checked too: projects created before it joined the starter don't have it yet
const CHECK_INSTALLED = "test -x node_modules/.bin/vite && test -x node_modules/.bin/tsc && test -d node_modules/lucide-react && echo installed || echo missing";
const NPM_FLAGS = "--no-audit --no-fund --package-lock=false --legacy-peer-deps";

const projectSandboxes = new Map<string, Sandbox>();
// sandboxes that are being connected to or created right now
const openingSandboxes = new Map<string, Promise<Sandbox>>();

// bring back the saved project from s3, or start from the react template if it's a new one
async function setupProjectFiles(sandbox: Sandbox, projectId: string) {
    await sandbox.commands.run(`mkdir -p ${PROJECT_ROOT}`);

    const restored = await timed(projectId, "s3 restore", () => restoreProjectSnapshot(sandbox, projectId, Date.now() + 60_000));
    if (restored) return;

    for (const [path, content] of Object.entries(reactStarterFiles)) {
        await sandbox.files.write(`${PROJECT_ROOT}/${path}`, content);
    }
}

// the agent can restart while a sandbox is still alive, so look for one before creating another
async function connectToExistingSandbox(projectId: string): Promise<Sandbox | null> {
    const results = Sandbox.list({
        query: { metadata: { tyox_project_id: projectId } },
        order: "desc",
        limit: 1,
    });
    const [existing] = await results.nextItems();
    if (!existing) return null;

    try {
        return await Sandbox.connect(existing.sandboxId);
    } catch (error) {
        // it can expire right after we list it
        if (error instanceof SandboxNotFoundError) return null;
        throw error;
    }
}

async function createSandbox(projectId: string): Promise<Sandbox> {
    const sandbox = await Sandbox.create({
        metadata: { tyox_project_id: projectId },
        timeoutMs: SANDBOX_TIMEOUT_MS,
        allowInternetAccess: true,
    });
    try {
        await setupProjectFiles(sandbox, projectId);
    } catch (error) {
        await sandbox.kill().catch(() => {});
        throw error;
    }
    return sandbox;
}

// the code viewer can ask for files while an agent run is opening the same sandbox. without this,
// both callers would miss the cache and create two sandboxes. the second caller now waits for
// the first caller's promise instead
export function getProjectSandbox(projectId: string): Promise<Sandbox> {
    const opening = openingSandboxes.get(projectId);
    if (opening) return opening;

    const request = openProjectSandbox(projectId).finally(() => openingSandboxes.delete(projectId));
    openingSandboxes.set(projectId, request);
    return request;
}

async function openProjectSandbox(projectId: string): Promise<Sandbox> {
    const cached = projectSandboxes.get(projectId);
    if (cached) {
        try {
            await cached.setTimeout(SANDBOX_TIMEOUT_MS);
            return cached;
        } catch (error) {
            if (!(error instanceof SandboxNotFoundError)) throw error;
            projectSandboxes.delete(projectId);
        }
    }

    let sandbox = await timed(projectId, "sandbox reconnect", () => connectToExistingSandbox(projectId));
    if (sandbox) {
        const hasFiles = await sandbox.files.exists(`${PROJECT_ROOT}/package.json`);
        if (!hasFiles) await setupProjectFiles(sandbox, projectId);
    } else {
        sandbox = await timed(projectId, "sandbox create (includes file setup)", () => createSandbox(projectId));
    }

    await sandbox.setTimeout(SANDBOX_TIMEOUT_MS);
    await timed(projectId, "git setup", () => ensureRepo(sandbox));
    projectSandboxes.set(projectId, sandbox);
    return sandbox;
}

// node_modules isn't saved in the s3 snapshot, so a restored project has to install again.
// an older project whose package.json doesn't list lucide-react gets it added, so the icons
// the prompt tells the model to use always resolve
export async function installDependencies(sandbox: Sandbox, projectId: string, deadline: number) {
    const check = await sandbox.commands.run(CHECK_INSTALLED, { cwd: PROJECT_ROOT });
    if (check.stdout.trim() === "installed") return;

    await timed(projectId, "npm install", () =>
        sandbox.commands.run(`npm install ${NPM_FLAGS} && (grep -q '"lucide-react"' package.json || npm install ${NPM_FLAGS} 'lucide-react@${LUCIDE_VERSION}')`, {
            cwd: PROJECT_ROOT,
            timeoutMs: timeLeft(deadline, INSTALL_TIMEOUT_MS),
        }),
    );
}
