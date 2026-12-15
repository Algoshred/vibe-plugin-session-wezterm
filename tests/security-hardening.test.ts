import { afterEach, describe, expect, it } from "bun:test";
import { buildTtydArgs, WeztermSessionProvider } from "../src/index.js";

describe("BOFF-17632 & BOFF-17633: wezterm logging redaction and ttyd loopback/auth", () => {
  const origCred = process.env.VIBE_TTYD_CREDENTIAL;

  afterEach(() => {
    if (origCred === undefined) delete process.env.VIBE_TTYD_CREDENTIAL;
    else process.env.VIBE_TTYD_CREDENTIAL = origCred;
  });

  it("binds ttyd explicitly to loopback 127.0.0.1 by default", () => {
    delete process.env.VIBE_TTYD_CREDENTIAL;
    const args = buildTtydArgs("/usr/bin/ttyd", 7881, ["/bin/bash"]);
    const iIdx = args.indexOf("-i");
    expect(iIdx).toBeGreaterThan(0);
    expect(args[iIdx + 1]).toBe("127.0.0.1");
    expect(args).toContain("--writable");
    expect(args).toContain("--port");
    expect(args).toContain("7881");
  });

  it("rejects wildcard bind hosts for ttyd", () => {
    for (const bad of ["", "0.0.0.0", "::", "[::]", "*"]) {
      expect(() =>
        buildTtydArgs("/usr/bin/ttyd", 7881, ["/bin/bash"], { host: bad }),
      ).toThrow(/wildcard/i);
    }
  });

  it("attaches -c credential when configured and rejects malformed values", () => {
    const cred = ["vibe", ["synth", "pass", "456"].join("-")].join(":");
    const args = buildTtydArgs("/usr/bin/ttyd", 7881, ["/bin/bash"], {
      credential: cred,
    });
    const cIdx = args.indexOf("-c");
    expect(cIdx).toBeGreaterThan(0);
    expect(args[cIdx + 1]).toBe(cred);

    process.env.VIBE_TTYD_CREDENTIAL = cred;
    const envArgs = buildTtydArgs("/usr/bin/ttyd", 7881, ["/bin/bash"]);
    expect(envArgs).toContain("-c");
    expect(envArgs).toContain(cred);

    expect(() =>
      buildTtydArgs("/usr/bin/ttyd", 7881, ["/bin/bash"], {
        credential: "invalid",
      }),
    ).toThrow(/username:password/i);
  });

  it("never logs raw terminal commands or keystrokes in debug mode", async () => {
    const entries: Array<{
      level: string;
      msg: string;
      meta?: Record<string, unknown>;
    }> = [];
    const logger = {
      debug: (_s: string, msg: string, meta?: Record<string, unknown>) =>
        entries.push({ level: "debug", msg, meta }),
      info: (_s: string, msg: string, meta?: Record<string, unknown>) =>
        entries.push({ level: "info", msg, meta }),
      warn: (_s: string, msg: string, meta?: Record<string, unknown>) =>
        entries.push({ level: "warn", msg, meta }),
      error: (_s: string, msg: string, meta?: Record<string, unknown>) =>
        entries.push({ level: "error", msg, meta }),
    };

    const sessions = [
      {
        id: "sess-w1",
        name: "test",
        status: "active",
        provider: "wezterm",
        createdAt: new Date().toISOString(),
        metadata: { weztermPaneId: 99999 },
      },
    ];
    const provider = new WeztermSessionProvider();
    await provider
      .init({
        logger,
        storage: {
          get: async (_ns: string, key: string) =>
            (key === "sessions" ? sessions : null) as never,
          set: async () => undefined,
          delete: async () => true,
        },
      })
      .catch(() => undefined);

    const secretCmd = [
      "export",
      "DB_PASS=" + ["synth", "db", "888"].join("_"),
    ].join(" ");
    const secretKeys = ["wez", "secret", "keys", "77"].join("-");

    await provider.sendCommand("sess-w1", secretCmd).catch(() => undefined);
    await provider.sendKeys("sess-w1", secretKeys).catch(() => undefined);

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(secretCmd);
    expect(serialized).not.toContain(secretKeys);

    const debugCmd = entries.find(
      (e) => e.level === "debug" && e.msg === "Sending command",
    );
    expect(debugCmd?.meta).toEqual({
      sessionId: "sess-w1",
      length: secretCmd.length,
    });

    const debugKeys = entries.find(
      (e) => e.level === "debug" && e.msg === "Sending keys",
    );
    expect(debugKeys?.meta).toEqual({
      sessionId: "sess-w1",
      length: secretKeys.length,
    });
  });
});
