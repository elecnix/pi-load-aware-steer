/**
 * load-aware-steer
 *
 * Watches four signals on this machine — 1-minute load average, physical
 * memory in use, swap in use, and the share of wall time stalled on disk I/O —
 * and puts a number in the conversation when one of them changes band. Each
 * message also reports free space on the filesystem holding `/`, as a
 * measurement without a band or threshold of its own.
 *
 * It reports. It does not steer. There is no system-prompt nudge, no tool
 * block, no command deferral, and no registered command. The only thing this
 * extension ever does is sample those numbers, keep a status line current, and
 * append a factual message to the conversation when a band changes.
 *
 * Sampling happens at two turn boundaries and nowhere else: when a user
 * prompt starts an agent run (`before_agent_start`) and when a turn that ran
 * tools ends (`turn_end`). There is no timer. While the agent sits idle at a
 * prompt waiting for the human, nothing is sampled and nothing accumulates.
 *
 * Messages never interrupt: `before_agent_start` returns the message as its
 * result and `turn_end` appends it as a draft entry alongside whatever other
 * extensions appended, without setting `continue`.
 *
 * Band changes are reported in both directions, so a machine recovering is as
 * visible as one saturating. A message is sent at most once per configured
 * interval, and it measures each signal against the band the reader was last
 * told, so a value that crosses a boundary and comes back reports nothing.
 * Hysteresis keeps a value hovering at one boundary from moving the band at
 * every sample in the first place.
 *
 * Loaded via jiti, so TypeScript needs no build step.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	TurnEndEvent,
	TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";

import { readLoad, type LoadSample } from "./src/load.ts";
import { readMemory, type MemorySample } from "./src/memory.ts";
import { readSwap, type SwapSample } from "./src/swap.ts";
import { readIoPressure, type IoPressureSample } from "./src/io.ts";
import { readDisk, type DiskSample } from "./src/disk.ts";
import { formatBytes } from "./src/format.ts";
import { nextBand, type Band } from "./src/signals.ts";
import { loadConfig, cpuCount, type SteerConfig } from "./src/config.ts";

const STATUS_KEY = "load-aware-steer";
const MESSAGE_TYPE = "load-aware-steer.update";

/** Identifies which of the watched signals a band belongs to. */
type Signal = "load" | "memory" | "swap" | "io";

const SIGNALS: readonly Signal[] = ["load", "memory", "swap", "io"];

/** The band each signal is in, by signal name. */
type Bands = Record<Signal, Band>;

type State = {
	config: SteerConfig | null;
	load: LoadSample | null;
	memory: MemorySample | null;
	swap: SwapSample | null;
	io: IoPressureSample | null;
	disk: DiskSample | null;
	loadBand: Band;
	memoryBand: Band;
	swapBand: Band;
	ioBand: Band;
	/** The band each signal was in when the last message was sent, which is
	 *  what the next message measures its change against. */
	reported: Bands;
	/** Wall clock of the last message, so at most one is sent per interval. */
	lastReportAt: number | null;
	cpus: number;
	/** Wall clock of the last sample, so a rate can be computed from two. */
	lastSampleAt: number | null;
	/** One-shot guards so a broken sensor reports once per session, not per boundary. */
	loadUnavailableNotified: boolean;
	memoryUnavailableNotified: boolean;
	swapUnavailableNotified: boolean;
	ioUnavailableNotified: boolean;
	diskUnavailableNotified: boolean;
	configWarned: boolean;
};

function makeState(): State {
	return {
		config: null,
		load: null,
		memory: null,
		swap: null,
		io: null,
		disk: null,
		loadBand: "normal",
		memoryBand: "normal",
		swapBand: "normal",
		ioBand: "normal",
		reported: { load: "normal", memory: "normal", swap: "normal", io: "normal" },
		lastReportAt: null,
		cpus: cpuCount(),
		lastSampleAt: null,
		loadUnavailableNotified: false,
		memoryUnavailableNotified: false,
		swapUnavailableNotified: false,
		ioUnavailableNotified: false,
		diskUnavailableNotified: false,
		configWarned: false,
	};
}

