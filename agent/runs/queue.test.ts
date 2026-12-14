import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import "../../db/db";
import { newCheckpoint } from "./checkpoint";
import {
    answerRun, claimRun, completeRun, enqueueRun, LeaseLostError, pauseForQuestion,
    renewLease, retryLater, saveCheckpoint, type RunRef,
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
});
