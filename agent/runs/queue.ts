import { SQL } from "bun";
// loads db/.env during local development, so DATABASE_URL is set before we connect
import "../../db/db";
import { toTaskInfo, type TaskInfo } from "../../shared/agent-events";
import type { Checkpoint } from "./checkpoint";
import { clearEvents } from "./events";

// the AgentRun table is the queue. a run moves through these states:
//
//   QUEUED ──claim──▶ RUNNING ──▶ COMPLETED / FAILED
//     ▲                 │  │
//     │   temporary     │  └──question──▶ WAITING ──answer──▶ QUEUED
//     └───error─────────┘
//
// RUNNING with an expired lease means the worker died. claimRun picks those up again.
//
// a large request can be split into tasks. the request's run then waits as PLANNED, and each
// task is its own run (parentRunId points at the request) with its own budget and checks:
//
//   request: RUNNING ──Create_Plan──▶ PLANNED ─────────────────────────▶ COMPLETED / FAILED
//   tasks:   1 QUEUED ─▶ RUNNING ─▶ COMPLETED ─┐
//            2 PENDING ─────────────── QUEUED ◀┘ (queued in the same transaction) ...
//            a task that fails marks every later task SKIPPED
//
// this file uses bun's built-in postgres client instead of the orm, because the queue needs
// exact sql: FOR UPDATE SKIP LOCKED, conditional updates and multi-statement transactions

export const LEASE_SECONDS = 60;

export type ClaimedRun = {
    id: string;
    // set on task runs: the request they belong to
    parentRunId: string | null;
    position: number | null;
    title: string | null;
    projectId: string;
    conversationId: string;
    prompt: string;
    // includes this claim, so 1 on the first try
    attempts: number;
    checkpoint: Checkpoint | null;
    answer: string | null;
};

// thrown when a worker tries to write to a run it no longer owns. its lease expired
// (it was too slow or paused) and another worker took the run over. the old worker
// must stop without touching the run
export class LeaseLostError extends Error {
    constructor(runId: string) {
        super(`Lost the lease on run ${runId}, another worker owns it now`);
    }
}

let client: SQL | null = null;
function sql(): SQL {
    client ??= new SQL(process.env.DATABASE_URL!);
    return client;
}

// ---- called by the api ----

// returns null when the project already has a queued or running run. the project row lock
// makes two requests for the same project wait for each other, so both can't pass the check
export async function enqueueRun(input: { projectId: string; conversationId: string; prompt: string }): Promise<string | null> {
    return sql().begin(async (tx) => {
        await tx`SELECT id FROM "Project" WHERE id = ${input.projectId} FOR UPDATE`;
        if (await hasActiveRun(tx, input.projectId)) return null;

        const id = crypto.randomUUID();
        await tx`
            INSERT INTO "AgentRun" (id, "projectId", "conversationId", prompt)
            VALUES (${id}, ${input.projectId}, ${input.conversationId}, ${input.prompt})`;
        return id;
    });
}

// puts the user's answer on the waiting run and queues it again. the update only matches a run
// that is still WAITING, so answering the same question twice can't queue it twice
export async function answerRun(input: { projectId: string; conversationId: string; callId: string; answer: string }):
    Promise<{ runId: string } | "not_waiting" | "busy"> {
    return sql().begin(async (tx) => {
        await tx`SELECT id FROM "Project" WHERE id = ${input.projectId} FOR UPDATE`;

        const [conversation] = await tx`
            SELECT "agentState" FROM "ConversationHistory"
            WHERE id = ${input.conversationId} AND "projectId" = ${input.projectId}`;
        const waiting = parseWaiting(conversation?.agentState);
        if (!waiting || waiting.call_id !== input.callId) return "not_waiting";
        // a task waiting for an answer belongs to a PLANNED request, which counts as active,
        // so the run's own family must not block its answer
        const [waitingRun] = await tx`SELECT "parentRunId" FROM "AgentRun" WHERE id = ${waiting.run_id}`;
        const rootId: string = waitingRun?.parentRunId ?? waiting.run_id;
        if (await hasActiveRun(tx, input.projectId, [waiting.run_id, rootId])) return "busy";

        // the run continues in the same event stream, so the old question and summary must go,
        // or a reader would replay them and stop at the old summary. this has to happen before
        // the update commits: the run is still WAITING here, so no worker can claim it and
        // publish new events that the DEL would also remove
        await clearEvents(rootId);

        const updated = await tx`
            UPDATE "AgentRun"
            SET status = 'QUEUED', answer = ${input.answer}, attempts = 0, "availableAt" = now(), "updatedAt" = now()
            WHERE id = ${waiting.run_id} AND status = 'WAITING'
            RETURNING id`;
        if (updated.length === 0) return "not_waiting";

        await tx`UPDATE "ConversationHistory" SET "agentState" = NULL, "updatedAt" = now() WHERE id = ${input.conversationId}`;
        // the caller watches the request's stream, which every task publishes into
        return { runId: rootId };
    });
}

