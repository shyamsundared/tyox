import { z } from "zod";
import type { AgentClientEvent, RunSummary } from "../../shared/agent-events";
import { client, MODEL, RUN_TIMEOUT_MS } from "../config";
import { trimHistory } from "./context";
import { SYSTEM_PROMPT } from "./prompt";
import { ALL_TOOLS, BASH_TOOL, MAX_PLAN_TASKS, PLAN_TOOL, QUESTION_TOOL, READ_TOOL, WRITE_TOOL } from "../tools/definitions";
import { runTool } from "../tools/executor";
import type { FunctionResultStep, Step } from "../types";
import { errorMessage, timed, timeLeft, withRetry } from "../utils";
import { commitAll } from "../workspace/git";
import { getProjectSandbox } from "../workspace/manager";
import { startProjectPreview } from "../workspace/preview";
import { isStorageEnabled, saveProjectSnapshot } from "../workspace/storage";
import { runBrowserChecks, runTestsAndBuild } from "../workspace/validation";
import { nextAction, type Checkpoint } from "../runs/checkpoint";
import type { PlannedTask } from "../runs/queue";

const MAX_REPAIR_ATTEMPTS = 1;
const GEMINI_TIMEOUT_MS = 120_000;

// how much one run may use. the time limit is the main protection, the turn and tool limits
// catch a model that keeps going without finishing. a planned request gets a budget per task
// instead of one for everything, so a large request is several short, bounded runs
export type Budget = { timeMs: number; maxTurns: number; maxToolCalls: number };
export const REQUEST_BUDGET: Budget = { timeMs: RUN_TIMEOUT_MS, maxTurns: 16, maxToolCalls: 24 };
export const TASK_BUDGET: Budget = { timeMs: RUN_TIMEOUT_MS, maxTurns: 10, maxToolCalls: 16 };

// what the user sees when the app still fails its checks after the repair attempt
const PREVIEW_FAILED_MESSAGE = "Sorry, I couldn't get a working preview for this request. Try describing it a little differently, or ask for a smaller change.";

// the model decides the arguments, so check them before creating any runs
const planArgs = z.object({
    tasks: z.array(z.object({
        title: z.string().trim().min(1).max(80),
        description: z.string().trim().min(1).max(1500),
    })).min(2).max(MAX_PLAN_TASKS),
});

type Emit = (event: AgentClientEvent) => void;
type FunctionCallStep = Extract<Step, { type: "function_call" }>;
type ModelOutputStep = Extract<Step, { type: "model_output" }>;

// how the run ended, when it ended without throwing
export type RunOutcome = "completed" | "validation_failed" | "question" | "planned";

// how the finish phase ended, for the store to record
export type Completion = { kind: "completed" | "validation_failed"; message: string; commitHash: string | null };

// where the harness saves its progress. the worker implements this with the AgentRun table and
// makes every write check that it still holds the run's lease. the harness doesn't need to know
// about leases or sql, it only says "save this", "pause here" and "this is the final message"
export type RunStore = {
    save(checkpoint: Checkpoint): Promise<void>;
    pause(checkpoint: Checkpoint, question: string, callId: string): Promise<void>;
    // splits the request into tasks. only offered to a request's own run
    plan(checkpoint: Checkpoint, tasks: PlannedTask[]): Promise<void>;
    // records the result and returns the chat message to show, or null. a task in the middle
    // of a plan shows its progress in the checklist instead of a chat message
    complete(checkpoint: Checkpoint, completion: Completion): Promise<string | null>;
};

type HarnessOptions = {
    projectId: string;
    conversationId: string;
    checkpoint: Checkpoint;
    store: RunStore;
    emit: Emit;
    // the user's answer to the question this run was waiting on
    answer?: string | null;
    // a previous attempt crashed or failed, so the files may not match the history
    recovered?: boolean;
    budget?: Budget;
    // the model may split this run into tasks. true for a request, false for a task
    canPlan?: boolean;
    // the git commit message for a task, like "Task 2/4: Add the cart"
    commitTitle?: string;
};

// what the loop should do after handling one step from the model
//  continue -> keep going
//  question -> the run paused for a question
//  planned  -> the run was split into tasks
type StepOutcome = "continue" | "question" | "planned";

