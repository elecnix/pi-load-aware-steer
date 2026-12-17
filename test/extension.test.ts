/**
 * The extension factory, driven with injected samplers.
 *
 * These tests fix the machine's state: the load and memory values come from
 * variables this file owns, so nothing here depends on what the host is doing
 * while the suite runs.
 *
 * The extension samples at two turn boundaries and nowhere else: when a user
 * prompt starts an agent run (`before_agent_start`) and when a turn that ran
 * tools ends (`turn_end`). The harness calls those handlers directly, the way
 * pi does, and counts sampler calls to prove that nothing samples in between.
 *
 * A monitor that starts telling the agent what to do has stopped being a
 * monitor, so the suite also checks that every message is a measurement and
 * that the extension never registers a command.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import loadAwareSteer, { type SteerDeps } from "../index.ts";
import type { LoadSample } from "../src/load.ts";
import type { MemorySample } from "../src/memory.ts";
import type { SwapSample } from "../src/swap.ts";
import type { IoMeasure, IoPressureSample } from "../src/io.ts";
import type { DiskSample } from "../src/disk.ts";
import type { SteerConfig } from "../src/config.ts";

const GIB = 1024 ** 3;

type Handler = (event: unknown, ctx: unknown) => unknown;

type PromptMessage = { customType: string; content: string; display: boolean };
type PromptResult = { message?: PromptMessage; systemPrompt?: string } | undefined;

type Draft = { type: string; customType?: string; content?: string; display?: boolean };
type TurnEndResult = { entries?: Draft[]; continue?: boolean } | undefined;

function loadSample(load1: number): LoadSample {
	return { available: true, load1, load5: load1 * 0.8, load15: load1 * 0.6, source: "os.loadavg" };
}

function unavailableLoad(): LoadSample {
	return { available: false, load1: 0, load5: 0, load15: 0, source: "unavailable", detail: "test: no sensor" };
}

function memorySample(fraction: number, source: MemorySample["source"] = "node:os"): MemorySample {
	const totalBytes = 32 * GIB;
	return {
		available: true,
		totalBytes,
		usedBytes: Math.round(totalBytes * fraction),
		usedFraction: fraction,
		source,
	};
}

function swapSample(fraction: number, totalBytes = 8 * GIB): SwapSample {
	return {
		available: true,
		totalBytes,
		usedBytes: Math.round(totalBytes * fraction),
		usedFraction: fraction,
		source: "/proc/meminfo",
	};
}

/** A machine with swap disabled: a reading of nothing, not a failure. */
function unconfiguredSwap(): SwapSample {
	return { available: true, totalBytes: 0, usedBytes: 0, usedFraction: 0, source: "/proc/meminfo" };
}

function unavailableSwap(): SwapSample {
	return { available: false, totalBytes: 0, usedBytes: 0, usedFraction: 0, source: "unavailable", detail: "test: no sensor" };
}

function ioSample(some10: number, full10: number | null = some10 / 4): IoPressureSample {
	return { available: true, some10, full10, source: "/proc/pressure/io" };
}

function unavailableIo(): IoPressureSample {
	return { available: false, some10: 0, full10: null, source: "unavailable", detail: "test: no sensor" };
}

function unsupportedIo(): IoPressureSample {
	return {
		available: false,
		some10: 0,
		full10: null,
		source: "unsupported",
		detail: "no disk pressure accounting on win32",
	};
}

function warmingBusyIo(): IoPressureSample {
	return {
		available: false,
		some10: 0,
		full10: null,
		source: "iokit-device-busy",
		measure: "device-busy",
		cumulativeBusyNs: 1_000_000_000,
		detail: "a second reading is required for a rate",
	};
}

function busyIoSample(share: number): IoPressureSample {
	return {
		available: true,
		some10: share,
		full10: null,
		source: "iokit-device-busy",
		measure: "device-busy",
		cumulativeBusyNs: 2_000_000_000,
	};
}

function diskSample(freeBytes: number, totalBytes: number): DiskSample {
	return {
		available: true,
		totalBytes,
		freeBytes,
		freeFraction: totalBytes > 0 ? freeBytes / totalBytes : 0,
		source: "statfs",
	};
}

