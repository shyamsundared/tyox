import { useEffect, useState, type ReactNode } from "react";

// a looping, scripted replay of a real tyox run: the prompt types itself, the agent's progress
// messages (the same ones the workspace shows) stream in, and the preview builds itself.
// it's only an animation: nothing here talks to the server, and the steps run faster than real ones

type Step = { text: string; ms: number };
type Script = { slug: string; prompt: string; steps: Step[]; preview: () => ReactNode };

const SCRIPTS: Script[] = [
  {
    slug: "habit-tracker",
    prompt: "Build a habit tracker with weekly streaks",
    steps: [
      { text: "Planning the requested page", ms: 900 },
      { text: "Updating src/App.tsx", ms: 800 },
      { text: "Updating src/App.test.tsx", ms: 650 },
      { text: "Running project tests", ms: 900 },
      { text: "Building the project", ms: 750 },
      { text: "Checking the app in Chromium", ms: 950 },
    ],
    preview: () => <HabitPreview />,
  },
  {
    slug: "pricing",
    prompt: "A pricing page with Starter, Pro and Business plans",
    steps: [
      { text: "Planning the requested page", ms: 850 },
      { text: "Updating src/App.tsx", ms: 900 },
      { text: "Updating src/index.css", ms: 600 },
      { text: "Running project tests", ms: 850 },
      { text: "Building the project", ms: 700 },
      { text: "Checking the app in Chromium", ms: 900 },
    ],
    preview: () => <PricingPreview />,
  },
  {
    slug: "tip-calculator",
    prompt: "A tip calculator that shows the tip and the total",
    steps: [
      { text: "Planning the requested page", ms: 800 },
      { text: "Updating src/App.tsx", ms: 850 },
      { text: "Updating src/App.test.tsx", ms: 650 },
      { text: "Running project tests", ms: 900 },
      { text: "Building the project", ms: 700 },
      { text: "Checking the app in Chromium", ms: 900 },
    ],
    preview: () => <TipPreview />,
  },
];

type DemoState = { script: number; typed: number; done: number; running: boolean; preview: boolean };

const TYPE_MS = 28;
const HOLD_PREVIEW_MS = 5200;

