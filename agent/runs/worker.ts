import { hostname } from "node:os";
import type { AgentClientEvent, RunSummary, TaskInfo } from "../../shared/agent-events";
import { AgentHarness, errorType, REQUEST_BUDGET, TASK_BUDGET, type RunStore } from "../loop/agent-harness";
import { withStartingFiles } from "../loop/context";
import { errorMessage, timed } from "../utils";
import { emptySummary, newCheckpoint, type Checkpoint } from "./checkpoint";
import { publishEvent } from "./events";
import {
    claimRun, completeRun, completeTask, createPlan, failRun, failTask, getTaskContext, LEASE_SECONDS,
    LeaseLostError, listRunSummaries, pauseForQuestion, renewLease, retryLater, saveCheckpoint,
    type ClaimedRun, type PlannedTask, type RunRef, type TaskRef,
} from "./queue";

// pulls runs from the queue and runs them.
//
//   claim a run ─▶ build or load its checkpoint ─▶ harness runs it, saving after every step
//        ▲                                              │
//        └─────── finished, paused, planned, failed or handed back for a retry ◀┘
//
// while a run is going, a timer renews the lease. if this process dies the renewals stop,
// the lease expires, and any worker claims the run again and continues from the checkpoint.
//
// a run is either a request (what the user asked) or one task of a planned request. every task
// publishes into its request's event stream, so the browser follows one stream for the whole
// request, and the summary event only comes once the request is finished

// includes the attempt where it first ran, so 3 = the first try plus 2 retries
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [5_000, 15_000];
const POLL_INTERVAL_MS = 1_000;
// how many runs this process works on at once. each loop handles one run, and runs of
// different projects go in parallel. one project never has two runs at once, because
// enqueueRun only queues a run when the project has no other active one
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 3);
// a third of the lease: two renewals can fail before the lease runs out
const RENEW_INTERVAL_MS = (LEASE_SECONDS * 1000) / 3;
// how much of an earlier task's final message the next task sees
const MAX_RESULT_CHARS = 600;

