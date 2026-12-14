import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";

const project = { id: "project-1", userid: "user-1", title: "Demo", initialPrompt: "Build a page" };
const user = { id: "user-1", username: "shyam", password: "hashed" };
const conversation = { id: "conversation-1", projectId: project.id };

let projectExists = true;
let conversationExists = true;
let requestedUserId = user.id;
let nextAgentEvents = "event: complete\ndata: {\"message\":\"Done\"}\n\n";
let runExists = true;
const runId = "5f0c7a52-6d1e-4c7a-9f0e-2b1c3d4e5f60";
const savedMessages: Array<Record<string, unknown>> = [];
const agentRequests: Array<{ url: string; body: unknown; headers?: Record<string, string> }> = [];

const db = {
    orm: {
        public: {
            User: {
                where: () => ({ first: async () => user }),
                create: async () => user,
            },
            Project: {
                where: (filters: Record<string, unknown>) => ({
                    first: async () => projectExists
                        && (filters.id === undefined || filters.id === project.id)
                        && (filters.userid === undefined || filters.userid === project.userid)
                        ? project : undefined,
                    orderBy: () => ({ all: async () => [project] }),
                }),
                create: async (input: Record<string, unknown>) => ({ ...project, ...input }),
            },
            ConversationHistory: {
                create: async () => conversation,
                where: () => ({
                    first: async () => conversationExists ? conversation : undefined,
                    include: () => ({ orderBy: () => ({ all: async () => [] }) }),
                }),
            },
            AgentRun: {
                where: (filters: Record<string, unknown>) => ({
                    first: async () => runExists && (filters.id === undefined || filters.id === runId)
                        ? { id: runId, projectId: project.id, conversationId: conversation.id, status: "RUNNING" } : undefined,
                }),
            },
            Conversation: {
                create: async (input: Record<string, unknown>) => {
                    savedMessages.push(input);
                    return input;
                },
            },
        },
    },
};

mock.module("../db/db", () => ({ db }));
mock.module("axios", () => ({
    default: {
        isAxiosError: () => false,
        post: async (url: string, body?: unknown) => {
            agentRequests.push({ url, body });
            if (url.endsWith("/initialize")) {
                return { data: { previewUrl: "https://preview.example.test" } };
            }
            return { data: { run_id: runId } };
        },
        get: async (url: string, config?: { params?: unknown; headers?: Record<string, string> }) => {
            if (url.endsWith("/events")) {
                agentRequests.push({ url, body: undefined, headers: config?.headers });
                return { data: Readable.from([nextAgentEvents]) };
            }
            agentRequests.push({ url, body: config?.params });
            return { data: { files: [], changedCount: 0, lastCommit: null } };
        },
    },
}));

process.env.JWT_SECRET = "test-secret-that-is-long-enough";
const { app } = await import("./index");
let server: ReturnType<typeof app.listen>;
let baseUrl: string;
let serverStarted = false;

beforeAll(async () => {
    server = app.listen(0);
    await once(server, "listening");
    serverStarted = true;
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
    if (!serverStarted) return;
    await new Promise<void>((resolve, reject) => {
        server.close((error: Error | undefined) => error ? reject(error) : resolve());
    });
});

beforeEach(() => {
    projectExists = true;
    conversationExists = true;
    nextAgentEvents = "event: complete\ndata: {\"message\":\"Done\"}\n\n";
    runExists = true;
    savedMessages.length = 0;
    agentRequests.length = 0;
    requestedUserId = user.id;
});

const authHeaders = async (additional: Record<string, string> = {}) => ({
    authorization: `Bearer ${jwt.sign({ sub: requestedUserId }, process.env.JWT_SECRET!, { algorithm: "HS256", expiresIn: "24h" })}`,
    ...additional,
});

describe("authentication", () => {
    it("rejects protected requests without a bearer token", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects`);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "authentication required" });
    });

    it("rejects an expired bearer token", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects`, {
            headers: { authorization: `Bearer ${jwt.sign({ sub: user.id, exp: 0 }, process.env.JWT_SECRET!, { algorithm: "HS256" })}` },
        });
        expect(response.status).toBe(401);
    });
});

