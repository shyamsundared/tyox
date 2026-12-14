import { timingSafeEqual } from "node:crypto";
import { FileNotFoundError } from "e2b";
import express from "express";
import type { Response } from "express";
import { z } from "zod";
import { formatSseEvent } from "../shared/agent-events";
import { MODEL, RUN_TIMEOUT_MS } from "./config";
import { answerRun, enqueueRun, getRunStatus } from "./runs/queue";
import { startWorker } from "./runs/worker";
import { readEvents } from "./runs/events";
import { errorMessage } from "./utils";
import { listProjectFiles, readProjectFile, ViewerPathError } from "./workspace/files";
import { getProjectSandbox, installDependencies } from "./workspace/manager";
import { startProjectPreview } from "./workspace/preview";
import { saveProjectSnapshot } from "./workspace/storage";

const agentApiKey = process.env.AGENT_API_KEY ?? "local-development-agent-key";
if (process.env.NODE_ENV === "production" && (!process.env.AGENT_API_KEY || agentApiKey.length < 32)) {
    throw new Error("AGENT_API_KEY must be set to at least 32 characters in production");
}

const projectIdSchema = z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/);
const promptSchema = z.object({
    project_id: projectIdSchema,
    conversation_id: z.string().min(1).max(128),
    message: z.string().trim().min(1).max(20_000),
});
const filePathSchema = z.string().min(1).max(1024);
const answerSchema = z.object({
    project_id: projectIdSchema,
    conversation_id: z.string().min(1).max(128),
    call_id: z.string().min(1).max(256),
    answer: z.string().trim().min(1).max(20_000),
});

// only for /initialize. agent runs are limited to one per project by the queue (see runs/queue.ts).
// this lives in memory, so it only works while we run a single agent server
const runningProjects = new Set<string>();

function lockProject(projectId: string, res: Response): boolean {
    if (runningProjects.has(projectId)) {
        res.status(409).json({ error: "This project is already running a task." });
        return false;
    }
    runningProjects.add(projectId);
    return true;
}

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
    res.send("ok");
});

// only the backend should be able to call the agent
app.use("/api/v1/agent", (req, res, next) => {
    const expected = Buffer.from(agentApiKey);
    const provided = Buffer.from(req.header("x-agent-key") ?? "");
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
        res.status(401).json({ error: "agent service authentication required" });
        return;
    }
    next();
});

app.post("/api/v1/agent/projects/:projectId/initialize", async (req, res) => {
    const parsed = projectIdSchema.safeParse(req.params.projectId);
    if (!parsed.success) {
        res.status(400).json({ error: "Invalid project id" });
        return;
    }
    const projectId = parsed.data;
    if (!lockProject(projectId, res)) return;

    const deadline = Date.now() + RUN_TIMEOUT_MS;
    try {
        const sandbox = await getProjectSandbox(projectId);
        await installDependencies(sandbox, projectId, deadline);
        await saveProjectSnapshot(sandbox, projectId, deadline);
        const previewUrl = await startProjectPreview(projectId, () => {}, deadline);
        res.json({ previewUrl });
    } catch (error) {
        console.error(`Could not initialize project ${projectId}:`, errorMessage(error));
        res.status(500).json({ error: "Could not initialize the project workspace." });
    } finally {
        runningProjects.delete(projectId);
    }
});

// the code viewer only reads, so these don't take the project lock.
// that way the user can look at the files while the agent is still working
app.get("/api/v1/agent/projects/:projectId/files", async (req, res) => {
    const parsed = projectIdSchema.safeParse(req.params.projectId);
    if (!parsed.success) {
        res.status(400).json({ error: "Invalid project id" });
        return;
    }
    try {
        res.json(await listProjectFiles(parsed.data));
    } catch (error) {
        console.error(`Could not list files for project ${parsed.data}:`, errorMessage(error));
        res.status(500).json({ error: "Could not list the project files." });
    }
});

