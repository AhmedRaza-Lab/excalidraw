// Hand-written types for the schema in /supabase/migrations.
// Regenerate with `supabase gen types typescript` if the schema grows.

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type ProfileRow = {
  id: string;
  display_name: string | null;
  avatar_url: string | null;
  created_at: string;
};

export type DrawingRow = {
  id: string;
  owner_id: string;
  title: string;
  scene: Json;
  thumbnail_path: string | null;
  is_public: boolean;
  share_id: string | null;
  created_at: string;
  updated_at: string;
};

/** a public drawing read by its share link, with its author */
export type SharedDrawingRow = Omit<DrawingRow, "is_public"> & {
  author_display_name: string | null;
  author_avatar_url: string | null;
};

export type Database = {
  public: {
    Tables: {
      profiles: {
        Row: ProfileRow;
        Insert: Partial<Omit<ProfileRow, "id">> & { id: string };
        Update: Partial<Omit<ProfileRow, "id">>;
        Relationships: [];
      };
      drawings: {
        Row: DrawingRow;
        Insert: Partial<DrawingRow>;
        Update: Partial<Omit<DrawingRow, "id" | "owner_id">>;
        Relationships: [];
      };
    };
    Views: { [_ in never]: never };
    Functions: {
      get_shared_drawing: {
        Args: { p_share_id: string };
        Returns: SharedDrawingRow[];
      };
      is_public_drawing_file: {
        Args: { p_name: string };
        Returns: boolean;
      };
    };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};
