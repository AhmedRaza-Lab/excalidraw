import clsx from "clsx";
import { useEffect, useRef, useState } from "react";

import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";

import { useAtomValue, useSetAtom } from "../app-jotai";
import { LogOutIcon, UserIcon } from "../components/icons";
import { isSupabaseConfigured } from "../supabase/client";

import {
  authDialogAtom,
  authStateAtom,
  getUserAvatarUrl,
  getUserDisplayName,
  signOut,
} from "./authState";

import "./UserMenu.scss";

import type { ReactNode } from "react";

export type UserMenuItem = {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
};

const getInitials = (name: string) =>
  name
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");

export const UserMenu = ({
  extraItems = [],
}: {
  /** app-level entries (e.g. "My drawings") shown above "Sign out" */
  extraItems?: readonly UserMenuItem[];
}) => {
  const authState = useAtomValue(authStateAtom);
  const setAuthDialog = useSetAtom(authDialogAtom);
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen]);

  if (!isSupabaseConfigured || authState.status === "loading") {
    return null;
  }

  if (authState.status === "signedOut") {
    return (
      <FilledButton
        variant="outlined"
        className="UserMenu__signIn"
        icon={UserIcon}
        label="Sign in"
        onClick={() => setAuthDialog({ isOpen: true, mode: "signIn" })}
      />
    );
  }

  const { user } = authState;
  const name = getUserDisplayName(user);
  const avatarUrl = getUserAvatarUrl(user);

  return (
    <div className="UserMenu" ref={rootRef}>
      <button
        type="button"
        className={clsx("UserMenu__avatar", { "is-open": isOpen })}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={name}
        onClick={() => setIsOpen((open) => !open)}
      >
        {avatarUrl ? (
          <img src={avatarUrl} alt="" referrerPolicy="no-referrer" />
        ) : (
          getInitials(name) || UserIcon
        )}
      </button>

      {isOpen && (
        <div className="UserMenu__dropdown" role="menu">
          <div className="UserMenu__header">
            <div className="UserMenu__name">{name}</div>
            {user.email && <div className="UserMenu__email">{user.email}</div>}
          </div>
          {extraItems.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className="UserMenu__item"
              onClick={() => {
                setIsOpen(false);
                item.onSelect();
              }}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="UserMenu__item"
            onClick={() => {
              setIsOpen(false);
              signOut();
            }}
          >
            {LogOutIcon}
            Sign out
          </button>
        </div>
      )}
    </div>
  );
};