app.get("/api/v1/agent/projects/:projectId/files/content", async (req, res) => {
    const projectId = projectIdSchema.safeParse(req.params.projectId);
    const path = filePathSchema.safeParse(req.query.path);
    if (!projectId.success || !path.success) {
        res.status(400).json({ error: "A project id and file path are required" });
        return;
    }
    try {
        res.json(await readProjectFile(projectId.data, path.data));
    } catch (error) {
        if (error instanceof ViewerPathError) {
            res.status(400).json({ error: error.message });
            return;
        }
        if (error instanceof FileNotFoundError) {
            res.status(404).json({ error: "File not found" });
            return;
        }
        console.error(`Could not read ${path.data} in project ${projectId.data}:`, errorMessage(error));
        res.status(500).json({ error: "Could not read the file." });
    }
});

// queues a run and returns straight away. a worker picks it up, and the caller
// follows its progress on GET /runs/:runId/events
app.post("/api/v1/agent/runs", async (req, res) => {
    const parsed = promptSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: "A project, conversation and prompt of up to 20000 characters are required" });
        return;
    }
    const { project_id, conversation_id, message } = parsed.data;
    try {
        const runId = await enqueueRun({ projectId: project_id, conversationId: conversation_id, prompt: message });
        if (!runId) {
            res.status(409).json({ error: "This project is already running a task." });
            return;
        }
        res.status(202).json({ run_id: runId });
    } catch (error) {
        console.error("Could not queue a run:", errorMessage(error));
        res.status(500).json({ error: "Could not queue the run." });
    }
});

app.post("/api/v1/agent/runs/answer", async (req, res) => {
    const parsed = answerSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: "A project, conversation, call id and answer of up to 20000 characters are required" });
        return;
    }
    const { project_id, conversation_id, call_id, answer } = parsed.data;
    try {
        const result = await answerRun({ projectId: project_id, conversationId: conversation_id, callId: call_id, answer });
        if (result === "busy") {
            res.status(409).json({ error: "This project is already running a task." });
            return;
        }
        if (result === "not_waiting") {
            res.status(409).json({ error: "No matching pending question for this project" });
            return;
        }
        res.status(202).json({ run_id: result.runId });
    } catch (error) {
        console.error("Could not resume a run:", errorMessage(error));
        res.status(500).json({ error: "Could not resume the run." });
    }
});

// the live events of one run as SSE. a reconnecting client sends Last-Event-ID and gets
// only what it missed. the stream ends after the run's summary event
app.get("/api/v1/agent/runs/:runId/events", async (req, res) => {
    const runId = z.string().uuid().safeParse(req.params.runId);
    if (!runId.success) {
        res.status(400).json({ error: "Invalid run id" });
        return;
    }
    const status = await getRunStatus(runId.data).catch(() => null);
    if (!status) {
        res.status(404).json({ error: "Run not found" });
        return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    // stop reading redis as soon as the client goes away
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const lastEventId = req.header("last-event-id") || "0";

    try {
        for await (const item of readEvents(runId.data, lastEventId, abort.signal)) {
            if (item === null) {
                // quiet for a while: keep proxies from closing the connection, and stop if
                // the run is over (its final events were sent already, or have expired)
                res.write(": keep-alive\n\n");
                const current = await getRunStatus(runId.data);
                // PLANNED means the request's tasks are still running and publishing here
                if (current !== "QUEUED" && current !== "RUNNING" && current !== "PLANNED") break;
                continue;
            }
            res.write(formatSseEvent(item.event, item.id));
            if (item.event.event === "summary") break;
        }
    } catch (error) {
        console.error(`Could not stream events for run ${runId.data}:`, errorMessage(error));
        if (!res.writableEnded) res.write(formatSseEvent({ event: "error", data: { message: "Lost the connection to the run's events." } }));
    } finally {
        res.end();
    }
});

const port = Number(process.env.PORT ?? 3001);
// express 5 passes a failed listen (like a port already in use) to this callback
// instead of throwing, so without this check the process would just exit quietly
app.listen(port, "0.0.0.0", (error) => {
    if (error) {
        console.error(`Agent could not start on port ${port}: ${error.message}`);
        process.exit(1);
    }
    console.log(`Agent listening on port ${port} (model: ${MODEL})`);
});

// the worker runs in the same process as the api for now. it could be its own process
// (or several), since the two only share the database and redis
startWorker();
