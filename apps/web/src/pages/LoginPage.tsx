import React, { useRef, useState } from "react";
import { useAuth } from "../AuthContext.js";
import { StatusGlyph } from "../components/StatusGlyph.js";
import { EyeClosedIcon, EyeIcon } from "../components/icons.js";
import { ApiError, login } from "../lib/registry.js";
import "./LoginPage.css";

interface SignInError {
  title: string;
  detail: string | null;
  /** Which field the error is about, so it can be marked and focused. */
  field: "email" | "password" | null;
}

/**
 * The sign-in screen speaks in operator words only: API codes, hints and fetch
 * failures are translated here instead of going through formatApiError, which
 * is meant for developer-facing surfaces.
 */
function describeSignInError(error: unknown): SignInError {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "AUTH_INVALID_CREDENTIALS":
        return error.message.toLowerCase().includes("disabled")
          ? { title: "This account is turned off", detail: "Ask an administrator to turn it back on.", field: null }
          : { title: "Wrong email or password", detail: null, field: "password" };
      case "AUTH_FIELDS_REQUIRED":
        return { title: "Enter your email and password", detail: null, field: null };
      case "CONNECTION_FAILED":
        return { title: "Can't reach Konductor", detail: "Check that the host is running, then try again.", field: null };
      case "AUTH_THROTTLED":
        return { title: "Too many attempts", detail: error.hint ? error.hint : "Try again in a few minutes.", field: null };
    }
    if (error.status >= 500) return { title: "Konductor hit a problem", detail: "Try again in a moment.", field: null };
    return { title: "Couldn't sign in", detail: error.message, field: null };
  }
  // fetch rejects with a TypeError when the host is down or unreachable.
  return { title: "Can't reach Konductor", detail: "Check that the host is running, then try again.", field: null };
}

export function LoginPage() {
  const { refresh } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SignInError | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  const canSubmit = !busy && email.trim() !== "" && password !== "";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await login(email.trim(), password);
      await refresh();
    } catch (err) {
      const next = describeSignInError(err);
      setError(next);
      if (next.field === "password") {
        setPassword("");
        passwordRef.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  const invalid = error?.field === "password";

  return (
    <main className="login">
      <div className="login__column">
        <div className="login__brand" aria-hidden="true">Konductor</div>
        <form className="login__card" onSubmit={(event) => { void submit(event); }} noValidate>
          <h1 className="login__title">Sign in</h1>

          {error ? (
            <div className="login__alert" role="alert">
              <StatusGlyph kind="blocker" size={12} className="login__alert-glyph" />
              <div>
                <div className="login__alert-title">{error.title}</div>
                {error.detail ? <div className="login__alert-detail">{error.detail}</div> : null}
              </div>
            </div>
          ) : null}

          <div className="k-field">
            <label className="k-label" htmlFor="login-email">Email</label>
            <input
              id="login-email"
              className="k-input login__input"
              type="email"
              inputMode="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              aria-invalid={invalid || undefined}
              value={email}
              onChange={(event) => { setEmail(event.target.value); if (error) setError(null); }}
            />
          </div>

          <div className="k-field">
            <label className="k-label" htmlFor="login-password">Password</label>
            <div className="login__password">
              <input
                id="login-password"
                ref={passwordRef}
                className="k-input login__input"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                aria-invalid={invalid || undefined}
                value={password}
                onChange={(event) => { setPassword(event.target.value); if (error) setError(null); }}
              />
              <button
                type="button"
                className="login__reveal"
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((value) => !value)}
              >
                {showPassword ? <EyeClosedIcon size={16} /> : <EyeIcon size={16} />}
              </button>
            </div>
          </div>

          <button className="k-btn k-btn--primary k-btn--lg k-btn--block login__submit" disabled={!canSubmit} aria-busy={busy}>
            {busy ? <span className="login__spinner" aria-hidden="true" /> : null}
            {busy ? "Signing in" : "Sign in"}
          </button>
        </form>
      </div>
    </main>
  );
}
