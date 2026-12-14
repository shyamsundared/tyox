import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import "../../db/db";
import { newCheckpoint } from "./checkpoint";
import {
    answerRun, claimRun, completeRun, completeTask, createPlan, enqueueRun, failTask, LeaseLostError,
    pauseForQuestion, renewLease, retryLater, saveCheckpoint, type RunRef, type TaskRef,
} from "./queue";

// runs against the real local postgres, because what matters here (SKIP LOCKED, leases,
// conditional updates) only exists in a real database. skipped when there is none.
// every row it creates belongs to one test user and is deleted afterwards
const url = process.env.DATABASE_URL;
const sql = url ? new SQL(url) : null;
const reachable = sql ? await sql`SELECT 1`.then(() => true).catch(() => false) : false;
const suite = reachable ? describe : describe.skip;

const userId = crypto.randomUUID();
let projectId = "";
let conversationId = "";

// claimRun takes the oldest ready run in the whole table. each test finishes its own runs
// (afterEach), so a run from anywhere else means a real worker or old data is interfering
async function claim(workerId: string) {
    const run = await claimRun(workerId);
    if (run && run.projectId !== projectId) throw new Error("claimed a run that doesn't belong to the test, is a real worker running?");
    return run;
}

async function expireLease(runId: string) {
    await sql!`UPDATE "AgentRun" SET "leaseUntil" = now() - interval '1 second' WHERE id = ${runId}`;
}

