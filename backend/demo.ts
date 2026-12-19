import { db } from "../db/db";

// demo accounts let a visitor (a recruiter) try the app with one click. every click makes a
// fresh guest account, so visitors never see or break each other's projects. the app pays for
// their model calls and sandboxes, so each guest gets a small allowance
export const DEMO_LIMITS = {
    projectsPerGuest: 2,
    // a prompt is one request to the agent. answering the agent's question doesn't count
    promptsPerGuest: 6,
    // all guests together, so someone clicking the button in a loop can't run up the bill
    guestsPerDay: 40,
};

export const GUEST_PREFIX = "guest-";

// kept in memory, so it resets when the backend restarts. good enough for one small server.
// the real backstop is a spending limit set at the model and sandbox providers
let windowStart = Date.now();
let guestsInWindow = 0;
const DAY_MS = 24 * 60 * 60 * 1000;

// returns false once today's guests are used up, otherwise counts one more guest
export function takeGuestSlot(now = Date.now()): boolean {
    if (now - windowStart >= DAY_MS) {
        windowStart = now;
        guestsInWindow = 0;
    }
    if (guestsInWindow >= DEMO_LIMITS.guestsPerDay) return false;
    guestsInWindow += 1;
    return true;
}

export function resetGuestSlots() {
    windowStart = Date.now();
    guestsInWindow = 0;
}

// a message for the user when a guest has used up its allowance, otherwise null
export async function demoLimitReached(userId: string, action: "project" | "prompt"): Promise<string | null> {
    const projects = await db.orm.public.Project
        .where({ userid: userId })
        .orderBy((project) => project.createdAt.desc())
        .all();

    if (action === "project") {
        if (projects.length < DEMO_LIMITS.projectsPerGuest) return null;
        return `Demo accounts can create ${DEMO_LIMITS.projectsPerGuest} projects. Sign up to build more.`;
    }

    let prompts = 0;
    for (const project of projects) {
        const runs = await db.orm.public.AgentRun.where({ projectId: project.id }).select("id", "parentRunId").all();
        // tasks of a planned request are part of the same prompt, so only requests count
        prompts += runs.filter((run) => !run.parentRunId).length;
    }
    if (prompts < DEMO_LIMITS.promptsPerGuest) return null;
    return `Demo accounts can send ${DEMO_LIMITS.promptsPerGuest} prompts. Sign up to keep building.`;
}
