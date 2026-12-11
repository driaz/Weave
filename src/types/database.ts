export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      boards: {
        Row: {
          created_at: string
          id: string
          name: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          name: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          created_at?: string
          id?: string
          name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      edges: {
        Row: {
          board_id: string
          created_at: string
          data: NonNullable<Json>
          id: string
          mode: string | null
          relationship_label: string | null
          source_node_id: string
          target_node_id: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          board_id: string
          created_at?: string
          data?: NonNullable<Json>
          id?: string
          mode?: string | null
          relationship_label?: string | null
          source_node_id: string
          target_node_id: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          board_id?: string
          created_at?: string
          data?: NonNullable<Json>
          id?: string
          mode?: string | null
          relationship_label?: string | null
          source_node_id?: string
          target_node_id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "edges_board_id_fkey"
            columns: ["board_id"]
            isOneToOne: false
            referencedRelation: "boards"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "edges_source_node_id_fkey"
            columns: ["source_node_id"]
            isOneToOne: false
            referencedRelation: "nodes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "edges_target_node_id_fkey"
            columns: ["target_node_id"]
            isOneToOne: false
            referencedRelation: "nodes"
            referencedColumns: ["id"]
          },
        ]
      }
      edges_dedup_backup_028: {
        Row: {
          backed_up_at: string
          board_id: string | null
          edge_id: string
          row_data: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          backed_up_at?: string
          board_id?: string | null
          edge_id: string
          row_data: NonNullable<Json>
        }
        Update: {
          backed_up_at?: string
          board_id?: string | null
          edge_id?: string
          row_data?: NonNullable<Json>
        }
        Relationships: []
      }
      node_processing_log: {
        Row: {
          detail: NonNullable<Json>
          id: string
          node_id: string | null
          outcome: string | null
          phase: string
          ts: string
        }
        ComputedFields: never
        Insert: {
          detail?: NonNullable<Json>
          id?: string
          node_id?: string | null
          outcome?: string | null
          phase: string
          ts?: string
        }
        Update: {
          detail?: NonNullable<Json>
          id?: string
          node_id?: string | null
          outcome?: string | null
          phase?: string
          ts?: string
        }
        Relationships: [
          {
            foreignKeyName: "node_processing_log_node_id_fkey"
            columns: ["node_id"]
            isOneToOne: false
            referencedRelation: "nodes"
            referencedColumns: ["id"]
          },
        ]
      }
      nodes: {
        Row: {
          board_id: string
          card_type: string
          created_at: string
          data: NonNullable<Json>
          description: string | null
          id: string
          image_url: string | null
          link_type: string | null
          position_x: number
          position_y: number
          source: string | null
          text_content: string | null
          title: string | null
          updated_at: string
          url: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          board_id: string
          card_type: string
          created_at?: string
          data?: NonNullable<Json>
          description?: string | null
          id?: string
          image_url?: string | null
          link_type?: string | null
          position_x?: number
          position_y?: number
          source?: string | null
          text_content?: string | null
          title?: string | null
          updated_at?: string
          url?: string | null
          user_id?: string
        }
        Update: {
          board_id?: string
          card_type?: string
          created_at?: string
          data?: NonNullable<Json>
          description?: string | null
          id?: string
          image_url?: string | null
          link_type?: string | null
          position_x?: number
          position_y?: number
          source?: string | null
          text_content?: string | null
          title?: string | null
          updated_at?: string
          url?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "nodes_board_id_fkey"
            columns: ["board_id"]
            isOneToOne: false
            referencedRelation: "boards"
            referencedColumns: ["id"]
          },
        ]
      }
      summarization_prompts: {
        Row: {
          body: string
          created_at: string
          version: string
        }
        ComputedFields: never
        Insert: {
          body: string
          created_at?: string
          version: string
        }
        Update: {
          body?: string
          created_at?: string
          version?: string
        }
        Relationships: []
      }
      voice_session_deposit_runs: {
        Row: {
          created_at: string
          detail: NonNullable<Json>
          fired_by: string
          generation: number | null
          id: string
          model: string | null
          outcome: string
          prompt_version: string | null
          row_count: number | null
          session_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          detail?: NonNullable<Json>
          fired_by: string
          generation?: number | null
          id?: string
          model?: string | null
          outcome: string
          prompt_version?: string | null
          row_count?: number | null
          session_id: string
        }
        Update: {
          created_at?: string
          detail?: NonNullable<Json>
          fired_by?: string
          generation?: number | null
          id?: string
          model?: string | null
          outcome?: string
          prompt_version?: string | null
          row_count?: number | null
          session_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "voice_session_deposit_runs_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      voice_session_deposits: {
        Row: {
          body: string
          created_at: string
          embedding: unknown
          generation: number
          id: string
          model: string
          ordinal: number
          prompt_version: string
          provenance: Json | null
          session_id: string
          superseded_at: string | null
          type: string
        }
        ComputedFields: never
        Insert: {
          body: string
          created_at?: string
          embedding: unknown
          generation?: number
          id?: string
          model: string
          ordinal: number
          prompt_version: string
          provenance?: Json | null
          session_id: string
          superseded_at?: string | null
          type: string
        }
        Update: {
          body?: string
          created_at?: string
          embedding?: unknown
          generation?: number
          id?: string
          model?: string
          ordinal?: number
          prompt_version?: string
          provenance?: Json | null
          session_id?: string
          superseded_at?: string | null
          type?: string
        }
        Relationships: [
          {
            foreignKeyName: "voice_session_deposits_prompt_version_fkey"
            columns: ["prompt_version"]
            isOneToOne: false
            referencedRelation: "summarization_prompts"
            referencedColumns: ["version"]
          },
          {
            foreignKeyName: "voice_session_deposits_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      voice_sessions: {
        Row: {
          anchor_edge_id: string | null
          board_snapshot: NonNullable<Json>
          elevenlabs_conversation_id: string | null
          end_reason: string | null
          ended_at: string | null
          id: string
          pipeline: string | null
          processing_log: NonNullable<Json>
          session_kind: string
          started_at: string
          summary: string | null
          user_id: string
        }
        ComputedFields: never
        Insert: {
          anchor_edge_id?: string | null
          board_snapshot?: NonNullable<Json>
          elevenlabs_conversation_id?: string | null
          end_reason?: string | null
          ended_at?: string | null
          id?: string
          pipeline?: string | null
          processing_log?: NonNullable<Json>
          session_kind?: string
          started_at?: string
          summary?: string | null
          user_id: string
        }
        Update: {
          anchor_edge_id?: string | null
          board_snapshot?: NonNullable<Json>
          elevenlabs_conversation_id?: string | null
          end_reason?: string | null
          ended_at?: string | null
          id?: string
          pipeline?: string | null
          processing_log?: NonNullable<Json>
          session_kind?: string
          started_at?: string
          summary?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "voice_sessions_anchor_edge_id_fkey"
            columns: ["anchor_edge_id"]
            isOneToOne: false
            referencedRelation: "edges"
            referencedColumns: ["id"]
          },
        ]
      }
      voice_utterances: {
        Row: {
          embedding: unknown
          ended_at: string
          id: string
          session_id: string
          speaker: string
          started_at: string
          text: string
          user_id: string
          utterance_index: number
        }
        ComputedFields: never
        Insert: {
          embedding?: unknown
          ended_at: string
          id?: string
          session_id: string
          speaker: string
          started_at: string
          text: string
          user_id: string
          utterance_index: number
        }
        Update: {
          embedding?: unknown
          ended_at?: string
          id?: string
          session_id?: string
          speaker?: string
          started_at?: string
          text?: string
          user_id?: string
          utterance_index?: number
        }
        Relationships: [
          {
            foreignKeyName: "voice_utterances_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      voice_working_memory: {
        Row: {
          memory: NonNullable<Json>
          memory_key: string
          session_id: string
          updated_at: string
          user_turn: number
        }
        ComputedFields: never
        Insert: {
          memory: NonNullable<Json>
          memory_key: string
          session_id: string
          updated_at?: string
          user_turn: number
        }
        Update: {
          memory?: NonNullable<Json>
          memory_key?: string
          session_id?: string
          updated_at?: string
          user_turn?: number
        }
        Relationships: [
          {
            foreignKeyName: "voice_working_memory_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      weave_edge_embeddings: {
        Row: {
          board_id: string
          content_summary: string | null
          created_at: string
          embedding: unknown
          id: string
          metadata: Json | null
          mode: string
          node_hi: string
          node_lo: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          board_id: string
          content_summary?: string | null
          created_at?: string
          embedding?: unknown
          id?: string
          metadata?: Json | null
          mode?: string
          node_hi: string
          node_lo: string
          user_id?: string
        }
        Update: {
          board_id?: string
          content_summary?: string | null
          created_at?: string
          embedding?: unknown
          id?: string
          metadata?: Json | null
          mode?: string
          node_hi?: string
          node_lo?: string
          user_id?: string
        }
        Relationships: []
      }
      weave_embeddings: {
        Row: {
          archived_at: string | null
          board_id: string
          content_summary: string | null
          created_at: string
          embedding: unknown
          id: string
          metadata: Json | null
          node_id: string
          node_type: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          archived_at?: string | null
          board_id: string
          content_summary?: string | null
          created_at?: string
          embedding?: unknown
          id?: string
          metadata?: Json | null
          node_id: string
          node_type: string
          user_id?: string
        }
        Update: {
          archived_at?: string | null
          board_id?: string
          content_summary?: string | null
          created_at?: string
          embedding?: unknown
          id?: string
          metadata?: Json | null
          node_id?: string
          node_type?: string
          user_id?: string
        }
        Relationships: []
      }
      weave_events: {
        Row: {
          board_id: string
          duration_ms: number | null
          event_type: string
          id: string
          metadata: Json | null
          session_id: string
          target_id: string | null
          timestamp: string
          user_id: string
          voice_session_id: string | null
        }
        ComputedFields: never
        Insert: {
          board_id: string
          duration_ms?: number | null
          event_type: string
          id?: string
          metadata?: Json | null
          session_id: string
          target_id?: string | null
          timestamp?: string
          user_id?: string
          voice_session_id?: string | null
        }
        Update: {
          board_id?: string
          duration_ms?: number | null
          event_type?: string
          id?: string
          metadata?: Json | null
          session_id?: string
          target_id?: string | null
          timestamp?: string
          user_id?: string
          voice_session_id?: string | null
        }
        Relationships: []
      }
      weave_profile_cluster_embeddings: {
        Row: {
          cluster_id: string
          embedding: string
          snapshot_id: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          cluster_id: string
          embedding: string
          snapshot_id: string
          user_id?: string | null
        }
        Update: {
          cluster_id?: string
          embedding?: string
          snapshot_id?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "weave_profile_cluster_embeddings_snapshot_id_fkey"
            columns: ["snapshot_id"]
            isOneToOne: false
            referencedRelation: "weave_profile_snapshots"
            referencedColumns: ["id"]
          },
        ]
      }
      weave_profile_snapshots: {
        Row: {
          board_ids: string[]
          bridges: Json | null
          clusters: Json | null
          created_at: string
          event_count: number
          generation_metadata: Json | null
          id: string
          narrative: string | null
          node_count: number
          trigger_reason: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          board_ids: string[]
          bridges?: Json | null
          clusters?: Json | null
          created_at?: string
          event_count: number
          generation_metadata?: Json | null
          id?: string
          narrative?: string | null
          node_count: number
          trigger_reason?: string
          user_id?: string | null
        }
        Update: {
          board_ids?: string[]
          bridges?: Json | null
          clusters?: Json | null
          created_at?: string
          event_count?: number
          generation_metadata?: Json | null
          id?: string
          narrative?: string | null
          node_count?: number
          trigger_reason?: string
          user_id?: string | null
        }
        Relationships: []
      }
    }
    Views: {
      active_voice_session_deposits: {
        Row: {
          body: string | null
          created_at: string | null
          embedding: unknown
          generation: number | null
          id: string | null
          model: string | null
          ordinal: number | null
          prompt_version: string | null
          provenance: Json | null
          session_id: string | null
          superseded_at: string | null
          type: string | null
        }
        ComputedFields: never
        Insert: {
          body?: string | null
          created_at?: string | null
          embedding?: unknown
          generation?: number | null
          id?: string | null
          model?: string | null
          ordinal?: number | null
          prompt_version?: string | null
          provenance?: Json | null
          session_id?: string | null
          superseded_at?: string | null
          type?: string | null
        }
        Update: {
          body?: string | null
          created_at?: string | null
          embedding?: unknown
          generation?: number | null
          id?: string | null
          model?: string | null
          ordinal?: number | null
          prompt_version?: string | null
          provenance?: Json | null
          session_id?: string | null
          superseded_at?: string | null
          type?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "voice_session_deposits_prompt_version_fkey"
            columns: ["prompt_version"]
            isOneToOne: false
            referencedRelation: "summarization_prompts"
            referencedColumns: ["version"]
          },
          {
            foreignKeyName: "voice_session_deposits_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      real_voice_session_deposits: {
        Row: {
          body: string | null
          created_at: string | null
          embedding: unknown
          generation: number | null
          id: string | null
          model: string | null
          ordinal: number | null
          prompt_version: string | null
          provenance: Json | null
          session_id: string | null
          superseded_at: string | null
          type: string | null
        }
        ComputedFields: never
        Relationships: [
          {
            foreignKeyName: "voice_session_deposits_prompt_version_fkey"
            columns: ["prompt_version"]
            isOneToOne: false
            referencedRelation: "summarization_prompts"
            referencedColumns: ["version"]
          },
          {
            foreignKeyName: "voice_session_deposits_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "voice_sessions"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      append_node_processing_log: {
        Args: {
          p_detail?: Json
          p_node_id: string
          p_outcome?: string
          p_phase: string
        }
        Returns: string
      }
      append_processing_log: {
        Args: {
          p_board_id: string
          p_client_id: string
          p_entry: Json
          p_user_id: string
        }
        Returns: undefined
      }
      append_voice_session_processing_log: {
        Args: { p_entries: Json; p_session_id: string; p_unless_phase?: string }
        Returns: number
      }
      create_voice_session: {
        Args: {
          p_anchor_edge_id: string
          p_board_id?: string
          p_board_snapshot: Json
          p_client_from?: string
          p_client_to?: string
          p_mode?: string
          p_session_kind: string
          p_started_at: string
        }
        Returns: {
          anchor_edge_id: string | null
          board_snapshot: NonNullable<Json>
          elevenlabs_conversation_id: string | null
          end_reason: string | null
          ended_at: string | null
          id: string
          pipeline: string | null
          processing_log: NonNullable<Json>
          session_kind: string
          started_at: string
          summary: string | null
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "voice_sessions"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      end_voice_session: {
        Args: {
          p_end_reason: string
          p_ended_at: string
          p_log: Json
          p_session_id: string
        }
        Returns: {
          anchor_edge_id: string | null
          board_snapshot: NonNullable<Json>
          elevenlabs_conversation_id: string | null
          end_reason: string | null
          ended_at: string | null
          id: string
          pipeline: string | null
          processing_log: NonNullable<Json>
          session_kind: string
          started_at: string
          summary: string | null
          user_id: string
        }
        SetofOptions: {
          from: "*"
          to: "voice_sessions"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      insert_voice_session_deposits: {
        Args: {
          p_model: string
          p_prompt_version: string
          p_regenerate?: boolean
          p_rows: Json
          p_session_id: string
        }
        Returns: number
      }
      match_retrieval_context: {
        Args: {
          p_board_id: string
          p_excluded_node_ids: string[]
          p_live_node_ids: string[]
          p_match_threshold: number
          p_total_cap: number
          query_embedding: unknown
        }
        Returns: {
          content: string
          node_type: string
          ref_id: string
          score: number
          similarity: number
          source: string
          speaker: string
        }[]
      }
      patch_node_data: {
        Args: {
          p_board_id: string
          p_client_id: string
          p_patch: Json
          p_user_id: string
        }
        Returns: undefined
      }
      replace_board_contents: {
        Args: { p_board_id: string; p_edges: Json; p_nodes: Json }
        Returns: Json
      }
      voice_sessions_needing_deposits: {
        Args: {
          p_ended_before?: string
          p_limit?: number
          p_max_failures?: number
          p_stale_after?: string
        }
        Returns: string[]
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const
