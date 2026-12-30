import { useEffect, useState } from "react";
import { postJson, saveSession, waitForBackend } from "./api";
import type { Account } from "./types";

// an awake backend answers much faster than this, so the message only shows when it was asleep
const WAKING_MESSAGE_DELAY_MS = 1_500;

// shown on the pages. the backend enforces the real limits (DEMO_LIMITS in backend/demo.ts)
export const DEMO_PROJECTS = 2;
export const DEMO_PROMPTS = 6;

// logs in, signs up or starts a demo. the landing page and the login page both use it
export function useLogin(onLogin: (account: Account) => void) {
  const [busy, setBusy] = useState(false);
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState("");

  // start waking the backend while the visitor is still reading or typing. submit waits for
  // it and shows any error, so a failure here can be ignored
  useEffect(() => {
    waitForBackend().catch(() => {});
  }, []);

  // "demo" makes a new guest account on the backend, so it needs no username or password
  const submit = async (action: "login" | "signup" | "demo", credentials: { username?: string; password?: string } = {}) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const wakingTimer = setTimeout(() => setWaking(true), WAKING_MESSAGE_DELAY_MS);
    try {
      // checked again here because the backend can fall asleep while the page is open
      await waitForBackend();
      clearTimeout(wakingTimer);
      setWaking(false);
      const { token, ...account } = await postJson<Account & { token: string }>(`/api/v1/${action}`, credentials);
      saveSession(token, account);
      onLogin(account);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    } finally {
      clearTimeout(wakingTimer);
      setWaking(false);
    }
  };

  return { busy, waking, error, submit };
}