// runs one attempt of an agent run. all progress lives in the checkpoint and is saved after
// every step, so if this process dies a new harness can pick up the same checkpoint and continue.
// one instance = one attempt, never share it between runs
export class AgentHarness {
    private readonly projectId: string;
    private readonly conversationId: string;
    private readonly store: RunStore;
    private readonly emit: Emit;
    private readonly checkpoint: Checkpoint;
    private answer: string | null;
    private needsRecoveryNote: boolean;
    private readonly budget: Budget;
    private readonly canPlan: boolean;
    private readonly commitTitle: string | undefined;
    private deadline = 0;
    private started = false;
    // the run's duration so far, from earlier attempts and before a question
    private earlierDurationMs = 0;
    private attemptStartedAt = 0;

    constructor({ projectId, conversationId, checkpoint, store, emit, answer = null, recovered = false,
        budget = REQUEST_BUDGET, canPlan = false, commitTitle }: HarnessOptions) {
        this.budget = budget;
        this.canPlan = canPlan;
        this.commitTitle = commitTitle;
        this.projectId = projectId;
        this.conversationId = conversationId;
        this.checkpoint = checkpoint;
        this.store = store;
        this.emit = emit;
        this.answer = answer;
        this.needsRecoveryNote = recovered;
    }

    get summary(): RunSummary {
        return this.checkpoint.summary;
    }

    // throws when the attempt fails. the worker decides whether to retry or give up
    async run(): Promise<RunOutcome> {
        if (this.started) throw new Error("An AgentHarness can only run once");
        this.started = true;
        // every attempt gets the full time limit. the turn and tool counters live in the
        // checkpoint, so they still stop a run that keeps failing across attempts
        this.deadline = Date.now() + this.budget.timeMs;
        this.attemptStartedAt = Date.now();
        this.earlierDurationMs = this.summary.durationMs;

        if (this.answer !== null) {
            this.addAnswer(this.answer);
            this.answer = null;
            await this.save();
        }

        // the agent loop: the checkpoint says what to do next, we do it, save, and repeat
        while (true) {
            const action = nextAction(this.checkpoint);

            if (action.kind === "interrupted_call") {
                this.addInterruptedResult(action.call);
                await this.save();
                continue;
            }

            if (action.kind === "handle_step") {
                this.checkpoint.pending.shift();
                this.checkpoint.history.push(action.step);
                const outcome = await this.handleStep(action.step);
                if (outcome !== "continue") return outcome;
                continue;
            }

            if (action.kind === "finish") {
                const result = await this.finish(action.step);
                if (result === "repair") continue;
                return result;
            }

            await this.callModel();
        }
    }

    private async handleStep(step: Step): Promise<StepOutcome> {
        if (step.type === "thought") {
            // not saved: if we crash, the thought is shown again, which does no harm
            const thought = textFrom(step.summary).trim();
            if (thought) this.sendUpdate(thought);
            return "continue";
        }
        if (step.type === "function_call" && step.name === QUESTION_TOOL.name) {
            await this.askUser(step);
            return "question";
        }
        if (step.type === "function_call" && step.name === PLAN_TOOL.name && this.canPlan) {
            return (await this.createPlan(step)) ? "planned" : "continue";
        }
        if (step.type === "function_call") {
            await this.executeTool(step);
            return "continue";
        }
        if (step.type === "model_output") {
            // anything after the final answer is ignored. saving here means a crash during
            // validation resumes in the finish phase instead of asking the model again
            this.checkpoint.pending = [];
            await this.save();
            return "continue";
        }
        return "continue";
    }

    // ---- model ----

