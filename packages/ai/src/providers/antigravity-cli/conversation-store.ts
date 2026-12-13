/** WAL-safe agy conversation checkpoints and copy-on-rewind forks synced with agy's Branch format. */
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, openSqliteReader } from "@oh-my-pi/pi-utils";
import type { AntigravityCliCheckpoint } from "../../types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const FINGERPRINT_PREFIX = "v2:";
// CortexTrajectoryReferenceType.FORK = 2 in agy's cortex_pb.
const REFERENCE_TYPE_FORK = 2;

interface TrajectoryMetaRow {
	cascade_id: string;
	trajectory_id: string;
	trajectory_type: number;
}

/** Store path of a validated ACP conversation UUID; never accepts path components. */
export function conversationStorePath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "antigravity-cli", "conversations", `${id}.db`);
}

/** Checkpoint sidecar path stored outside agy's conversations directory. */
function checkpointRecordPath(geminiDir: string, id: string): string {
	if (!UUID.test(id)) throw new Error("Invalid Antigravity CLI conversation id");
	return path.join(geminiDir, "omp-checkpoints", `${id}.jsonl`);
}

/** Read and record a nonempty turn-end checkpoint bound to this exact transcript digest. */
export function readConversationCheckpoint(geminiDir: string, id: string, digest: string): AntigravityCliCheckpoint {
	if (!DIGEST.test(digest)) throw new Error("Invalid Antigravity CLI transcript digest");
	const store = conversationStorePath(geminiDir, id);
	const db = openSqliteReader(store);
	let checkpoint: AntigravityCliCheckpoint;
	let fingerprint: string;
	try {
		({ checkpoint, fingerprint } = db.transaction(() => {
			assertIdentity(db, id);
			const marks = highWaterMarks(db);
			assertCheckpoint(marks);
			return { checkpoint: marks, fingerprint: prefixFingerprint(db, marks) };
		})());
	} finally {
		db.close();
	}
	appendCheckpointRecord(geminiDir, id, { digest, checkpoint, fingerprint });
	return checkpoint;
}

/**
 * Validate a recorded checkpoint against its source store and report whether it sits at the
 * conversation's current tip (`"tip"`, eligible for native ACP `session/fork`) or behind it
 * (`"rewind"`, requiring a truncated copy).
 */
export function inspectConversationCheckpoint(
	geminiDir: string,
	sourceId: string,
	checkpoint: AntigravityCliCheckpoint,
	digest: string,
): "tip" | "rewind" {
	assertCheckpoint(checkpoint);
	const store = conversationStorePath(geminiDir, sourceId);
	const fingerprint = recordedFingerprint(geminiDir, sourceId, store, checkpoint, digest);
	if (!DIGEST.test(digest) || !fingerprint) {
		throw new Error("Antigravity CLI checkpoint was not recorded for this transcript");
	}
	const source = new Database(store, { readonly: true, create: false });
	try {
		return source.transaction(() => {
			assertIdentity(source, sourceId);
			const current = highWaterMarks(source);
			if (
				checkpoint.steps > current.steps ||
				checkpoint.generations > current.generations ||
				checkpoint.executions > current.executions
			) {
				throw new Error("Antigravity CLI checkpoint exceeds its conversation store");
			}
			if (prefixFingerprint(source, checkpoint) !== fingerprint) {
				throw new Error("Antigravity CLI checkpoint history no longer matches its recorded state");
			}
			return checkpoint.steps === current.steps &&
				checkpoint.generations === current.generations &&
				checkpoint.executions === current.executions
				? "tip"
				: "rewind";
		})();
	} finally {
		source.close();
	}
}

/**
 * Fork only high-water marks previously recorded for the matching source and transcript.
 * VACUUM INTO includes the source WAL. All truncation and identity changes affect only the copy,
 * matching agy's native `dbTrajectory.Branch` layout (`trajectory_meta`, `parent_references`,
 * `trajectory_metadata_blob`, and truncated step/metadata tables).
 */
