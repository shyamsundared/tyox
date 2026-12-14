import { GoogleGenAI } from "@google/genai";

export const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";

// folder inside the e2b sandbox where the generated app lives
export const PROJECT_ROOT = "/tmp/tyox-project";

export const RUN_TIMEOUT_MS = 5 * 60 * 1000;

// carries the live events of each run. see agent/runs/events.ts
export const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

// files that are never versioned, saved to s3 or shown in the code viewer. node_modules and
// build output can be rebuilt, and .env files should never leave the sandbox.
// git (.git/info/exclude) and the s3 tarball both use this list, so they always agree
export const IGNORED_PATTERNS = [
    "node_modules",
    "dist",
    ".vite",
    "coverage",
    "test-results",
    "playwright-report",
    ".env",
    ".env.*",
    "*.log",
];