    private async callModel() {
        if (this.summary.modelTurns >= this.budget.maxTurns) {
            throw new Error(`Agent stopped after ${this.budget.maxTurns} turns without finishing. Try a more specific request.`);
        }
        // only a request can plan, so a run that can't is a task in the middle of a plan
        const firstUpdate = this.canPlan ? "Planning the requested page..." : "Starting this step...";
        this.sendUpdate(this.summary.modelTurns === 0 ? firstUpdate : "Reviewing the project...");

        if (this.needsRecoveryNote) {
            this.needsRecoveryNote = false;
            this.checkpoint.history.push({ type: "user_input", content: [{ type: "text", text: RECOVERY_NOTE }] });
        }
        this.checkpoint.history = trimHistory(this.checkpoint.history);

        // two limits can stop this call: the 2 minute limit for one request, or the run's
        // 5 minute deadline, if less than 2 minutes is left. remember which one applies
        const limitMs = timeLeft(this.deadline, GEMINI_TIMEOUT_MS);
        const signal = AbortSignal.timeout(limitMs);
        const startedAt = Date.now();
        const turn = this.summary.modelTurns + 1;
        // the response isn't streamed, so tell the user we're still alive during long requests
        const progress = setInterval(() => {
            const seconds = Math.floor((Date.now() - startedAt) / 1000);
            this.sendUpdate(`Agent is still working... (${seconds}s)`);
        }, 10_000);

        try {
            const response = await timed(this.projectId, `gemini call (turn ${turn})`, () =>
                // retries share the signal, so all attempts together still respect the time limit
                withRetry("gemini call", () => client.interactions.create({
                    model: MODEL,
                    input: this.checkpoint.history,
                    system_instruction: SYSTEM_PROMPT,
                    tools: this.planAllowed() ? [...ALL_TOOLS, PLAN_TOOL] : ALL_TOOLS,
                }, { signal })),
            ).catch((error: unknown) => {
                // the sdk wraps the abort in its own error, so check the signal instead of the error
                if (!signal.aborted) throw error;
                if (limitMs < GEMINI_TIMEOUT_MS) throw new Error("The agent hit its 5 minute limit. Try a smaller request.");
                // the model provider hung. not the agent's fault, so it gets its own error type
                throw new Error(`The model didn't respond within ${GEMINI_TIMEOUT_MS / 1000} seconds. Try again.`);
            });

            const usage = response.usage;
            this.summary.modelTurns++;
            this.summary.inputTokens += usage?.total_input_tokens ?? 0;
            this.summary.outputTokens += usage?.total_output_tokens ?? 0;
            this.summary.thoughtTokens += usage?.total_thought_tokens ?? 0;
            this.summary.modelMs += Date.now() - startedAt;

            // saved straight away: the model call is the slowest and most expensive step,
            // a crash after this point never pays for it twice
            this.checkpoint.pending = response.steps ?? [];
            await this.save();
        } finally {
            clearInterval(progress);
        }
    }

    // ---- step handlers ----

    private async executeTool(step: FunctionCallStep) {
        this.summary.toolCalls++;
        if (this.summary.toolCalls > this.budget.maxToolCalls) {
            throw new Error(`Agent stopped after ${this.budget.maxToolCalls} tool calls without finishing.`);
        }

        // read and write are safe to repeat, so if we crash they simply run again from the
        // saved checkpoint. bash isn't, so record that it started before running it
        const repeatable = step.name !== BASH_TOOL.name;
        if (!repeatable) {
            this.checkpoint.inFlightCall = { id: step.id, name: step.name };
            await this.save();
        }

        this.sendUpdate(describeTool(step.name, step.arguments));
        const output = await timed(this.projectId, `tool ${step.name}`, () =>
            runTool(step.name, step.arguments, this.projectId, this.deadline),
        );
        if (!output.success) {
            this.summary.failedToolCalls++;
            this.sendUpdate("That step didn't work, trying another way...");
        }

        this.addResult(step.id, step.name, output);
        this.checkpoint.inFlightCall = null;
        await this.save();
    }

    // pause the run until the user answers. the worker queues it again with the answer
    private async askUser(step: FunctionCallStep) {
        const question = step.arguments.question;
        if (typeof question !== "string") throw new Error("Qna call did not include a question");

        await this.saveSnapshot();
        this.checkpoint.pending = [];
        this.summary.outcome = "question";
        this.updateDuration();
        await this.store.pause(this.checkpoint, question, step.id);
        this.emit({ event: "question", data: { conversation_id: this.conversationId, call_id: step.id, question } });
    }

