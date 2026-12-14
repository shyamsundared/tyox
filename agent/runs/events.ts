import { RedisClient } from "bun";
import type { AgentClientEvent } from "../../shared/agent-events";
import { REDIS_URL } from "../config";
import { errorMessage } from "../utils";

// each run gets its own redis stream. the worker appends events (XADD), and every browser
// tab that watches the run reads them (XREAD). a stream entry's id is what the browser sends
// back as Last-Event-ID when it reconnects, so it continues exactly where it stopped

// keep the stream short: progress messages are only useful while the run is happening,
// the final messages are saved in postgres
const MAX_EVENTS = "2000";
const EVENTS_TTL_SECONDS = "86400";
// how long one XREAD waits for new events before returning null, so the caller can send a keep-alive
const READ_BLOCK_MS = "15000";

export type StoredEvent = { id: string; event: AgentClientEvent };

// one shared connection for writes. bun sends commands on one connection in order,
// so events from one run arrive in the order they were published
let publisher: RedisClient | null = null;
function redis(): RedisClient {
    publisher ??= new RedisClient(REDIS_URL);
    return publisher;
}

function streamKey(runId: string): string {
    return `tyox:run:${runId}:events`;
}

export async function publishEvent(runId: string, event: AgentClientEvent): Promise<void> {
    const key = streamKey(runId);
    await redis().send("XADD", [key, "MAXLEN", "~", MAX_EVENTS, "*", "event", event.event, "data", JSON.stringify(event.data)]);
    await redis().send("EXPIRE", [key, EVENTS_TTL_SECONDS]);
}

// when a paused run continues after the user's answer, the old question and summary must not
// be replayed to whoever watches the continued run, so it starts with an empty stream
export async function clearEvents(runId: string): Promise<void> {
    await redis().send("DEL", [streamKey(runId)]);
}

// yields events published after `afterId` ("0" = from the start). yields null when nothing
// arrived for READ_BLOCK_MS, so the caller can send a keep-alive and check whether the run ended
export async function* readEvents(runId: string, afterId: string, signal: AbortSignal): AsyncGenerator<StoredEvent | null> {
    // XREAD BLOCK holds its connection until it returns, so every reader needs its own
    const reader = new RedisClient(REDIS_URL);
    // closing the connection is the only way to interrupt a blocked XREAD
    const close = () => reader.close();
    signal.addEventListener("abort", close, { once: true });

    const key = streamKey(runId);
    let lastId = afterId;
    try {
        while (!signal.aborted) {
            const reply: Record<string, [string, string[]][]> | null = await reader.send("XREAD", [
                "COUNT", "100", "BLOCK", READ_BLOCK_MS, "STREAMS", key, lastId,
            ]);
            if (!reply) {
                yield null;
                continue;
            }
            for (const [id, fields] of reply[key] ?? []) {
                lastId = id;
                const event = toEvent(fields);
                if (event) yield { id, event };
            }
        }
    } catch (error) {
        // the abort closed the connection on purpose. anything else is a real failure
        if (!signal.aborted) throw error;
    } finally {
        signal.removeEventListener("abort", close);
        reader.close();
    }
}

// fields come back flat: ["event", "update", "data", "{...}"]
function toEvent(fields: string[]): AgentClientEvent | null {
    const values = new Map<string, string>();
    for (let i = 0; i + 1 < fields.length; i += 2) values.set(fields[i]!, fields[i + 1]!);

    const name = values.get("event");
    const data = values.get("data");
    if (!name || !data) return null;
    try {
        return { event: name, data: JSON.parse(data) } as AgentClientEvent;
    } catch (error) {
        console.error("Skipping an unreadable run event:", errorMessage(error));
        return null;
    }
}
