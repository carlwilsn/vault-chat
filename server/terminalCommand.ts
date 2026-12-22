// The `vault-chat` terminal command on the box (server/deploy/vault-chat-terminal.mjs), kept beside the front in
// <state>/bin/: the laptop's command runs it over SSH when this server is down, so it must not need this bundle.
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import SOURCE from "./deploy/vault-chat-terminal.mjs?raw";

export function installTerminalCommand(stateDir: string, home = process.env.HOME || homedir()): void {
  try {
    const file = join(stateDir, "bin", "vault-chat-terminal.mjs");
    if (!existsSync(file) || readFileSync(file, "utf8") !== SOURCE) {
      mkdirSync(join(stateDir, "bin"), { recursive: true });
      writeFileSync(`${file}.new`, SOURCE, { mode: 0o755 });
      renameSync(`${file}.new`, file);
    }
    // The box's own server (not a test's): `vault-chat` in the user's own bin folder too.
    const link = join(home, ".local", "bin", "vault-chat");
    if (stateDir === join(home, ".local", "state", "vault-chat-server") && process.platform === "linux" && !existsSync(link)) {
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      symlinkSync(file, link);
    }
  } catch (e) {
    console.warn(`[terminal] could not install the vault-chat command: ${(e as Error).message}`);
  }
}