export async function getRunStatus(runId: string): Promise<string | null> {
    const [row] = await sql()`SELECT status FROM "AgentRun" WHERE id = ${runId}`;
    return row?.status ?? null;
}

// ---- called by the worker ----

// takes the oldest run that is ready, or a running one whose worker stopped renewing its lease.
// SKIP LOCKED: if another worker is claiming a row right now, skip it instead of waiting,
// so two workers never get the same run
export async function claimRun(workerId: string): Promise<ClaimedRun | null> {
    const [row] = await sql()`
        UPDATE "AgentRun"
        SET status = 'RUNNING',
            "leaseOwner" = ${workerId},
            "leaseUntil" = now() + make_interval(secs => ${LEASE_SECONDS}),
            attempts = attempts + 1,
            "startedAt" = COALESCE("startedAt", now()),
            "updatedAt" = now()
        WHERE id = (
            SELECT id FROM "AgentRun"
            WHERE (status = 'QUEUED' AND "availableAt" <= now())
               OR (status = 'RUNNING' AND "leaseUntil" < now())
            ORDER BY "createdAt"
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        RETURNING id, "projectId", "conversationId", prompt, attempts, checkpoint, answer, "parentRunId", position, title`;
    if (!row) return null;

    return {
        id: row.id,
        parentRunId: row.parentRunId,
        position: row.position,
        title: row.title,
        projectId: row.projectId,
        conversationId: row.conversationId,
        prompt: row.prompt,
        attempts: row.attempts,
        checkpoint: row.checkpoint ? (JSON.parse(row.checkpoint) as Checkpoint) : null,
        answer: row.answer,
    };
}

// every write below only matches while this worker still holds the lease ("fencing").
// a worker that lost its lease gets 0 rows back and throws LeaseLostError

export async function renewLease(runId: string, workerId: string): Promise<boolean> {
    const rows = await sql()`
        UPDATE "AgentRun" SET "leaseUntil" = now() + make_interval(secs => ${LEASE_SECONDS})
        WHERE id = ${runId} AND "leaseOwner" = ${workerId} AND status = 'RUNNING'
        RETURNING id`;
    return rows.length > 0;
}

// the answer is in the checkpoint's history once it's saved, so it can be cleared here
export async function saveCheckpoint(runId: string, workerId: string, checkpoint: Checkpoint): Promise<void> {
    const rows = await sql()`
        UPDATE "AgentRun"
        SET checkpoint = ${JSON.stringify(checkpoint)}, answer = NULL, "updatedAt" = now(),
            "leaseUntil" = now() + make_interval(secs => ${LEASE_SECONDS})
        WHERE id = ${runId} AND "leaseOwner" = ${workerId} AND status = 'RUNNING'
        RETURNING id`;
    if (rows.length === 0) throw new LeaseLostError(runId);
}

// the model asked the user something. park the run and show the question in the chat,
// all in one transaction so the chat never shows a question the run isn't waiting for
export async function pauseForQuestion(run: RunRef, checkpoint: Checkpoint, question: string, callId: string): Promise<void> {
    await sql().begin(async (tx) => {
        const rows = await tx`
            UPDATE "AgentRun"
            SET status = 'WAITING', checkpoint = ${JSON.stringify(checkpoint)}, answer = NULL,
                "leaseOwner" = NULL, "leaseUntil" = NULL, "updatedAt" = now()
            WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'
            RETURNING id`;
        if (rows.length === 0) throw new LeaseLostError(run.id);

        const waiting: WaitingQuestion = { run_id: run.id, call_id: callId, question };
        await tx`UPDATE "ConversationHistory" SET "agentState" = ${JSON.stringify(waiting)}, "updatedAt" = now() WHERE id = ${run.conversationId}`;
        await insertAssistantMessage(tx, run.conversationId, question, "QNA");
    });
}

// marks the run done and saves the final chat message together. the status check makes this
// happen at most once: a retried or duplicate completion matches no row and adds no message
export async function completeRun(run: RunRef, checkpoint: Checkpoint, message: string): Promise<void> {
    await sql().begin(async (tx) => {
        const rows = await tx`
            UPDATE "AgentRun"
            SET status = 'COMPLETED', checkpoint = ${JSON.stringify(checkpoint)}, error = NULL,
                "leaseOwner" = NULL, "leaseUntil" = NULL, "finishedAt" = now(), "updatedAt" = now()
            WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'
            RETURNING id`;
        if (rows.length === 0) throw new LeaseLostError(run.id);

        await tx`UPDATE "ConversationHistory" SET "agentState" = NULL, "updatedAt" = now() WHERE id = ${run.conversationId}`;
        await insertAssistantMessage(tx, run.conversationId, message, null);
    });
}