function debugEnabled(): boolean {
	return process.env.LOAD_AWARE_STEER_DEBUG === "1";
}

function loadText(sample: LoadSample | null): string {
	if (!sample) return "not sampled yet";
	if (!sample.available) return `unavailable (${sample.detail ?? "unknown reason"})`;
	return `${sample.load1.toFixed(2)} / ${sample.load5.toFixed(2)} / ${sample.load15.toFixed(2)}`;
}

function memoryText(sample: MemorySample | null): string {
	if (!sample) return "not sampled yet";
	if (!sample.available) return `unavailable (${sample.detail ?? "unknown reason"})`;
	return `${formatBytes(sample.usedBytes)} / ${formatBytes(sample.totalBytes)} (${(sample.usedFraction * 100).toFixed(0)}%)`;
}

/**
 * Compose the one combined message for this sample.
 *
 * Every sentence is a measurement or a statement about which band changed.
 * There is no imperative anywhere in this function, and that is the point:
 * the reader gets the numbers and draws their own conclusion.
 */

/** The band half of a signal's sentence: a crossing names both bands, an
 *  unchanged signal names the one it is sitting in. The caller's sentence
 *  carries no final punctuation so this can supply it. */
function bandClause(change: { previous: Band; next: Band } | undefined, current: Band): string {
	return change ? `. Band ${change.previous} -> ${change.next}.` : `, band ${current}.`;
}

/** Swap line body. A machine with no swap has a reading, not a percentage. */
function swapSentence(sample: SwapSample): string {
	if (sample.totalBytes === 0) return "Swap: none configured";
	return (
		`Swap: ${formatBytes(sample.usedBytes)} of ${formatBytes(sample.totalBytes)} in use ` +
		`(${(sample.usedFraction * 100).toFixed(0)}%)`
	);
}

/**
 * I/O line body.
 *
 * The two platforms measure different things and the sentence says which. On
 * Linux the figure is the share of wall time a task was stalled, plus the
 * share where every task was. On macOS it is the share of wall time the disks
 * spent with a request outstanding, which is not a stall and is not described
 * as one.
 */
function ioSentence(sample: IoPressureSample): string {
	const some = (sample.some10 * 100).toFixed(1);
	if (sample.measure === "device-busy") {
		return `Disk busy: ${some}% of wall time with a disk handling a request`;
	}
	const full =
		sample.full10 === null
			? ""
			: `, ${(sample.full10 * 100).toFixed(1)}% of wall time with every task stalled on I/O`;
	return `I/O pressure: ${some}% of wall time with at least one task stalled on I/O${full}`;
}

/** The band each signal is in right now. */
function currentBands(state: State): Bands {
	return { load: state.loadBand, memory: state.memoryBand, swap: state.swapBand, io: state.ioBand };
}

function formatCombinedReport(state: State): string {
	const current = currentBands(state);
	const changed = (signal: Signal): { previous: Band; next: Band } | undefined => {
		const previous = state.reported[signal];
		const next = current[signal];
		return previous === next ? undefined : { previous, next };
	};

	// Every signal with a reading gets a line, whether or not it changed, so one
	// message carries the full picture. A signal without a reading gets no line
	// at all, rather than a line describing what it does not have.
	const lines: string[] = ["System resource update. Measurements only."];

	if (state.load?.available) {
		const load = state.load;
		lines.push(
			`Load average: ${load.load1.toFixed(2)} (1 min), ${load.load5.toFixed(2)} (5 min), ` +
				`${load.load15.toFixed(2)} (15 min) on ${state.cpus} logical CPUs` +
				bandClause(changed("load"), state.loadBand),
		);
	}
	if (state.memory?.available) {
		const memory = state.memory;
		lines.push(
			`Memory: ${formatBytes(memory.usedBytes)} of ${formatBytes(memory.totalBytes)} in use ` +
				`(${(memory.usedFraction * 100).toFixed(0)}%)` +
				bandClause(changed("memory"), state.memoryBand),
		);
	}
	if (state.swap?.available) {
		lines.push(swapSentence(state.swap) + bandClause(changed("swap"), state.swapBand));
	}
	if (state.io?.available) {
		lines.push(ioSentence(state.io) + bandClause(changed("io"), state.ioBand));
	}
	// Free disk space carries no threshold or band, so it always appears as a
	// measurement line and never triggers a message on its own.
	if (state.disk?.available) {
		const disk = state.disk;
		lines.push(
			`Disk free: ${formatBytes(disk.freeBytes)} of ${formatBytes(disk.totalBytes)} ` +
				`(${(disk.freeFraction * 100).toFixed(0)}% free)`,
		);
	}

	return lines.join("\n");
}

