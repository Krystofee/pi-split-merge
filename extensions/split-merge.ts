/**
 * /split — naklonuje aktuální session do nového souboru a otevře ji
 * v novém vertikálním panelu (iTerm2 split / tmux split pro Termius).
 *
 * /merge [instrukce] — v rozdělené session shrne, co se od splitu stalo,
 * a doručí summary do rodičovské pi instance přes file inbox
 * (~/.pi/agent/merge-inbox/). Každá pi instance s tímto extensionem
 * hlídá inbox pro svoji session a summary si injectne do konverzace.
 */
import {
  complete,
  type Context,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const INBOX_DIR = path.join(os.homedir(), ".pi", "agent", "merge-inbox");
const ERROR_LOG = path.join(os.homedir(), ".pi", "agent", "merge-error.log");

function logDebug(stage: string, data: unknown): void {
  try {
    fs.appendFileSync(ERROR_LOG, `[${new Date().toISOString()}] ${stage}: ${JSON.stringify(data, null, 2)}\n\n`);
  } catch {}
}

const MERGE_PROMPT = `Shrň následující úsek konverzace z vedlejší ("split") pi session pro hlavní vlákno, ze kterého byla odštěpena.
Zachyť: co se řešilo, k čemu jsme došli, jaká padla rozhodnutí, a hlavně jaké změny v kódu/souborech proběhly (konkrétní soubory).
Piš jazykem konverzace, stručně, max ~15 řádků.`;

function cloneSessionFile(sessionFile: string): string {
  const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
  const header = JSON.parse(lines[0]);

  // nový id + parentSession, jinak by /resume viděl dvě session se stejným id
  header.id = randomUUID();
  header.timestamp = new Date().toISOString();
  header.parentSession = sessionFile;
  lines[0] = JSON.stringify(header);

  const ts = header.timestamp.replace(/[:.]/g, "-");
  const newFile = path.join(path.dirname(sessionFile), `${ts}_${header.id}.jsonl`);
  fs.writeFileSync(newFile, lines.join("\n"));
  return newFile;
}

function entryText(msg: any): string {
  return (Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content) }])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n")
    .trim();
}

/** Zprávy aktuální branche, které ještě nejsou v parent session souboru. */
function messagesSinceSplit(ctx: ExtensionContext, parentFile: string): string {
  const parentIds = new Set<string>();
  for (const line of fs.readFileSync(parentFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.id) parentIds.add(obj.id);
    } catch {}
  }

  const parts: string[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || parentIds.has(entry.id)) continue;
    const msg: any = (entry as any).message;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = entryText(msg);
    if (!text) continue;
    parts.push(`[${msg.role}]\n${text.length > 6000 ? `${text.slice(0, 6000)}\n[...zkráceno]` : text}`);
  }
  return parts.join("\n\n");
}

