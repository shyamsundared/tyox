import axios from "axios";
import type { Readable } from "node:stream";

const agentOrigin = process.env.AGENT_ORIGIN ?? "http://localhost:3001";
const headers = { "x-agent-key": process.env.AGENT_API_KEY ?? "local-development-agent-key" };

// a little longer than the agent's 5 minute limit for setting up a workspace, so the agent always gives up first
const INITIALIZE_TIMEOUT_MS = 330_000;
// queueing a run and reading files are quick, but a sleeping agent on a free host can take
// close to a minute to wake up before it answers
const REQUEST_TIMEOUT_MS = 90_000;
// the event stream sends a keep-alive every 15 seconds, so this much silence means it's dead
const STREAM_IDLE_TIMEOUT_MS = 60_000;

export async function initializeWorkspace(projectId: string): Promise<string> {
    const response = await axios.post<{ previewUrl: string }>(
        `${agentOrigin}/api/v1/agent/projects/${projectId}/initialize`,
        {},
        { headers, timeout: INITIALIZE_TIMEOUT_MS },
    );
    return response.data.previewUrl;
}

export async function getFromAgent<T>(path: string, params?: Record<string, string>): Promise<T> {
    const response = await axios.get<T>(`${agentOrigin}/api/v1/agent/${path}`, {
        headers,
        params,
        timeout: REQUEST_TIMEOUT_MS,
    });
    return response.data;
}

export async function postToAgent<T>(path: string, body: object): Promise<T> {
    const response = await axios.post<T>(`${agentOrigin}/api/v1/agent/${path}`, body, {
        headers,
        timeout: REQUEST_TIMEOUT_MS,
    });
    return response.data;
}

// opens the run's event stream on the agent, continuing after lastEventId when the browser reconnects
export async function streamRunEvents(runId: string, lastEventId: string | undefined, signal: AbortSignal): Promise<Readable> {
    const response = await axios.get(`${agentOrigin}/api/v1/agent/runs/${runId}/events`, {
        headers: lastEventId ? { ...headers, "last-event-id": lastEventId } : headers,
        responseType: "stream",
        timeout: STREAM_IDLE_TIMEOUT_MS,
        signal,
    });
    return response.data;
}
