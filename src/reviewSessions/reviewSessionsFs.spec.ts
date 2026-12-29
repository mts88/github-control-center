import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive, parseProcessTable, readProcessTable, readSessions, watchSessions } from "./reviewSessionsFs";

describe("readSessions", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ghcc-sessions-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns nothing for a directory that does not exist", async () => {
    expect(await readSessions(join(dir, "missing"), "darwin")).toEqual({ sessions: [], unreadable: [] });
  });

  it("reads the session files and ignores everything else in the folder", async () => {
    await writeFile(join(dir, "100.json"), JSON.stringify({ pid: 100, cwd: "/a", status: "idle" }));
    await writeFile(join(dir, "100.0123abcd.key"), "not for us");
    await writeFile(join(dir, "notes.txt"), "{}");

    const result = await readSessions(dir, "darwin");

    expect(result.sessions).toEqual([{ pid: 100, cwd: "/a", status: "idle", statusUpdatedAt: undefined, startedAt: undefined, procStart: undefined }]);
    expect(result.unreadable).toEqual([]);
  });

  it("skips a file that is not JSON or not a session, and names it", async () => {
    await writeFile(join(dir, "100.json"), JSON.stringify({ pid: 100, cwd: "/a" }));
    await writeFile(join(dir, "200.json"), "{ half written");
    await writeFile(join(dir, "300.json"), JSON.stringify({ version: "9.0.0", processId: 300 }));

    const result = await readSessions(dir, "darwin");

    expect(result.sessions.map((session) => session.pid)).toEqual([100]);
    expect(result.unreadable.sort()).toEqual(["200.json", "300.json"]);
  });

  it("skips a session written for another pid namespace", async () => {
    await writeFile(join(dir, "100.json"), JSON.stringify({ pid: 100, cwd: "/a", pidDomain: "linux" }));

    expect((await readSessions(dir, "darwin")).sessions).toEqual([]);
  });
});

describe("parseProcessTable", () => {
  it("reads pid, parent pid and start time from each line", () => {
    const table = parseProcessTable("    1     0 Mon Dec 28 08:00:00 2026\n 7257 95929 Tue Dec 29 09:12:23 2026\n");

    expect(table.get(7257)).toEqual({ pid: 7257, ppid: 95929, startedAt: "Tue Dec 29 09:12:23 2026" });
    expect(table.size).toBe(2);
  });

  it("skips lines it does not understand", () => {
    expect(parseProcessTable("PID PPID STARTED\n\ngarbage\n").size).toBe(0);
  });
});

describe("readProcessTable", () => {
  it("is not attempted on Windows", async () => {
    expect(await readProcessTable("win32")).toBeUndefined();
  });

  it("contains this process with its real parent wherever ps exists", async () => {
    const expectedParent = process.platform === "win32" ? undefined : process.ppid;

    const table = await readProcessTable(process.platform);

    expect(table?.get(process.pid)?.ppid).toBe(expectedParent);
  });
});

describe("isProcessAlive", () => {
  it("is true for a running process", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("is false for a process that has exited", () => {
    const exited = spawnSync(process.execPath, ["-e", ""]);

    expect(isProcessAlive(exited.pid)).toBe(false);
  });
});

describe("watchSessions", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ghcc-watch-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reports a session file being written", async () => {
    const onChange = vi.fn();
    const watcher = watchSessions(dir, onChange);

    await writeFile(join(dir, "100.json"), "{}");

    await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 5000 });
    watcher.dispose();
  });

  it("stays silent after it is disposed", async () => {
    const onChange = vi.fn();
    const watcher = watchSessions(dir, onChange);
    watcher.dispose();

    await writeFile(join(dir, "100.json"), "{}");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(onChange).not.toHaveBeenCalled();
  });

  it("is a no-op for a directory that does not exist, and says it is not watching", () => {
    const watcher = watchSessions(join(dir, "missing"), vi.fn());

    expect(watcher.isWatching()).toBe(false);
    expect(() => watcher.dispose()).not.toThrow();
  });

  it("says it is watching until it is disposed", () => {
    const watcher = watchSessions(dir, vi.fn());

    expect(watcher.isWatching()).toBe(true);
    watcher.dispose();

    expect(watcher.isWatching()).toBe(false);
  });
});
