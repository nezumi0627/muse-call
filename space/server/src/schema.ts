import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per spoken/typed turn in the call, kept so the conversation
// survives reloads and can be fed back to the model as context.
export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton row (id = 1): where the voice server (STT/TTS on Muse's VM,
// reached through a dev tunnel) lives and the bearer token for it. Written
// by the agent via setVoiceConfig; the client reads it via getVoiceConfig
// and talks to the voice server directly. No row = voice server not
// connected yet.
export const voiceConfig = sqliteTable("voice_config", {
  id: integer("id").primaryKey(),
  baseUrl: text("base_url").notNull(),
  token: text("token").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton row (id = 1): the call persona. Both columns are optional.
// No row (or both empty) means "no forced character": the model speaks as
// itself (Muse) under its own name and persona. Setting assistantName
// and/or personaNote overrides that — e.g. the owner's setup names the
// assistant ハンバーグくん. Written via setPersonaConfig; read by
// sendMessage (prompt) and by the client (display name).
export const personaConfig = sqliteTable("persona_config", {
  id: integer("id").primaryKey(),
  assistantName: text("assistant_name"),
  personaNote: text("persona_note"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