    // the model split the request into tasks. bad arguments go back to the model as a tool
    // error so it can try again. returns true when the plan was saved and the run should stop
    private async createPlan(step: FunctionCallStep): Promise<boolean> {
        const parsed = planArgs.safeParse(step.arguments);
        if (!parsed.success) {
            this.summary.failedToolCalls++;
            this.addResult(step.id, step.name, {
                success: false,
                output: `The plan needs between 2 and ${MAX_PLAN_TASKS} tasks, each with a short title and a description. For a small request, make the change directly instead.`,
            });
            await this.save();
            return false;
        }

        // the steps after the plan call were meant for the old run, the tasks start fresh
        this.checkpoint.pending = [];
        this.summary.outcome = "planned";
        this.updateDuration();
        await this.store.plan(this.checkpoint, parsed.data.tasks);
        return true;
    }

    // planning only makes sense before the first change, so the tool disappears once the
    // model has written a file or run a command
    private planAllowed(): boolean {
        if (!this.canPlan) return false;
        return !this.checkpoint.history.some((step) =>
            step.type === "function_call" && (step.name === WRITE_TOOL.name || step.name === BASH_TOOL.name));
    }

    // the model says it's finished. we only believe it once the project validates
    private async finish(step: ModelOutputStep): Promise<"completed" | "validation_failed" | "repair"> {
        const message = textFrom(step.content);
        if (!message.trim()) throw new Error("Agent returned an empty response");

        let previewUrl: string;
        const validationStartedAt = Date.now();
        try {
            previewUrl = await this.validate();
        } catch (error) {
            this.summary.validationMs += Date.now() - validationStartedAt;
            const reason = errorMessage(error);
            console.error(`Validation failed for project ${this.projectId}:`, reason);

            // give the model one chance to fix what it built
            if (this.summary.repairAttempts < MAX_REPAIR_ATTEMPTS) {
                this.summary.repairAttempts++;
                this.sendUpdate("Found a problem, fixing it...");
                this.checkpoint.history.push({ type: "user_input", content: [{ type: "text", text: repairPrompt(reason) }] });
                await this.save();
                return "repair";
            }

            // not committed, so HEAD still points at the last good version. we still save
            // to s3 so the unvalidated work isn't lost if the sandbox expires.
            // the real reason is in the log above, the user gets a plain message
            await this.saveSnapshot();
            this.summary.outcome = "validation_failed";
            await this.complete({ kind: "validation_failed", message: PREVIEW_FAILED_MESSAGE, commitHash: null });
            return "validation_failed";
        }

        this.summary.validationMs += Date.now() - validationStartedAt;
        this.emit({ event: "preview", data: { url: previewUrl } });
        // order matters: commit first so the s3 snapshot includes the new commit.
        // both are safe to repeat if we crash before the run is marked complete
        const commitHash = await this.commitValidated(this.commitTitle ?? message);
        await this.saveSnapshot();
        this.summary.outcome = "completed";
        await this.complete({ kind: "completed", message, commitHash });
        return "completed";
    }

    // ---- history helpers ----

    // the model is waiting for the result of its Qna call, so the user's answer goes in as that result
    private addAnswer(answer: string) {
        const waiting = this.checkpoint.history.at(-1);
        if (waiting?.type !== "function_call" || waiting.name !== QUESTION_TOOL.name) {
            throw new Error("The run has an answer but isn't waiting on a question");
        }
        this.checkpoint.history.push({ type: "function_result", name: waiting.name, call_id: waiting.id, result: { output: answer } } as FunctionResultStep);
    }

    // the process stopped while a bash command was running. we can't know whether it ran,
    // so tell the model instead of guessing. every call needs a result, so this also keeps
    // the history valid for gemini
    private addInterruptedResult(call: { id: string; name: string }) {
        this.addResult(call.id, call.name, { success: false, output: INTERRUPTED_RESULT });
        this.checkpoint.inFlightCall = null;
    }

    private addResult(callId: string, name: string, output: { success: boolean; output: string }) {
        this.checkpoint.history.push({ type: "function_result", name, call_id: callId, result: { output } } as FunctionResultStep);
    }

    private save(): Promise<void> {
        this.updateDuration();
        return this.store.save(this.checkpoint);
    }

