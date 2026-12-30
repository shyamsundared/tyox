import { useEffect, useState } from "react";
import { getSavedAccount } from "./api";
import { LandingPage } from "./components/landing/LandingPage";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import type { Account } from "./types";

const LOGIN_PATH = "/login";

export function App() {
  const [account, setAccount] = useState<Account | null>(getSavedAccount);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [path, setPath] = useState(window.location.pathname);

  // keeps the page in step with the browser's back and forward buttons
  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // there are only two pages to switch between, so this doesn't need a router library
  const goTo = (nextPath: string) => {
    window.history.pushState(null, "", nextPath);
    window.scrollTo(0, 0);
    setPath(nextPath);
  };

  const handleLogin = (user: Account) => {
    setSessionExpired(false);
    setAccount(user);
    goTo("/");
  };

  if (account) {
    return <Workspace account={account} onSignOut={(expired) => {
      setSessionExpired(expired);
      setAccount(null);
      // someone whose session ran out wants to sign in again, not read the landing page
      if (expired) goTo(LOGIN_PATH);
    }} />;
  }

  if (path === LOGIN_PATH) {
    return <LoginPage
      notice={sessionExpired ? "Your session expired. Please sign in again." : ""}
      onLogin={handleLogin}
      onBack={() => goTo("/")}
    />;
  }

  return <LandingPage onLogin={handleLogin} onSignIn={() => goTo(LOGIN_PATH)} />;
}
