// Optional tmux integration: outside herdr, the phone's "New session" opens a tmux window and starts pi
// in it. The tmux server is the one this pi runs in ($TMUX), else the user's default one.

import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { piArgs, type SpawnRequest, startFolder } from "./herdr.ts";

/** Runs a program and resolves with its output; rejects with its error output. Injectable for tests. */
export type Run = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;

const run: Run = (cmd, args, env) =>
	new Promise((resolve, reject) =>
		execFile(cmd, args, { env: env ?? process.env, timeout: 10_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) =>
			err ? reject(new Error(String(stderr).trim() || err.message)) : resolve(String(stdout)),
		),
	);

/** Whether tmux is on `path`. */
export function findTmux(path = process.env.PATH ?? ""): boolean {
	return path.split(delimiter).some((dir) => {
		try {
			accessSync(join(dir || ".", "tmux"), constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}
let onPath: boolean | undefined;
/** tmux is installed here (looked up once): this pi can start sessions in it. */
export const hasTmux = (): boolean => (onPath ??= findTmux());

/** This pi again (the same runtime and entry point), so the new window needs nothing on PATH. */
export function piCommand(argv = process.argv, execPath = process.execPath, execArgv = process.execArgv): string[] {
	const entry = argv[1];
	return entry && existsSync(entry) ? [execPath, ...execArgv, entry] : [execPath];
}

export interface TmuxSession {
	id: string;
	name: string;
	/** Last activity, in seconds. */
	activity: number;
	/** pi processes in its panes. */
	pis: number;
}

/** Where a new session goes: the tmux session with the most pi processes; a tie goes to the one used last. */
export function pickSession(sessions: TmuxSession[]): TmuxSession | undefined {
	return [...sessions].sort((a, b) => b.pis - a.pis || b.activity - a.activity)[0];
}

/**
 * pi processes per tmux session, from `tmux list-panes -a` ("session_id<TAB>pane_pid" lines) and
 * `ps -A -o pid= -o ppid= -o args=`: every process named pi anywhere under a pane's process.
 */
export function countPis(panes: string, ps: string): Map<string, number> {
	const kids = new Map<number, number[]>();
	const pi = new Set<number>();
	for (const line of ps.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
		if (!m) continue;
		const [pid, ppid] = [Number(m[1]), Number(m[2])];
		kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
		if (basename(m[3]) === "pi") pi.add(pid);
	}
	const counts = new Map<string, number>();
	for (const line of panes.split("\n")) {
		const [session, pid] = line.split("\t");
		if (!session || !pid) continue;
		let n = 0;
		const seen = new Set<number>();
		const todo = [Number(pid)];
		while (todo.length) {
			const p = todo.pop()!;
			if (seen.has(p)) continue;
			seen.add(p);
			if (pi.has(p)) n++;
			todo.push(...(kids.get(p) ?? []));
		}
		counts.set(session, (counts.get(session) ?? 0) + n);
	}
	return counts;
}

/** The tmux sessions on this server with their pi counts; none when no server runs. */
export async function tmuxSessions(exec: Run = run): Promise<TmuxSession[]> {
	let list: string;
	try {
		list = await exec("tmux", ["list-sessions", "-F", "#{session_id}\t#{session_name}\t#{session_activity}"]);
	} catch (e) {
		if (/no server running|error connecting/i.test((e as Error).message)) return [];
		throw e;
	}
	const [panes, ps] = await Promise.all([exec("tmux", ["list-panes", "-a", "-F", "#{session_id}\t#{pane_pid}"]), exec("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "args="])]);
	const counts = countPis(panes, ps);
	return list
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [id, name, activity] = line.split("\t");
			return { id, name, activity: Number(activity) || 0, pis: counts.get(id) ?? 0 };
		});
}

/** The tmux session a phone creates when there is none, so you can attach to it over SSH. */
export const NEW_SESSION = "pi";

/**
 * Starts pi, shared with the phone, in a new window of the tmux session that holds the most pi
 * processes; with no tmux session, in a new detached session named "pi". The window doesn't take
 * focus. It closes when pi quits.
 */
export async function spawnInTmux(
	req: SpawnRequest,
	opts: { run?: Run; command?: string[]; settleMs?: number } = {},
): Promise<{ name: string; session: string; created: boolean }> {
	const cwd = startFolder(req.cwd);
	const exec = opts.run ?? run;
	const command = opts.command ?? [...piCommand(), ...piArgs(req.prompt)];
	const name = basename(cwd) || cwd;
	const target = pickSession(await tmuxSessions(exec));
	const common = ["-d", "-P", "-F", "#{pane_id}", "-c", cwd, "-n", name, "-e", `PI_MOBILE_SPAWN=${req.spawnId}`];
	const pane = target
		? (await exec("tmux", ["new-window", ...common, "-t", `${target.id}:`, "--", ...command])).trim()
		: (await exec("tmux", ["new-session", ...common, "-s", NEW_SESSION, "--", ...command], serverEnv())).trim();
	// A pi that can't start closes its window at once: say so, instead of the phone waiting for it.
	await new Promise((r) => setTimeout(r, opts.settleMs ?? 1500));
	// tmux answers an empty line, not an error, for a pane that is gone: compare the id.
	const dead = await exec("tmux", ["display-message", "-p", "-t", pane, "#{pane_id} #{pane_dead}"]).then(
		(out) => out.trim() !== `${pane} 0`,
		() => true,
	);
	if (dead) throw new Error("pi quit right after it started in tmux");
	return { name, session: target?.name ?? NEW_SESSION, created: !target };
}

/** A tmux server started from here keeps this environment for every shell in it: not pi's own markers. */
function serverEnv(env = process.env): NodeJS.ProcessEnv {
	const out = { ...env };
	for (const k of ["PI_CODING_AGENT", "AI_AGENT", "PI_MOBILE_SPAWN", "TMUX", "TMUX_PANE"]) delete out[k];
	return out;
}
