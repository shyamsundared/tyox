import { parseSseEvent } from "../../shared/agent-events";
import type { AgentClientEvent } from "../../shared/agent-events";
import type { Account } from "./types";

// index.ts replaces the placeholder in production with the real backend url
const configuredUrl = (window as Window & { TYOX_API_URL?: string }).TYOX_API_URL;
const API_URL = configuredUrl && configuredUrl !== "__TYOX_API_URL__"
  ? configuredUrl.replace(/\/+$/, "")
  : "http://localhost:3000";

const TOKEN_KEY = "tyox_access_token";
const ACCOUNT_KEY = "tyox_account";

// keeps the status code so we can tell when a session has expired
export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export function saveSession(token: string, account: Account) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(ACCOUNT_KEY);
}

export function getSavedAccount(): Account | null {
  const account = localStorage.getItem(ACCOUNT_KEY);
  if (!account || !localStorage.getItem(TOKEN_KEY)) return null;

  try {
    return JSON.parse(account) as Account;
  } catch {
    return null;
  }
}

function headers(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${localStorage.getItem(TOKEN_KEY) ?? ""}`,
  };
}

// the production backend sleeps when nobody uses it, and requests can fail while it wakes up.
// this asks /health until it answers. /health changes nothing, so it is safe to repeat,
// unlike signup: repeating a signup that did go through would say the username is taken
const WAKE_TIMEOUT_MS = 90_000;
const HEALTH_TIMEOUT_MS = 15_000;
const HEALTH_RETRY_MS = 2_000;

export async function waitForBackend(): Promise<void> {
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${API_URL}/health`, { cache: "no-store", signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      if (response.ok) return;
    } catch {
      // not awake yet, or this attempt took too long. try again below
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_RETRY_MS));
  }
  throw new Error("The server isn't responding. Please try again in a minute.");
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { headers: headers() });
  return readJson<T>(response);
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
  });
  return readJson<T>(response);
}

async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(data?.error ?? `Request failed (${response.status})`, response.status);
  }
  return data as T;
}

// follows a run's events until its summary arrives. if the connection drops it reconnects
// and sends the id of the last event it got as Last-Event-ID, so nothing is missed or repeated.
// can't use EventSource here because it can't send the auth header, so we read the body ourselves
const MAX_RECONNECTS = 5;

export async function watchRun(projectId: string, runId: string, onEvent: (event: AgentClientEvent) => void) {
  let lastEventId = "";
  let failures = 0;
  // an error thrown by onEvent is the caller's, not a connection problem, so it isn't retried
  let handlerError: unknown = null;

  while (true) {
    let received = 0;
    try {
      const response = await fetch(`${API_URL}/api/v1/projects/${projectId}/runs/${runId}/events`, {
        headers: lastEventId ? { ...headers(), "Last-Event-ID": lastEventId } : headers(),
      });
      if (!response.ok) await readJson(response);
      if (!response.body) throw new Error("The server returned an empty response");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        // events can get split across chunks, so only handle the ones that are complete
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";

        for (const block of blocks) {
          const event = parseSseEvent(block);
          if (!event) continue;
          if (event.id) lastEventId = event.id;
          received++;
          failures = 0;
          try {
            onEvent(event);
          } catch (error) {
            handlerError = error;
            throw error;
          }
          // the summary is always a run's last event
          if (event.event === "summary") return;
        }
      }
      // the server closed a quiet stream because the run is no longer active: nothing more will come
      if (received === 0) return;
    } catch (error) {
      if (handlerError || error instanceof ApiError) throw error;
      if (++failures > MAX_RECONNECTS) throw new Error("Lost the connection to the agent. Reload the page to check on the task.");
    }
    // back off a little more after each failure, so a server that is restarting isn't flooded
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** failures, 10_000)));
  }
}