export default function (pi: ExtensionAPI) {
  // ── /split ─────────────────────────────────────────────────────────────────
  pi.registerCommand("split", {
    description: "Clone session into a new vertical pane (iTerm2/tmux)",
    handler: async (_args, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        ctx.ui.notify("Session není uložená na disku (ephemeral), není co klonovat.", "error");
        return;
      }

      const newFile = cloneSessionFile(sessionFile);
      const cmd = `cd ${JSON.stringify(ctx.cwd)} && pi --session ${JSON.stringify(newFile)}`;

      try {
        if (process.env.TMUX) {
          // tmux — funguje i v Termius
          await execFileAsync("tmux", ["split-window", "-h", "-c", ctx.cwd, cmd]);
        } else if (process.env.TERM_PROGRAM === "iTerm.app") {
          const script = `
            tell application "iTerm2"
              tell current session of current window
                set newSession to (split vertically with same profile)
              end tell
              tell newSession to write text ${JSON.stringify(cmd)}
            end tell`;
          await execFileAsync("osascript", ["-e", script]);
        } else {
          ctx.ui.notify(
            `Neumím otevřít pane (nejsi v iTerm2 ani tmux). Klon: ${newFile}\nSpusť ručně: pi --session ${newFile}`,
            "warning",
          );
          return;
        }
        ctx.ui.notify(`Session naklonována do nového pane: ${path.basename(newFile)} (zpátky pak /merge)`, "info");
      } catch (err: any) {
        ctx.ui.notify(`Split selhal: ${err?.message ?? err}`, "error");
      }
    },
  });

  // ── /merge ─────────────────────────────────────────────────────────────────
  pi.registerCommand("merge", {
    description: "Pošli summary této split session do rodičovské pi instance",
    handler: async (args, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        ctx.ui.notify("Session není na disku.", "error");
        return;
      }
      const header = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n")[0]);
      const parentFile: string | undefined = header.parentSession;
      if (!parentFile || !fs.existsSync(parentFile)) {
        ctx.ui.notify("Tahle session nemá rodiče (nevznikla přes /split).", "error");
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify("Není vybraný model.", "error");
        return;
      }

      const newContent = messagesSinceSplit(ctx, parentFile);
      if (!newContent) {
        ctx.ui.notify("Od splitu se nic nestalo, není co mergovat.", "warning");
        return;
      }

      try {
        ctx.ui.notify("merge: generuju summary…", "info");
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
        if (!auth.ok || !auth.apiKey) throw new Error(auth.ok ? `No API key for ${ctx.model.provider}` : auth.error);

        const userMsg: UserMessage = {
          role: "user",
          content: [{ type: "text", text: args?.trim() ? `${newContent}\n\n[extra instrukce pro summary]\n${args.trim()}` : newContent }],
          timestamp: Date.now(),
        };
        const response = await complete(
          ctx.model,
          { systemPrompt: MERGE_PROMPT, messages: [userMsg] } as Context,
          {
            apiKey: auth.apiKey,
            headers: auth.headers,
            // dost prostoru i pro thinking tokeny, ať summary nevyjde prázdné
          maxTokens: Math.min(ctx.model.maxTokens ?? 32000, 32000),
            // custom provider (claude-code) jede přes streamSimple a thinking řídí
            // přes `reasoning`; plain anthropic přes `thinkingEnabled`/`effort`.
            // Bez toho se pošle thinking.type=disabled, což fable-5 odmítá (400).
            reasoning: "low",
            thinkingEnabled: true,
            effort: "low",
          } as any,
        );
        const summary = response.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n")
          .trim();
        if (!summary) {
          logDebug("empty-summary", {
            stopReason: response.stopReason,
            errorMessage: (response as any).errorMessage,
            usage: response.usage,
            contentTypes: response.content.map((c) => c.type),
            content: response.content,
          });
          throw new Error("summary vyšlo prázdné (detail v ~/.pi/agent/merge-error.log)");
        }

        fs.mkdirSync(INBOX_DIR, { recursive: true });
        const target = path.join(INBOX_DIR, `${path.basename(parentFile, ".jsonl")}.${Date.now()}.md`);
        fs.writeFileSync(target, summary);
        ctx.ui.notify("merge: summary doručeno rodičovské session ✓", "info");
      } catch (err: any) {
        ctx.ui.notify(`merge selhal: ${err?.message ?? err}`, "error");
      }
    },
  });

  // ── inbox watcher (běží v každé pi instanci) ──────────────────────────────
  let timer: ReturnType<typeof setInterval> | null = null;

  pi.on("session_start", async (_event, ctx) => {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !fs.existsSync(INBOX_DIR)) return;
      const prefix = `${path.basename(sessionFile, ".jsonl")}.`;
      for (const f of fs.readdirSync(INBOX_DIR)) {
        if (!f.startsWith(prefix)) continue;
        const full = path.join(INBOX_DIR, f);
        try {
          const summary = fs.readFileSync(full, "utf8");
          fs.unlinkSync(full);
          pi.sendMessage(
            { customType: "split-merge", content: `Summary ze /split session (merge):\n\n${summary}`, display: true },
            { deliverAs: "steer" },
          );
          ctx.ui.notify("Přišel /merge ze split session", "info");
        } catch {}
      }
    }, 2000);
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    timer = null;
  });
}
