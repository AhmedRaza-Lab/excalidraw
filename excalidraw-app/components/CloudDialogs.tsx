import { useCallback, useEffect, useState } from "react";

import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import {
  copyIcon,
  LinkIcon,
  pencilIcon,
  PlusIcon,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";

import { atom, useAtom } from "../app-jotai";
import { CloudSave } from "../data/cloudSave";

import "./CloudDialogs.scss";

import type { DrawingListItem } from "../data/cloudSave";

export const drawingsDialogOpenAtom = atom(false);
export const shareDrawingDialogOpenAtom = atom(false);

const errorMessage = (error: unknown) =>
  error instanceof Error
    ? error.message
    : (error as { message?: string } | null)?.message ??
      "Something went wrong.";

const formatWhen = (iso: string) => {
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  if (diff < 60_000) {
    return "just now";
  }
  if (diff < 3_600_000) {
    return `${Math.floor(diff / 60_000)} min ago`;
  }
  if (diff < 86_400_000) {
    return `${Math.floor(diff / 3_600_000)} h ago`;
  }
  return date.toLocaleDateString();
};

export const getShareUrl = (shareId: string) =>
  `${window.location.origin}${window.location.pathname}?share=${shareId}`;

export const DrawingsDialog = () => {
  const [isOpen, setIsOpen] = useAtom(drawingsDialogOpenAtom);
  const [drawings, setDrawings] = useState<DrawingListItem[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(
    null,
  );

  const refresh = useCallback(async () => {
    try {
      // the list shows the open drawing's latest title/time
      await CloudSave.saveNow();
      setDrawings(await CloudSave.listDrawings());
    } catch (err) {
      setError(errorMessage(err));
      setDrawings([]);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setDrawings(null);
      setError(null);
      setEditing(null);
      refresh();
    }
  }, [isOpen, refresh]);

  if (!isOpen) {
    return null;
  }

  const close = () => setIsOpen(false);
  const currentId = CloudSave.getCurrentDrawingId();

  const run = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const saveRename = () => {
    if (!editing) {
      return;
    }
    const { id, title } = editing;
    setEditing(null);
    const original = drawings?.find((drawing) => drawing.id === id);
    if (!original || title.trim() === original.title) {
      return;
    }
    run(id, async () => {
      await CloudSave.renameDrawing(id, title);
      setDrawings(
        (list) =>
          list?.map((drawing) =>
            drawing.id === id
              ? { ...drawing, title: title.trim() || "Untitled" }
              : drawing,
          ) ?? null,
      );
    });
  };

  return (
    <Dialog
      size="small"
      title="My drawings"
      onCloseRequest={close}
      className="CloudDialog"
    >
      <FilledButton
        size="large"
        fullWidth
        icon={PlusIcon}
        label="New drawing"
        onClick={() =>
          run("new", async () => {
            await CloudSave.newDrawing();
            close();
          })
        }
        status={busyId === "new" ? "loading" : null}
      />

      {error && <div className="CloudDialog__error">{error}</div>}

      {drawings === null ? (
        <div className="CloudDialog__empty">Loading…</div>
      ) : drawings.length === 0 ? (
        <div className="CloudDialog__empty">
          No drawings yet. Start drawing and it saves here automatically.
        </div>
      ) : (
        <ul className="CloudDialog__list">
          {drawings.map((drawing) => (
            <li
              key={drawing.id}
              className={
                drawing.id === currentId
                  ? "CloudDialog__row CloudDialog__row--current"
                  : "CloudDialog__row"
              }
            >
              {editing?.id === drawing.id ? (
                <form
                  className="CloudDialog__rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    saveRename();
                  }}
                >
                  <input
                    type="text"
                    value={editing.title}
                    maxLength={200}
                    autoFocus
                    aria-label="Drawing name"
                    onFocus={(event) => event.target.select()}
                    onChange={(event) =>
                      setEditing({ id: drawing.id, title: event.target.value })
                    }
                    onBlur={saveRename}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        // cancel the rename, don't close the dialog
                        event.stopPropagation();
                        event.nativeEvent.stopImmediatePropagation();
                        setEditing(null);
                      }
                    }}
                  />
                </form>
              ) : (
                <button
                  type="button"
                  className="CloudDialog__open"
                  disabled={!!busyId}
                  onClick={() =>
                    run(drawing.id, async () => {
                      if (drawing.id !== currentId) {
                        await CloudSave.openDrawing(drawing.id);
                      }
                      close();
                    })
                  }
                >
                  <span className="CloudDialog__title">
                    {drawing.title || "Untitled"}
                    {drawing.is_public && (
                      <span
                        className="CloudDialog__badge"
                        title="Shared by link"
                      >
                        {LinkIcon}
                      </span>
                    )}
                  </span>
                  <span className="CloudDialog__meta">
                    {busyId === drawing.id
                      ? "Working…"
                      : drawing.id === currentId
                      ? "Open now"
                      : formatWhen(drawing.updated_at)}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="CloudDialog__delete"
                title="Rename drawing"
                aria-label={`Rename ${drawing.title || "Untitled"}`}
                disabled={!!busyId}
                onMouseDown={(event) => {
                  // keep the input's blur from saving before the click toggles
                  if (editing?.id === drawing.id) {
                    event.preventDefault();
                  }
                }}
                onClick={() =>
                  setEditing(
                    editing?.id === drawing.id
                      ? null
                      : { id: drawing.id, title: drawing.title || "" },
                  )
                }
              >
                {pencilIcon}
              </button>
              <button
                type="button"
                className="CloudDialog__delete"
                title="Delete drawing"
                aria-label={`Delete ${drawing.title || "Untitled"}`}
                disabled={!!busyId}
                onClick={() => {
                  if (
                    !window.confirm(
                      `Delete "${
                        drawing.title || "Untitled"
                      }"? This can't be undone.`,
                    )
                  ) {
                    return;
                  }
                  run(drawing.id, async () => {
                    await CloudSave.deleteDrawing(drawing.id);
                    await refresh();
                  });
                }}
              >
                {TrashIcon}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
};

export const ShareDrawingDialog = () => {
  const [isOpen, setIsOpen] = useAtom(shareDrawingDialogOpenAtom);
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "empty" }
    | { status: "ready"; shareId: string | null }
  >({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setState({ status: "loading" });
    setError(null);
    setCopied(false);
    CloudSave.getShareState()
      .then(({ drawingId, shareId }) =>
        setState(
          drawingId ? { status: "ready", shareId } : { status: "empty" },
        ),
      )
      .catch((err) => {
        setError(errorMessage(err));
        setState({ status: "empty" });
      });
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const shareId = await CloudSave.setSharing(enabled);
      setState({ status: "ready", shareId });
      setCopied(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const link =
    state.status === "ready" && state.shareId
      ? getShareUrl(state.shareId)
      : null;

  return (
    <Dialog
      size="small"
      title="Share link"
      onCloseRequest={() => setIsOpen(false)}
      className="CloudDialog"
    >
      {state.status === "loading" && (
        <div className="CloudDialog__empty">Loading…</div>
      )}
      {state.status === "empty" && !error && (
        <div className="CloudDialog__empty">
          Draw something first: an empty canvas can't be shared.
        </div>
      )}
      {state.status === "ready" && !link && (
        <>
          <p className="CloudDialog__lead">
            Anyone with the link can view this drawing. They can't edit it, and
            it isn't listed anywhere.
          </p>
          <FilledButton
            size="large"
            fullWidth
            icon={LinkIcon}
            label="Create link"
            status={busy ? "loading" : null}
            onClick={() => toggle(true)}
          />
        </>
      )}
      {link && (
        <>
          <p className="CloudDialog__lead">
            Anyone with this link can view the drawing, including your later
            changes.
          </p>
          <div className="CloudDialog__link">
            <input
              type="text"
              readOnly
              value={link}
              onFocus={(event) => event.target.select()}
              aria-label="Share link"
            />
            <FilledButton
              size="large"
              icon={copyIcon}
              label={copied ? "Copied" : "Copy"}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link);
                  setCopied(true);
                } catch {
                  setError("Couldn't copy: select the link and copy it.");
                }
              }}
            />
          </div>
          <FilledButton
            variant="outlined"
            color="danger"
            size="large"
            fullWidth
            icon={TrashIcon}
            label="Stop sharing"
            status={busy ? "loading" : null}
            onClick={() => toggle(false)}
          />
          <p className="CloudDialog__hint">
            Stopping turns this link off for good. Sharing again makes a new
            link.
          </p>
        </>
      )}
      {error && <div className="CloudDialog__error">{error}</div>}
    </Dialog>
  );
};

export const SharedViewBanner = ({
  author,
  title,
  onClose,
}: {
  author: string | null;
  title: string;
  onClose: () => void;
}) => (
  <div className="SharedViewBanner" role="status">
    <span>
      Viewing <strong>{title || "Untitled"}</strong>
      {author ? ` by ${author}` : ""} (read-only)
    </span>
    <button type="button" onClick={onClose}>
      Back to my drawing
    </button>
  </div>
);
