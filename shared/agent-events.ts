export type AgentClientEvent={event:"update",data:{message:string}}|{
    event:"question",data:{conversation_id:string,call_id:string,question:string}
}|{
    event:"complete",data:{message:string}}|{event:"preview",data:{url:string}}|{event:"error",data:{message:string}}
    | { event: "summary"; data: RunSummary }
    // a large request was split into tasks. sent with the whole list every time a task
    // changes, so a client that missed one still ends up with the right list
    | { event: "plan"; data: { tasks: TaskInfo[] } }

// sent once at the end of every run, whatever the outcome. the eval runner reads it,
// the frontend ignores it
// one step of a planned request, as the checklist in the chat shows it
export type TaskStatus = "pending" | "running" | "done" | "failed" | "skipped";
export type TaskInfo = { id: string; position: number; title: string; status: TaskStatus; version: string | null };

// the agent, the backend and the frontend all show tasks, so the mapping from the database
// status lives here once
export function toTaskInfo(row: { id: string; position: number; title: string; status: string; commitHash: string | null }): TaskInfo {
    const status: TaskStatus =
        row.status === "COMPLETED" ? "done"
        : row.status === "FAILED" ? "failed"
        : row.status === "SKIPPED" ? "skipped"
        : row.status === "RUNNING" || row.status === "WAITING" ? "running"
        : "pending";
    return { id: row.id, position: row.position, title: row.title, status, version: row.commitHash };
}

export type RunSummary = {
    outcome: "completed" | "validation_failed" | "question" | "planned" | "error";
    // a category, not the raw error, because the raw message can contain sandbox output
    // model_timeout: one gemini request hung. timeout: the whole run hit its 5 minute limit
    errorType?: "model_timeout" | "timeout" | "turn_limit" | "tool_limit" | "other";
    // how many times a worker picked the run up. above 1 means it was recovered after a crash or a temporary error
    attempts: number;
    durationMs: number;
    modelTurns: number;
    modelMs: number;
    toolCalls: number;
    failedToolCalls: number;
    repairAttempts: number;
    validationMs: number;
    inputTokens: number;
    outputTokens: number;
    thoughtTokens: number;
};

// the id is the redis stream entry id. the browser sends the last one it saw back as
// Last-Event-ID when it reconnects, and the stream continues right after it
export function formatSseEvent(event: AgentClientEvent, id?: string): string {
    const idLine = id ? `id: ${id}\n` : "";
    return `${idLine}event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export type ParsedSseEvent = AgentClientEvent & { id?: string };

// parses one event block (without the blank line that ends it): an optional id line,
// then the event line, then the data line. returns null for anything else, including
// ": keep-alive" comments
export function parseSseEvent(block: string): ParsedSseEvent | null {
    const lines = block.split("\n");
    const id = lines[0]?.startsWith("id: ") ? lines.shift()!.slice("id: ".length) : undefined;
    const [eventLine, dataLine] = lines;
    if (!eventLine?.startsWith("event: ") || !dataLine?.startsWith("data: ")) return null;

    try {
        const event = { event: eventLine.slice("event: ".length), data: JSON.parse(dataLine.slice("data: ".length)) } as AgentClientEvent;
        return id ? { ...event, id } : event;
    } catch {
        return null;
    }
}
