import type { ComponentProps, ReactNode } from "react";

// the building blocks of the landing page, adapted from Launch UI (MIT, see LAUNCH_UI_LICENSE.md).
// changed from the original: dark theme only, and no next.js, radix or icon packages

const BUTTON_STYLES = {
  primary: "bg-linear-to-b from-night-text to-night-text/70 text-night shadow-sm hover:from-night-text/80",
  glow: "border border-white/10 border-t-white/30 bg-linear-to-b from-white/10 to-white/5 text-night-text shadow-md hover:from-white/15",
};

export function Button({ variant = "primary", className = "", ...props }: ComponentProps<"button"> & { variant?: keyof typeof BUTTON_STYLES }) {
  return <button type="button" className={`${buttonClass(variant)} ${className}`} {...props} />;
}

export function LinkButton({ variant = "glow", className = "", ...props }: ComponentProps<"a"> & { variant?: keyof typeof BUTTON_STYLES }) {
  return <a className={`${buttonClass(variant)} ${className}`} {...props} />;
}

function buttonClass(variant: keyof typeof BUTTON_STYLES) {
  return `inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-md px-5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-60 ${BUTTON_STYLES[variant]}`;
}

export function Section({ className = "", ...props }: ComponentProps<"section">) {
  return <section className={`border-b border-white/10 px-4 py-16 sm:py-24 md:py-32 ${className}`} {...props} />;
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="mx-auto max-w-[640px] text-center text-3xl leading-tight font-semibold text-balance sm:text-5xl sm:leading-tight">{children}</h2>;
}

// the warm light behind the hero's example and the last call to action
export function Glow({ className = "" }: { className?: string }) {
  return (
    <div aria-hidden className={`pointer-events-none absolute inset-x-0 ${className}`}>
      <div className="absolute left-1/2 h-[256px] w-[60%] -translate-x-1/2 scale-[2.5] rounded-[50%] bg-radial from-brand-deep/50 from-10% to-brand-deep/0 to-60% sm:h-[512px]" />
      <div className="absolute left-1/2 h-[128px] w-[40%] -translate-x-1/2 scale-200 rounded-[50%] bg-radial from-brand/30 from-10% to-brand-deep/0 to-60% sm:h-[256px]" />
    </div>
  );
}

// the dashed lines down both sides of the page
export function LayoutLines() {
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0">
      <div className="mx-auto h-full max-w-[1280px] border-x border-dashed border-white/10" />
    </div>
  );
}

// one line icon, drawn from svg path data
export function Icon({ path }: { path: string }) {
  return (
    <svg viewBox="0 0 24 24" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={path} />
    </svg>
  );
}