/**
 * Report a diagnostic to whoever can act on it.
 *
 * While pi owns the terminal it renders a full-screen frame, and a raw
 * `console.error` writes into that frame instead of into a log the reader can
 * scroll: the text lands over the interface and scrolls away with the next
 * repaint. So the UI carries the message when there is a UI, and stderr is the
 * fallback for a headless run, where nothing is drawing.
 */
function diagnose(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) {
		ctx.ui.notify(`load-aware-steer: ${message}`, "warning");
		return;
	}
	console.error(`[load-aware-steer] ${message}`);
}

/** Keep the footer status current. Presentation only, no thresholds implied. */
function updateStatus(ctx: ExtensionContext, state: State): void {
	if (!ctx.hasUI) return;
	const theme = ctx.ui.theme;
	const load = state.load?.available ? state.load.load1.toFixed(2) : "—";
	const memory = state.memory?.available ? `${(state.memory.usedFraction * 100).toFixed(0)}%` : "—";
	const swap = !state.swap?.available
		? "—"
		: state.swap.totalBytes === 0
			? "none"
			: `${(state.swap.usedFraction * 100).toFixed(0)}%`;
	const io = state.io?.available
		? `${(state.io.some10 * 100).toFixed(0)}%`
		: state.io?.source === "iokit-device-busy"
			? "…"
			: "—";
	const disk = state.disk?.available ? `${(state.disk.freeFraction * 100).toFixed(0)}% free` : "—";
	const label = `load ${load}/${state.cpus} · mem ${memory} · swap ${swap} · io ${io} · disk ${disk}`;

	// The footer is a status line, not an alarm: it stays muted and only takes a
	// colour when load is above one runnable thread per CPU, or swap is past its
	// threshold. Memory never colours it, because a warm page cache is the
	// normal state of a working machine, not a fault.
	const config = state.config;
	const loadAbove = state.load?.available === true && config != null && state.load.load1 > config.loadThreshold;
	const swapAbove =
		state.swap?.available === true &&
		state.swap.totalBytes > 0 &&
		config != null &&
		state.swap.usedFraction > config.swapThreshold;
	const underPressure = loadAbove || swapAbove;

	const painted = underPressure ? theme?.fg("warning", label) : theme?.fg("dim", label);

	ctx.ui.setStatus(STATUS_KEY, painted ?? label);
}

export type SteerDeps = {
	/** Injected for tests. Defaults to the real sampler. */
	readLoadImpl?: () => Promise<LoadSample>;
	readMemoryImpl?: () => Promise<MemorySample>;
	readSwapImpl?: () => Promise<SwapSample>;
	readIoPressureImpl?: (options: {
		previous: IoPressureSample | null;
		elapsedMs: number;
	}) => Promise<IoPressureSample>;
	readDiskImpl?: () => Promise<DiskSample>;
	loadConfigImpl?: typeof loadConfig;
	cpuCountImpl?: () => number;
	/** Injected for tests. Defaults to Date.now. */
	nowImpl?: () => number;
};

export type ResolvedDeps = Required<SteerDeps>;

function resolveDeps(deps: SteerDeps): ResolvedDeps {
	return {
		readLoadImpl: deps.readLoadImpl ?? readLoad,
		readMemoryImpl: deps.readMemoryImpl ?? readMemory,
		readSwapImpl: deps.readSwapImpl ?? readSwap,
		readIoPressureImpl: deps.readIoPressureImpl ?? readIoPressure,
		readDiskImpl: deps.readDiskImpl ?? readDisk,
		loadConfigImpl: deps.loadConfigImpl ?? loadConfig,
		cpuCountImpl: deps.cpuCountImpl ?? cpuCount,
		nowImpl: deps.nowImpl ?? Date.now,
	};
}

