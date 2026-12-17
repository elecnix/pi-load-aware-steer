/**
 * Free space on the filesystem that holds `/`.
 *
 * Reports two numbers: free bytes and total bytes. Free space is
 * `bavail * bsize`, the blocks available to an unprivileged process, so the
 * figure matches what `df` reports as available instead of counting blocks
 * reserved for root. Total space is `blocks * bsize`.
 *
 * The source is `fs.statfsSync`, which Node exposes on Linux, macOS and
 * Windows. A failed or unusable reading is `available: false`, never a
 * guessed zero, and this module never throws.
 */

import { statfsSync } from "node:fs";

export type DiskSource = "statfs" | "unavailable";

export type DiskSample = {
	/** False when the filesystem could not be read or the numbers are unusable. */
	available: boolean;
	totalBytes: number;
	freeBytes: number;
	/** freeBytes / totalBytes, clamped to [0, 1]. 0 when unavailable. */
	freeFraction: number;
	source: DiskSource;
	/** Why the sample is unavailable. */
	detail?: string;
};

export type StatfsLike = {
	bsize: number;
	blocks: number;
	bfree: number;
	bavail: number;
};

export type DiskReaderOptions = {
	/** The path whose filesystem is read. Defaults to "/". */
	path?: string;
	/** Injected for tests. Defaults to fs.statfsSync. */
	statfsImpl?: (path: string) => StatfsLike;
};

function debugEnabled(): boolean {
	return process.env.LOAD_AWARE_STEER_DEBUG === "1";
}

function unavailable(detail: string): DiskSample {
	return { available: false, totalBytes: 0, freeBytes: 0, freeFraction: 0, source: "unavailable", detail };
}

/**
 * Build a sample from statfs fields. Returns null when the fields cannot
 * produce a meaningful fraction, such as a zero total or a non-finite count.
 */
export function sampleFromStatfs(stats: StatfsLike): DiskSample | null {
	const { bsize, blocks, bavail } = stats;
	if (![bsize, blocks, bavail].every((value) => Number.isFinite(value) && value >= 0)) return null;
	const totalBytes = blocks * bsize;
	if (totalBytes <= 0) return null;
	const freeBytes = Math.min(Math.max(bavail * bsize, 0), totalBytes);
	return {
		available: true,
		totalBytes,
		freeBytes,
		freeFraction: freeBytes / totalBytes,
		source: "statfs",
	};
}

/**
 * Read free space on the filesystem holding `/`. Never throws: an unreadable
 * filesystem is reported as `available: false` so callers can omit the line.
 */
export async function readDisk(options: DiskReaderOptions = {}): Promise<DiskSample> {
	const path = options.path ?? "/";
	const statfs = options.statfsImpl ?? ((target: string) => statfsSync(target) as StatfsLike);
	try {
		const stats = statfs(path);
		const parsed = sampleFromStatfs(stats);
		if (!parsed) return unavailable(`statfs on ${path} returned no usable space figures`);
		return parsed;
	} catch (error) {
		if (debugEnabled()) console.error(`[load-aware-steer] statfs ${path} unavailable: ${(error as Error).message}`);
		return unavailable(`statfs on ${path} failed: ${(error as Error).message}`);
	}
}
