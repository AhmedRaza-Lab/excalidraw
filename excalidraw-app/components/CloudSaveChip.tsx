import clsx from "clsx";
import { useEffect } from "react";

import type { BinaryFiles } from "@excalidraw/excalidraw/types";

import { useAtomValue } from "../app-jotai";
import { authStateAtom } from "../auth/authState";
import { CloudSave, cloudSaveStatusAtom } from "../data/cloudSave";

import "./CloudSaveChip.scss";

import type { CloudSaveStatus } from "../data/cloudSave";

const LABELS: Record<Exclude<CloudSaveStatus, "idle">, string> = {
  saving: "Saving",
  saved: "Saved",
  offline: "Offline",
  error: "Not saved",
};

const TITLES: Record<Exclude<CloudSaveStatus, "idle">, string> = {
  saving: "Saving to the cloud…",
  saved: "All changes saved to the cloud",
  offline: "You're offline. Changes are kept and will sync when you reconnect.",
  error: "Couldn't save to the cloud. Retrying on your next change.",
};

/** Wire CloudSave to auth + connectivity. Mount once at the app root. */
export const useCloudSave = (getFiles: (() => BinaryFiles) | null) => {
  const authState = useAtomValue(authStateAtom);
  const userId = authState.status === "signedIn" ? authState.user.id : null;

  useEffect(() => {
    if (getFiles) {
      CloudSave.setFilesGetter(getFiles);
    }
  }, [getFiles]);

  useEffect(() => {
    // wait for the auth check to settle so a reload doesn't flash idle
    if (authState.status !== "loading") {
      CloudSave.setUser(userId);
    }
  }, [authState.status, userId]);

  useEffect(() => {
    const onOnline = () => CloudSave.onOnline();
    const onOffline = () => CloudSave.onOffline();
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
};

export const CloudSaveChip = () => {
  const authState = useAtomValue(authStateAtom);
  const status = useAtomValue(cloudSaveStatusAtom);

  if (authState.status !== "signedIn" || status === "idle") {
    return null;
  }

  return (
    <div
      className={clsx("CloudSaveChip", `CloudSaveChip--${status}`)}
      title={TITLES[status]}
      role="status"
      aria-live="polite"
      data-testid="cloud-save-chip"
    >
      <span className="CloudSaveChip__dot" aria-hidden="true" />
      {LABELS[status]}
    </div>
  );
};
