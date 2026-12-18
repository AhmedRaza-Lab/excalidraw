import { createClient } from "@supabase/supabase-js";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "./database.types";

export const STORAGE_BUCKETS = {
  FILES: "drawing-files",
  THUMBNAILS: "thumbnails",
} as const;

const url = import.meta.env.VITE_SUPABASE_URL;

export const SUPABASE_URL: string | undefined = url;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

/** false when the env vars are missing: the app then runs local-only */
export const isSupabaseConfigured = Boolean(url && publishableKey);

export const supabase: SupabaseClient<Database> | null = isSupabaseConfigured
  ? createClient<Database>(url, publishableKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: "pkce",
      },
    })
  : null;
