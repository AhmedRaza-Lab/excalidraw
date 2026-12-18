// Drawlio cloud save: debounced autosave of the current scene to Supabase,
// with an IndexedDB-backed outbox so edits made offline sync once back online.
//
// Storage layout: drawings row `id` = drawing id; image files go to
// `drawing-files/{user_id}/{drawing_id}/{file_id}`.

import { clear, createStore, del, get, set } from "idb-keyval";

import {
  getNonDeletedElements,
  hashElementsVersion,
  isInitializedImageElement,
} from "@excalidraw/element";
import { CaptureUpdateAction } from "@excalidraw/history";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import {
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  DataURL,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom } from "../app-jotai";
import { STORAGE_BUCKETS, supabase } from "../supabase/client";

import type { DrawingRow, Json } from "../supabase/database.types";

/**
 * Quiet time after the last edit before the scene is uploaded. Every save
 * sends the whole scene, so this is the main knob on upload volume.
 */
export const CLOUD_SAVE_DEBOUNCE_MS = 3000;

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
  /** server `updated_at` of our last save: a newer one means another device saved */
  savedUpdatedAt?: string | null;
};

export type DrawingListItem = Pick<
  DrawingRow,
  "id" | "title" | "updated_at" | "is_public"
>;

const emptyMeta = (): DrawingMeta => ({
  savedSignature: null,
  uploadedFileIds: [],
  savedUpdatedAt: null,
});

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

const blobToDataURL = (blob: Blob) =>
  new Promise<DataURL>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as DataURL);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** image files of a drawing, read from storage (owner or public drawing) */
export const downloadDrawingFiles = async (
  ownerId: string,
  drawingId: string,
  fileIds: readonly FileId[],
): Promise<BinaryFileData[]> => {
  if (!supabase || !fileIds.length) {
    return [];
  }
  const client = supabase;
  const files = await Promise.all(
    fileIds.filter(isSafeFileId).map(async (fileId) => {
      const { data } = await client.storage
        .from(STORAGE_BUCKETS.FILES)
        .download(`${ownerId}/${drawingId}/${fileId}`);
      if (!data) {
        return null;
      }
      return {
        id: fileId,
        dataURL: await blobToDataURL(data),
        mimeType: (data.type ||
          "application/octet-stream") as BinaryFileData["mimeType"],
        created: Date.now(),
      } as BinaryFileData;
    }),
  );
  return files.filter((file): file is BinaryFileData => !!file);
};

/** scene JSON from the database → what `updateScene` takes */
export const restoreCloudScene = (scene: Json) => {
  const data = (scene ?? {}) as {
    elements?: ExcalidrawElement[];
    appState?: Partial<AppState>;
  };
  const elements = restoreElements(data.elements, null, {
    repairBindings: true,
  });
  return {
    elements,
    appState: restoreAppState(data.appState, null),
    fileIds: getReferencedFileIds(elements),
  };
};

/** what decides whether the scene "changed" for cloud purposes */
const getSignature = (
  elements: readonly ExcalidrawElement[],
  appState: AppState,
) =>
  `${hashElementsVersion(elements)}:${appState.viewBackgroundColor}:${
    appState.name ?? ""
  }`;

/**
 * File ids become storage paths, and in a shared drawing they come from
 * someone else's scene JSON: accept only plain ids (no "/" or "..").
 */
const isSafeFileId = (fileId: string) => /^[A-Za-z0-9_-]{1,128}$/.test(fileId);

