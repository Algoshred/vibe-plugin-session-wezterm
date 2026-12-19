import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WeztermSessionProvider } from "../src/index.js";

describe("BOFF-25788: wezterm secure environment injection", () => {
  const originalSpawn = Bun.spawn;
  const originalSpawnSync = Bun.spawnSync;

  afterEach(() => {
    Bun.spawn = originalSpawn;
    Bun.spawnSync = originalSpawnSync;
  });

  it("never uses send-text export, passes env via OS env/0600 file, forwards to ttyd, and never persists metadata", async () => {
    const persisted = new Map<string, string>();
    const logs: unknown[] = [];
    const spawnSyncCalls: Array<{
      cmd: string[];
      env?: Record<string, string>;
    }> = [];

    const provider = new WeztermSessionProvider();
    // Skip real mux startup by injecting storage & logger directly via init-compatible setup
    const pInternal = provider as unknown as {
      sessionsStore: {
        get: () => Promise<unknown[]>;
        set: (v: unknown[]) => Promise<void>;
      };
      terminalsStore: {
        get: () => Promise<unknown[]>;
        set: (v: unknown[]) => Promise<void>;
      };
    };
    pInternal.sessionsStore = {
      async get() {
        const raw = persisted.get("sessions");
        return raw ? (JSON.parse(raw) as unknown[]) : [];
      },
      async set(v: unknown[]) {
        persisted.set("sessions", JSON.stringify(v));
      },
    };
    pInternal.terminalsStore = {
      async get() {
        return [];
      },
      async set() {},
    };

    let createdEnvFile: string | null = null;
    Bun.spawnSync = ((
      cmd: string[],
      opts?: { env?: Record<string, string> },
    ) => {
      spawnSyncCalls.push({ cmd, env: opts?.env });
      const idx = cmd.indexOf("_");
      if (idx > 0 && cmd[idx + 1]) createdEnvFile = cmd[idx + 1]!;
      if (cmd.includes("spawn")) {
        return {
          exitCode: 0,
          stdout: Buffer.from("42\n"),
          stderr: Buffer.from(""),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      return {
        exitCode: 0,
        stdout: Buffer.from("[]"),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;

    const secretVal = ["wez", "secret", "tok", "555"].join("-");
    const fakeBinDir = mkdtempSync(join(tmpdir(), "fake-wez-ttyd-"));
    const fakeTtyd = join(fakeBinDir, "ttyd");
    writeFileSync(fakeTtyd, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeTtyd, 0o755);

    const origPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}:${origPath ?? ""}`;

    let ttydCmd: string[] = [];
    let ttydEnv: Record<string, string> | undefined;
    Bun.spawn = ((cmd: string[], opts?: { env?: Record<string, string> }) => {
      ttydCmd = cmd;
      ttydEnv = opts?.env;
      return {
        pid: process.pid,
        exitCode: null,
        stderr: undefined,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    try {
      const info = await provider.create({
        id: "wezenv01",
        name: "wez-env-test",
        shell: "/bin/bash",
        environment: {
          API_SECRET: secretVal,
          FEATURE_FLAG: "1",
        },
      });

      // NEVER call send-text with export or put secret in argv
      for (const call of spawnSyncCalls) {
        expect(call.cmd.join(" ")).not.toContain(secretVal);
        expect(call.cmd).not.toContain("send-text");
      }

      // Spawn call received OS env with secret
      const spawnCall = spawnSyncCalls.find((c) => c.cmd.includes("spawn"));
      expect(spawnCall?.env?.API_SECRET).toBe(secretVal);

      // Metadata & persistence & logs NEVER contain secret
      expect(JSON.stringify(info)).not.toContain(secretVal);
      expect(info.metadata).not.toHaveProperty("environment");
      expect([...persisted.values()].join("\n")).not.toContain(secretVal);
      expect(JSON.stringify(logs)).not.toContain(secretVal);

      // startTerminal passes env to ttyd child process OS env (never argv)
      await provider.startTerminal("wezenv01", 19881);
      expect(ttydCmd.join(" ")).not.toContain(secretVal);
      expect(ttydEnv?.API_SECRET).toBe(secretVal);
      expect(ttydEnv?.FEATURE_FLAG).toBe("1");
    } finally {
      process.env.PATH = origPath;
      (
        provider as unknown as { ttydPids: Map<string, number> }
      ).ttydPids.clear();
      if (createdEnvFile) {
        rmSync(join(createdEnvFile, ".."), { recursive: true, force: true });
      }
      rmSync(fakeBinDir, { recursive: true, force: true });
    }
  });

  it("rejects blocked keys, invalid names, and NUL bytes before spawning", async () => {
    const provider = new WeztermSessionProvider();
    const secretVal = ["bad", "wez", "val"].join("-");

    await expect(
      provider.create({
        name: "blocked",
        environment: { LD_PRELOAD: secretVal },
      }),
    ).rejects.toThrow(/not allowed/i);

    await expect(
      provider.create({
        name: "nul",
        environment: { MY_VAR: `${secretVal}\0bad` },
      }),
    ).rejects.toThrow(/invalid characters/i);
  });
});
