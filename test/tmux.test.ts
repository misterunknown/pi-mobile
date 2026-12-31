import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { countPis, findTmux, pickSession, type Run, spawnInTmux } from "../src/tmux.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
	const d = mkdtempSync(join(tmpdir(), "remote-tmux-"));
	dirs.push(d);
	return d;
};

test("pi processes are counted per tmux session, anywhere under a pane; the most pi wins, a tie the one used last", () => {
	const panes = "$0\t100\n$0\t200\n$1\t300\n$2\t400\n";
	const ps = [
		"  100     1 -bash",
		"  101   100 pi",
		"  102   101 /usr/bin/bash -c ls", // pi's tool
		"  200     1 -bash",
		"  201   200 /home/u/.local/bin/pi --remote",
		"  300     1 -bash",
		"  301   300 vim pi.md", // not a pi
		"  400     1 -bash",
		"  401   400 pi",
	].join("\n");
	const counts = countPis(panes, ps);
	assert.deepEqual([...counts], [["$0", 2], ["$1", 0], ["$2", 1]]);
	assert.equal(pickSession([{ id: "$1", name: "a", activity: 9, pis: 0 }, { id: "$0", name: "b", activity: 1, pis: 2 }])?.name, "b");
	assert.equal(pickSession([{ id: "$1", name: "old", activity: 5, pis: 1 }, { id: "$2", name: "recent", activity: 8, pis: 1 }])?.name, "recent");
	assert.equal(pickSession([]), undefined);
	assert.equal(findTmux("/nonexistent:/also-not"), false);
});

/** A fake tmux: sessions and panes as given, every call logged. */
function fakeTmux(sessions: string, panes = "", ps = "", alive = true) {
	const calls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
	const exec: Run = async (cmd, args, env) => {
		calls.push({ args: [cmd, ...args], env });
		if (cmd === "ps") return ps;
		if (args[0] === "list-sessions") {
			if (!sessions) throw new Error("no server running on /tmp/tmux-1000/default");
			return sessions;
		}
		if (args[0] === "list-panes") return panes;
		if (args[0] === "new-window" || args[0] === "new-session") return "%7\n";
		if (args[0] === "display-message") return alive ? "%7 0\n" : "\n";
		throw new Error(`unexpected tmux ${args[0]}`);
	};
	return { exec, calls };
}

test("a new session goes into a new window of the tmux session with the most pi, without taking focus", async () => {
	const cwd = tmp();
	const t = fakeTmux("$0\tmain\t100\n$3\twork\t50\n", "$0\t10\n$3\t30\n", "10 1 -bash\n30 1 -bash\n31 30 pi\n");
	const r = await spawnInTmux({ cwd, prompt: "fix it", spawnId: "s1" }, { run: t.exec, command: ["pi", "fix it", "--remote"], settleMs: 0 });
	assert.deepEqual(r, { name: cwd.split("/").pop(), session: "work", created: false });
	const nw = t.calls.find((c) => c.args[1] === "new-window")!.args;
	assert.deepEqual(nw.slice(nw.indexOf("-t"), nw.indexOf("-t") + 2), ["-t", "$3:"]);
	assert.ok(nw.includes("-d"), "the window doesn't take focus");
	assert.deepEqual(nw.slice(nw.indexOf("-e"), nw.indexOf("-e") + 2), ["-e", "PI_MOBILE_SPAWN=s1"]);
	assert.deepEqual(nw.slice(nw.indexOf("--") + 1), ["pi", "fix it", "--remote"]);
	assert.deepEqual(nw.slice(nw.indexOf("-c"), nw.indexOf("-c") + 2), ["-c", cwd]);
});

test("with no tmux session it creates a detached one named pi, without pi's own markers in its environment", async () => {
	const cwd = tmp();
	const t = fakeTmux("");
	const saved = { ...process.env };
	Object.assign(process.env, { PI_CODING_AGENT: "true", AI_AGENT: "pi" });
	try {
		const r = await spawnInTmux({ cwd, spawnId: "s2" }, { run: t.exec, command: ["pi", "--remote"], settleMs: 0 });
		assert.equal(r.created, true);
		const ns = t.calls.find((c) => c.args[1] === "new-session")!;
		assert.deepEqual(ns.args.slice(ns.args.indexOf("-s"), ns.args.indexOf("-s") + 2), ["-s", "pi"]);
		assert.equal(ns.env?.PI_CODING_AGENT, undefined);
		assert.equal(ns.env?.AI_AGENT, undefined);
		assert.equal(ns.env?.HOME, process.env.HOME);
	} finally {
		for (const k of ["PI_CODING_AGENT", "AI_AGENT"]) if (!(k in saved)) delete process.env[k];
	}
	await assert.rejects(spawnInTmux({ cwd, spawnId: "s3" }, { run: fakeTmux("", "", "", false).exec, command: ["pi"], settleMs: 0 }), /pi quit right after it started/);
	await assert.rejects(spawnInTmux({ cwd: "relative", spawnId: "s4" }, { run: t.exec, settleMs: 0 }), /absolute/);
});

test("real tmux: the first start creates session pi, the next adds a window to it", { skip: !findTmux() && "tmux not installed" }, async () => {
	// A throwaway server: its own socket folder, never the tmux this test may run in.
	const sockets = tmp();
	const env: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: sockets };
	delete env.TMUX;
	delete env.TMUX_PANE;
	const exec: Run = (cmd, args, e) =>
		new Promise((resolve, reject) =>
			execFile(cmd, args, { env: { ...(e ?? env), TMUX_TMPDIR: sockets, TMUX: "" } }, (err, out, stderr) => (err ? reject(new Error(String(stderr) || err.message)) : resolve(String(out)))),
		);
	const cwd = tmp();
	try {
		const first = await spawnInTmux({ cwd, spawnId: "a" }, { run: exec, command: ["sleep", "30"], settleMs: 300 });
		assert.deepEqual([first.session, first.created], ["pi", true]);
		assert.ok((await exec("tmux", ["display-message", "-p", "#{socket_path}"])).startsWith(sockets), "the throwaway server");
		const second = await spawnInTmux({ cwd, spawnId: "b" }, { run: exec, command: ["sleep", "30"], settleMs: 300 });
		assert.deepEqual([second.session, second.created], ["pi", false]);
		const windows = await exec("tmux", ["list-windows", "-t", "pi", "-F", "#{pane_start_path} #{pane_current_command}"]);
		assert.deepEqual(windows.trim().split("\n"), [`${cwd} sleep`, `${cwd} sleep`]);
		await assert.rejects(spawnInTmux({ cwd, spawnId: "c" }, { run: exec, command: ["false"], settleMs: 300 }), /pi quit right after/);
	} finally {
		await exec("tmux", ["kill-server"]).catch(() => {});
	}
});
