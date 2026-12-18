import { useEffect, useState } from "react";

import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";

import { useAtom } from "../app-jotai";
import { GoogleIcon, LockIcon, MailIcon } from "../components/icons";
import { supabase, SUPABASE_URL } from "../supabase/client";

import { authDialogAtom } from "./authState";

import "./AuthDialog.scss";

import type { FormEvent, ReactNode } from "react";

type AuthMode = "signIn" | "signUp";

const MIN_PASSWORD_LENGTH = 8;

const AuthField = ({
  label,
  type,
  value,
  onChange,
  icon,
  autoComplete,
  autoFocus,
}: {
  label: string;
  type: "email" | "password";
  value: string;
  onChange: (value: string) => void;
  icon: ReactNode;
  autoComplete: string;
  autoFocus?: boolean;
}) => (
  <label className="ExcTextField ExcTextField--fullWidth AuthDialog__field">
    <div className="ExcTextField__label">{label}</div>
    <div className="ExcTextField__input AuthDialog__input">
      {icon}
      <input
        type={type}
        value={value}
        required
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        minLength={type === "password" ? MIN_PASSWORD_LENGTH : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  </label>
);

/** which OAuth providers the project has turned on (public endpoint) */
let providersPromise: Promise<Partial<Record<string, boolean>>> | null = null;
const getEnabledProviders = () => {
  if (!providersPromise && SUPABASE_URL) {
    providersPromise = fetch(`${SUPABASE_URL}/auth/v1/settings`, {
      headers: { apikey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY },
    })
      .then((res) => (res.ok ? res.json() : { external: {} }))
      .then((settings) => settings.external ?? {})
      .catch(() => {
        providersPromise = null;
        return {};
      });
  }
  return (
    providersPromise ?? Promise.resolve<Partial<Record<string, boolean>>>({})
  );
};

const getRedirectUrl = () =>
  `${window.location.origin}${window.location.pathname}`;

export const AuthDialog = () => {
  const [{ isOpen, mode }, setDialog] = useAtom(authDialogAtom);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [googleEnabled, setGoogleEnabled] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let cancelled = false;
    getEnabledProviders().then((providers) => {
      if (!cancelled) {
        setGoogleEnabled(!!providers.google);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen || !supabase) {
    return null;
  }
  const client = supabase;

  const close = () => {
    setDialog({ isOpen: false, mode });
    setError(null);
    setNotice(null);
    setPassword("");
  };

  const switchMode = (next: AuthMode) => {
    setDialog({ isOpen: true, mode: next });
    setError(null);
    setNotice(null);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) {
      return;
    }
    if (!email || password.length < MIN_PASSWORD_LENGTH) {
      setError(
        `Enter your email and a password of at least ${MIN_PASSWORD_LENGTH} characters.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === "signIn") {
        const { error } = await client.auth.signInWithPassword({
          email,
          password,
        });
        if (error) {
          throw error;
        }
        close();
      } else {
        const { data, error } = await client.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: getRedirectUrl() },
        });
        if (error) {
          throw error;
        }
        if (data.session) {
          close();
        } else {
          setNotice(
            "Check your inbox to confirm your email, then sign in here.",
          );
          setDialog({ isOpen: true, mode: "signIn" });
        }
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const signInWithGoogle = async () => {
    setError(null);
    const { error } = await client.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: getRedirectUrl() },
    });
    if (error) {
      setError(error.message);
    }
  };

  const isSignIn = mode === "signIn";

  return (
    <Dialog
      size="small"
      onCloseRequest={close}
      title={isSignIn ? "Sign in to Drawlio" : "Create your Drawlio account"}
      className="AuthDialog"
      // the email field focuses itself; the dialog would pick the first button
      autofocus={false}
    >
      <p className="AuthDialog__lead">
        Save your drawings to the cloud and open them anywhere.
      </p>

      {googleEnabled && (
        <>
          <FilledButton
            variant="outlined"
            color="muted"
            size="large"
            fullWidth
            icon={GoogleIcon}
            label="Continue with Google"
            className="AuthDialog__google"
            onClick={signInWithGoogle}
          />

          <div className="AuthDialog__divider">
            <span>or</span>
          </div>
        </>
      )}

      <form className="AuthDialog__form" onSubmit={submit} noValidate>
        <AuthField
          label="Email"
          type="email"
          value={email}
          onChange={setEmail}
          icon={MailIcon}
          autoComplete="email"
          autoFocus
        />
        <AuthField
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          icon={LockIcon}
          autoComplete={isSignIn ? "current-password" : "new-password"}
        />

        {error && (
          <div className="AuthDialog__message AuthDialog__message--error">
            {error}
          </div>
        )}
        {notice && <div className="AuthDialog__message">{notice}</div>}

        {/* lets Enter submit the form; FilledButton has no type="submit" */}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        <FilledButton
          size="large"
          fullWidth
          status={busy ? "loading" : null}
          label={isSignIn ? "Sign in" : "Sign up"}
          onClick={() => submit()}
        />
      </form>

      <div className="AuthDialog__switch">
        {isSignIn ? "New to Drawlio?" : "Already have an account?"}{" "}
        <button
          type="button"
          className="AuthDialog__link"
          onClick={() => switchMode(isSignIn ? "signUp" : "signIn")}
        >
          {isSignIn ? "Create an account" : "Sign in"}
        </button>
      </div>
    </Dialog>
  );
};
