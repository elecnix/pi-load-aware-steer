/**
 * The root filesystem free-space reader.
 *
 * A reading is two byte counts and their ratio. An unreadable filesystem
 * reports `available: false` with a reason rather than a zero, and a statfs
 * result with a zero total or non-finite fields is rejected.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { readDisk, sampleFromStatfs, type StatfsLike } from "../src/disk.ts";

const GIB = 1024 ** 3;

function statfs(overrides: Partial<StatfsLike> = {}): StatfsLike {
	return {
		bsize: 4096,
		blocks: 120_586_240, // ~460 GiB
		bfree: 35_000_000,
		bavail: 32_358_912, // ~123.4 GiB
		...overrides,
	};
}

test("a real reading of / is internally consistent", async () => {
	const sample = await readDisk();
	if (!sample.available) {
		assert.equal(sample.source, "unavailable");
		assert.ok(sample.detail && sample.detail.length > 0, "an unavailable sample must say why");
		return;
	}
	assert.equal(sample.source, "statfs");
	assert.ok(sample.totalBytes > 0);
	assert.ok(sample.freeBytes >= 0);
	assert.ok(sample.freeBytes <= sample.totalBytes, "free space must not exceed total space");
	assert.ok(
		Math.abs(sample.freeFraction - sample.freeBytes / sample.totalBytes) < 1e-12,
		"fraction must agree with the byte counts",
	);
});

test("readDisk multiplies statfs fields by the block size", async () => {
	const sample = await readDisk({
		statfsImpl: () => statfs({ bsize: 4096, blocks: 1000, bfree: 500, bavail: 400 }),
	});
	assert.equal(sample.available, true);
	assert.equal(sample.source, "statfs");
	assert.equal(sample.totalBytes, 1000 * 4096);
	assert.equal(sample.freeBytes, 400 * 4096);
	assert.equal(sample.freeFraction, 0.4);
});

test("free space counts blocks available to an unprivileged process, not bfree", () => {
	const sample = sampleFromStatfs(statfs({ bsize: 4096, blocks: 1000, bfree: 700, bavail: 400 }));
	assert.ok(sample);
	assert.equal(sample.freeBytes, 400 * 4096, "reserved root blocks are not free to the user");
});

test("readDisk reads / by default and honours an injected path", async () => {
	const paths: string[] = [];
	await readDisk({
		statfsImpl: (path) => {
			paths.push(path);
			return statfs();
		},
	});
	assert.deepEqual(paths, ["/"]);
});

test("a failed statfs call reports unavailable instead of throwing", async () => {
	const sample = await readDisk({
		statfsImpl: () => {
			throw new Error("ENOENT: no such file or directory");
		},
	});
	assert.equal(sample.available, false);
	assert.equal(sample.source, "unavailable");
	assert.equal(sample.totalBytes, 0);
	assert.equal(sample.freeBytes, 0);
	assert.equal(sample.freeFraction, 0);
	assert.match(String(sample.detail), /ENOENT/);
});

test("a zero-total or non-finite statfs result is unavailable", async () => {
	const zero = await readDisk({ statfsImpl: () => statfs({ blocks: 0, bfree: 0, bavail: 0 }) });
	assert.equal(zero.available, false);
	assert.ok(zero.detail);

	const nan = await readDisk({ statfsImpl: () => statfs({ blocks: Number.NaN }) });
	assert.equal(nan.available, false);

	const negative = await readDisk({ statfsImpl: () => statfs({ bavail: -1 }) });
	assert.equal(negative.available, false);
});

test("free space is clamped to the total", () => {
	const sample = sampleFromStatfs(statfs({ bsize: 4096, blocks: 100, bfree: 200, bavail: 200 }));
	assert.ok(sample);
	assert.equal(sample.freeBytes, 100 * 4096);
	assert.equal(sample.freeFraction, 1);
});

test("a 27 percent free example formats its byte counts", () => {
	const totalBytes = 460 * GIB;
	const freeBytes = 123.4 * GIB;
	const sample = sampleFromStatfs({
		bsize: 1,
		blocks: totalBytes,
		bfree: freeBytes,
		bavail: freeBytes,
	});
	assert.ok(sample);
	assert.equal(Math.round(sample.freeFraction * 100), 27);
	assert.equal(sample.totalBytes, totalBytes);
	assert.equal(sample.freeBytes, freeBytes);
});