export function HeroDemo() {
  const [state, setState] = useState<DemoState>({ script: 0, typed: 0, done: 0, running: false, preview: false });

  useEffect(() => {
    // people who asked for less motion get the finished state, without the loop
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const first = SCRIPTS[0]!;
      setState({ script: 0, typed: first.prompt.length, done: first.steps.length, running: false, preview: true });
      return;
    }

    let cancelled = false;
    // rejects once the component unmounts, which ends the loop below
    const wait = (ms: number) => new Promise<void>((resolve, reject) => {
      setTimeout(() => (cancelled ? reject(new Error("stopped")) : resolve()), ms);
    });

    const play = async () => {
      for (let index = 0; ; index = (index + 1) % SCRIPTS.length) {
        const script = SCRIPTS[index]!;
        setState({ script: index, typed: 0, done: 0, running: false, preview: false });
        await wait(600);
        for (let typed = 1; typed <= script.prompt.length; typed++) {
          setState((current) => ({ ...current, typed }));
          await wait(TYPE_MS);
        }
        await wait(450);
        setState((current) => ({ ...current, running: true }));
        for (let step = 0; step < script.steps.length; step++) {
          await wait(script.steps[step]!.ms);
          setState((current) => ({ ...current, done: step + 1 }));
        }
        setState((current) => ({ ...current, running: false, preview: true }));
        await wait(HOLD_PREVIEW_MS);
      }
    };
    play().catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const script = SCRIPTS[state.script]!;
  const typing = state.typed < script.prompt.length;
  const visibleSteps = script.steps.slice(0, state.running ? state.done + 1 : state.done);

  return (
    <div className="w-full text-left text-ink" role="img" aria-label="Example of a Tyox run: a prompt is typed, the agent writes and checks the code, and a live preview appears">
      <div className="overflow-hidden rounded-xl bg-offwhite" aria-hidden>
        <div className="flex items-center gap-3 border-b border-line bg-cream/70 px-4 py-3">
          <div className="flex gap-1.5" aria-hidden>
            <span className="size-3 rounded-full bg-[#ff5f57]" />
            <span className="size-3 rounded-full bg-[#febc2e]" />
            <span className="size-3 rounded-full bg-[#28c840]" />
          </div>
          <div className="mx-auto truncate rounded-md bg-offwhite px-3 py-1 font-mono text-xs text-muted">
            tyox / {script.slug}
          </div>
          <div className="w-12" aria-hidden />
        </div>

        <div className="grid md:grid-cols-2">
          {/* chat side */}
          <div className="flex h-[380px] flex-col gap-3 border-b border-line p-4 md:border-r md:border-b-0" aria-hidden>
            <div className="ml-auto max-w-[90%] rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-sm text-offwhite">
              {script.prompt.slice(0, state.typed)}
              {typing && <span className="ml-0.5 inline-block h-4 w-0.5 translate-y-0.5 bg-offwhite animate-blink" />}
            </div>

            <ul className="flex flex-col gap-2 text-[13px]">
              {visibleSteps.map((step, index) => {
                const finished = index < state.done;
                return (
                  <li key={`${state.script}-${step.text}`} className="flex min-w-0 items-center gap-2.5 animate-pop-in">
                    {finished ? <CheckIcon /> : <Spinner />}
                    <span className={`truncate ${finished ? "text-ink" : "text-muted"}`}>{step.text}</span>
                  </li>
                );
              })}
            </ul>

            {state.preview && (
              <div className="mt-auto flex items-center gap-2 whitespace-nowrap rounded-xl border border-lagoon/25 bg-lagoon/5 px-3 py-2 text-xs text-lagoon animate-pop-in">
                <span className="size-2 shrink-0 rounded-full bg-lagoon animate-pulse-ring" />
                <span className="truncate">All checks passed, version saved</span>
              </div>
            )}
          </div>

          {/* preview side */}
          <div className="flex h-[380px] flex-col bg-cream/40">
            <div className="flex items-center justify-between px-4 pt-3 text-xs text-muted">
              <span>Preview</span>
              {state.preview ? (
                <span className="flex items-center gap-1.5 text-lagoon"><span className="size-1.5 rounded-full bg-lagoon" />Live</span>
              ) : state.running ? (
                <span>Building…</span>
              ) : null}
            </div>
            <div className="flex-1 p-4">
              {state.preview ? (
                <div key={state.script} className="h-full rounded-xl border border-line bg-white p-4 shadow-sm animate-pop-in">
                  {script.preview()}
                </div>
              ) : (
                <Skeleton active={state.running} />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Skeleton({ active }: { active: boolean }) {
  return (
    <div className={`flex h-full flex-col gap-3 rounded-xl border border-dashed border-line p-4 transition-opacity ${active ? "opacity-100" : "opacity-40"}`}>
      <div className={`h-4 w-1/2 rounded bg-line ${active ? "animate-pulse" : ""}`} />
      <div className={`h-3 w-3/4 rounded bg-line ${active ? "animate-pulse" : ""}`} />
      <div className="mt-2 grid flex-1 grid-cols-3 gap-2">
        {[0, 1, 2].map((item) => <div key={item} className={`rounded-lg bg-line/70 ${active ? "animate-pulse" : ""}`} style={{ animationDelay: `${item * 150}ms` }} />)}
      </div>
    </div>
  );
}

function Spinner() {
  return <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-ember" />;
}

function CheckIcon() {
  return (
    <span className="grid size-4 shrink-0 place-items-center rounded-full bg-lagoon text-white">
      <svg viewBox="0 0 12 12" className="size-2.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 6.2 5 8.5l4.5-5" />
      </svg>
    </span>
  );
}

// ---- the three little apps the demo "builds" ----

// each row appears a moment after the one before, so the app looks like it's assembling
const stagger = (index: number) => ({ animationDelay: `${120 + index * 90}ms` });

function HabitPreview() {
  const habits = [
    { name: "Read", days: [1, 1, 1, 0, 1, 1, 1], streak: 12 },
    { name: "Run 5k", days: [1, 0, 1, 1, 0, 1, 1], streak: 2 },
    { name: "Water", days: [1, 1, 1, 1, 1, 1, 0], streak: 6 },
    { name: "Journal", days: [0, 1, 1, 0, 1, 1, 1], streak: 3 },
  ];
  return (
    <div className="flex h-full flex-col gap-2.5 text-[13px]">
      <div className="flex items-baseline justify-between animate-fade-up">
        <h3 className="font-semibold text-ink">This week</h3>
        <span className="rounded-full bg-sun/20 px-2 py-0.5 text-[11px] font-medium text-[#9a5b00]">12 day streak</span>
      </div>
      {habits.map((habit, index) => (
        <div key={habit.name} className="flex items-center justify-between gap-2 rounded-lg border border-line px-2.5 py-2 animate-fade-up" style={stagger(index)}>
          <span className="truncate text-ink">{habit.name}</span>
          <span className="flex gap-1">
            {habit.days.map((done, day) => (
              <span key={day} className={`size-3 rounded-full ${done ? "bg-lagoon" : "bg-line"}`} />
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}

function PricingPreview() {
  const plans = [
    { name: "Starter", price: 9, lines: ["1 project", "Email support"] },
    { name: "Pro", price: 29, lines: ["10 projects", "Priority support"], featured: true },
    { name: "Business", price: 99, lines: ["Unlimited", "SSO"] },
  ];
  return (
    <div className="grid h-full grid-cols-3 gap-2 text-[12px]">
      {plans.map((plan, index) => (
        <div
          key={plan.name}
          className={`flex flex-col gap-1.5 rounded-lg border p-2.5 animate-fade-up ${plan.featured ? "border-ember bg-ember/5" : "border-line"}`}
          style={stagger(index)}
        >
          <span className="font-medium text-ink">{plan.name}</span>
          <span className="text-lg font-bold text-ink">${plan.price}<span className="text-[10px] font-normal text-muted">/mo</span></span>
          {plan.lines.map((line) => <span key={line} className="text-muted">{line}</span>)}
          <span className={`mt-auto rounded-md py-1 text-center text-[11px] font-medium ${plan.featured ? "bg-ember text-white" : "bg-ink text-offwhite"}`}>
            Choose plan
          </span>
        </div>
      ))}
    </div>
  );
}

function TipPreview() {
  return (
    <div className="flex h-full flex-col gap-3 text-[13px]">
      <div className="animate-fade-up">
        <span className="text-[11px] text-muted">Bill amount</span>
        <div className="mt-1 rounded-lg border border-line px-3 py-2 font-medium text-ink">$84.00</div>
      </div>
      <div className="grid grid-cols-3 gap-2 animate-fade-up" style={stagger(1)}>
        {["10%", "15%", "20%"].map((tip) => (
          <span key={tip} className={`rounded-lg py-1.5 text-center font-medium ${tip === "15%" ? "bg-ink text-offwhite" : "border border-line text-ink"}`}>{tip}</span>
        ))}
      </div>
      <div className="mt-auto grid grid-cols-2 gap-2 animate-fade-up" style={stagger(2)}>
        <div className="rounded-lg bg-cream p-2.5">
          <span className="text-[11px] text-muted">Tip</span>
          <div className="text-lg font-bold text-ink">$12.60</div>
        </div>
        <div className="rounded-lg bg-lagoon/10 p-2.5">
          <span className="text-[11px] text-lagoon">Total</span>
          <div className="text-lg font-bold text-lagoon">$96.60</div>
        </div>
      </div>
    </div>
  );
}
