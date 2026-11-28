import { CommandExitError } from "e2b";

const MAX_LOG_LENGTH = 6000;

// how long a step can take, without going past the deadline of the whole run
export function timeLeft(deadline: number, maxMs: number): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        throw new Error("The agent hit its 5 minute limit. Try a smaller request.");
    }
    return Math.min(remaining, maxMs);
}

// runs one step and logs how long it took, so we can see where a run spends its time.
// grep the logs for "[timing]" to read them
export async function timed<T>(projectId: string, step: string, work: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    let ok = false;
    try {
        const result = await work();
        ok = true;
        return result;
    } finally {
        const ms = Math.round(performance.now() - startedAt);
        console.log(`[timing] project=${projectId} ok=${ok} ms=${ms} step=${step}`);
    }
}

const RETRY_DELAYS_MS = [1000, 2000, 4000];

// retries a call that failed for a reason that usually goes away by itself: rate limits (429),
// server errors (5xx) and dropped connections. anything else fails straight away, because
// sending the same bad request again gives the same answer
export async function withRetry<T>(label: string, work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await work();
        } catch (error) {
            const delay = RETRY_DELAYS_MS[attempt];
            if (delay === undefined || !isTransient(error)) throw error;
            // jitter: many clients retrying at the same moment would hit the server together again
            const wait = delay + Math.random() * delay * 0.5;
            console.warn(`[retry] ${label} failed (${errorMessage(error)}), retrying in ${Math.round(wait)}ms`);
            await Bun.sleep(wait);
        }
    }
}

export function isTransient(error: unknown): boolean {
    const status = (error as { status?: unknown })?.status;
    if (typeof status === "number") return status === 429 || status >= 500;
    const message = errorMessage(error).toLowerCase();
    return ["fetch failed", "econnreset", "socket hang up", "network", "etimedout"].some((text) => message.includes(text));
}

export function errorMessage(error: unknown): string {
    if (error instanceof CommandExitError) {
        const output = [error.stderr, error.stdout].filter(Boolean).join("\n").trim();
        return `Command exited with status ${error.exitCode}:\n${output.slice(-MAX_LOG_LENGTH)}`;
    }
    return error instanceof Error ? error.message : String(error);
}