function unavailableDisk(): DiskSample {
	return {
		available: false,
		totalBytes: 0,
		freeBytes: 0,
		freeFraction: 0,
		source: "unavailable",
		detail: "test: no sensor",
	};
}

function testConfig(overrides: Partial<SteerConfig> = {}): SteerConfig {
	return {
		loadThreshold: 4,
		memoryThreshold: 0.8,
		swapThreshold: 0.5,
		ioThreshold: 0.2,
		enabled: true,
		loadThresholdSource: "default",
		memoryThresholdSource: "default",
		swapThresholdSource: "default",
		ioThresholdSource: "default",
		warnings: [],
		elevatedMultiplier: 1,
		highMultiplier: 1.5,
		hysteresis: 0.1,
		minReportIntervalMs: 0,
		...overrides,
	};
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeHarness(config: SteerConfig) {
	const sent: unknown[] = [];
	const statuses: Array<{ key: string; value: unknown }> = [];
	const notifications: string[] = [];
	const registeredCommands: string[] = [];
	const handlers = new Map<string, Handler>();

	// The test drives the machine by writing to this object.
	const box = {
		load1: 0.5,
		loadAvailable: true,
		memory: 0.3,
		memorySource: "node:os" as MemorySample["source"],
		swap: 0.1,
		swapTotal: 8 * GIB,
		swapAvailable: true,
		io: 0.05,
		ioAvailable: true,
		ioUnsupported: false,
		ioWarming: false,
		ioMeasure: "stall" as IoMeasure,
		diskFree: 123.4 * GIB,
		diskTotal: 460 * GIB,
		diskAvailable: true,
		hasUI: true,
		now: 1_000_000,
	};
	const calls = {
		load: 0,
		memory: 0,
		swap: 0,
		io: 0,
		disk: 0,
		ioArgs: [] as Array<{ previous: IoPressureSample | null; elapsedMs: number }>,
	};

	const deps: SteerDeps = {
		readLoadImpl: async () => {
			calls.load++;
			return box.loadAvailable ? loadSample(box.load1) : unavailableLoad();
		},
		readMemoryImpl: async () => {
			calls.memory++;
			return memorySample(box.memory, box.memorySource);
		},
		readSwapImpl: async () => {
			calls.swap++;
			if (!box.swapAvailable) return unavailableSwap();
			return box.swapTotal === 0 ? unconfiguredSwap() : swapSample(box.swap, box.swapTotal);
		},
		readIoPressureImpl: async (options: { previous: IoPressureSample | null; elapsedMs: number }) => {
			calls.io++;
			calls.ioArgs.push(options);
			if (box.ioUnsupported) return unsupportedIo();
			if (box.ioWarming) return warmingBusyIo();
			if (!box.ioAvailable) return unavailableIo();
			return box.ioMeasure === "device-busy" ? busyIoSample(box.io) : ioSample(box.io);
		},
		readDiskImpl: async () => {
			calls.disk++;
			return box.diskAvailable ? diskSample(box.diskFree, box.diskTotal) : unavailableDisk();
		},
		loadConfigImpl: async () => config,
		cpuCountImpl: () => 10,
		nowImpl: () => box.now,
	};

	const pi = {
		on(event: string, handler: Handler) {
			assert.ok(!handlers.has(event), `handler for ${event} registered twice`);
			handlers.set(event, handler);
		},
		sendMessage(message: unknown) {
			sent.push(message);
		},
		registerCommand(name: string) {
			registeredCommands.push(name);
			throw new Error("this extension must not register a command");
		},
	};

	const statusColors: string[] = [];

	const ctx = {
		get hasUI() {
			return box.hasUI;
		},
		ui: {
			theme: {
				fg: (color: string, text: string) => {
					statusColors.push(color);
					return text;
				},
			},
			setStatus(key: string, value: unknown) {
				statuses.push({ key, value });
			},
			notify(message: string) {
				notifications.push(message);
			},
		},
	};

	loadAwareSteer(pi as never, deps);

	async function start(): Promise<void> {
		await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	}

	async function stop(): Promise<void> {
		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
	}

	/** A user prompt starting an agent run. */
	async function prompt(): Promise<PromptResult> {
		const handler = handlers.get("before_agent_start");
		assert.ok(handler, "before_agent_start handler registered");
		return (await handler(
			{ type: "before_agent_start", prompt: "hello", systemPrompt: "", systemPromptOptions: {} },
			ctx,
		)) as PromptResult;
	}

	/** The end of one turn inside an agent run. */
	async function turnEnd(
		options: { toolResults?: number; outcome?: "completed" | "aborted" | "error"; entries?: Draft[] } = {},
	): Promise<TurnEndResult> {
		const handler = handlers.get("turn_end");
		assert.ok(handler, "turn_end handler registered");
		const toolResults = Array.from({ length: options.toolResults ?? 1 }, (_, index) => ({
			role: "toolResult",
			toolCallId: `call-${index}`,
		}));
		return (await handler(
			{
				type: "turn_end",
				turnIndex: 0,
				message: { role: "assistant" },
				toolResults,
				messageEntryId: "assistant-entry",
				toolResultEntryIds: toolResults.map((_, index) => `tool-entry-${index}`),
				entries: options.entries ?? [],
				continue: false,
				context: { canContinue: toolResults.length > 0 },
				outcome: options.outcome ?? "completed",
			},
			ctx,
		)) as TurnEndResult;
	}

	return {
		box,
		calls,
		sent,
		statuses,
		notifications,
		registeredCommands,
		statusColors,
		handlers,
		start,
		stop,
		prompt,
		turnEnd,
	};
}

/** Every imperative a monitor must never use to address the agent. */
const DIRECTIVE_PATTERN =
	/\b(stop|halt|avoid|prefer|should|shouldn't|must|wait|pause|defer|delay|reduce|limit|consider|please|try|instead|recommend|suggest|ensure|make sure)\b/i;

/** The custom_message drafts this extension appended at a turn_end. */
function appended(result: TurnEndResult): Draft[] {
	return (result?.entries ?? []).filter((entry) => entry.customType === "load-aware-steer.update");
}

test("session start samples nothing and reports nothing", async () => {
	const h = makeHarness(testConfig());
	h.box.load1 = 50;
	h.box.memory = 0.99;
	h.box.swap = 0.99;
	h.box.io = 0.99;
	await h.start();

	assert.equal(h.calls.load + h.calls.memory + h.calls.swap + h.calls.io + h.calls.disk, 0, "a session that never prompts is never sampled");
	assert.equal(h.sent.length, 0);
	await h.stop();
});

test("a quiet machine adds nothing to the prompt", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	const result = await h.prompt();
	assert.equal(result?.message, undefined, "nothing to report means nothing is injected");
	assert.equal(h.calls.load, 1, "the prompt took one sample");
	await h.stop();
});

test("a crossing at a prompt is returned as one custom message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5; // threshold 4
	const result = await h.prompt();

	const message = result?.message;
	assert.ok(message, "expected a message");
	assert.equal(message.customType, "load-aware-steer.update", "messages are tagged by this extension");
	assert.equal(message.display, true, "the reader should see the message, not just the model");
	assert.equal(result.systemPrompt, undefined, "the system prompt is left alone");
	assert.equal(h.sent.length, 0, "sendMessage is never used, so nothing can queue up");
	await h.stop();
});