/**
 * The single sampling step both boundaries share.
 *
 * Takes one sample of every sensor, moves each band through the state
 * machine, and returns the text of one combined message if at least one band
 * crossed. Callers choose how to deliver the text: as the before_agent_start
 * result, or as a turn_end draft entry.
 */
async function sampleAndReport(
	ctx: ExtensionContext,
	state: State,
	deps: ResolvedDeps,
): Promise<string | null> {
	const config = state.config;
	if (!config) return null;

	// A rate needs two readings, so the reader is handed the previous sample
	// and the wall time since it. macOS gets its disk figure this way; the
	// other platforms ignore both.
	const now = deps.nowImpl();
	const elapsedMs = state.lastSampleAt === null ? 0 : now - state.lastSampleAt;
	state.lastSampleAt = now;

	const [load, memory, swap, io, disk] = await Promise.all([
		deps.readLoadImpl(),
		deps.readMemoryImpl(),
		deps.readSwapImpl(),
		deps.readIoPressureImpl({ previous: state.io, elapsedMs }),
		deps.readDiskImpl(),
	]);
	state.load = load;
	state.memory = memory;
	state.swap = swap;
	state.io = io;
	state.disk = disk;

	// An unavailable sensor is surfaced where the user can see it, once, and
	// its band holds until the sensor returns. A machine with no swap is not
	// unavailable: the reader reports the absence as a reading. Neither is a
	// platform that has no such sensor at all, nor a first reading waiting for
	// its second: `unavailable` is reserved for a source that should have
	// answered and did not.
	if (!load.available && !state.loadUnavailableNotified) {
		state.loadUnavailableNotified = true;
		diagnose(ctx, `load average unavailable (${load.detail}).`);
	}
	if (!memory.available && !state.memoryUnavailableNotified) {
		state.memoryUnavailableNotified = true;
		diagnose(ctx, `memory unavailable (${memory.detail}).`);
	}
	if (!swap.available && !state.swapUnavailableNotified) {
		state.swapUnavailableNotified = true;
		diagnose(ctx, `swap unavailable (${swap.detail}).`);
	}
	if (!io.available && io.source === "unavailable" && !state.ioUnavailableNotified) {
		state.ioUnavailableNotified = true;
		diagnose(ctx, `I/O pressure unavailable (${io.detail}).`);
	}
	if (!disk.available && !state.diskUnavailableNotified) {
		state.diskUnavailableNotified = true;
		diagnose(ctx, `disk space unavailable (${disk.detail}).`);
	}

	updateStatus(ctx, state);

	if (load.available) state.loadBand = nextBand(state.loadBand, load.load1, config.loadThreshold, config);
	if (memory.available) {
		state.memoryBand = nextBand(state.memoryBand, memory.usedFraction, config.memoryThreshold, config);
	}
	if (swap.available) state.swapBand = nextBand(state.swapBand, swap.usedFraction, config.swapThreshold, config);
	if (io.available) state.ioBand = nextBand(state.ioBand, io.some10, config.ioThreshold, config);

	const current = currentBands(state);

	// A disabled extension keeps this bookkeeping current so that turning it on
	// mid-session reports the machine as it is, not a backlog of transitions.
	if (!config.enabled) {
		state.reported = current;
		state.lastReportAt = now;
		return null;
	}

	const pending = SIGNALS.filter((signal) => current[signal] !== state.reported[signal]);
	if (pending.length === 0) return null;

	// A machine under load crosses a band boundary every few seconds, and a
	// band that steps down and back up is the same state it started in. Sending
	// a message per crossing buries the conversation it was meant to accompany,
	// so a message is sent at most once per interval and measures each signal
	// against the band its reader was last told: what left and came back
	// reports nothing, and what moved twice reports one net change.
	if (state.lastReportAt !== null && now - state.lastReportAt < config.minReportIntervalMs) return null;

	const report = formatCombinedReport(state);
	if (debugEnabled()) {
		for (const signal of pending) {
			console.error(`[load-aware-steer] ${signal} ${state.reported[signal]} -> ${current[signal]}`);
		}
	}
	state.reported = current;
	state.lastReportAt = now;
	return report;
}

