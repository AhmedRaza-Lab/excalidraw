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
    Functions: { [_ in never]: never };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};
