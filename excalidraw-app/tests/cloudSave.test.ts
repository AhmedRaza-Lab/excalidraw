import { vi } from "vitest";

import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { getDefaultAppState } from "@excalidraw/excalidraw/appState";

import { newElementWith } from "@excalidraw/element";

import type { AppState } from "@excalidraw/excalidraw/types";

const upsert = vi.fn();
const upload = vi.fn();

vi.mock("../supabase/client", () => ({
  STORAGE_BUCKETS: { FILES: "drawing-files", THUMBNAILS: "thumbnails" },
  isSupabaseConfigured: true,
  supabase: {
    from: () => ({ upsert }),
    storage: { from: () => ({ upload }) },
  },
}));

const { CloudSave, cloudSaveStatusAtom, CLOUD_SAVE_DEBOUNCE_MS } = await import(
  "../data/cloudSave"
);
const { appJotaiStore } = await import("../app-jotai");

const status = () => appJotaiStore.get(cloudSaveStatusAtom);
const appState = {
  ...getDefaultAppState(),
  name: "My drawing",
} as AppState;

const setOnline = (online: boolean) => {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
};

/** let idb + promise chains settle under fake timers */
const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise((r) => setImmediate(r));
  }
};

let userSeq = 0;
// what useCloudSave wires up in the app
window.addEventListener("online", () => CloudSave.onOnline());

describe("CloudSave", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    upsert.mockReset().mockResolvedValue({ error: null });
    upload.mockReset().mockResolvedValue({ error: null });
    setOnline(true);
    CloudSave.setUser(null);
    CloudSave.setUser(`user-${++userSeq}`);
    await settle();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces saves by 1.5s and only saves on change", async () => {
    const rect = API.createElement({ type: "rectangle" });

    CloudSave.onSceneChange([rect], appState);
    expect(status()).toBe("saving");
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS - 100);
    expect(upsert).not.toHaveBeenCalled();

    // another change restarts the debounce
    const moved = newElementWith(rect, { x: 50 });
    CloudSave.onSceneChange([moved], appState);
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS - 100);
    expect(upsert).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await settle();

    expect(upsert).toHaveBeenCalledTimes(1);
    const row = upsert.mock.calls[0][0];
    expect(row.title).toBe("My drawing");
    expect(row.owner_id).toBe(`user-${userSeq}`);
    expect(row.scene.elements).toHaveLength(1);
    expect(row.scene.elements[0].x).toBe(50);
    expect(status()).toBe("saved");

    // same scene again (e.g. selection/scroll onChange) → no save
    CloudSave.onSceneChange([moved], { ...appState, scrollX: 100 });
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS * 2);
    await settle();
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(status()).toBe("saved");

    // later edits update the same drawing row
    CloudSave.onSceneChange([newElementWith(moved, { x: 99 })], appState);
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS);
    await settle();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0].id).toBe(row.id);
  });

  it("does not create a cloud drawing for an empty canvas", async () => {
    CloudSave.onSceneChange([], appState);
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS * 2);
    await settle();
    expect(upsert).not.toHaveBeenCalled();
    expect(status()).toBe("idle");
  });

  it("queues edits while offline and syncs the latest on reconnect", async () => {
    setOnline(false);
    const rect = API.createElement({ type: "rectangle" });

    CloudSave.onSceneChange([rect], appState);
    expect(status()).toBe("offline");
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS);
    await settle();
    CloudSave.onSceneChange([newElementWith(rect, { x: 7 })], appState);
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS);
    await settle();
    expect(upsert).not.toHaveBeenCalled();
    expect(status()).toBe("offline");

    setOnline(true);
    await settle();
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0].scene.elements[0].x).toBe(7);
    expect(status()).toBe("saved");
  });

  it("keeps the save queued when the request fails with a network error", async () => {
    upsert.mockResolvedValueOnce({
      error: { message: "TypeError: Failed to fetch" },
    });
    CloudSave.onSceneChange([API.createElement({ type: "ellipse" })], appState);
    await vi.advanceTimersByTimeAsync(CLOUD_SAVE_DEBOUNCE_MS);
    await settle();
    expect(status()).toBe("offline");

    setOnline(true);
    await settle();
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(status()).toBe("saved");
  });
});