export async function failRun(run: RunRef, error: string): Promise<void> {
    await sql()`
        UPDATE "AgentRun"
        SET status = 'FAILED', error = ${error}, "leaseOwner" = NULL, "leaseUntil" = NULL,
            "finishedAt" = now(), "updatedAt" = now()
        WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'`;
}

// gives the run back to the queue after a temporary error. the checkpoint stays, so the next
// attempt continues from the last saved step instead of starting over
export async function retryLater(run: RunRef, delayMs: number, error: string): Promise<void> {
    await sql()`
        UPDATE "AgentRun"
        SET status = 'QUEUED', error = ${error}, "leaseOwner" = NULL, "leaseUntil" = NULL,
            "availableAt" = now() + make_interval(secs => ${delayMs / 1000}), "updatedAt" = now()
        WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'`;
}

// ---- task runs ----

export type PlannedTask = { title: string; description: string };

// the request's run is split into tasks: it waits as PLANNED, the tasks are created in order,
// and only the first one is queued. one transaction, so a crash can't leave half a plan
export async function createPlan(run: RunRef, checkpoint: Checkpoint, tasks: PlannedTask[], message: string): Promise<TaskInfo[]> {
    return sql().begin(async (tx) => {
        const rows = await tx`
            UPDATE "AgentRun"
            SET status = 'PLANNED', checkpoint = ${JSON.stringify(checkpoint)}, answer = NULL,
                "leaseOwner" = NULL, "leaseUntil" = NULL, "updatedAt" = now()
            WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'
            RETURNING "projectId"`;
        if (rows.length === 0) throw new LeaseLostError(run.id);
        const projectId: string = rows[0].projectId;

        for (const [index, task] of tasks.entries()) {
            const status = index === 0 ? "QUEUED" : "PENDING";
            await tx`
                INSERT INTO "AgentRun" (id, "projectId", "conversationId", prompt, status, "parentRunId", position, title)
                VALUES (${crypto.randomUUID()}, ${projectId}, ${run.conversationId}, ${task.description}, ${status}, ${run.id}, ${index + 1}, ${task.title})`;
        }
        await insertAssistantMessage(tx, run.conversationId, message, null);
        return listTasksIn(tx, run.id);
    });
}

export type TaskCompletion = { tasks: TaskInfo[]; allDone: boolean };

// a task passed its checks. it is marked done and the next task is queued in the same
// transaction. after the last task, the request itself completes with the final chat message
export async function completeTask(run: TaskRef, checkpoint: Checkpoint, result: string, commitHash: string | null,
    finalMessage: (taskCount: number) => string): Promise<TaskCompletion> {
    return sql().begin(async (tx) => {
        const rows = await tx`
            UPDATE "AgentRun"
            SET status = 'COMPLETED', checkpoint = ${JSON.stringify(checkpoint)}, error = NULL, result = ${result},
                "commitHash" = ${commitHash}, "leaseOwner" = NULL, "leaseUntil" = NULL, "finishedAt" = now(), "updatedAt" = now()
            WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'
            RETURNING id`;
        if (rows.length === 0) throw new LeaseLostError(run.id);

        const next = await tx`
            UPDATE "AgentRun" SET status = 'QUEUED', "availableAt" = now(), "updatedAt" = now()
            WHERE "parentRunId" = ${run.parentRunId} AND position = ${run.position + 1} AND status = 'PENDING'
            RETURNING id`;

        const allDone = next.length === 0;
        if (allDone) {
            await tx`
                UPDATE "AgentRun" SET status = 'COMPLETED', "finishedAt" = now(), "updatedAt" = now()
                WHERE id = ${run.parentRunId} AND status = 'PLANNED'`;
            await tx`UPDATE "ConversationHistory" SET "agentState" = NULL, "updatedAt" = now() WHERE id = ${run.conversationId}`;
            const tasks = await listTasksIn(tx, run.parentRunId);
            await insertAssistantMessage(tx, run.conversationId, finalMessage(tasks.length), null);
            return { tasks, allDone };
        }
        return { tasks: await listTasksIn(tx, run.parentRunId), allDone };
    });
}

