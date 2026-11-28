import { SQL } from "bun";
// loads db/.env during local development, so DATABASE_URL is set before we connect
import "../../db/db";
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
// this file uses bun's built-in postgres client instead of the orm, because the queue needs
// exact sql: FOR UPDATE SKIP LOCKED, conditional updates and multi-statement transactions

export const LEASE_SECONDS = 60;

export type ClaimedRun = {
    id: string;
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
        if (await hasActiveRun(tx, input.projectId)) return "busy";

        // the run continues in the same event stream, so the old question and summary must go,
        // or a reader would replay them and stop at the old summary. this has to happen before
        // the update commits: the run is still WAITING here, so no worker can claim it and
        // publish new events that the DEL would also remove
        await clearEvents(waiting.run_id);

        const updated = await tx`
            UPDATE "AgentRun"
            SET status = 'QUEUED', answer = ${input.answer}, attempts = 0, "availableAt" = now(), "updatedAt" = now()
            WHERE id = ${waiting.run_id} AND status = 'WAITING'
            RETURNING id`;
        if (updated.length === 0) return "not_waiting";

        await tx`UPDATE "ConversationHistory" SET "agentState" = NULL, "updatedAt" = now() WHERE id = ${input.conversationId}`;
        return { runId: waiting.run_id };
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
        RETURNING id, "projectId", "conversationId", prompt, attempts, checkpoint, answer`;
    if (!row) return null;

    return {
        id: row.id,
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

// ---- helpers ----

export type RunRef = { id: string; conversationId: string; workerId: string };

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

// one run per project at a time: two runs would overwrite each other's files in the sandbox
async function hasActiveRun(tx: SQL, projectId: string): Promise<boolean> {
    const rows = await tx`
        SELECT 1 FROM "AgentRun"
        WHERE "projectId" = ${projectId} AND status IN ('QUEUED', 'RUNNING')
        LIMIT 1`;
    return rows.length > 0;
}

async function insertAssistantMessage(tx: SQL, conversationId: string, content: string, toolcall: "QNA" | null) {
    await tx`
        INSERT INTO "Conversation" (id, conversation_id, "Content", "From", "ConversationType", toolcall)
        VALUES (${crypto.randomUUID()}, ${conversationId}, ${content}, 'ASSISTANT', 'TEXT_MESSAGE', ${toolcall})`;
}