test("load and memory crossing in one sample produce one message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	h.box.memory = 0.9;
	const result = await h.prompt();

	const text = result?.message?.content ?? "";
	assert.equal(text.match(/System resource update/g)?.length, 1, "one message, not one per signal");
	assert.match(text, /Load average:.*Band normal -> elevated\./, "the load line names its change");
	assert.match(text, /Memory:.*Band normal -> elevated\./, "the memory line names its change");
	assert.equal(h.sent.length, 0);
	await h.stop();
});

test("a message reports load, CPU count, and memory used of total", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	h.box.memory = 0.5;
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /5\.00 \(1 min\), 4\.00 \(5 min\), 3\.00 \(15 min\)/, "reports all three averages");
	assert.match(text, /10 logical CPUs/, "reports the CPU count");
	assert.match(text, /16\.0 GiB of 32\.0 GiB in use \(50%\)/, "reports memory used of total");
	assert.match(text, /Memory:.*band normal\./, "an unchanged signal shows its current band");
	await h.stop();
});

test("a memory sample from vm_stat reports the same figures as one from os.freemem", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 0.5;
	h.box.memory = 0.9;
	h.box.memorySource = "node:os";
	const naive = (await h.prompt())?.message?.content ?? "";

	h.box.memory = 0.4;
	h.box.memorySource = "vm_stat";
	const accurate = (await h.prompt())?.message?.content ?? "";

	// The source changes the number, not the shape of the report: the reader
	// sees the same sentence with the figures the sampler produced.
	assert.match(naive, /28\.8 GiB of 32\.0 GiB in use \(90%\)/, "the naive sample reports its own figure");
	assert.match(accurate, /12\.8 GiB of 32\.0 GiB in use \(40%\)/, "the vm_stat sample reports its own figure");
	assert.match(accurate, /Memory:.*Band elevated -> normal\./, "the band steps down as the figure falls");
	await h.stop();
});

