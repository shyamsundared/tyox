import type { RunSummary } from "../../shared/agent-events";
import type { Step } from "../types";

// everything a worker needs to continue a run after a crash. saved as json on the AgentRun row
// after every step, so a crash repeats at most the step that was in progress
export type Checkpoint = {
    // what the model has seen so far, sent with every model call
    history: Step[];
    // steps from the last model response that haven't been handled yet. kept apart from history
    // so a resumed run knows exactly where it stopped inside one response
    pending: Step[];
    // a bash call that started but has no saved result. bash isn't safe to run twice
    // (`echo x >> file`), so after a crash we tell the model instead of running it again
    inFlightCall: { id: string; name: string } | null;
    summary: RunSummary;
};

export type NextAction =
    | { kind: "interrupted_call"; call: { id: string; name: string } }
    | { kind: "handle_step"; step: Step }
    | { kind: "finish"; step: Extract<Step, { type: "model_output" }> }
    | { kind: "call_model" };

// the checkpoint alone decides what happens next, so a fresh worker and the original
// worker always make the same choice
export function nextAction(checkpoint: Checkpoint): NextAction {
    if (checkpoint.inFlightCall) return { kind: "interrupted_call", call: checkpoint.inFlightCall };

    const [step] = checkpoint.pending;
    if (step) return { kind: "handle_step", step };

    // the model said it was done, but validation, commit or save didn't finish yet
    const last = checkpoint.history.at(-1);
    if (last?.type === "model_output") return { kind: "finish", step: last };

    return { kind: "call_model" };
}

export function newCheckpoint(history: Step[]): Checkpoint {
    return { history, pending: [], inFlightCall: null, summary: emptySummary() };
}

export function emptySummary(): RunSummary {
    return {
        outcome: "error",
        attempts: 0,
        durationMs: 0,
        modelTurns: 0,
        modelMs: 0,
        toolCalls: 0,
        failedToolCalls: 0,
        repairAttempts: 0,
        validationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
    };
}