// unique per process, so a restarted process doesn't think it owns its old runs
const WORKER_ID = `${hostname()}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;

type Emit = (event: AgentClientEvent) => void;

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
    const task: TaskRef | null = run.parentRunId && run.position !== null
        ? { ...ref, parentRunId: run.parentRunId, position: run.position }
        : null;
    // the request's stream: a task publishes into its request's stream
    const streamId = task?.parentRunId ?? run.id;
    // events are only progress, so a failed publish is logged instead of failing the run
    const emit: Emit = (event) => {
        publishEvent(streamId, event).catch((error: unknown) => console.error(`[worker] could not publish an event for run ${run.id}:`, errorMessage(error)));
    };

    // a run whose worker keeps dying (for example it runs out of memory) would otherwise loop forever
    if (run.attempts > MAX_ATTEMPTS) {
        await giveUp(run, ref, task, emit, run.checkpoint?.summary, `Gave up after ${MAX_ATTEMPTS} attempts.`, "other");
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
    // set when this run ended the whole request, so the final summary can go out
    let requestFinished = false;

    try {
        const context = task ? await getTaskContext(task.parentRunId) : null;
        if (context) emit({ event: "plan", data: { tasks: markRunning(context.tasks, run.id) } });

        const checkpoint = run.checkpoint ?? (await firstCheckpoint(run, context));
        checkpoint.summary.attempts++;
        if (recovered) emit({ event: "update", data: { message: "Picking the request back up after a restart..." } });

        const store: RunStore = {
            save: (next) => saveCheckpoint(ref.id, ref.workerId, next),
            pause: (next, question, callId) => pauseForQuestion(ref, next, question, callId),
            plan: async (next, tasks) => {
                const planned = await createPlan(ref, next, tasks, planMessage(tasks));
                emit({ event: "plan", data: { tasks: planned } });
            },
            complete: async (next, completion) => {
                if (!task) {
                    await completeRun(ref, next, completion.message);
                    return completion.message;
                }
                if (completion.kind === "completed") {
                    const result = await completeTask(task, next, completion.message, completion.commitHash,
                        (taskCount) => allDoneMessage(taskCount, completion.message));
                    emit({ event: "plan", data: { tasks: result.tasks } });
                    requestFinished = result.allDone;
                    return result.allDone ? allDoneMessage(result.tasks.length, completion.message) : null;
                }
                const tasks = await failTask(task, "validation failed", (list) => stoppedMessage(list, task.position, "didn't pass its checks"));
                emit({ event: "plan", data: { tasks } });
                requestFinished = true;
                return stoppedMessage(tasks, task.position, "didn't pass its checks");
            },
        };

        harness = new AgentHarness({
            projectId: run.projectId,
            conversationId: run.conversationId,
            checkpoint,
            store,
            emit,
            answer: run.answer,
            recovered,
            budget: task ? TASK_BUDGET : REQUEST_BUDGET,
            // only a request can be split, a task can't split itself again
            canPlan: !task,
            commitTitle: task && context ? `Task ${task.position}/${context.tasks.length}: ${run.title ?? "task"}` : undefined,
        });
        const outcome = await harness.run();

        // a planned request continues in its tasks, so its stream stays open
        if (outcome === "planned") return;
        if (!task || outcome === "question") {
            emitSummary(emit, harness.summary);
        } else if (requestFinished) {
            emitSummary(emit, await requestSummary(streamId, outcome === "completed" ? "completed" : "validation_failed"));
        }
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

        await giveUp(run, ref, task, emit, harness?.summary ?? run.checkpoint?.summary, message, type);
    } finally {
        clearInterval(renewal);
    }
}

// the first attempt of a run. a request starts from the user's message, a task from a fresh
// context: the request, the plan, what earlier tasks did, and what this task should do.
// no history is carried over between tasks, so a long request never fills up the context
async function firstCheckpoint(run: ClaimedRun, context: Awaited<ReturnType<typeof getTaskContext>> | null): Promise<Checkpoint> {
    const prompt = context && run.position !== null ? taskPrompt(context, run.position) : run.prompt;
    const text = await withStartingFiles(prompt, run.projectId);
    return newCheckpoint([{ type: "user_input", content: [{ type: "text", text }] }]);
}

function taskPrompt(context: Awaited<ReturnType<typeof getTaskContext>>, position: number): string {
    const current = context.tasks.find((item) => item.position === position);
    if (!current) throw new Error(`Task ${position} is missing from its plan`);

    const plan = context.tasks.map((item) =>
        `${item.position}. ${item.title}${item.status === "done" ? " (done)" : item.position === position ? " (this task)" : ""}`);
    const earlier = context.tasks
        .filter((item) => item.status === "done" && item.result)
        .map((item) => `What task ${item.position} did: ${item.result!.slice(0, MAX_RESULT_CHARS)}`);

    return [
        `The user asked: ${context.request}`,
        "",
        "This request is being built as separate tasks, one at a time. The plan:",
        ...plan,
        ...(earlier.length > 0 ? ["", ...earlier] : []),
        "",
        `Now do task ${position} only: ${current.title}`,
        current.description,
        "",
        "Earlier tasks are already built and saved, so build on the current files instead of starting over. Keep everything that already works, add or update tests for this task, and finish with a short summary of what you changed.",
    ].join("\n");
}

// a run that won't succeed. a task takes its whole request down with it: later tasks are skipped
// and the user is told how far it got. a request on its own just fails
async function giveUp(run: ClaimedRun, ref: RunRef, task: TaskRef | null, emit: Emit, summary: RunSummary | undefined,
    reason: string, type: RunSummary["errorType"]) {
    if (task) {
        try {
            const why = type === "timeout" ? "ran out of time" : type === "turn_limit" || type === "tool_limit" ? "needed more steps than its budget" : "ran into a problem";
            const tasks = await failTask(task, reason, (list) => stoppedMessage(list, task.position, why));
            emit({ event: "plan", data: { tasks } });
            emit({ event: "complete", data: { message: stoppedMessage(tasks, task.position, why) } });
            emitSummary(emit, await requestSummary(task.parentRunId, "error", type));
        } catch (error) {
            console.error(`[worker] could not fail task ${run.id}:`, errorMessage(error));
        }
        return;
    }

    await failRun(ref, reason).catch((error: unknown) => console.error("[worker] could not mark the run failed:", errorMessage(error)));

    // limit messages are written for the user. other errors can contain sandbox output, so they stay in the logs
    const userMessage = type === "turn_limit" || type === "tool_limit" || type === "timeout"
        ? reason
        : "Something went wrong while building your app. Please try again.";
    emit({ event: "error", data: { message: userMessage } });
    emitSummary(emit, { ...(summary ?? emptySummary()), outcome: "error", errorType: type });
}

// the summary of a whole planned request: the planning run plus every task, added up
async function requestSummary(rootId: string, outcome: RunSummary["outcome"], type?: RunSummary["errorType"]): Promise<RunSummary> {
    const total = emptySummary();
    for (const part of await listRunSummaries(rootId)) {
        total.attempts += part.attempts;
        total.durationMs += part.durationMs;
        total.modelTurns += part.modelTurns;
        total.modelMs += part.modelMs;
        total.toolCalls += part.toolCalls;
        total.failedToolCalls += part.failedToolCalls;
        total.repairAttempts += part.repairAttempts;
        total.validationMs += part.validationMs;
        total.inputTokens += part.inputTokens;
        total.outputTokens += part.outputTokens;
        total.thoughtTokens += part.thoughtTokens;
    }
    return { ...total, outcome, ...(type ? { errorType: type } : {}) };
}

// the summary is always the last event of a request (or of its part before a question),
// readers stop when they see it
function emitSummary(emit: Emit, summary: RunSummary) {
    emit({ event: "summary", data: summary });
    console.log(`[run-summary] ${JSON.stringify(summary)}`);
}

// a task that is being worked on shows as running even before its first saved step
function markRunning(tasks: TaskInfo[], runId: string): TaskInfo[] {
    return tasks.map((item) => (item.id === runId ? { ...item, status: "running" } : item));
}

function planMessage(tasks: PlannedTask[]): string {
    return `I'll build this in ${tasks.length} steps, checking and saving each one as I go:\n${tasks.map((item, index) => `${index + 1}. ${item.title}`).join("\n")}`;
}

function allDoneMessage(taskCount: number, lastResult: string): string {
    return `All ${taskCount} steps are done, and each one passed its checks.\n\n${lastResult}`;
}

function stoppedMessage(tasks: TaskInfo[], position: number, why: string): string {
    const done = tasks.filter((item) => item.status === "done").length;
    const failed = tasks.find((item) => item.position === position);
    const saved = done > 0 ? "Everything before it is saved and working." : "Your project is unchanged.";
    return `I finished ${done} of ${tasks.length} steps. Step ${position} ("${failed?.title ?? "unknown"}") ${why}, so I stopped there. ${saved} You can ask me to continue or to try that step differently.`;
}