test("a band change is reported in both directions", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	assert.match((await h.prompt())?.message?.content ?? "", /Band normal -> elevated/);

	h.box.load1 = 0.5;
	assert.match(
		(await h.prompt())?.message?.content ?? "",
		/Band elevated -> normal/,
		"a recovering machine is reported too",
	);
	await h.stop();
});

test("an unchanged band is not reported again", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	assert.ok((await h.prompt())?.message);
	assert.equal((await h.prompt())?.message, undefined, "the same band at the next prompt is not news");
	await h.stop();
});

test("nothing samples while the agent is idle", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();
	const after = { ...h.calls };

	h.box.load1 = 50;
	h.box.memory = 0.99;
	await delay(50);

	assert.deepEqual(h.calls, after, "no timer samples between prompts");
	assert.equal(h.sent.length, 0, "nothing queues up for the next prompt");
	await h.stop();
});

test("a crossing between tool turns is appended as one entry at turn_end", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();

	h.box.load1 = 5;
	h.box.memory = 0.9;
	const result = await h.turnEnd({ toolResults: 2 });

	const drafts = appended(result);
	assert.equal(drafts.length, 1, "one entry for both signals");
	assert.equal(drafts[0].type, "custom_message", "a context message, not a hidden custom entry");
	assert.equal(drafts[0].display, true);
	assert.match(drafts[0].content ?? "", /Load average:.*Band normal -> elevated/);
	assert.match(drafts[0].content ?? "", /Memory:.*Band normal -> elevated/);
	assert.equal(result?.continue, undefined, "never asks pi for another turn");
	assert.equal(h.sent.length, 0);
	await h.stop();
});

test("turn_end keeps entries that other extensions appended", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();

	h.box.load1 = 5;
	const other: Draft = { type: "custom", customType: "other-extension.state" };
	const result = await h.turnEnd({ entries: [other] });

	assert.deepEqual(result?.entries?.[0], other, "the earlier entry comes first, unchanged");
	assert.equal(result?.entries?.length, 2);
	await h.stop();
});

test("turn_end without a crossing leaves the entries alone", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();

	const result = await h.turnEnd();
	assert.equal(result?.entries, undefined, "nothing to report means the entry list is not replaced");
	assert.equal(result?.continue, undefined);
	await h.stop();
});

test("the last turn of a run takes no sample", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();
	const after = { ...h.calls };

	h.box.load1 = 50;
	const result = await h.turnEnd({ toolResults: 0 });

	assert.equal(result, undefined, "a turn with no tool results ends the run, so nothing follows it");
	assert.deepEqual(h.calls, after, "no sample is taken");
	await h.stop();
});

test("an aborted or failed turn takes no sample", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();
	const after = { ...h.calls };

	h.box.load1 = 50;
	assert.equal(await h.turnEnd({ outcome: "aborted" }), undefined);
	assert.equal(await h.turnEnd({ outcome: "error" }), undefined);
	assert.deepEqual(h.calls, after);
	await h.stop();
});

test("a crossing reported at turn_end is not repeated at the next prompt", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();

	h.box.load1 = 5;
	assert.equal(appended(await h.turnEnd()).length, 1);
	assert.equal((await h.prompt())?.message, undefined, "the band was already reported");
	await h.stop();
});