    private updateDuration() {
        this.summary.durationMs = this.earlierDurationMs + (Date.now() - this.attemptStartedAt);
    }

    // ---- side effects on the workspace ----

    // tests and build first, then the preview, then the browser checks against that preview
    private async validate(): Promise<string> {
        const sendUpdate = this.sendUpdate;
        await runTestsAndBuild(this.projectId, sendUpdate, this.deadline);
        const previewUrl = await timed(this.projectId, "preview start", () =>
            startProjectPreview(this.projectId, sendUpdate, this.deadline),
        );
        await runBrowserChecks(this.projectId, sendUpdate, this.deadline);
        return previewUrl;
    }

    // a failed save shouldn't fail the run because the files are still in the sandbox. storage
    // problems are for us to fix, so they go to the logs and the user isn't told about S3 or E2B
    private async saveSnapshot() {
        if (!isStorageEnabled()) {
            console.warn(`S3 storage is not configured, project ${this.projectId} only exists in its E2B sandbox`);
            return;
        }
        try {
            const sandbox = await getProjectSandbox(this.projectId);
            await timed(this.projectId, "s3 save", () => saveProjectSnapshot(sandbox, this.projectId, this.deadline));
            this.sendUpdate("Saved your project.");
        } catch (error) {
            console.error(`Could not save snapshot for project ${this.projectId}:`, errorMessage(error));
        }
    }

    // a commit marks this version as "passed validation". if it fails the run still succeeds,
    // the files are fine, they just stay as uncommitted changes. returns the short hash
    private async commitValidated(message: string): Promise<string | null> {
        try {
            const sandbox = await getProjectSandbox(this.projectId);
            const hash = await timed(this.projectId, "git commit", () => commitAll(sandbox, message));
            if (hash) this.sendUpdate(`Saved version ${hash}.`);
            return hash;
        } catch (error) {
            console.error(`Could not commit project ${this.projectId}:`, errorMessage(error));
            return null;
        }
    }

    // the result is saved in the same transaction that marks the run complete, and only then
    // sent to the browser. a task in the middle of a plan has no chat message of its own
    private async complete(completion: Completion) {
        this.updateDuration();
        const chatMessage = await this.store.complete(this.checkpoint, completion);
        if (chatMessage) this.emit({ event: "complete", data: { message: chatMessage } });
    }

    // arrow function so it keeps `this` when passed to workspace helpers as a callback
    private sendUpdate = (message: string) => {
        this.emit({ event: "update", data: { message } });
    };
}

const RECOVERY_NOTE = "Tyox restarted while working on this request. The project files may not match your last actions. Check the files you changed before continuing.";

const INTERRUPTED_RESULT = "This command was interrupted by a restart, so it may or may not have run. Check the project state before running it again.";

// groups errors so evals can tell "the model ran out of turns" apart from "something broke".
// the worker also uses it: timeouts and limits fail for good, anything else is retried
export function errorType(message: string): RunSummary["errorType"] {
    // checked first: its message would also match the generic timeout check below
    if (message.includes("model didn't respond")) return "model_timeout";
    if (message.includes("minute limit") || message.toLowerCase().includes("timeout") || message.toLowerCase().includes("aborted")) return "timeout";
    if (message.includes("turns without finishing")) return "turn_limit";
    if (message.includes("tool calls without finishing")) return "tool_limit";
    return "other";
}

function textFrom(parts: { type: string; text?: string }[] | undefined): string {
    return (parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

function describeTool(name: string, args: Record<string, unknown>): string {
    if (name === WRITE_TOOL.name) return `Updating ${args.path}...`;
    if (name === READ_TOOL.name) return `Reading ${args.path}...`;
    if (name === BASH_TOOL.name) return "Running a project command...";
    return "Working on the project...";
}

function repairPrompt(reason: string): string {
    return `Tyox could not validate and preview the project after your last response.
Validation error: ${reason}
Inspect the project and determine whether the test, build, or preview process failed. Fix the implementation while preserving relevant tests. Do not run tests or build yourself; Tyox will validate once more after this repair. Finish after the focused fix.`;
}
