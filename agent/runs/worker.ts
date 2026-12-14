import { hostname } from "node:os";
import type { AgentClientEvent, RunSummary } from "../../shared/agent-events";
import { AgentHarness, errorType, type RunStore } from "../loop/agent-harness";
import { withStartingFiles } from "../loop/context";
import { errorMessage, timed } from "../utils";
import { newCheckpoint, type Checkpoint } from "./checkpoint";
import { publishEvent } from "./events";
import {
    claimRun, completeRun, failRun, LEASE_SECONDS, LeaseLostError, pauseForQuestion,
    renewLease, retryLater, saveCheckpoint, type ClaimedRun, type RunRef,
} from "./queue";

// pulls runs from the queue and runs them, one at a time.
//
//   claim a run ─▶ build or load its checkpoint ─▶ harness runs it, saving after every step
//        ▲                                              │
//        └─────── finished, paused, failed or handed back for a retry ◀┘
//
// while a run is going, a timer renews the lease. if this process dies the renewals stop,
// the lease expires, and any worker claims the run again and continues from the checkpoint

// includes the attempt where it first ran, so 3 = the first try plus 2 retries
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5_000, 15_000];
const POLL_INTERVAL_MS = 1_000;
// how many runs this process works on at once. each loop handles one run, and runs of
// different projects go in parallel. one project never has two runs at once, because
// enqueueRun only queues a run when the project has no other queued or running one
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 3);
// a third of the lease: two renewals can fail before the lease runs out
const RENEW_INTERVAL_MS = (LEASE_SECONDS * 1000) / 3;

// unique per process, so a restarted process doesn't think it owns its old runs
const WORKER_ID = `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

export function startWorker(): { stop: () => void } {
    let stopping = false;
    console.log(`[worker] ${WORKER_ID} started with ${CONCURRENCY} loops`);

    const loop = async () => {
        while (!stopping) {
            const run = await claimRun(WORKER_ID).catch((error: unknown) => {
                console.error("[worker] could not claim a run:", errorMessage(error));
                return null;
            });
            if (!run) {
                await Bun.sleep(POLL_INTERVAL_MS);
                continue;
            }
            await timed(run.projectId, `run ${run.id} attempt ${run.attempts}`, () => processRun(run));
        }
    };
    for (let i = 0; i < CONCURRENCY; i++) void loop();

    return { stop: () => { stopping = true; } };
}

async function processRun(run: ClaimedRun) {
    const ref: RunRef = { id: run.id, conversationId: run.conversationId, workerId: WORKER_ID };
    // events are only progress, so a failed publish is logged instead of failing the run
    const emit = (event: AgentClientEvent) => {
        publishEvent(run.id, event).catch((error: unknown) => console.error(`[worker] could not publish an event for run ${run.id}:`, errorMessage(error)));
    };

    // a run whose worker keeps dying (for example it runs out of memory) would otherwise loop forever
    if (run.attempts > MAX_ATTEMPTS) {
        await giveUp(ref, run.checkpoint?.summary, emit, `Gave up after ${MAX_ATTEMPTS} attempts.`, "other");
        return;
    }

    const renewal = setInterval(() => {
        renewLease(run.id, WORKER_ID)
            .then((renewed) => { if (!renewed) console.warn(`[worker] lost the lease on run ${run.id}`); })
            .catch((error: unknown) => console.error(`[worker] could not renew the lease on run ${run.id}:`, errorMessage(error)));
    }, RENEW_INTERVAL_MS);

    // an earlier attempt saved progress, so this one is a recovery, not a fresh start
    const recovered = run.attempts > 1 && run.checkpoint !== null;
    let harness: AgentHarness | null = null;

    try {
        const checkpoint = run.checkpoint ?? (await firstCheckpoint(run));
        checkpoint.summary.attempts++;
        if (recovered) emit({ event: "update", data: { message: "Picking the request back up after a restart..." } });

        harness = new AgentHarness({
            projectId: run.projectId,
            conversationId: run.conversationId,
            checkpoint,
            store: storeFor(ref),
            emit,
            answer: run.answer,
            recovered,
        });
        await harness.run();
        emitSummary(emit, harness.summary);
    } catch (error) {
        // another worker owns the run now. don't fail it, don't publish anything, just stop
        if (error instanceof LeaseLostError) {
            console.warn(`[worker] ${error.message}`);
            return;
        }

        const message = errorMessage(error);
        const type = errorType(message);
        console.error(`[worker] run ${run.id} attempt ${run.attempts} failed (${type}):`, message);

        // limits and the time limit would most likely be hit again, so they fail for good.
        // everything else (a hung model, an e2b or network error, a bug) gets another attempt
        const retryable = type === "model_timeout" || type === "other";
        const delay = RETRY_DELAYS_MS[run.attempts - 1];
        if (retryable && delay !== undefined && run.attempts < MAX_ATTEMPTS) {
            emit({ event: "update", data: { message: `Hit a temporary problem, trying again in ${delay / 1000} seconds...` } });
            await retryLater(ref, delay, message).catch((cause: unknown) => console.error("[worker] could not schedule a retry:", errorMessage(cause)));
            return;
        }

        const summary = harness?.summary ?? run.checkpoint?.summary;
        await giveUp(ref, summary, emit, message, type);
    } finally {
        clearInterval(renewal);
    }
}

// the first attempt of a new run: the user's request plus the key files
async function firstCheckpoint(run: ClaimedRun): Promise<Checkpoint> {
    const text = await withStartingFiles(run.prompt, run.projectId);
    return newCheckpoint([{ type: "user_input", content: [{ type: "text", text }] }]);
}

// the harness's saves, with this worker's lease check on every write
function storeFor(ref: RunRef): RunStore {
    return {
        save: (checkpoint) => saveCheckpoint(ref.id, ref.workerId, checkpoint),
        pause: (checkpoint, question, callId) => pauseForQuestion(ref, checkpoint, question, callId),
        complete: (checkpoint, message) => completeRun(ref, checkpoint, message),
    };
}

async function giveUp(ref: RunRef, summary: RunSummary | undefined, emit: (event: AgentClientEvent) => void,
    reason: string, type: RunSummary["errorType"]) {
    await failRun(ref, reason).catch((error: unknown) => console.error("[worker] could not mark the run failed:", errorMessage(error)));

    // limit messages are written for the user. other errors can contain sandbox output, so they stay in the logs
    const userMessage = type === "turn_limit" || type === "tool_limit" || type === "timeout"
        ? reason
        : "Something went wrong while building your app. Please try again.";
    emit({ event: "error", data: { message: userMessage } });

    const final: RunSummary = { ...(summary ?? newCheckpoint([]).summary), outcome: "error", errorType: type };
    emitSummary(emit, final);
}

// the summary is always the last event of a run (or of a run's part before a question),
// readers stop when they see it
function emitSummary(emit: (event: AgentClientEvent) => void, summary: RunSummary) {
    emit({ event: "summary", data: summary });
    console.log(`[run-summary] ${JSON.stringify(summary)}`);
}