test("a message never tells the agent what to do", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	const texts: string[] = [];
	// Walk both signals up through every band and back down again.
	for (const [load, memory] of [
		[5, 0.9],
		[9, 0.95],
		[0.5, 0.9],
		[0.5, 0.3],
		[0.5, 0.3],
	]) {
		h.box.load1 = load;
		h.box.memory = memory;
		const fromPrompt = (await h.prompt())?.message?.content;
		if (fromPrompt) texts.push(fromPrompt);
		h.box.load1 = load * 2;
		for (const draft of appended(await h.turnEnd())) texts.push(draft.content ?? "");
	}

	assert.ok(texts.length >= 4, `expected several messages, got ${texts.length}`);
	assert.ok(texts.every((text) => /^Disk free: .*% free\)$/m.test(text)), "every message carries the disk line");
	for (const text of texts) {
		const offending = text.match(DIRECTIVE_PATTERN);
		assert.equal(offending, null, `message addresses the agent with "${offending?.[0]}":\n${text}`);
	}
	await h.stop();
});

test("a value inside the hysteresis margin produces no message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5; // enters elevated at 4
	assert.ok((await h.prompt())?.message);

	// 3.7 is below the entry point of 4 but above the 3.6 release point.
	h.box.load1 = 3.7;
	assert.equal((await h.prompt())?.message, undefined, "a dip inside the margin is not a crossing");
	await h.stop();
});

test("a dead sensor leaves its band unchanged", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	assert.ok((await h.prompt())?.message);

	// If missing data read as "quiet" this would report a false recovery.
	h.box.loadAvailable = false;
	assert.equal((await h.prompt())?.message, undefined, "unavailable data must not move the band");

	h.box.loadAvailable = true;
	h.box.load1 = 0.5;
	assert.match(
		(await h.prompt())?.message?.content ?? "",
		/Band elevated -> normal/,
		"the real recovery is reported once the sensor returns",
	);
	await h.stop();
});

test("a dead sensor is left out of the message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.loadAvailable = false;
	h.box.memory = 0.9;
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /Memory:.*Band normal -> elevated/);
	assert.doesNotMatch(text, /Load average/, "a signal with no reading has no line");
	assert.equal(h.sent.length, 0, "sendMessage is never used");
	await h.stop();
});

test("swap and I/O crossing in one sample produce one message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.swap = 0.6; // swap threshold 0.5
	h.box.io = 0.25; // I/O threshold 0.2
	const text = (await h.prompt())?.message?.content ?? "";

	assert.equal(text.match(/System resource update/g)?.length, 1, "one message, not one per signal");
	assert.match(text, /Swap: 4\.8 GiB of 8\.0 GiB in use \(60%\)\. Band normal -> elevated\./);
	assert.match(
		text,
		/I\/O pressure: 25\.0% of wall time with at least one task stalled on I\/O, 6\.3% of wall time with every task stalled on I\/O\. Band normal -> elevated\./,
	);
	assert.equal(text.match(DIRECTIVE_PATTERN), null, "the new signal lines are measurements too");
	await h.stop();
});

test("a machine with no swap reports none configured rather than a dead sensor", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.swapTotal = 0;
	h.box.load1 = 5; // enough to carry a message
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /Swap: none configured, band normal\./);
	assert.equal(
		h.notifications.some((message) => /swap unavailable/.test(message)),
		false,
		"a machine with swap disabled is a reading, not a failure",
	);
	assert.match(String(h.statuses.at(-1)?.value), /swap none/);
	await h.stop();
});

test("a dead swap or I/O sensor holds its band and is surfaced once", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.swap = 0.9;
	h.box.io = 0.5;
	assert.match((await h.prompt())?.message?.content ?? "", /Swap:.*Band normal -> high/);

	// Missing data must not read as recovery, and must not guess a band.
	h.box.swapAvailable = false;
	h.box.ioAvailable = false;
	assert.equal((await h.prompt())?.message, undefined, "unavailable data must not move a band");
	assert.equal(h.notifications.filter((message) => /swap unavailable/.test(message)).length, 1);
	assert.equal(h.notifications.filter((message) => /I\/O pressure unavailable/.test(message)).length, 1);
	await h.stop();
});

