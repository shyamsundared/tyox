import { DEMO_PROJECTS, DEMO_PROMPTS } from "../../useLogin";

// the words on the landing page. keep every claim true of the app as it is now

export const GITHUB_URL = "https://github.com/shyamsundared/tyox";

export const BUILT_WITH = ["React", "Bun", "PostgreSQL", "Redis", "Gemini", "E2B", "Playwright"];

export const STEPS = [
  { title: "Describe it", body: "Say what you want in plain words. If something important is unclear, the agent can ask you first." },
  { title: "The agent builds it", body: "Gemini reads files, writes code and runs commands inside your project's own sandbox." },
  { title: "It checks the result", body: "The app has to pass its tests, a production build and a real browser check." },
  { title: "You get a live preview", body: "Use the app, read its code, and send another prompt to change it." },
];

export const FEATURES = [
  { title: "Isolated sandboxes", body: "Generated code runs in an E2B sandbox, never on the server.", icon: "M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6l-8-3Zm-3 9 2 2 4-4" },
  { title: "Fixes its mistakes", body: "If a check fails, the agent gets the errors and one attempt to repair the app.", icon: "M3 12a9 9 0 0 1 15-6.7L21 8m0-5v5h-5M21 12a9 9 0 0 1-15 6.7L3 16m0 5v-5h5" },
  { title: "Survives a crash", body: "A run is saved after every step, so another worker can continue it.", icon: "M13 3 5 14h6l-1 7 9-11h-6l0-7Z" },
  { title: "Plans big requests", body: "A large request is split into tasks, each with its own checks.", icon: "M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2M11 6h9M11 12h9M11 18h9" },
  { title: "Live progress", body: "Follow each step as it happens. If the connection drops, it picks up where it left off.", icon: "M3 12h4l3-8 4 16 3-8h4" },
  { title: "Asks before guessing", body: "The agent can stop to ask a question and continue when you answer.", icon: "M4 5h16v11H9l-5 4V5Zm5 5h6" },
  { title: "Versions in git", body: "Code that passes its checks is committed, so each working version is kept.", icon: "M6 8v8M6 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm0 0a6 6 0 0 1-6 6H8" },
  { title: "Read the code", body: "Browse the generated files next to the preview.", icon: "m8 7-5 5 5 5M16 7l5 5-5 5" },
];

export const QUESTIONS = [
  { question: "Do I need an account?", answer: `No. The demo gives you a guest account with ${DEMO_PROJECTS} projects and ${DEMO_PROMPTS} prompts, and it lasts 24 hours. Create an account if you want to keep your projects.` },
  { question: "What can it build?", answer: "React apps that run in the browser: landing pages, calculators, trackers, forms and small tools. It doesn't build a server or a database for your app." },
  { question: "What happens if the app fails its checks?", answer: "The agent gets the errors and one attempt to repair the app. If it still fails, Tyox tells you instead of calling it done." },
  { question: "Where does the generated code run?", answer: "In an E2B sandbox that belongs to your project. It never runs on the Tyox server." },
  { question: "Can I see how Tyox works?", answer: "Yes. The source code and an architecture diagram are on GitHub." },
];