const getReferencedFileIds = (elements: readonly ExcalidrawElement[]) => {
  const ids = new Set<FileId>();
  for (const element of elements) {
    if (isInitializedImageElement(element) && isSafeFileId(element.fileId)) {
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
  private api: ExcalidrawImperativeAPI | null = null;
  /** true while viewing someone's shared drawing: nothing is saved or pulled */
  private paused = false;

  private setStatus(status: CloudSaveStatus) {
    appJotaiStore.set(cloudSaveStatusAtom, status);
  }

  /** files are read lazily so offline flushes after reload still find them */
  setFilesGetter(getFiles: () => BinaryFiles) {
    this.getFiles = getFiles;
  }

  /**
   * Until this time, scene changes are the editor settling a just-loaded
   * drawing (normalising elements, applying appState), not user edits.
   */
  private adoptChangesUntil = 0;

  /** ids of the non-deleted elements last saved to / loaded from the drawing */
  private currentIds = new Set<string>();

  /**
   * the editor, so cloud drawings can be opened and the canvas cleared.
   * Attach only once the initial (local) scene is in the editor, or it would
   * cover a cloud drawing loaded before it.
   */
  attach(api: ExcalidrawImperativeAPI | null) {
    this.api = api;
    const userId = this.userId;
    if (api && userId) {
      this.ready = this.ready
        .then(() => this.pullLatest(userId))
        .catch((error) =>
          console.error("Loading the cloud drawing failed", error),
        );
    }
  }

  setPaused(paused: boolean) {
    this.paused = paused;
    if (paused) {
      this.cancelTimer();
      this.latest = null;
      // nothing is saved while paused: don't show a "Saved" chip
      this.setStatus("idle");
    }
  }

  getCurrentDrawingId() {
    return this.drawingId;
  }

  /** call on sign-in / sign-out */
  setUser(userId: string | null) {
    if (userId === this.userId) {
      return;
    }
    const previousUserId = this.userId;
    this.cancelTimer();
    this.userId = userId;
    this.drawingId = null;
    this.lastSeenSignature = null;
    this.latest = null;
    this.meta = emptyMeta();
    this.currentIds = new Set();

    // a different account (or nobody) must not inherit what's on the canvas:
    // it would be autosaved into the next account that signs in
    if (previousUserId && !this.paused) {
      this.clearCanvas();
    }

    if (!userId) {
      this.setStatus("idle");
      this.ready = Promise.resolve();
      return;
    }

    this.drawingId = localStorage.getItem(currentDrawingKey(userId));
    this.ready = (async () => {
      if (this.drawingId) {
        this.meta =
          (await get<DrawingMeta>(metaKey(this.drawingId), store)) ??
          emptyMeta();
        this.lastSeenSignature = this.meta.savedSignature;
      }
      const pending = await get<PendingSave>(pendingKey(userId), store);
      if (pending) {
        // unsent local edits win over whatever the server has
        this.lastSeenSignature = pending.signature;
        this.setStatus(navigator.onLine ? "saving" : "offline");
        void this.flush();
        return;
      }
      this.setStatus(
        !navigator.onLine ? "offline" : this.drawingId ? "saved" : "idle",
      );
      try {
        await this.pullLatest(userId);
      } catch (error) {
        console.error("Loading the cloud drawing failed", error);
      }
    })();
  }

  private clearCanvas() {
    const api = this.api;
    if (!api || api.isDestroyed) {
      return;
    }
    api.resetScene();
    api.history.clear();
  }

  /**
   * After sign-in: open the drawing this device was on if another device
   * changed it since, or the most recent one on a device with an empty canvas.
   * A non-empty canvas on a fresh sign-in is kept: it becomes a new drawing.
   */
  private async pullLatest(userId: string) {
    const api = this.api;
    if (!api || !supabase || this.paused || !navigator.onLine) {
      return;
    }
    const base = supabase.from("drawings").select("id, updated_at");
    const { data, error } = await (this.drawingId
      ? base.eq("id", this.drawingId)
      : base.order("updated_at", { ascending: false }).limit(1));
    if (error) {
      throw error;
    }
    const row = data?.[0];
    if (!row || this.userId !== userId || this.paused) {
      return;
    }
    if (this.drawingId) {
      if (row.updated_at === this.meta.savedUpdatedAt) {
        return;
      }
    } else if (getNonDeletedElements(api.getSceneElements()).length) {
      return;
    }
    await this.loadDrawingIntoEditor(row.id);
  }

  private async loadDrawingIntoEditor(drawingId: string) {
    const api = this.api;
    const userId = this.userId;
    if (!api || !supabase || !userId) {
      return;
    }
    this.setStatus("saving");
    const { data: row, error } = await supabase
      .from("drawings")
      .select("id, owner_id, title, scene, updated_at")
      .eq("id", drawingId)
      .single();
    if (error || !row) {
      this.setStatus("error");
      throw error ?? new Error("Drawing not found");
    }
    const { elements, appState, fileIds } = restoreCloudScene(row.scene);
    const files = await downloadDrawingFiles(row.owner_id, row.id, fileIds);
    if (this.userId !== userId || this.paused || api.isDestroyed) {
      return;
    }

    // whatever was queued for the previous drawing is superseded
    this.cancelTimer();
    this.latest = null;

    api.updateScene({
      elements,
      appState: {
        name: row.title,
        viewBackgroundColor: appState.viewBackgroundColor,
        scrollX: appState.scrollX,
        scrollY: appState.scrollY,
        zoom: appState.zoom,
      },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    api.history.clear();
    if (files.length) {
      api.addFiles(files);
    }

    this.drawingId = row.id;
    this.currentIds = new Set(
      getNonDeletedElements(elements).map((element) => element.id),
    );
    localStorage.setItem(currentDrawingKey(userId), row.id);
    const signature = getSignature(elements, {
      ...api.getAppState(),
      name: row.title,
      viewBackgroundColor: appState.viewBackgroundColor,
    });
    this.meta = {
      savedSignature: signature,
      uploadedFileIds: files.map((file) => file.id),
      savedUpdatedAt: row.updated_at,
    };
    this.lastSeenSignature = signature;
    this.adoptChangesUntil = Date.now() + 1000;
    await set(metaKey(row.id), this.meta, store);
    this.setStatus("saved");
  }

  /** upload now whatever is waiting, and wait for it */
  async saveNow() {
    if (this.timer !== null) {
      this.cancelTimer();
      await this.enqueueAndFlush();
    } else {
      await this.flush();
    }
  }

  async listDrawings(): Promise<DrawingListItem[]> {
    if (!supabase || !this.userId) {
      return [];
    }
    const { data, error } = await supabase
      .from("drawings")
      .select("id, title, updated_at, is_public")
      .order("updated_at", { ascending: false });
    if (error) {
      throw error;
    }
    return data ?? [];
  }

  async openDrawing(drawingId: string) {
    await this.saveNow();
    await this.loadDrawingIntoEditor(drawingId);
  }

  /** start an empty drawing; the next edit creates a new cloud row */
  async newDrawing() {
    if (!this.userId) {
      return;
    }
    await this.saveNow();
    this.cancelTimer();
    this.latest = null;
    this.drawingId = null;
    localStorage.removeItem(currentDrawingKey(this.userId));
    this.meta = emptyMeta();
    this.currentIds = new Set();
    this.lastSeenSignature = null;
    this.clearCanvas();
    this.setStatus("idle");
  }

  /** true if edits exist that the server hasn't acknowledged */
  async hasUnsavedChanges() {
    if (this.timer !== null || this.latest) {
      return true;
    }
    return !!(this.userId && (await get(pendingKey(this.userId), store)));
  }

  /**
   * After sign-out: drop everything kept locally for cloud sync, so the next
   * person on this computer can't read it.
   */
  async forgetLocalData() {
    this.cancelTimer();
    this.latest = null;
    await clear(store);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith("drawlio-current-drawing:")) {
        localStorage.removeItem(key);
      }
    }
  }

  async renameDrawing(drawingId: string, rawTitle: string) {
    if (!supabase || !this.userId) {
      return;
    }
    const title = rawTitle.trim().slice(0, 200) || "Untitled";
    if (drawingId === this.drawingId && this.api && !this.api.isDestroyed) {
      // the editor's name is what later autosaves write as the title
      this.api.updateScene({
        appState: { name: title },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
    const { error } = await supabase
      .from("drawings")
      .update({ title })
      .eq("id", drawingId);
    if (error) {
      throw error;
    }
  }

  async deleteDrawing(drawingId: string) {
    const userId = this.userId;
    if (!supabase || !userId) {
      return;
    }
    const { error } = await supabase
      .from("drawings")
      .delete()
      .eq("id", drawingId);
    if (error) {
      throw error;
    }
    const folder = `${userId}/${drawingId}`;
    const { data: objects } = await supabase.storage
      .from(STORAGE_BUCKETS.FILES)
      .list(folder);
    if (objects?.length) {
      await supabase.storage
        .from(STORAGE_BUCKETS.FILES)
        .remove(objects.map((object) => `${folder}/${object.name}`));
    }
    await del(metaKey(drawingId), store);
    if (drawingId === this.drawingId) {
      const pending = await get<PendingSave>(pendingKey(userId), store);
      if (pending?.drawingId === drawingId) {
        await del(pendingKey(userId), store);
      }
      this.cancelTimer();
      this.latest = null;
      this.drawingId = null;
      localStorage.removeItem(currentDrawingKey(userId));
      this.meta = emptyMeta();
      this.currentIds = new Set();
      this.lastSeenSignature = null;
      this.clearCanvas();
      this.setStatus("idle");
    }
  }

  /** share state of the open drawing; saves it first so the link is current */
  async getShareState(): Promise<{
    drawingId: string | null;
    shareId: string | null;
  }> {
    await this.saveNow();
    if (!supabase || !this.drawingId) {
      return { drawingId: null, shareId: null };
    }
    const { data } = await supabase
      .from("drawings")
      .select("is_public, share_id")
      .eq("id", this.drawingId)
      .maybeSingle();
    return {
      drawingId: this.drawingId,
      shareId: data?.is_public ? data.share_id : null,
    };
  }

  /** turn the link on (server picks the id) or off (the old link dies) */
  async setSharing(enabled: boolean): Promise<string | null> {
    await this.saveNow();
    if (!supabase || !this.drawingId) {
      throw new Error("Draw something first: an empty canvas can't be shared.");
    }
    const { data, error } = await supabase
      .from("drawings")
      .update(
        enabled ? { is_public: true } : { is_public: false, share_id: null },
      )
      .eq("id", this.drawingId)
      .select("share_id")
      .single();
    if (error) {
      throw error;
    }
    return enabled ? data.share_id : null;
  }

  /** hot path: called from Excalidraw's onChange */
  onSceneChange(elements: readonly ExcalidrawElement[], appState: AppState) {
    if (!this.userId || !supabase || this.paused) {
      return;
    }
    const signature = getSignature(elements, appState);
    if (signature === this.lastSeenSignature) {
      return;
    }
    if (Date.now() < this.adoptChangesUntil) {
      // the loaded scene as the editor holds it is what the server has
      this.lastSeenSignature = signature;
      this.meta.savedSignature = signature;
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

    const nonDeleted = getNonDeletedElements(latest.elements);

    // a scene that shares no element with the drawing is a different drawing
    // (a file opened, or the canvas cleared and redrawn): don't overwrite
    if (
      this.drawingId &&
      this.currentIds.size &&
      nonDeleted.length &&
      !nonDeleted.some((element) => this.currentIds.has(element.id))
    ) {
      this.drawingId = null;
    }
    if (!this.drawingId) {
      this.drawingId = crypto.randomUUID();
      localStorage.setItem(currentDrawingKey(userId), this.drawingId);
      this.meta = emptyMeta();
    }
    if (nonDeleted.length) {
      this.currentIds = new Set(nonDeleted.map((element) => element.id));
    }

    const scene = JSON.parse(
      serializeAsJSON(nonDeleted, latest.appState, {}, "database"),
    ) as Json;

    const pending: PendingSave = {
      userId,
      drawingId: this.drawingId,
      title: latest.appState.name?.trim().slice(0, 200) || "Untitled",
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
          : (await get<DrawingMeta>(metaKey(pending.drawingId), store)) ??
            emptyMeta();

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
      const { data: saved, error } = await supabase
        .from("drawings")
        .upsert({
          id: pending.drawingId,
          owner_id: userId,
          title: pending.title,
          scene: pending.scene,
        })
        .select("updated_at")
        .single();
      if (error) {
        throw error;
      }

      meta.savedSignature = pending.signature;
      meta.savedUpdatedAt = saved?.updated_at ?? null;

      // 3. images no longer in the scene: remove them, so a share link
      // can't expose a picture that was deleted from the drawing
      const referenced = new Set(pending.fileIds);
      const stale = meta.uploadedFileIds.filter((id) => !referenced.has(id));
      if (stale.length) {
        const { error: removeError } = await supabase.storage
          .from(STORAGE_BUCKETS.FILES)
          .remove(stale.map((id) => `${userId}/${pending.drawingId}/${id}`));
        if (!removeError) {
          meta.uploadedFileIds = meta.uploadedFileIds.filter((id) =>
            referenced.has(id),
          );
        }
      }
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