test("a platform with no I/O accounting says nothing at all", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	// Windows and the BSDs publish nothing to read. That is a known absence, not
	// a fault, so it must not warn, must not move a band, and must not claim a
	// reading.
	h.box.ioAvailable = false;
	h.box.ioUnsupported = true;
	assert.equal((await h.prompt())?.message, undefined, "an unsupported signal carries no line");
	assert.equal(
		h.notifications.filter((message) => /I\/O pressure/.test(message)).length,
		0,
		"a missing platform feature is never announced as a dead sensor",
	);
	assert.match(String(h.statuses.at(-1)?.value), /io —/, "the footer shows the gap rather than inventing a figure");

	// The same absence on the next sample stays silent too.
	assert.equal((await h.prompt())?.message, undefined);
	assert.equal(h.notifications.length, 0);
	await h.stop();
});

test("the first macOS reading waits for its second, silently", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	// macOS measures disk busy time by differencing two readings. The first one
	// establishes the baseline, and waiting for a rate is not a fault.
	h.box.ioAvailable = false;
	h.box.ioWarming = true;
	assert.equal((await h.prompt())?.message, undefined);
	assert.deepEqual(h.notifications, [], "a pending baseline is not a sensor failure");
	assert.match(String(h.statuses.at(-1)?.value), /io …/, "the footer says the figure is pending");
	await h.stop();
});

test("a macOS disk busy figure is described as busy time, never as a stall", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	// 25% busy clears the 20% threshold, and the sentence must say what it is.
	h.box.ioMeasure = "device-busy";
	h.box.io = 0.25;
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /Disk busy: 25\.0% of wall time with a disk handling a request\. Band normal -> elevated\./);
	assert.equal(/stalled on I\/O/.test(text), false, "busy time is not stall time");
	await h.stop();
});

test("a supported platform that loses its sensor still warns", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.ioAvailable = false;
	h.box.ioUnsupported = false; // Linux whose /proc/pressure/io cannot be read
	await h.prompt();

	assert.equal(
		h.notifications.filter((message) => /I\/O pressure unavailable/.test(message)).length,
		1,
		"a real fault is still surfaced once",
	);
	await h.stop();
});

test("a diagnostic with a UI attached never writes to the console", async () => {
	const written: string[] = [];
	const original = { error: console.error, warn: console.warn, log: console.log };
	console.error = (...args: unknown[]) => written.push(`[error] ${args.map(String).join(" ")}`);
	console.warn = (...args: unknown[]) => written.push(`[warn] ${args.map(String).join(" ")}`);
	console.log = (...args: unknown[]) => written.push(`[log] ${args.map(String).join(" ")}`);

	try {
		const h = makeHarness(testConfig());
		await h.start();

		// Every sensor fails at once: the worst case for console noise.
		h.box.loadAvailable = false;
		h.box.swapAvailable = false;
		h.box.ioAvailable = false;
		h.box.ioUnsupported = false;
		h.box.diskAvailable = false;
		await h.prompt();

		assert.ok(h.notifications.length >= 2, "the reader is told through the UI");
		assert.deepEqual(
			written.filter((line) => /load-aware-steer/.test(line)),
			[],
			"a raw console write paints over pi's frame instead of into it",
		);
		await h.stop();
	} finally {
		console.error = original.error;
		console.warn = original.warn;
		console.log = original.log;
	}
});

test("a headless run has no UI to tell, so the diagnostic goes to stderr", async () => {
	const written: string[] = [];
	const original = console.error;
	console.error = (...args: unknown[]) => written.push(args.map(String).join(" "));

	try {
		const h = makeHarness(testConfig());
		await h.start();

		// Same failure, no UI: someone reading a log is the only audience.
		h.box.ioAvailable = false;
		h.box.ioUnsupported = false;
		h.box.hasUI = false;
		await h.prompt();

		assert.ok(
			written.some((line) => /load-aware-steer/.test(line) && /I\/O pressure/.test(line)),
			`a headless run records the fault: ${JSON.stringify(written)}`,
		);
		await h.stop();
	} finally {
		console.error = original;
	}
});

test("an unchanged swap or I/O reading still appears in a message", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5; // the only crossing
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /Swap: 819 MiB of 8\.0 GiB in use \(10%\), band normal\./);
	assert.match(
		text,
		/I\/O pressure: 5\.0% of wall time with at least one task stalled on I\/O, 1\.3% of wall time with every task stalled on I\/O, band normal\./,
	);
	await h.stop();
});

