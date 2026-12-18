import { useEffect } from "react";

import { atom, useSetAtom } from "../app-jotai";
import { CloudSave } from "../data/cloudSave";
import { supabase } from "../supabase/client";

import type { Session, User } from "@supabase/supabase-js";

export type AuthState =
  | { status: "loading" }
  | { status: "signedOut" }
  | { status: "signedIn"; user: User; session: Session };

export const authStateAtom = atom<AuthState>(
  supabase ? { status: "loading" } : { status: "signedOut" },
);

export const authDialogAtom = atom<{
  isOpen: boolean;
  mode: "signIn" | "signUp";
}>({ isOpen: false, mode: "signIn" });

export const toAuthState = (session: Session | null): AuthState =>
  session
    ? { status: "signedIn", user: session.user, session }
    : { status: "signedOut" };

export const getUserDisplayName = (user: User): string => {
  const meta: Record<string, unknown> = user.user_metadata ?? {};
  const fromMeta = meta.full_name ?? meta.name;
  if (typeof fromMeta === "string" && fromMeta.trim()) {
    return fromMeta.trim();
  }
  return user.email?.split("@")[0] ?? "Account";
};

export const getUserAvatarUrl = (user: User): string | null => {
  const url: unknown = user.user_metadata?.avatar_url;
  return typeof url === "string" && url ? url : null;
};

/** Keep `authStateAtom` in sync with Supabase. Mount once at the app root. */
export const useAuthSync = () => {
  const setAuthState = useSetAtom(authStateAtom);

  useEffect(() => {
    if (!supabase) {
      return;
    }
    let cancelled = false;

    supabase.auth.getSession().then(({ data }) => {
      if (!cancelled) {
        setAuthState(toAuthState(data.session));
      }
    });

    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      setAuthState(toAuthState(session));
    });

    return () => {
      cancelled = true;
      data.subscription.unsubscribe();
    };
  }, [setAuthState]);
};

export const signOut = async () => {
  // upload edits still waiting on the debounce while the session is valid
  await CloudSave.saveNow().catch((error) =>
    console.error("Final cloud save before sign-out failed", error),
  );
  if (
    (await CloudSave.hasUnsavedChanges()) &&
    !window.confirm(
      "Some changes haven't reached the cloud yet (you may be offline). Sign out anyway and lose them?",
    )
  ) {
    return;
  }
  await supabase?.auth.signOut();
  // nothing of this account stays readable on a shared computer
  await CloudSave.forgetLocalData();
};
