import type { Account } from "../../types";
import { DEMO_PROJECTS, DEMO_PROMPTS, useLogin } from "../../useLogin";
import { BUILT_WITH, FEATURES, GITHUB_URL, QUESTIONS, STEPS } from "./content";
import { HeroDemo } from "./HeroDemo";
import { Button, Glow, Icon, LayoutLines, LinkButton, Section, SectionTitle } from "./ui";

// the layout follows Launch UI (MIT, see LAUNCH_UI_LICENSE.md). the words are in content.ts

type Props = {
  onLogin: (account: Account) => void;
  onSignIn: () => void;
};

export function LandingPage({ onLogin, onSignIn }: Props) {
  const { busy, waking, error, submit } = useLogin(onLogin);
  const startDemo = () => void submit("demo");
  const demoLabel = busy ? "Starting..." : "Try the demo";

  return (
    <div className="landing min-h-screen overflow-x-clip bg-night text-night-text">
      <LayoutLines />

      <header className="sticky top-0 z-30 border-b border-white/5 bg-night/70 px-4 backdrop-blur-lg">
        <nav className="mx-auto flex max-w-[1280px] items-center justify-between py-3 sm:px-4">
          <div className="flex items-center gap-8">
            <a href="#top" className="text-xl font-bold tracking-tight">tyox</a>
            <div className="hidden items-center gap-6 text-sm text-night-muted md:flex">
              <a href="#how" className="hover:text-night-text">How it works</a>
              <a href="#features" className="hover:text-night-text">Features</a>
              <a href="#questions" className="hover:text-night-text">Questions</a>
            </div>
          </div>
          <div className="flex items-center gap-4">
            <button type="button" onClick={onSignIn} className="px-1 py-2 text-sm hover:text-brand">Sign in</button>
            <Button onClick={startDemo} disabled={busy}>{demoLabel}</Button>
          </div>
        </nav>
      </header>

      <main id="top">
        <Section className="overflow-hidden pt-16 sm:pt-20 md:pt-24">
          <div className="mx-auto flex max-w-[1280px] flex-col items-center gap-6 text-center sm:gap-8">
            <a href={GITHUB_URL} className="relative z-10 inline-flex animate-appear items-center gap-2 rounded-full border border-white/20 px-3 py-1 text-xs font-semibold">
              <span className="text-night-muted">Open on GitHub</span> See the code →
            </a>
            <h1 className="relative z-10 animate-appear bg-linear-to-r from-night-text to-night-muted bg-clip-text pb-1 text-4xl leading-tight font-semibold text-balance text-transparent sm:text-6xl sm:leading-tight md:text-7xl md:leading-tight">
              Describe an app.<br />Watch it get built.
            </h1>
            <p className="relative z-10 max-w-[680px] animate-appear font-medium text-balance text-night-muted [animation-delay:100ms] sm:text-xl">
              Tyox is an AI agent that writes a React app in a sandbox, tests it, opens it in a real browser, and gives you a live preview.
            </p>
            <div className="relative z-10 flex animate-appear flex-col items-center gap-3 [animation-delay:300ms]">
              <div className="flex flex-wrap justify-center gap-4">
                <Button onClick={startDemo} disabled={busy}>{demoLabel}</Button>
                <LinkButton href={GITHUB_URL}>GitHub</LinkButton>
              </div>
              <p className="text-xs text-night-muted">No signup. {DEMO_PROJECTS} projects and {DEMO_PROMPTS} prompts.</p>
            </div>

            <div className="relative w-full max-w-[1040px] pt-8 sm:pt-12">
              <Glow className="top-0 animate-appear-zoom [animation-delay:700ms]" />
              <div className="relative z-10 animate-appear rounded-2xl bg-white/10 p-2 shadow-2xl [animation-delay:500ms]">
                <HeroDemo />
              </div>
              <p className="relative z-10 mt-3 text-xs text-night-muted">An example run, sped up.</p>
            </div>
          </div>
        </Section>

        <Section className="py-10 sm:py-12 md:py-14">
          <h2 className="text-center text-sm font-semibold text-night-muted">Built with</h2>
          <ul className="mx-auto mt-5 flex max-w-[900px] flex-wrap justify-center gap-x-10 gap-y-4 text-lg font-medium">
            {BUILT_WITH.map((name) => <li key={name}>{name}</li>)}
          </ul>
        </Section>

        <Section id="how" className="scroll-mt-14">
          <SectionTitle>From a sentence to a working app</SectionTitle>
          <ol className="mx-auto mt-12 grid max-w-[1200px] gap-4 sm:mt-16 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((step, index) => (
              <li key={step.title} className="rounded-xl border border-white/10 border-t-white/20 bg-linear-to-b from-white/5 to-transparent p-6">
                <span className="text-4xl font-medium text-brand">{index + 1}</span>
                <h3 className="mt-5 font-semibold">{step.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-night-muted">{step.body}</p>
              </li>
            ))}
          </ol>
        </Section>

        <Section id="features" className="scroll-mt-14">
          <SectionTitle>It checks its work before you see it</SectionTitle>
          <ul className="mx-auto mt-12 grid max-w-[1200px] gap-x-4 gap-y-6 sm:mt-16 sm:grid-cols-2 sm:gap-y-10 lg:grid-cols-4">
            {FEATURES.map((feature) => (
              <li key={feature.title} className="p-4">
                <h3 className="flex items-center gap-2 font-semibold tracking-tight"><Icon path={feature.icon} />{feature.title}</h3>
                <p className="mt-3 max-w-[280px] text-sm leading-relaxed text-night-muted">{feature.body}</p>
              </li>
            ))}
          </ul>
        </Section>

        <Section id="questions" className="scroll-mt-14">
          <SectionTitle>Questions</SectionTitle>
          <div className="mx-auto mt-10 max-w-[800px]">
            {/* details opens and closes by itself, so this needs no accordion library */}
            {QUESTIONS.map((item) => (
              <details key={item.question} className="group border-b border-white/15">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium hover:underline [&::-webkit-details-marker]:hidden">
                  {item.question}
                  <span aria-hidden className="text-xl text-night-muted transition-transform group-open:rotate-45">+</span>
                </summary>
                <p className="pb-4 text-sm leading-relaxed text-night-muted">{item.answer}</p>
              </details>
            ))}
          </div>
        </Section>

        <Section className="relative overflow-hidden text-center">
          <Glow className="top-1/2" />
          <div className="relative z-10 flex flex-col items-center gap-8">
            <SectionTitle>What will you build?</SectionTitle>
            <Button onClick={startDemo} disabled={busy}>{demoLabel}</Button>
          </div>
        </Section>
      </main>

      <footer className="relative mx-auto flex max-w-[1280px] flex-col items-center justify-between gap-3 px-4 py-8 text-sm text-night-muted sm:flex-row sm:px-8">
        <span className="font-semibold text-night-text">tyox</span>
        <a href={GITHUB_URL} className="hover:text-night-text">GitHub</a>
      </footer>

      {/* fixed to the screen, because the demo can be started from the top, middle or bottom */}
      {(waking || error) && (
        <p role={error ? "alert" : "status"} className={`fixed inset-x-4 bottom-4 z-40 mx-auto max-w-md rounded-lg px-4 py-3 text-center text-sm shadow-2xl ${error ? "bg-red-50 text-red-700" : "bg-offwhite text-ink"}`}>
          {error || "Waking up the server. This can take up to a minute..."}
        </p>
      )}
    </div>
  );
}
