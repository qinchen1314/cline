import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as teamStores from "../../services/storage/team-store";
import { DefaultRuntimeBuilder } from "./runtime-builder";
import type { BuiltRuntime } from "./session-runtime";

describe.each([
	"sqlite",
	"file",
] as const)("team cleanup persistence (%s)", (backend) => {
	let dir: string;
	let store: teamStores.SqliteTeamStore | teamStores.FileTeamStore;
	let runtimes: BuiltRuntime[];
	const sessionId = "cleanup-session";

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "cline-team-cleanup-"));
		store =
			backend === "sqlite"
				? new teamStores.SqliteTeamStore({ teamDir: join(dir, "teams") })
				: new teamStores.FileTeamStore({ teamDir: join(dir, "teams") });
		store.init();
		vi.spyOn(teamStores, "createLocalTeamStore").mockReturnValue(store);
		vi.stubEnv("CLINE_DATA_DIR", join(dir, "data"));
		runtimes = [];
	});

	afterEach(async () => {
		for (const runtime of runtimes) {
			await runtime.shutdown("session_stop");
		}
		if (store instanceof teamStores.SqliteTeamStore) store.close();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	async function start() {
		const runtime = await new DefaultRuntimeBuilder().build({
			config: {
				providerId: "anthropic",
				modelId: "claude-sonnet-4-6",
				systemPrompt: "test",
				cwd: dir,
				sessionId,
				enableTools: false,
				enableSpawnAgent: false,
				enableAgentTeams: true,
			},
			configExtensions: [],
		});
		runtimes.push(runtime);
		return runtime;
	}

	async function stop(runtime: BuiltRuntime) {
		await runtime.shutdown("session_stop");
		runtimes.splice(runtimes.indexOf(runtime), 1);
	}

	async function tool(runtime: BuiltRuntime, name: string, input: unknown) {
		const entry = runtime.tools.find((candidate) => candidate.name === name);
		if (!entry) throw new Error(`Missing ${name} tool`);
		return entry.execute(input, { agentId: sessionId, iteration: 1 });
	}

	async function spawn(runtime: BuiltRuntime, agentId: string) {
		expect(
			await tool(runtime, "team_spawn_teammate", {
				agentId,
				rolePrompt: "Help with a test task.",
			}),
		).toEqual({ agentId, status: "spawned" });
	}

	async function broadcast(runtime: BuiltRuntime) {
		return tool(runtime, "team_broadcast", {
			subject: "Test",
			body: "Hello",
		});
	}

	it("does not restore teammates removed by team_cleanup", async () => {
		const runtime = await start();
		await spawn(runtime, "alice");
		await spawn(runtime, "bob");
		expect(await broadcast(runtime)).toEqual({ delivered: 2 });
		expect(
			store.loadRuntime(sessionId).teammates.map((spec) => spec.agentId),
		).toEqual(["alice", "bob"]);
		expect(await tool(runtime, "team_cleanup", {})).toEqual({
			status: "cleaned",
		});
		expect(await broadcast(runtime)).toEqual({ delivered: 0 });
		await stop(runtime);

		const resumed = await start();
		expect(await broadcast(resumed)).toEqual({ delivered: 0 });
		expect(store.loadRuntime(sessionId).teammates).toEqual([]);
	});

	it("persists only newly spawned teammates when cleanup is followed by a spawn", async () => {
		const runtime = await start();
		await spawn(runtime, "alice");
		await tool(runtime, "team_cleanup", {});
		await spawn(runtime, "charlie");
		await stop(runtime);
		const resumed = await start();
		expect(await broadcast(resumed)).toEqual({ delivered: 1 });
		expect(resumed.teamRuntime?.getTeammateIds()).toEqual(["charlie"]);
	});

	it("retains teammates across ordinary session shutdown", async () => {
		const runtime = await start();
		await spawn(runtime, "alice");
		expect(await broadcast(runtime)).toEqual({ delivered: 1 });
		expect(
			runtime.teamRuntime?.listMailbox("alice", { markRead: true }),
		).toHaveLength(1);
		await stop(runtime);
		const resumed = await start();
		expect(await broadcast(resumed)).toEqual({ delivered: 1 });
	});
});
