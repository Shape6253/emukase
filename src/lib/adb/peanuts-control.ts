import { primaryStorageForUser } from "./android-user";
import { EMULATORS } from "./emulators";
import type { EmulatorUiContext } from "./emulator-ui";
import { checkActivityStart, shellCommand } from "./transport";

export const PEANUTS_PACKAGE = EMULATORS.peanuts.packages[0];

/** What Peanuts Native reports about its own setup (peanuts-docs/development/CONTROL.md). */
export interface PeanutsStatus {
  keys: boolean;
  firmware: boolean;
  gameFolders: readonly string[];
}

interface ControlResult {
  ok: boolean;
  error?: string;
  message?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseStatus(text: string, token: string): { result: ControlResult; status: PeanutsStatus } | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  const last = record(record(value)?.last_result);
  if (last?.id !== token || last.pending !== false) return undefined;
  const app = record(record(value)?.app);
  const folders = record(app?.folders)?.game_folders;
  if (typeof last.ok !== "boolean" || typeof app?.keys !== "boolean" || typeof app.firmware !== "boolean" || !Array.isArray(folders)) {
    throw new Error("Peanuts Native reported an unsupported control status.");
  }
  const gameFolders = folders.map((folder) => record(folder)?.path);
  if (gameFolders.some((path) => typeof path !== "string")) throw new Error("Peanuts Native reported an invalid game folder.");
  return {
    result: { ok: last.ok, error: typeof last.error === "string" ? last.error : undefined, message: typeof last.message === "string" ? last.message : undefined },
    status: { keys: app.keys, firmware: app.firmware, gameFolders: gameFolders as string[] },
  };
}

/** Run one command through the app's DUMP-guarded control activity and wait for its own answer. */
export async function peanutsControl(
  context: EmulatorUiContext, command: string, args: Readonly<Record<string, string>> = {}, timeoutMs = 30_000,
): Promise<PeanutsStatus> {
  const statusPath = `${primaryStorageForUser(context.user)}/Android/data/${PEANUTS_PACKAGE}/files/ctl/status.json`;
  const deadline = Date.now() + timeoutMs;
  // Settings builds its sections after opening; only that documented answer is retried.
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = `emukase-${crypto.randomUUID()}`;
    const extras = Object.entries({ cmd: command, ...args, id: token }).flatMap(([key, value]) => ["-e", key, value]);
    checkActivityStart(await context.device.shell(shellCommand("am", "start", "--user", String(context.user),
      "-n", `${PEANUTS_PACKAGE}/dev.peanuts.ctl.Command`, ...extras)));
    let answer: ReturnType<typeof parseStatus>;
    while (!answer) {
      context.signal?.throwIfAborted();
      if (Date.now() > deadline) throw new Error("Peanuts Native did not answer its control command. Update Peanuts Native and retry.");
      answer = parseStatus(await context.device.shell(`${shellCommand("cat", statusPath)} 2>/dev/null || true`), token);
    }
    if (answer.result.ok) return answer.status;
    if (answer.result.error !== "no_section") {
      throw new Error(`Peanuts Native refused ${command}.${answer.result.message ? ` ${answer.result.message}` : ""}`);
    }
  }
  throw new Error("Peanuts Native did not open its settings section.");
}