test("a disabled extension samples but stays silent", async () => {
	const h = makeHarness(testConfig({ enabled: false }));
	await h.start();

	h.box.load1 = 50;
	h.box.memory = 0.99;
	assert.equal((await h.prompt())?.message, undefined);
	assert.equal(await h.turnEnd(), undefined);
	assert.ok(h.statuses.length > 0, "the status line still updates");
	await h.stop();
});

test("an unreachable threshold keeps the extension quiet", async () => {
	const h = makeHarness(testConfig({ loadThreshold: 1_000_000, memoryThreshold: 0.999999 }));
	await h.start();

	h.box.load1 = 20;
	h.box.memory = 0.9;
	assert.equal((await h.prompt())?.message, undefined, "no crossing, no message");
	await h.stop();
});

test("the status line shows the latest sample", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 2.5;
	h.box.memory = 0.5;
	h.box.swap = 0.3;
	h.box.io = 0.05;
	await h.prompt();

	const last = h.statuses.at(-1);
	assert.equal(last?.key, "load-aware-steer");
	assert.equal(last?.value, "load 2.50/10 · mem 50% · swap 30% · io 5% · disk 27% free");
	await h.stop();
});

test("every combined report carries the free disk line, with or without a crossing", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	// Disk did not change and has no band; the crossing is load's alone.
	h.box.load1 = 5;
	const crossed = (await h.prompt())?.message?.content ?? "";
	assert.match(crossed, /^Disk free: 123\.4 GiB of 460\.0 GiB \(27% free\)$/m, "the disk line reports invented figures");

	h.box.load1 = 0.5;
	const recovered = (await h.prompt())?.message?.content ?? "";
	assert.match(recovered, /^Disk free: 123\.4 GiB of 460\.0 GiB \(27% free\)$/m, "a downward crossing reports it too");
	await h.stop();
});

test("disk free space never triggers a message on its own", async () => {
	const h = makeHarness(testConfig());
	await h.start();
	await h.prompt();
	assert.equal((await h.prompt())?.message, undefined);

	// A large change in free space still crosses no band, because it has none.
	h.box.diskFree = 1 * GIB;
	assert.equal((await h.prompt())?.message, undefined, "disk has no threshold or band");
	await h.stop();
});

test("an unavailable disk reading omits the disk line and shows a dash in the footer", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.diskAvailable = false;
	h.box.load1 = 5; // enough to carry a message
	const text = (await h.prompt())?.message?.content ?? "";

	assert.match(text, /Load average:.*Band normal -> elevated\./);
	assert.doesNotMatch(text, /Disk free/, "a reading that failed has no line");
	assert.match(String(h.statuses.at(-1)?.value), /disk —/, "the footer shows the gap rather than inventing a figure");
	assert.equal(h.notifications.filter((message) => /disk space unavailable/.test(message)).length, 1);
	await h.stop();
});

test("the extension registers turn boundary handlers and no command", async () => {
	const h = makeHarness(testConfig());
	assert.deepEqual(
		[...h.handlers.keys()].sort(),
		["before_agent_start", "session_shutdown", "session_start", "turn_end"],
	);
	assert.deepEqual(h.registeredCommands, []);
});

test("shutdown clears the status line and a new session starts from normal", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 5;
	assert.ok((await h.prompt())?.message);
	await h.stop();
	assert.deepEqual(h.statuses.at(-1), { key: "load-aware-steer", value: undefined });

	await h.start();
	assert.match(
		(await h.prompt())?.message?.content ?? "",
		/Band normal -> elevated/,
		"a new session reports the current band again",
	);
	await h.stop();
});

test("the footer stays muted while load and swap are under their thresholds", async () => {
	// The footer is a status line, not an alarm. A warm machine with a warm page
	// cache is the normal state, so it earns no colour.
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 1.5; // well under the 4.0 threshold
	h.box.memory = 0.75; // under 80%
	h.box.swap = 0.3; // under 50%
	await h.prompt();

	assert.equal(h.statusColors.at(-1), "dim", "nothing is above its threshold, so the line is muted");
	await h.stop();
});

test("the footer takes a colour when load is above one thread per CPU", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.load1 = 4.2; // over the 4.0 threshold
	await h.prompt();

	assert.equal(h.statusColors.at(-1), "warning");
	await h.stop();
});