export function forkConversation(
	geminiDir: string,
	sourceId: string,
	checkpoint: AntigravityCliCheckpoint,
	digest: string,
): string {
	assertCheckpoint(checkpoint);
	const store = conversationStorePath(geminiDir, sourceId);
	const fingerprint = recordedFingerprint(geminiDir, sourceId, store, checkpoint, digest);
	if (!DIGEST.test(digest) || !fingerprint) {
		throw new Error("Antigravity CLI checkpoint was not recorded for this transcript");
	}
	const forkId = crypto.randomUUID();
	const target = conversationStorePath(geminiDir, forkId);
	try {
		// Not query-only: SQLite refuses `VACUUM INTO` on a query-only connection.
		const source = openSqliteReader(store, { queryOnly: false });
		try {
			assertIdentity(source, sourceId);
			source.run("VACUUM INTO ?", [target]);
		} finally {
			source.close();
		}
		let forkFingerprint: string;
		const fork = new Database(target, { create: false });
		try {
			forkFingerprint = fork.transaction(() => {
				const meta = assertIdentity(fork, sourceId);
				const current = highWaterMarks(fork);
				if (
					checkpoint.steps > current.steps ||
					checkpoint.generations > current.generations ||
					checkpoint.executions > current.executions
				) {
					throw new Error("Antigravity CLI checkpoint exceeds its conversation store");
				}
				if (prefixFingerprint(fork, checkpoint) !== fingerprint) {
					throw new Error("Antigravity CLI checkpoint history no longer matches its recorded state");
				}
				const branchStepIndex = checkpoint.steps - 1;
				const lastStepRow = fork
					.query<{ step_type: number }, [number]>("SELECT step_type FROM steps WHERE idx = ?")
					.get(branchStepIndex);
				const lastStepType = lastStepRow?.step_type ?? 0;

				// Keep ancestor references up to the branch point and append the parent reference,
				// matching agy's CalculateParentReferences + SetParentRefs.
				const existingRefs = fork
					.query<{ idx: number; data: Uint8Array }, []>("SELECT idx, data FROM parent_references ORDER BY idx")
					.all();
				const keptRefs = existingRefs
					.map(row => row.data)
					.filter(data => {
						const refStep = readParentReferenceStepIndex(data);
						return refStep === undefined || refStep <= branchStepIndex;
					});
				keptRefs.push(
					encodeParentReference({
						trajectoryId: meta.trajectory_id,
						stepIndex: branchStepIndex,
						trajectoryType: meta.trajectory_type,
						stepType: lastStepType,
						referenceType: REFERENCE_TYPE_FORK,
						conversationId: sourceId,
					}),
				);
				fork.run("DELETE FROM parent_references");
				for (let idx = 0; idx < keptRefs.length; idx++) {
					fork.run("INSERT INTO parent_references (idx, data) VALUES (?, ?)", [idx, keptRefs[idx]!]);
				}

				fork.run("DELETE FROM steps WHERE idx >= ?", [checkpoint.steps]);
				fork.run("DELETE FROM gen_metadata WHERE idx >= ?", [checkpoint.generations]);
				fork.run("DELETE FROM executor_metadata WHERE idx >= ?", [checkpoint.executions]);
				if (hasTable(fork, "battle_mode_infos")) {
					fork.run("DELETE FROM battle_mode_infos");
				}
				const newTrajectoryId = crypto.randomUUID();
				fork.run("UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?", [forkId, newTrajectoryId]);

				if (hasTable(fork, "trajectory_metadata_blob")) {
					const blobRow = fork
						.query<{ data: Uint8Array }, []>("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
						.get();
					if (blobRow?.data) {
						const patched = patchTrajectoryMetadataBlob(blobRow.data, {
							createdAtMs: Date.now(),
							initializationStateId: crypto.randomUUID(),
							conversationId: forkId,
						});
						fork.run("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'", [patched]);
					}
				}
				return prefixFingerprint(fork, checkpoint);
			})();
		} finally {
			fork.close();
		}
		appendCheckpointRecord(geminiDir, forkId, { digest, checkpoint, fingerprint: forkFingerprint });
		return forkId;
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", ".checkpoints"]) rmSync(`${target}${suffix}`, { force: true });
		rmSync(checkpointRecordPath(geminiDir, forkId), { force: true });
		throw error;
	}
}

/** Remove only the validated conversation's store, checkpoint records and per-conversation artifacts. */
export async function deleteConversation(geminiDir: string, id: string): Promise<void> {
	const store = conversationStorePath(geminiDir, id);
	const appDir = path.join(geminiDir, "antigravity-cli");
	await Promise.all([
		...["", "-wal", "-shm", ".checkpoints"].map(suffix => fs.rm(`${store}${suffix}`, { force: true })),
		fs.rm(checkpointRecordPath(geminiDir, id), { force: true }),
		fs.rm(path.join(appDir, "brain", id), { recursive: true, force: true }),
		fs.rm(path.join(appDir, "annotations", `${id}.pbtxt`), { force: true }),
	]);
}

function appendCheckpointRecord(
	geminiDir: string,
	id: string,
	record: { digest: string; checkpoint: AntigravityCliCheckpoint; fingerprint: string },
): void {
	const file = checkpointRecordPath(geminiDir, id);
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function assertCheckpoint(value: AntigravityCliCheckpoint): void {
	if (![value.steps, value.generations, value.executions].every(count => Number.isSafeInteger(count) && count > 0)) {
		throw new Error("Antigravity CLI checkpoint must contain completed conversation rows");
	}
}

function assertIdentity(db: Database, id: string): TrajectoryMetaRow {
	const rows = db
		.query<TrajectoryMetaRow, []>("SELECT cascade_id, trajectory_id, trajectory_type FROM trajectory_meta")
		.all();
	if (rows.length !== 1 || rows[0]?.cascade_id !== id)
		throw new Error("Antigravity CLI conversation identity mismatch");
	return rows[0];
}

function hasTable(db: Database, name: string): boolean {
	return (
		db
			.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name) !== null
	);
}

function recordedFingerprint(
	geminiDir: string,
	id: string,
	store: string,
	checkpoint: AntigravityCliCheckpoint,
	digest: string,
): string | undefined {
	for (const candidate of [checkpointRecordPath(geminiDir, id), `${store}.checkpoints`]) {
		let records: string;
		try {
			records = readFileSync(candidate, "utf8");
		} catch {
			continue;
		}
		const lines = records.split("\n");
		for (let index = lines.length - 1; index >= 0; index--) {
			try {
				const record: unknown = JSON.parse(lines[index]!);
				if (
					!isRecord(record) ||
					record.digest !== digest ||
					!isRecord(record.checkpoint) ||
					typeof record.fingerprint !== "string" ||
					!record.fingerprint.startsWith(FINGERPRINT_PREFIX)
				)
					continue;
				if (
					record.checkpoint.steps === checkpoint.steps &&
					record.checkpoint.generations === checkpoint.generations &&
					record.checkpoint.executions === checkpoint.executions
				)
					return record.fingerprint;
			} catch {
				/* An incomplete trailing record is not a checkpoint. */
			}
		}
	}
	return undefined;
}

function prefixFingerprint(db: Database, checkpoint: AntigravityCliCheckpoint): string {
	const hash = new Bun.SHA256();
	const tables = [
		["steps", checkpoint.steps],
		["parent_references", Number.MAX_SAFE_INTEGER],
		["gen_metadata", checkpoint.generations],
		["executor_metadata", checkpoint.executions],
	] as const;
	for (const [table, end] of tables) {
		hash.update(table);
		// agy compacts generation blobs in place after recording later generations.
		const columns = table === "gen_metadata" ? "idx" : "*";
		for (const row of db
			.query<Record<string, unknown>, [number]>(`SELECT ${columns} FROM ${table} WHERE idx < ? ORDER BY idx`)
			.iterate(end)) {
			for (const key of Object.keys(row).sort()) {
				hash.update(JSON.stringify(key));
				const value = row[key];
				if (value instanceof Uint8Array) {
					// Native steps contain protobuf blobs: hash bytes directly, not a huge JSON byte dictionary.
					hash.update(`blob:${value.byteLength}:`);
					hash.update(value);
				} else {
					const text = value === null ? "null" : String(value);
					hash.update(`${typeof value}:${text.length}:${text}`);
				}
			}
			hash.update("\n");
		}
	}
	return FINGERPRINT_PREFIX + hash.digest("hex");
}

function highWaterMarks(db: Database): AntigravityCliCheckpoint {
	return {
		steps: nextIndex(db, "steps"),
		generations: nextIndex(db, "gen_metadata"),
		executions: nextIndex(db, "executor_metadata"),
	};
}

/** SQLite indexes are append-order high-water marks, not row counts. */
function nextIndex(db: Database, table: "steps" | "gen_metadata" | "executor_metadata"): number {
	const row = db.query<{ next: number }, []>(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`).get();
	return row?.next ?? 0;
}

function encodeVarint(value: number | bigint): Uint8Array {
	let remaining = typeof value === "bigint" ? value : BigInt(value);
	if (remaining < 0n) remaining = BigInt.asUintN(64, remaining);
	const out: number[] = [];
	do {
		let byte = Number(remaining & 0x7fn);
		remaining >>= 7n;
		if (remaining !== 0n) byte |= 0x80;
		out.push(byte);
	} while (remaining !== 0n);
	return Uint8Array.from(out);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

function encodeVarintField(field: number, value: number | bigint): Uint8Array {
	return concatBytes([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function encodeBytesField(field: number, bytes: Uint8Array): Uint8Array {
	return concatBytes([encodeVarint((field << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function encodeStringField(field: number, value: string): Uint8Array {
	return encodeBytesField(field, Buffer.from(value, "utf8"));
}

function encodeTimestamp(nowMs: number): Uint8Array {
	const seconds = Math.floor(nowMs / 1000);
	const nanos = (nowMs % 1000) * 1_000_000;
	const parts = [encodeVarintField(1, seconds)];
	if (nanos > 0) parts.push(encodeVarintField(2, nanos));
	return concatBytes(parts);
}

/** Encode agy's `exa.cortex_pb.CortexTrajectoryReference` stored in `parent_references`. */
function encodeParentReference(ref: {
	trajectoryId: string;
	stepIndex: number;
	trajectoryType: number;
	stepType: number;
	referenceType: number;
	conversationId: string;
}): Uint8Array {
	const parts: Uint8Array[] = [];
	if (ref.trajectoryId) parts.push(encodeStringField(1, ref.trajectoryId));
	if (ref.stepIndex !== 0) parts.push(encodeVarintField(2, ref.stepIndex));
	if (ref.trajectoryType !== 0) parts.push(encodeVarintField(3, ref.trajectoryType));
	if (ref.stepType !== 0) parts.push(encodeVarintField(4, ref.stepType));
	if (ref.referenceType !== 0) parts.push(encodeVarintField(5, ref.referenceType));
	if (ref.conversationId) parts.push(encodeStringField(6, ref.conversationId));
	return concatBytes(parts);
}

interface RawProtoField {
	field: number;
	wireType: number;
	raw: Uint8Array;
	varint?: bigint;
}

function parseProtoFields(data: Uint8Array): RawProtoField[] | undefined {
	const fields: RawProtoField[] = [];
	let pos = 0;
	const readVarint = (): bigint | undefined => {
		let value = 0n;
		let shift = 0n;
		while (pos < data.length && shift < 64n) {
			const byte = data[pos++]!;
			value |= BigInt(byte & 0x7f) << shift;
			if ((byte & 0x80) === 0) return value;
			shift += 7n;
		}
		return undefined;
	};
	while (pos < data.length) {
		const start = pos;
		const tag = readVarint();
		if (tag === undefined) return undefined;
		const field = Number(tag >> 3n);
		const wireType = Number(tag & 7n);
		let varint: bigint | undefined;
		if (wireType === 0) {
			varint = readVarint();
			if (varint === undefined) return undefined;
		} else if (wireType === 1) {
			if (pos + 8 > data.length) return undefined;
			pos += 8;
		} else if (wireType === 2) {
			const len = readVarint();
			if (len === undefined) return undefined;
			const size = Number(len);
			if (!Number.isSafeInteger(size) || size < 0 || pos + size > data.length) return undefined;
			pos += size;
		} else if (wireType === 5) {
			if (pos + 4 > data.length) return undefined;
			pos += 4;
		} else {
			return undefined;
		}
		fields.push({ field, wireType, raw: data.subarray(start, pos), varint });
	}
	return fields;
}

function readParentReferenceStepIndex(data: Uint8Array): number | undefined {
	const fields = parseProtoFields(data);
	if (!fields) return undefined;
	let stepIndex = 0;
	for (const entry of fields) {
		if (entry.field === 2 && entry.wireType === 0 && entry.varint !== undefined) {
			stepIndex = Number(entry.varint);
		}
	}
	return stepIndex;
}

/**
 * Rewrite `CortexTrajectoryMetadata` fields 2 (`created_at`), 3 (`initialization_state_id`),
 * and 6 (`conversation_id`) while preserving every other field verbatim.
 */
function patchTrajectoryMetadataBlob(
	data: Uint8Array,
	updates: { createdAtMs: number; initializationStateId: string; conversationId: string },
): Uint8Array {
	const fields = parseProtoFields(data);
	if (!fields) return data;
	const replacements = new Map<number, Uint8Array>([
		[2, encodeBytesField(2, encodeTimestamp(updates.createdAtMs))],
		[3, encodeStringField(3, updates.initializationStateId)],
		[6, encodeStringField(6, updates.conversationId)],
	]);
	const seen = new Set<number>();
	const out: Uint8Array[] = [];
	for (const entry of fields) {
		const replacement = replacements.get(entry.field);
		if (replacement) {
			if (!seen.has(entry.field)) {
				seen.add(entry.field);
				out.push(replacement);
			}
		} else {
			out.push(entry.raw);
		}
	}
	for (const [field, replacement] of replacements) {
		if (!seen.has(field)) out.push(replacement);
	}
	return concatBytes(out);
}
