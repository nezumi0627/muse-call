// Muse Call actions: the brain of the phone call, plus voice-server and
// persona config.
//
// sendMessage stores the user's turn, feeds the recent conversation to
// ctx.inference.complete() with the configured persona (or, when none is
// set, the model's own identity as Muse — no forced character), stores the
// reply, and returns it with the inference latency so the client can show
// it in the diagnostics line.
//
// Speech itself does not pass through these actions: the client streams
// microphone PCM to the voice server on Muse's VM (STT) and plays back its
// Supertonic 3 synthesis (TTS). getVoiceConfig/setVoiceConfig only hand the
// client that server's base URL and bearer token. The agent writes the
// config with setVoiceConfig once the tunnel is up; until then the client
// shows 音声サーバー未接続 and falls back to text input.

import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";
import { desc, eq } from "drizzle-orm";
import * as schema from "./schema";

const HISTORY_TURNS = 20; // messages (user + assistant) fed back as context
const HISTORY_SHOWN = 100;

const messageSchema = z.object({
  id: z.number(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  created_at: z.string(),
});

interface Persona {
  assistantName: string | null;
  personaNote: string | null;
}

function systemPrompt(persona: Persona): string {
  const now = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
  const name = persona.assistantName?.trim() || null;
  const note = persona.personaNote?.trim() || null;
  const identity = name
    ? [`あなたは${name}。`, note].filter(Boolean).join("\n")
    : "あなたはMuse。あなた自身の人格・名前で話す。特定のキャラクター名を名乗る必要はない。";
  return [
    identity,
    "温かく短く、結論から、1〜3文で話す。最初の文は短く（10文字前後）して、すぐ声に出せるようにする。電話で話しているので、Markdown・箇条書き・URL・絵文字は使わない。",
    "分からない記憶は知ったかぶりせず『調べるね』と言う。聞き取れなかったら素直に聞き返す。",
    `現在は${now}（日本時間）。`,
  ].join("\n");
}

// Keep the reply speakable: strip markdown decoration and URLs, collapse
// whitespace, and cap the length at a sentence boundary.
function cleanReply(raw: string): string {
  let text = raw
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`#>]/g, "")
    .replace(/^\s*[-・]\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const MAX = 240;
  if (text.length > MAX) {
    const cut = text.slice(0, MAX);
    const lastStop = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("！"), cut.lastIndexOf("？"));
    text = lastStop > 40 ? cut.slice(0, lastStop + 1) : `${cut}…`;
  }
  return text;
}

export const Actions = {
  getHistory: defineAction({
    description: "Returns the recent call conversation, oldest first.",
    request: z.object({}),
    response: z.object({ messages: z.array(messageSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.messages)
        .orderBy(desc(schema.messages.id))
        .limit(HISTORY_SHOWN);
      return {
        messages: rows
          .reverse()
          .map((row) => ({
            id: row.id,
            role: row.role,
            text: row.text,
            created_at: row.createdAt.toISOString(),
          })),
      };
    },
  }),

  sendMessage: defineAction({
    description:
      "Sends one spoken or typed turn from the user to the assistant and returns the short spoken reply plus the inference latency in milliseconds.",
    request: z.object({ text: z.string().trim().min(1).max(1000) }),
    response: z.object({
      ok: z.boolean(),
      reply: z.string().nullable(),
      error: z.string().nullable(),
      inferenceMs: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.insert(schema.messages).values({ role: "user", text: args.text });

      const personaRows = await db
        .select()
        .from(schema.personaConfig)
        .where(eq(schema.personaConfig.id, 1))
        .limit(1);
      const persona: Persona = {
        assistantName: personaRows[0]?.assistantName ?? null,
        personaNote: personaRows[0]?.personaNote ?? null,
      };
      const assistantLabel = persona.assistantName?.trim() || "Muse";

      const recent = await db
        .select()
        .from(schema.messages)
        .orderBy(desc(schema.messages.id))
        .limit(HISTORY_TURNS);
      const transcript = recent
        .reverse()
        .map((row) => `${row.role === "user" ? "ユーザー" : assistantLabel}: ${row.text}`)
        .join("\n");

      const started = Date.now();
      try {
        const out = await ctx.inference.complete(
          `これまでの会話:\n${transcript}\n\n最後のユーザーの発話に、電話らしく短く返事して。`,
          {
            schema: z.object({ reply: z.string() }),
            system: systemPrompt(persona),
            timeout_secs: 60,
          },
        );
        const inferenceMs = Date.now() - started;
        const reply = cleanReply(out.reply);
        if (!reply) {
          ctx.invalidateQueries();
          return { ok: false, reply: null, error: "返答が空だった。もう一度話しかけてみて。", inferenceMs };
        }
        await db.insert(schema.messages).values({ role: "assistant", text: reply });
        ctx.invalidateQueries();
        return { ok: true, reply, error: null, inferenceMs };
      } catch (error) {
        const inferenceMs = Date.now() - started;
        ctx.invalidateQueries();
        return {
          ok: false,
          reply: null,
          error: `返答の生成に失敗した: ${error instanceof Error ? error.message : String(error)}`,
          inferenceMs,
        };
      }
    },
  }),

  getVoiceConfig: defineAction({
    description:
      "Returns the voice server (STT/TTS) base URL and bearer token for the call client, or configured=false when none has been set yet.",
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      baseUrl: z.string().nullable(),
      token: z.string().nullable(),
      updatedAt: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.voiceConfig)
        .where(eq(schema.voiceConfig.id, 1))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return { configured: false, baseUrl: null, token: null, updatedAt: null };
      }
      return {
        configured: true,
        baseUrl: row.baseUrl,
        token: row.token,
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  }),

  setVoiceConfig: defineAction({
    description:
      "Sets (or, with empty strings, clears) the voice server base URL and bearer token the call client uses for speech recognition and synthesis.",
    request: z.object({
      baseUrl: z.string().trim().max(500),
      token: z.string().trim().max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      configured: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (!args.baseUrl && !args.token) {
        await db.delete(schema.voiceConfig).where(eq(schema.voiceConfig.id, 1));
        ctx.invalidateQueries();
        return { ok: true, configured: false, error: null };
      }
      if (!args.baseUrl || !args.token) {
        return {
          ok: false,
          configured: false,
          error: "baseUrl と token は両方指定するか、両方空にして解除してね。",
        };
      }
      let url: URL;
      try {
        url = new URL(args.baseUrl);
      } catch {
        return { ok: false, configured: false, error: "baseUrl がURLとして読めない。" };
      }
      const isLocal =
        url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
        return {
          ok: false,
          configured: false,
          error: "baseUrl は https:// で始まるURLにしてね（localhostのみ http 可）。",
        };
      }
      if (args.token.length < 8) {
        return { ok: false, configured: false, error: "token が短すぎる。" };
      }
      const baseUrl = args.baseUrl.replace(/\/+$/, "");
      await db
        .insert(schema.voiceConfig)
        .values({ id: 1, baseUrl, token: args.token, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: schema.voiceConfig.id,
          set: { baseUrl, token: args.token, updatedAt: new Date() },
        });
      ctx.invalidateQueries();
      return { ok: true, configured: true, error: null };
    },
  }),

  getPersonaConfig: defineAction({
    description:
      "Returns the call persona (assistant display name and persona note) for this Space, or configured=false when none has been set and the model speaks as itself (Muse).",
    request: z.object({}),
    response: z.object({
      configured: z.boolean(),
      assistantName: z.string().nullable(),
      personaNote: z.string().nullable(),
      updatedAt: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.personaConfig)
        .where(eq(schema.personaConfig.id, 1))
        .limit(1);
      const row = rows[0];
      if (!row) {
        return { configured: false, assistantName: null, personaNote: null, updatedAt: null };
      }
      return {
        configured: true,
        assistantName: row.assistantName,
        personaNote: row.personaNote,
        updatedAt: row.updatedAt.toISOString(),
      };
    },
  }),

  setPersonaConfig: defineAction({
    description:
      "Sets the call persona: assistantName is the name shown in the call UI and used in the reply prompt (empty = the model speaks as itself, Muse), personaNote is extra persona context for the prompt (empty = none). With both empty, the persona is cleared back to the default.",
    request: z.object({
      assistantName: z.string().trim().max(100),
      personaNote: z.string().trim().max(2000),
    }),
    response: z.object({
      ok: z.boolean(),
      configured: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (!args.assistantName && !args.personaNote) {
        await db.delete(schema.personaConfig).where(eq(schema.personaConfig.id, 1));
        ctx.invalidateQueries();
        return { ok: true, configured: false, error: null };
      }
      await db
        .insert(schema.personaConfig)
        .values({
          id: 1,
          assistantName: args.assistantName || null,
          personaNote: args.personaNote || null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.personaConfig.id,
          set: {
            assistantName: args.assistantName || null,
            personaNote: args.personaNote || null,
            updatedAt: new Date(),
          },
        });
      ctx.invalidateQueries();
      return { ok: true, configured: true, error: null };
    },
  }),

  clearHistory: defineAction({
    description: "Deletes the whole stored call conversation.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.messages);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
