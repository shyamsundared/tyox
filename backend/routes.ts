import { Router } from "express";
import { demoLogin, login, signup } from "./controllers/auth";
import { answerQuestion, getConversationHistory, sendMessage, watchRun } from "./controllers/conversations";
import { listFiles, readFile } from "./controllers/files";
import { createProject, listUserProjects } from "./controllers/projects";
import { authenticate } from "./middleware/authmiddleware";

const routes = Router();

routes.post("/signup", signup);
routes.post("/login", login);
routes.post("/demo", demoLogin);

routes.use(authenticate);
routes.post("/projects", createProject);
routes.get("/users/:userid/projects", listUserProjects);
routes.get("/projects/:projectid/conversations", getConversationHistory);
routes.get("/projects/:projectid/files", listFiles);
routes.get("/projects/:projectid/files/content", readFile);
routes.get("/projects/:projectid/runs/:runid/events", watchRun);
routes.post("/:projectid", sendMessage);
routes.post("/:projectid/answer", answerQuestion);

export { routes };
