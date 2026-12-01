import axios from "axios";
import type { Request, Response } from "express";
import type { FileContentResponse, ProjectFilesResponse } from "../../shared/project-files";
import { getFromAgent } from "../agent-client";
import { filePathSchema } from "../schemas";
import { findUserProject } from "./projects";

// the browser can't reach the agent, so the backend checks ownership and passes the request on

export async function listFiles(req: Request<{ projectid: string }>, res: Response) {
    try {
        const project = await findUserProject(req.params.projectid, req.userId);
        if (!project) {
            res.status(404).json({ error: "project not found" });
            return;
        }
        res.json(await getFromAgent<ProjectFilesResponse>(`projects/${project.id}/files`));
    } catch (error) {
        sendAgentError(res, error, "could not load the project files");
    }
}

export async function readFile(req: Request<{ projectid: string }>, res: Response) {
    const result = filePathSchema.safeParse(req.query.path);
    if (!result.success) {
        res.status(400).json({ error: result.error.issues.map((issue) => issue.message).join(". ") });
        return;
    }

    try {
        const project = await findUserProject(req.params.projectid, req.userId);
        if (!project) {
            res.status(404).json({ error: "project not found" });
            return;
        }
        res.json(await getFromAgent<FileContentResponse>(`projects/${project.id}/files/content`, { path: result.data }));
    } catch (error) {
        sendAgentError(res, error, "could not read the file");
    }
}

// a bad path or a missing file is the user's problem, so pass those through.
// anything else is our problem and gets a generic message
function sendAgentError(res: Response, error: unknown, fallback: string) {
    if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === 400 || status === 404) {
            res.status(status).json({ error: error.response?.data?.error ?? fallback });
            return;
        }
    }
    console.error(`${fallback}:`, error instanceof Error ? error.message : error);
    res.status(502).json({ error: fallback });
}