async function beforeAgentStart(
	ctx: ExtensionContext,
	state: State,
	deps: ResolvedDeps,
	_event: BeforeAgentStartEvent,
): Promise<BeforeAgentStartEventResult | undefined> {
	const report = await sampleAndReport(ctx, state, deps);
	if (!report) return undefined;
	return {
		message: {
			customType: MESSAGE_TYPE,
			content: report,
			// Shown in the transcript: the point of the message is that the
			// reader sees it, not just that the model does.
			display: true,
		},
	};
}

async function turnEnd(
	ctx: ExtensionContext,
	state: State,
	deps: ResolvedDeps,
	event: TurnEndEvent,
): Promise<TurnEndEventResult | undefined> {
	// A turn whose assistant message produced tool results is followed by
	// another turn; a turn without them is the run's last, so nothing follows
	// to read a report. Aborted and errored turns say nothing about the
	// machine's state either.
	if (event.toolResults.length === 0 || event.outcome !== "completed") return undefined;

	const report = await sampleAndReport(ctx, state, deps);
	if (!report) return undefined;

	return {
		entries: [
			...event.entries,
			{
				type: "custom_message",
				customType: MESSAGE_TYPE,
				content: report,
				display: true,
			},
		],
	};
}

/**
 * pi calls this with the extension API and nothing else, so every dependency
 * below has a production default. The parameter exists so tests can drive the
 * factory with deterministic samples instead of whatever the host machine
 * happens to be doing.
 */
export default function loadAwareSteer(pi: ExtensionAPI, deps: SteerDeps = {}): void {
	const resolved = resolveDeps(deps);

	const state = makeState();
	state.cpus = resolved.cpuCountImpl();

	// A factory also runs for invocations that never start a session, so
	// nothing is sampled here.
	pi.on("session_start", async (_event, ctx) => {
		state.loadBand = "normal";
		state.memoryBand = "normal";
		state.swapBand = "normal";
		state.ioBand = "normal";
		state.reported = currentBands(state);
		state.lastReportAt = null;
		state.loadUnavailableNotified = false;
		state.memoryUnavailableNotified = false;
		state.swapUnavailableNotified = false;
		state.ioUnavailableNotified = false;
		state.diskUnavailableNotified = false;
		// A rate is measured between two samples of one session. The I/O figure
		// differences a cumulative counter, so carrying either the counter or the
		// clock across a session boundary would divide a short interval of work by
		// however long the process sat idle in between.
		state.io = null;
		state.lastSampleAt = null;
		state.cpus = resolved.cpuCountImpl();
		state.config = await resolved.loadConfigImpl();

		if (state.config.warnings.length > 0 && !state.configWarned) {
			state.configWarned = true;
			for (const warning of state.config.warnings) {
				if (ctx.hasUI) ctx.ui.notify(`load-aware-steer: ${warning}`, "warning");
				console.error(`[load-aware-steer] ${warning}`);
			}
		}
	});

	// Both boundaries return a value; neither interrupts or starts a turn.
	pi.on("before_agent_start", (event, ctx) => beforeAgentStart(ctx, state, resolved, event));

	pi.on("turn_end", (event, ctx) => turnEnd(ctx, state, resolved, event));

	pi.on("session_shutdown", async (_event, ctx) => {
		// Nothing is stopped here, because nothing runs in the background:
		// the extension only ever acts inside these handlers.
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		state.loadBand = "normal";
		state.memoryBand = "normal";
		state.swapBand = "normal";
		state.ioBand = "normal";
		state.reported = currentBands(state);
		state.lastReportAt = null;
		state.io = null;
		state.disk = null;
		state.lastSampleAt = null;
	});
}
