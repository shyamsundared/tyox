import { Type } from "@google/genai";
import type { ToolDefinition } from "../types";

export const BASH_TOOL: ToolDefinition = {
    type: "function",
    name: "Bash_Tool",
    description: "Run a shell command in the current Vite + React + TypeScript project directory. Use this for inspecting files or other focused project tasks; do not replace the project with a standalone HTML page. Do not run the test suite or production build; Tyox runs both once after implementation. Do not run git; Tyox manages version history.",
    parameters: {
        type: Type.OBJECT,
        properties: {
            commands: { type: Type.STRING, description: "The shell command to run." },
        },
        required: ["commands"],
    },
};

export const READ_TOOL: ToolDefinition = {
    type: "function",
    name: "Read_File",
    description: "Read a file from the current Vite + React + TypeScript project. The app UI is normally in src/App.tsx and its styles are in src/index.css.",
    parameters: {
        type: Type.OBJECT,
        properties: {
            path: { type: Type.STRING, description: "Path to the file." },
        },
        required: ["path"],
    },
};

export const WRITE_TOOL: ToolDefinition = {
    type: "function",
    name: "Write_File",
    description: "Write a project file. This workspace is already a Vite + React + TypeScript app: put page UI in src/App.tsx and styles in src/index.css. For each user request, derive a few user-visible acceptance criteria and create or update focused tests for them in src before or alongside the implementation. Use React Testing Library queries and user interactions, preserve existing useful tests, and never weaken or delete a test just to make it pass. Keep package.json, index.html, and src/main.tsx as the app setup unless the user explicitly asks to change the setup.",
    parameters: {
        type: Type.OBJECT,
        properties: {
            path: { type: Type.STRING, description: "Path to the file." },
            content: { type: Type.STRING, description: "Complete file content." },
        },
        required: ["path", "content"],
    },
};

export const QUESTION_TOOL: ToolDefinition = {
    type: "function",
    name: "Qna",
    description: "Ask the user a clarifying question before continuing.",
    parameters: {
        type: Type.OBJECT,
        properties: {
            question: { type: Type.STRING, description: "The question to ask." },
        },
        required: ["question"],
    },
};

export const MAX_PLAN_TASKS = 6;

// offered only at the start of a request, before any file is changed. each task becomes its own
// run with its own budget, checks and saved version, so a large request is built step by step
export const PLAN_TOOL: ToolDefinition = {
    type: "function",
    name: "Create_Plan",
    description: `Split a large request into tasks that are built one after another. Use it only when the request clearly needs several separate changes, for example several pages or several features, and call it before changing any file. Each task must be one self-contained change that leaves the app working and can be tested on its own, listed in build order, between 2 and ${MAX_PLAN_TASKS} tasks. Do not use it for small or single-feature requests; make those changes directly.`,
    parameters: {
        type: Type.OBJECT,
        properties: {
            tasks: {
                type: Type.ARRAY,
                description: "The tasks in build order.",
                items: {
                    type: Type.OBJECT,
                    properties: {
                        title: { type: Type.STRING, description: "A short title shown to the user, like 'Add the shopping cart'." },
                        description: { type: Type.STRING, description: "What to build in this task and how to check it works." },
                    },
                    required: ["title", "description"],
                },
            },
        },
        required: ["tasks"],
    },
};

export const ALL_TOOLS = [BASH_TOOL, READ_TOOL, WRITE_TOOL, QUESTION_TOOL];