suite("postgres run queue", () => {
    beforeAll(async () => {
        await sql!`INSERT INTO "User" (id, username, password) VALUES (${userId}, ${`queue-test-${userId}`}, '!')`;
    });

    beforeEach(async () => {
        projectId = crypto.randomUUID();
        conversationId = crypto.randomUUID();
        await sql!`INSERT INTO "Project" (id, userid, title, "initialPrompt") VALUES (${projectId}, ${userId}, 'queue test', 'x')`;
        await sql!`INSERT INTO "ConversationHistory" (id, "projectId") VALUES (${conversationId}, ${projectId})`;
    });

    afterEach(async () => {
        await sql!`UPDATE "AgentRun" SET status = 'COMPLETED' WHERE "projectId" = ${projectId} AND status IN ('QUEUED', 'RUNNING')`;
    });

    afterAll(async () => {
        await sql!`DELETE FROM "Conversation" WHERE conversation_id IN (SELECT id FROM "ConversationHistory" WHERE "projectId" IN (SELECT id FROM "Project" WHERE userid = ${userId}))`;
        await sql!`DELETE FROM "AgentRun" WHERE "projectId" IN (SELECT id FROM "Project" WHERE userid = ${userId})`;
        await sql!`DELETE FROM "ConversationHistory" WHERE "projectId" IN (SELECT id FROM "Project" WHERE userid = ${userId})`;
        await sql!`DELETE FROM "Project" WHERE userid = ${userId}`;
        await sql!`DELETE FROM "User" WHERE id = ${userId}`;
    });

    test("a project can only have one queued or running run", async () => {
        const first = await enqueueRun({ projectId, conversationId, prompt: "one" });
        // both requests arrive at once: the project row lock makes the second wait and then see the first
        const [second, third] = await Promise.all([
            enqueueRun({ projectId, conversationId, prompt: "two" }),
            enqueueRun({ projectId, conversationId, prompt: "three" }),
        ]);
        expect(first).toBeString();
        expect(second).toBeNull();
        expect(third).toBeNull();
    });

    test("two workers claiming at the same moment never get the same run", async () => {
        const runId = await enqueueRun({ projectId, conversationId, prompt: "hi" });
        const claims = await Promise.all([claim("worker-a"), claim("worker-b"), claim("worker-c")]);
        const winners = claims.filter((run) => run !== null);
        expect(winners).toHaveLength(1);
        expect(winners[0]!.id).toBe(runId!);
        expect(winners[0]!.attempts).toBe(1);
    });

    test("a run whose worker died is claimed again and keeps its checkpoint", async () => {
        const runId = (await enqueueRun({ projectId, conversationId, prompt: "hi" }))!;
        await claim("worker-a");
        const checkpoint = newCheckpoint([{ type: "user_input", content: [{ type: "text", text: "hi" }] }]);
        checkpoint.summary.modelTurns = 2;
        await saveCheckpoint(runId, "worker-a", checkpoint);

        // worker-a stops renewing (it crashed). while the lease is valid nobody else can take it
        expect(await claim("worker-b")).toBeNull();
        await expireLease(runId);

        const recovered = await claim("worker-b");
        expect(recovered?.id).toBe(runId);
        expect(recovered?.attempts).toBe(2);
        expect(recovered?.checkpoint?.summary.modelTurns).toBe(2);
    });

    test("a worker that lost its lease can't write anymore (fencing)", async () => {
        const runId = (await enqueueRun({ projectId, conversationId, prompt: "hi" }))!;
        await claim("slow-worker");
        await expireLease(runId);
        await claim("new-worker");

        // the slow worker wakes up and tries to carry on
        const stale: RunRef = { id: runId, conversationId, workerId: "slow-worker" };
        expect(await renewLease(runId, "slow-worker")).toBe(false);
        expect(saveCheckpoint(runId, "slow-worker", newCheckpoint([]))).rejects.toBeInstanceOf(LeaseLostError);
        expect(completeRun(stale, newCheckpoint([]), "done")).rejects.toBeInstanceOf(LeaseLostError);
        expect(await renewLease(runId, "new-worker")).toBe(true);
    });

    test("completing twice saves the final message only once", async () => {
        const runId = (await enqueueRun({ projectId, conversationId, prompt: "hi" }))!;
        await claim("worker-a");
        const ref: RunRef = { id: runId, conversationId, workerId: "worker-a" };

        await completeRun(ref, newCheckpoint([]), "All done");
        expect(completeRun(ref, newCheckpoint([]), "All done")).rejects.toBeInstanceOf(LeaseLostError);

        const messages = await sql!`SELECT "Content" FROM "Conversation" WHERE conversation_id = ${conversationId}`;
        expect(messages.map((row: { Content: string }) => row.Content)).toEqual(["All done"]);
    });

    test("a temporary error puts the run back in the queue, but not before its delay", async () => {
        const runId = (await enqueueRun({ projectId, conversationId, prompt: "hi" }))!;
        await claim("worker-a");
        await retryLater({ id: runId, conversationId, workerId: "worker-a" }, 60_000, "e2b was down");
        expect(await claim("worker-b")).toBeNull();

        await sql!`UPDATE "AgentRun" SET "availableAt" = now() WHERE id = ${runId}`;
        expect((await claim("worker-b"))?.attempts).toBe(2);
    });

    test("an answer requeues the waiting run exactly once", async () => {
        const runId = (await enqueueRun({ projectId, conversationId, prompt: "hi" }))!;
        await claim("worker-a");
        await pauseForQuestion({ id: runId, conversationId, workerId: "worker-a" }, newCheckpoint([]), "Which colour?", "call-1");

        // the question is in the chat, and the run waits without holding a lease
        const [question] = await sql!`SELECT "Content", toolcall FROM "Conversation" WHERE conversation_id = ${conversationId}`;
        expect(question).toEqual({ Content: "Which colour?", toolcall: "QNA" });

        expect(await answerRun({ projectId, conversationId, callId: "wrong-call", answer: "blue" })).toBe("not_waiting");
        const [first, second] = await Promise.all([
            answerRun({ projectId, conversationId, callId: "call-1", answer: "blue" }),
            answerRun({ projectId, conversationId, callId: "call-1", answer: "red" }),
        ]);
        expect([first, second].filter((result) => typeof result === "object")).toEqual([{ runId }]);

        const resumed = await claim("worker-b");
        expect(resumed?.answer).toBeOneOf(["blue", "red"]);
        // a question isn't a failure, so the attempts start again from 1
        expect(resumed?.attempts).toBe(1);
    });

    // ---- task runs ----

    const PLAN = [
        { title: "Build the product grid", description: "A grid of products" },
        { title: "Add the cart", description: "A cart with a total" },
        { title: "Add checkout", description: "A checkout form" },
    ];

    // claims the request and splits it into the three tasks above
    async function planRequest() {
        const requestId = (await enqueueRun({ projectId, conversationId, prompt: "build a shop" }))!;
        await claim("worker-a");
        const tasks = await createPlan({ id: requestId, conversationId, workerId: "worker-a" }, newCheckpoint([]), PLAN, "I'll build this in 3 steps");
        return { requestId, tasks };
    }

    async function statuses(requestId: string) {
        const rows = await sql!`SELECT position, status FROM "AgentRun" WHERE id = ${requestId} OR "parentRunId" = ${requestId} ORDER BY position NULLS FIRST`;
        return rows.map((row: { position: number | null; status: string }) => `${row.position ?? "request"}:${row.status}`);
    }

    async function claimTask(workerId: string): Promise<TaskRef> {
        const run = await claim(workerId);
        if (!run?.parentRunId || run.position === null) throw new Error("expected to claim a task");
        return { id: run.id, conversationId, workerId, parentRunId: run.parentRunId, position: run.position };
    }

    test("a plan parks the request and queues only the first task", async () => {
        const { requestId, tasks } = await planRequest();

        expect(tasks.map((task) => [task.position, task.title, task.status])).toEqual([
            [1, "Build the product grid", "pending"],
            [2, "Add the cart", "pending"],
            [3, "Add checkout", "pending"],
        ]);
        expect(await statuses(requestId)).toEqual(["request:PLANNED", "1:QUEUED", "2:PENDING", "3:PENDING"]);

        // only task 1 can be claimed, the others wait for the task before them
        const first = await claim("worker-b");
        expect(first?.position).toBe(1);
        expect(await claim("worker-c")).toBeNull();
    });

    test("while a request is planned, the project can't start another run", async () => {
        await planRequest();
        expect(await enqueueRun({ projectId, conversationId, prompt: "something else" })).toBeNull();
    });

    test("finishing a task queues the next one, and the last one completes the request once", async () => {
        const { requestId } = await planRequest();
        const finalMessage = (count: number) => `All ${count} steps are done`;

        const first = await claimTask("worker-b");
        const afterFirst = await completeTask(first, newCheckpoint([]), "built the grid", "aaa1111", finalMessage);
        expect(afterFirst.allDone).toBe(false);
        expect(await statuses(requestId)).toEqual(["request:PLANNED", "1:COMPLETED", "2:QUEUED", "3:PENDING"]);

        // a second completion of the same task (a duplicate or a stale worker) changes nothing
        expect(completeTask(first, newCheckpoint([]), "again", null, finalMessage)).rejects.toBeInstanceOf(LeaseLostError);

        await completeTask(await claimTask("worker-b"), newCheckpoint([]), "added the cart", "bbb2222", finalMessage);
        const last = await completeTask(await claimTask("worker-b"), newCheckpoint([]), "added checkout", "ccc3333", finalMessage);

        expect(last.allDone).toBe(true);
        expect(last.tasks.map((task) => [task.status, task.version])).toEqual([["done", "aaa1111"], ["done", "bbb2222"], ["done", "ccc3333"]]);
        expect(await statuses(requestId)).toEqual(["request:COMPLETED", "1:COMPLETED", "2:COMPLETED", "3:COMPLETED"]);

        const messages = await sql!`SELECT "Content" FROM "Conversation" WHERE conversation_id = ${conversationId} ORDER BY "createdAt"`;
        expect(messages.map((row: { Content: string }) => row.Content)).toEqual(["I'll build this in 3 steps", "All 3 steps are done"]);
    });

    test("a failed task skips the rest and fails the request, finished tasks stay done", async () => {
        const { requestId } = await planRequest();
        await completeTask(await claimTask("worker-b"), newCheckpoint([]), "built the grid", "aaa1111", () => "");

        const tasks = await failTask(await claimTask("worker-b"), "validation failed", (list) => `stopped after ${list.filter((task) => task.status === "done").length}`);

        expect(tasks.map((task) => task.status)).toEqual(["done", "failed", "skipped"]);
        expect(await statuses(requestId)).toEqual(["request:FAILED", "1:COMPLETED", "2:FAILED", "3:SKIPPED"]);
        // nothing is left to claim
        expect(await claim("worker-c")).toBeNull();
        const [last] = await sql!`SELECT "Content" FROM "Conversation" WHERE conversation_id = ${conversationId} ORDER BY "createdAt" DESC LIMIT 1`;
        expect(last.Content).toBe("stopped after 1");
    });

    test("a question inside a task can be answered while its request is planned", async () => {
        const { requestId } = await planRequest();
        const task = await claimTask("worker-b");
        await pauseForQuestion(task, newCheckpoint([]), "Which payment provider?", "call-9");

        const result = await answerRun({ projectId, conversationId, callId: "call-9", answer: "Stripe" });
        // the caller follows the request's stream, which every task publishes into
        expect(result).toEqual({ runId: requestId });
        expect((await claim("worker-c"))?.answer).toBe("Stripe");
    });
});