describe("project API", () => {
    it("rejects an invalid project request before creating a project", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ user_id: "", title: "", initialPrompt: "" }),
        });

        expect(response.status).toBe(400);
        expect(agentRequests).toHaveLength(0);
    });

    it("creates a project and initializes its E2B preview", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ title: " Demo ", initialPrompt: " Build a page " }),
        });
        const body = await response.json() as { id: string; previewUrl: string; title: string };

        expect(response.status).toBe(201);
        expect(body).toMatchObject({ id: project.id, title: "Demo", previewUrl: "https://preview.example.test" });
        expect(agentRequests[0]?.url).toBe(`http://localhost:3001/api/v1/agent/projects/${project.id}/initialize`);
    });

    it("does not let one user list another user's projects", async () => {
        requestedUserId = "another-user";
        const response = await fetch(`${baseUrl}/api/v1/users/${user.id}/projects`, { headers: await authHeaders() });
        expect(response.status).toBe(403);
    });

    it("does not let one user send a prompt to another user's project", async () => {
        requestedUserId = "another-user";
        const response = await fetch(`${baseUrl}/api/v1/${project.id}`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ message: "Change the page" }),
        });

        expect(response.status).toBe(404);
        expect(agentRequests).toHaveLength(0);
        expect(savedMessages).toHaveLength(0);
    });
});

describe("conversation API", () => {
    it("persists a user prompt and queues a run instead of waiting for it", async () => {
        const response = await fetch(`${baseUrl}/api/v1/${project.id}`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ message: "Build a page" }),
        });

        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ run_id: runId, conversation_id: conversation.id });
        // the assistant's reply is saved by the agent's worker now, not by this request
        expect(savedMessages).toEqual([expect.objectContaining({ Content: "Build a page", From: "USER" })]);
        expect(agentRequests[0]).toEqual({
            url: "http://localhost:3001/api/v1/agent/runs",
            body: { conversation_id: conversation.id, message: "Build a page", project_id: project.id },
        });
    });

    it("relays a run's events and forwards Last-Event-ID so a reconnect resumes", async () => {
        nextAgentEvents = [
            "id: 1-0\nevent: update\ndata: {\"message\":\"Writing the page\"}\n\n",
            "id: 2-0\nevent: complete\ndata: {\"message\":\"Done\"}\n\n",
        ].join("");

        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/runs/${runId}/events`, {
            headers: await authHeaders({ "last-event-id": "0-1" }),
        });
        const stream = await response.text();

        expect(response.headers.get("content-type")).toContain("text/event-stream");
        expect(stream).toContain("id: 2-0\nevent: complete");
        expect(agentRequests[0]?.url).toBe(`http://localhost:3001/api/v1/agent/runs/${runId}/events`);
        expect(agentRequests[0]?.headers?.["last-event-id"]).toBe("0-1");
    });

    it("does not let one user watch another user's run", async () => {
        runExists = false;
        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/runs/${runId}/events`, {
            headers: await authHeaders(),
        });

        expect(response.status).toBe(404);
        expect(agentRequests).toHaveLength(0);
    });

    it("stores an answer once the agent accepts it, and returns the resumed run", async () => {
        const response = await fetch(`${baseUrl}/api/v1/${project.id}/answer`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({
                conversation_id: conversation.id,
                call_id: "question-1",
                answer: "Use a dark theme",
            }),
        });

        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({ run_id: runId, conversation_id: conversation.id });
        expect(savedMessages).toEqual([expect.objectContaining({ Content: "Use a dark theme", From: "USER" })]);
        expect(agentRequests[0]).toEqual({
            url: "http://localhost:3001/api/v1/agent/runs/answer",
            body: { project_id: project.id, conversation_id: conversation.id, call_id: "question-1", answer: "Use a dark theme" },
        });
    });

    it("does not resume a conversation belonging to another project", async () => {
        conversationExists = false;
        const response = await fetch(`${baseUrl}/api/v1/another-project/answer`, {
            method: "POST",
            headers: await authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ conversation_id: conversation.id, call_id: "question-1", answer: "Okay" }),
        });

        expect(response.status).toBe(404);
        expect(agentRequests).toHaveLength(0);
        expect(savedMessages).toHaveLength(0);
    });
});

describe("file viewer API", () => {
    it("lists the files of the user's own project through the agent", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/files`, { headers: await authHeaders() });

        expect(response.status).toBe(200);
        expect(agentRequests[0]?.url).toBe(`http://localhost:3001/api/v1/agent/projects/${project.id}/files`);
    });

    it("does not let one user read another user's files", async () => {
        requestedUserId = "another-user";
        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/files/content?path=src/App.tsx`, { headers: await authHeaders() });

        expect(response.status).toBe(404);
        expect(agentRequests).toHaveLength(0);
    });

    it("requires a file path before calling the agent", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/files/content`, { headers: await authHeaders() });

        expect(response.status).toBe(400);
        expect(agentRequests).toHaveLength(0);
    });

    it("passes the file path to the agent as a query parameter", async () => {
        const response = await fetch(`${baseUrl}/api/v1/projects/${project.id}/files/content?path=${encodeURIComponent("src/App.tsx")}`, { headers: await authHeaders() });

        expect(response.status).toBe(200);
        expect(agentRequests[0]).toEqual({
            url: `http://localhost:3001/api/v1/agent/projects/${project.id}/files/content`,
            body: { path: "src/App.tsx" },
        });
    });
});