test("the footer takes a colour when swap is past its threshold", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	h.box.swap = 0.62; // over the 50% threshold
	await h.prompt();

	assert.equal(h.statusColors.at(-1), "warning");
	await h.stop();
});

test("memory alone never colours the footer", async () => {
	// A warm page cache is how a working machine looks, and a red status line
	// on every turn teaches the reader to ignore it.
	const h = makeHarness(testConfig());
	await h.start();

	h.box.memory = 0.95; // past the 80% threshold
	await h.prompt();

	assert.equal(h.statusColors.at(-1), "dim");
	await h.stop();
});

test("the footer never uses the error colour", async () => {
	const h = makeHarness(testConfig());
	await h.start();

	// Saturate every signal at once: still a status line, not an alarm.
	h.box.load1 = 40;
	h.box.memory = 0.99;
	h.box.swap = 0.95;
	h.box.io = 0.9;
	await h.prompt();

	assert.equal(h.statusColors.includes("error"), false, "error is reserved for something the reader can act on");
	await h.stop();
});

test("a second session in one process does not inherit the first one's I/O baseline", async () => {
	// The baseline is a cumulative counter, so differencing it across an idle
	// gap between sessions would divide a short busy interval by a long gap and
	// understate the rate. A new session starts without a baseline instead.
	const h = makeHarness(testConfig());
	await h.start();
	h.box.ioMeasure = "device-busy";
	await h.prompt();
	assert.ok(h.calls.ioArgs[0].previous === null, "the first sample of a session has nothing to difference");

	await h.stop();
	await h.start();
	await h.prompt();

	const firstOfSecondSession = h.calls.ioArgs.at(-1);
	assert.equal(firstOfSecondSession?.previous, null, "a new session must not difference against a closed one");
	assert.equal(firstOfSecondSession?.elapsedMs, 0, "and must not carry the idle gap between them");
	await h.stop();
});

test("crossings inside the minimum interval wait and arrive as one net change", async () => {
	const h = makeHarness(testConfig({ minReportIntervalMs: 300_000 }));
	await h.start();

	// The first crossing of a session is reported at once.
	h.box.load1 = 7;
	assert.match((await h.prompt())?.message?.content ?? "", /Band normal -> high\./);

	// A recovery a second later steps the band down, but no message arrives
	// inside the interval, at a prompt or at a turn end.
	h.box.now += 1000;
	h.box.load1 = 1;
	assert.equal(appended(await h.turnEnd()).length, 0);
	h.box.now += 1000;
	assert.equal(appended(await h.turnEnd()).length, 0);
	h.box.now += 1000;
	h.box.io = 0.5;
	assert.equal((await h.prompt())?.message, undefined);

	// Once the interval has passed, one message names each net change since the
	// last message: high to normal for load, normal to high for I/O.
	h.box.now += 300_000;
	const [draft] = appended(await h.turnEnd());
	assert.ok(draft, "the pending changes are reported after the interval");
	assert.match(draft.content ?? "", /Load average: [^\n]*Band high -> normal\./);
	assert.match(draft.content ?? "", /I\/O pressure: [^\n]*Band normal -> high\./);
	await h.stop();
});

test("a band that flaps and returns inside the interval produces no message", async () => {
	const h = makeHarness(testConfig({ minReportIntervalMs: 300_000 }));
	await h.start();
	h.box.ioMeasure = "device-busy";
	h.box.io = 0.25;
	assert.ok((await h.prompt())?.message, "the first crossing is reported");

	for (const share of [0.05, 0.4, 0.05, 0.25]) {
		h.box.now += 2000;
		h.box.io = share;
		await h.turnEnd();
	}
	// Back in elevated, the band last reported. Nothing changed on net.
	h.box.now += 300_000;
	assert.equal(appended(await h.turnEnd()).length, 0);
	await h.stop();
});

test("a new session reports its first crossing at once", async () => {
	const h = makeHarness(testConfig({ minReportIntervalMs: 300_000 }));
	await h.start();
	h.box.load1 = 7;
	assert.ok((await h.prompt())?.message);
	await h.stop();

	await h.start();
	h.box.now += 1000;
	assert.ok((await h.prompt())?.message, "the interval belongs to one session");
	await h.stop();
});
