import axios from "axios";
import type { Request, Response } from "express";
import { db } from "../../db/db";
import { formatSseEvent, toTaskInfo, type TaskInfo } from "../../shared/agent-events";
import { postToAgent, streamRunEvents } from "../agent-client";
import { demoLimitReached } from "../demo";
import { answerSchema, messageSchema, runIdSchema } from "../schemas";
import { findUserProject } from "./projects";

// starting a run and watching it are separate requests. POST queues the run and answers
// right away with its id; GET .../runs/:runId/events streams its progress and can be
// opened again after a refresh or a dropped connection. the run itself never depends on
// either connection staying open

// PLANNED: the request was split into tasks that are still running
const ACTIVE_STATUSES = ["QUEUED", "RUNNING", "PLANNED"];

async function saveUserMessage(conversationId: string, content: string) {
    await db.orm.public.Conversation.create({
        conversation_id: conversationId,
        Content: content,
        From: "USER",
        ConversationType: "TEXT_MESSAGE",
    });
}

// the agent says 409 when the project already has a run, or the question was already answered
function sendAgentError(res: Response, error: unknown) {
    if (axios.isAxiosError(error) && error.response?.status === 409) {
        res.status(409).json({ error: "The project is busy or this question has already been answered. Wait for the current task, then reload." });
        return;
    }
    console.error("Agent request failed:", error instanceof Error ? error.message : error);
    res.status(502).json({ error: "Could not reach the agent." });
}

export async function getConversationHistory(req: Request<{ projectid: string }>, res: Response) {
    try {
        const project = await findUserProject(req.params.projectid, req.userId);
        if (!project) {
            res.status(404).json({ error: "project not found" });
            return;
        }

        const histories = await db.orm.public.ConversationHistory
            .where({ projectId: project.id })
            .include("convos", (convos) => convos.orderBy((conversation) => conversation.createdAt.asc()))
            .orderBy((history) => history.createdAt.asc())
            .all();
        // only the columns the chat needs, not each run's checkpoint
        const runs = await db.orm.public.AgentRun
            .where({ projectId: project.id })
            .select("id", "conversationId", "parentRunId", "status", "position", "title", "commitHash", "createdAt")
            .all();
        // a request still going after a refresh: the frontend reattaches to its events. tasks
        // are skipped because every task publishes into its request's stream
        const requests = runs.filter((run) => !run.parentRunId);
        const activeRun = requests.find((run) => ACTIVE_STATUSES.includes(run.status));
        // the checklist of the newest planned request in each conversation
        const tasksFor = (conversationId: string): TaskInfo[] => {
            const latest = requests
                .filter((run) => run.conversationId === conversationId)
                .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
            if (!latest) return [];
            return runs
                .filter((run) => run.parentRunId === latest.id)
                .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
                .map((run) => toTaskInfo({ id: run.id, position: run.position ?? 0, title: run.title ?? "", status: run.status, commitHash: run.commitHash ?? null }));
        };

        // agentState holds the waiting run's details, the frontend only needs the question
        res.json(histories.map(({ agentState, ...history }) => {
            const activeRunId = activeRun?.conversationId === history.id ? activeRun.id : null;
            const tasks = tasksFor(history.id);
            if (!agentState) return { ...history, pendingQuestion: null, activeRunId, tasks };
            const { call_id, question } = JSON.parse(agentState);
            return { ...history, pendingQuestion: { conversation_id: history.id, call_id, question }, activeRunId, tasks };
        }));
    } catch (error) {
        console.error("Could not load conversation history:", error);
        res.status(500).json({ error: "could not load the conversation" });
    }
}

export async function sendMessage(req: Request<{ projectid: string }>, res: Response) {
    const result = messageSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({ error: result.error.issues.map((issue) => issue.message).join(". ") });
        return;
    }
    const { projectid } = req.params;
    const { message } = result.data;

    try {
        const project = await findUserProject(projectid, req.userId);
        if (!project) {
            res.status(404).json({ error: "project not found" });
            return;
        }
        const limit = req.isDemo && req.userId ? await demoLimitReached(req.userId, "prompt") : null;
        if (limit) {
            res.status(429).json({ error: limit });
            return;
        }
        const conversation = await db.orm.public.ConversationHistory.create({ projectId: projectid });
        await saveUserMessage(conversation.id, message);

        const { run_id } = await postToAgent<{ run_id: string }>("runs", { conversation_id: conversation.id, message, project_id: projectid });
        // 202 Accepted: the work was queued, not done
        res.status(202).json({ run_id, conversation_id: conversation.id });
    } catch (error) {
        sendAgentError(res, error);
    }
}

export async function answerQuestion(req: Request<{ projectid: string }>, res: Response) {
    const result = answerSchema.safeParse(req.body);
    if (!result.success) {
        res.status(400).json({ error: result.error.issues.map((issue) => issue.message).join(". ") });
        return;
    }
    const { projectid } = req.params;
    const { conversation_id, call_id, answer } = result.data;

    try {
        const project = await findUserProject(projectid, req.userId);
        if (!project) {
            res.status(404).json({ error: "project not found" });
            return;
        }
        // make sure this conversation really belongs to the project we just checked
        const conversation = await db.orm.public.ConversationHistory
            .where({ id: conversation_id, projectId: projectid })
            .first();
        if (!conversation) {
            res.status(404).json({ error: "conversation not found for this project" });
            return;
        }

        const { run_id } = await postToAgent<{ run_id: string }>("runs/answer", { project_id: projectid, conversation_id, call_id, answer });
        // saved after the agent accepted it, so an answer to an old question doesn't end up in the chat
        await saveUserMessage(conversation_id, answer);
        res.status(202).json({ run_id, conversation_id });
    } catch (error) {
        sendAgentError(res, error);
    }
}

// passes the run's events from the agent to the browser. the browser's Last-Event-ID goes
// along, so after a reconnect only the missed events are sent
export async function watchRun(req: Request<{ projectid: string; runid: string }>, res: Response) {
    const runId = runIdSchema.safeParse(req.params.runid);
    if (!runId.success) {
        res.status(400).json({ error: "invalid run id" });
        return;
    }

    try {
        const project = await findUserProject(req.params.projectid, req.userId);
        const run = project && await db.orm.public.AgentRun.where({ id: runId.data, projectId: project.id }).first();
        if (!run) {
            res.status(404).json({ error: "run not found" });
            return;
        }

        // when the browser leaves, stop the agent's stream too, so it stops reading redis
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        const stream = await streamRunEvents(runId.data, req.header("last-event-id"), abort.signal);

        res.status(200);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();

        stream.on("error", (error) => {
            if (abort.signal.aborted) return;
            console.error("Run event stream failed:", error.message);
            // the browser reconnects with its last event id, so ending is enough
            res.end();
        });
        stream.pipe(res);
    } catch (error) {
        if (res.headersSent) {
            res.write(formatSseEvent({ event: "error", data: { message: "The run's events were interrupted." } }));
            res.end();
            return;
        }
        sendAgentError(res, error);
    }
}
