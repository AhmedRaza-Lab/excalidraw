// Drawlio cloud save: debounced autosave of the current scene to Supabase,
// with an IndexedDB-backed outbox so edits made offline sync once back online.
//
// Storage layout: drawings row `id` = drawing id; image files go to
// `drawing-files/{user_id}/{drawing_id}/{file_id}`.

import { createStore, del, get, set } from "idb-keyval";

import {
  getNonDeletedElements,
  hashElementsVersion,
  isInitializedImageElement,
} from "@excalidraw/element";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom } from "../app-jotai";
import { STORAGE_BUCKETS, supabase } from "../supabase/client";

import type { Json } from "../supabase/database.types";

export const CLOUD_SAVE_DEBOUNCE_MS = 1500;

export type CloudSaveStatus = "idle" | "saving" | "saved" | "offline" | "error";

export const cloudSaveStatusAtom = atom<CloudSaveStatus>("idle");

type PendingSave = {
  userId: string;
  drawingId: string;
  title: string;
  scene: Json;
  signature: string;
  fileIds: FileId[];
};

type DrawingMeta = {
  /** signature of the last scene the server acknowledged */
  savedSignature: string | null;
  uploadedFileIds: FileId[];
};

const store = createStore("drawlio-cloud-db", "drawlio-cloud-store");
const pendingKey = (userId: string) => `pending:${userId}`;
const metaKey = (drawingId: string) => `meta:${drawingId}`;
const currentDrawingKey = (userId: string) =>
  `drawlio-current-drawing:${userId}`;

const isNetworkError = (error: unknown) => {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return true;
  }
  const message =
    (error as { message?: string } | null)?.message ?? String(error);
  return /failed to fetch|fetch failed|networkerror|network request failed|load failed/i.test(
    message,
  );
};

const dataURLToBlob = async (dataURL: string) => (await fetch(dataURL)).blob();

/** what decides whether the scene "changed" for cloud purposes */
const getSignature = (
  elements: readonly ExcalidrawElement[],
  appState: AppState,
) =>
  `${hashElementsVersion(elements)}:${appState.viewBackgroundColor}:${
    appState.name ?? ""
  }`;

const getReferencedFileIds = (elements: readonly ExcalidrawElement[]) => {
  const ids = new Set<FileId>();
  for (const element of elements) {
    if (isInitializedImageElement(element)) {
      ids.add(element.fileId);
    }
  }
  return [...ids];
};

class CloudSaveManager {
  private userId: string | null = null;
  private drawingId: string | null = null;
  private meta: DrawingMeta = { savedSignature: null, uploadedFileIds: [] };
  /** signature of the latest scene handed to us (saved or queued) */
  private lastSeenSignature: string | null = null;
  private timer: number | null = null;
  private latest: {
    elements: readonly ExcalidrawElement[];
    appState: AppState;
  } | null = null;
  private inFlight: Promise<void> | null = null;
  private getFiles: () => BinaryFiles = () => ({});
  private ready: Promise<void> = Promise.resolve();

  private setStatus(status: CloudSaveStatus) {
    appJotaiStore.set(cloudSaveStatusAtom, status);
  }

  /** files are read lazily so offline flushes after reload still find them */
  setFilesGetter(getFiles: () => BinaryFiles) {
    this.getFiles = getFiles;
  }

  /** call on sign-in / sign-out */
  setUser(userId: string | null) {
    if (userId === this.userId) {
      return;
    }
    this.cancelTimer();
    this.userId = userId;
    this.drawingId = null;
    this.lastSeenSignature = null;
    this.latest = null;
    this.meta = { savedSignature: null, uploadedFileIds: [] };

    if (!userId) {
      this.setStatus("idle");
      this.ready = Promise.resolve();
      return;
    }

    this.drawingId = localStorage.getItem(currentDrawingKey(userId));
    this.ready = (async () => {
      if (this.drawingId) {
        this.meta = (await get<DrawingMeta>(
          metaKey(this.drawingId),
          store,
        )) ?? { savedSignature: null, uploadedFileIds: [] };
        this.lastSeenSignature = this.meta.savedSignature;
      }
      const pending = await get<PendingSave>(pendingKey(userId), store);
      if (pending) {
        this.lastSeenSignature = pending.signature;
        this.setStatus(navigator.onLine ? "saving" : "offline");
        void this.flush();
      } else {
        this.setStatus(
          !navigator.onLine ? "offline" : this.drawingId ? "saved" : "idle",
        );
      }
    })();
  }