// a task failed for good. every later task is skipped (they usually build on this one) and the
// request fails with a message saying how far it got. the finished tasks stay saved
export async function failTask(run: TaskRef, error: string, message: (tasks: TaskInfo[]) => string): Promise<TaskInfo[]> {
    return sql().begin(async (tx) => {
        const rows = await tx`
            UPDATE "AgentRun"
            SET status = 'FAILED', error = ${error}, "leaseOwner" = NULL, "leaseUntil" = NULL,
                "finishedAt" = now(), "updatedAt" = now()
            WHERE id = ${run.id} AND "leaseOwner" = ${run.workerId} AND status = 'RUNNING'
            RETURNING id`;
        if (rows.length === 0) throw new LeaseLostError(run.id);

        await tx`
            UPDATE "AgentRun" SET status = 'SKIPPED', "finishedAt" = now(), "updatedAt" = now()
            WHERE "parentRunId" = ${run.parentRunId} AND status = 'PENDING'`;
        await tx`
            UPDATE "AgentRun" SET status = 'FAILED', error = ${`task ${run.position} failed`}, "finishedAt" = now(), "updatedAt" = now()
            WHERE id = ${run.parentRunId} AND status = 'PLANNED'`;
        await tx`UPDATE "ConversationHistory" SET "agentState" = NULL, "updatedAt" = now() WHERE id = ${run.conversationId}`;

        const tasks = await listTasksIn(tx, run.parentRunId);
        await insertAssistantMessage(tx, run.conversationId, message(tasks), null);
        return tasks;
    });
}

// what a task needs to know about the request: the original prompt and every task in order,
// with the results of the ones already done
export async function getTaskContext(parentRunId: string): Promise<{ request: string; tasks: (TaskInfo & { description: string; result: string | null })[] }> {
    const [parent] = await sql()`SELECT prompt FROM "AgentRun" WHERE id = ${parentRunId}`;
    const rows = await sql()`
        SELECT id, position, title, status, "commitHash", prompt, result FROM "AgentRun"
        WHERE "parentRunId" = ${parentRunId} ORDER BY position`;
    return {
        request: parent?.prompt ?? "",
        tasks: rows.map((row: TaskRow & { prompt: string; result: string | null }) => ({ ...toTaskInfo(row), description: row.prompt, result: row.result })),
    };
}

export async function listTasks(parentRunId: string): Promise<TaskInfo[]> {
    return listTasksIn(sql(), parentRunId);
}

// the summaries of a request and all its tasks, so the final summary covers the whole request
export async function listRunSummaries(rootId: string): Promise<Checkpoint["summary"][]> {
    const rows = await sql()`
        SELECT checkpoint FROM "AgentRun"
        WHERE (id = ${rootId} OR "parentRunId" = ${rootId}) AND checkpoint IS NOT NULL`;
    return rows.map((row: { checkpoint: string }) => (JSON.parse(row.checkpoint) as Checkpoint).summary);
}

type TaskRow = { id: string; position: number; title: string; status: string; commitHash: string | null };

async function listTasksIn(tx: SQL, parentRunId: string): Promise<TaskInfo[]> {
    const rows = await tx`
        SELECT id, position, title, status, "commitHash" FROM "AgentRun"
        WHERE "parentRunId" = ${parentRunId} ORDER BY position`;
    return rows.map((row: TaskRow) => toTaskInfo(row));
}

// ---- helpers ----

export type RunRef = { id: string; conversationId: string; workerId: string };
export type TaskRef = RunRef & { parentRunId: string; position: number };

// what ConversationHistory.agentState holds while a run waits for an answer.
// the backend reads call_id and question from it to show the question after a reload
type WaitingQuestion = { run_id: string; call_id: string; question: string };

function parseWaiting(value: unknown): WaitingQuestion | null {
    if (typeof value !== "string") return null;
    try {
        const parsed = JSON.parse(value) as Partial<WaitingQuestion>;
        if (typeof parsed.run_id !== "string" || typeof parsed.call_id !== "string") return null;
        return parsed as WaitingQuestion;
    } catch {
        return null;
    }
}

// one run per project at a time: two runs would overwrite each other's files in the sandbox.
// a PLANNED request counts too, because its tasks are still to come
async function hasActiveRun(tx: SQL, projectId: string, ignoreRunIds: string[] = []): Promise<boolean> {
    const rows = await tx`
        SELECT id FROM "AgentRun"
        WHERE "projectId" = ${projectId} AND status IN ('QUEUED', 'RUNNING', 'PLANNED')`;
    return rows.some((row: { id: string }) => !ignoreRunIds.includes(row.id));
}

async function insertAssistantMessage(tx: SQL, conversationId: string, content: string, toolcall: "QNA" | null) {
    await tx`
        INSERT INTO "Conversation" (id, conversation_id, "Content", "From", "ConversationType", toolcall)
        VALUES (${crypto.randomUUID()}, ${conversationId}, ${content}, 'ASSISTANT', 'TEXT_MESSAGE', ${toolcall})`;
}