  /** hot path: called from Excalidraw's onChange */
  onSceneChange(elements: readonly ExcalidrawElement[], appState: AppState) {
    if (!this.userId || !supabase) {
      return;
    }
    const signature = getSignature(elements, appState);
    if (signature === this.lastSeenSignature) {
      return;
    }
    // don't create a cloud drawing for an empty canvas
    if (!this.drawingId && !getNonDeletedElements(elements).length) {
      return;
    }
    this.lastSeenSignature = signature;
    this.latest = { elements, appState };
    this.setStatus(navigator.onLine ? "saving" : "offline");
    this.cancelTimer();
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.enqueueAndFlush();
    }, CLOUD_SAVE_DEBOUNCE_MS);
  }

  /** save immediately whatever is waiting on the debounce (e.g. on unload) */
  flushNow() {
    if (this.timer !== null) {
      this.cancelTimer();
      void this.enqueueAndFlush();
    }
  }

  private cancelTimer() {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async enqueueAndFlush() {
    await this.ready;
    const userId = this.userId;
    const latest = this.latest;
    if (!userId || !latest) {
      return;
    }
    this.latest = null;

    if (!this.drawingId) {
      this.drawingId = crypto.randomUUID();
      localStorage.setItem(currentDrawingKey(userId), this.drawingId);
      this.meta = { savedSignature: null, uploadedFileIds: [] };
    }

    const nonDeleted = getNonDeletedElements(latest.elements);
    const scene = JSON.parse(
      serializeAsJSON(nonDeleted, latest.appState, {}, "database"),
    ) as Json;

    const pending: PendingSave = {
      userId,
      drawingId: this.drawingId,
      title: latest.appState.name?.trim() || "Untitled",
      scene,
      signature: getSignature(latest.elements, latest.appState),
      fileIds: getReferencedFileIds(nonDeleted),
    };
    // the outbox holds only the newest scene: older unsent ones are superseded
    await set(pendingKey(userId), pending, store);
    await this.flush();
  }

  /** push the outbox to Supabase; safe to call any time */
  async flush(): Promise<void> {
    if (this.inFlight) {
      // run again after the current request so newer edits aren't lost
      await this.inFlight;
    }
    const run = this.doFlush();
    this.inFlight = run;
    try {
      await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
    }
  }

  private async doFlush(): Promise<void> {
    const userId = this.userId;
    if (!userId || !supabase) {
      return;
    }
    const pending = await get<PendingSave>(pendingKey(userId), store);
    if (!pending) {
      return;
    }
    if (!navigator.onLine) {
      this.setStatus("offline");
      return;
    }
    this.setStatus("saving");

    try {
      const meta: DrawingMeta =
        pending.drawingId === this.drawingId
          ? this.meta
          : (await get<DrawingMeta>(metaKey(pending.drawingId), store)) ?? {
              savedSignature: null,
              uploadedFileIds: [],
            };

      // 1. image files not uploaded yet
      const files = this.getFiles();
      const uploaded = new Set(meta.uploadedFileIds);
      for (const fileId of pending.fileIds) {
        const file = files[fileId];
        if (uploaded.has(fileId) || !file) {
          continue;
        }
        const { error } = await supabase.storage
          .from(STORAGE_BUCKETS.FILES)
          .upload(
            `${userId}/${pending.drawingId}/${fileId}`,
            await dataURLToBlob(file.dataURL),
            { contentType: file.mimeType, upsert: true },
          );
        if (error) {
          throw error;
        }
        uploaded.add(fileId);
      }
      meta.uploadedFileIds = [...uploaded];

      // 2. the scene row (client-generated id → same row on every retry)
      const { error } = await supabase.from("drawings").upsert({
        id: pending.drawingId,
        owner_id: userId,
        title: pending.title,
        scene: pending.scene,
      });
      if (error) {
        throw error;
      }

      meta.savedSignature = pending.signature;
      await set(metaKey(pending.drawingId), meta, store);
      if (pending.drawingId === this.drawingId) {
        this.meta = meta;
      }

      // clear the outbox only if nothing newer was queued meanwhile
      const current = await get<PendingSave>(pendingKey(userId), store);
      if (current?.signature === pending.signature) {
        await del(pendingKey(userId), store);
      }
      if (this.userId !== userId) {
        return;
      }
      if (current && current.signature !== pending.signature) {
        return this.doFlush();
      }
      this.setStatus(
        this.timer !== null ? "saving" : navigator.onLine ? "saved" : "offline",
      );
    } catch (error) {
      if (this.userId !== userId) {
        return;
      }
      if (isNetworkError(error)) {
        // stays in the outbox; retried on the `online` event
        this.setStatus("offline");
      } else {
        console.error("Cloud save failed", error);
        this.setStatus("error");
      }
    }
  }

  onOnline() {
    if (!this.userId) {
      return;
    }
    this.setStatus(
      this.timer !== null ? "saving" : this.drawingId ? "saved" : "idle",
    );
    void this.flush();
  }

  onOffline() {
    if (this.userId) {
      this.setStatus("offline");
    }
  }
}

export const CloudSave = new CloudSaveManager();
