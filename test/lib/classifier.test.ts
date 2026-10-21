import { describe, expect, it, vi } from "vitest";
import { classify, extractPreviousBest } from "../../src/lib/classifier";

// Shape per api.json: GET /v1/exercise_history/{id} returns a flat list of sets.
const history = {
	exercise_history: [
		{ workout_id: "old-1", weight_kg: 50, reps: 10, set_type: "normal" },
		{ workout_id: "old-1", weight_kg: 52.5, reps: 8, set_type: "normal" },
		{ workout_id: "old-2", weight_kg: 70, reps: 10, set_type: "warmup" },
		{ workout_id: "current", weight_kg: 60, reps: 10, set_type: "normal" },
	],
};

function clientWith(h: unknown) {
	return { getExerciseHistory: vi.fn().mockResolvedValue(h) } as never;
}

describe("extractPreviousBest", () => {
	it("reads the flat exercise_history list", () => {
		expect(extractPreviousBest(history, "current", 10)).toBe(50);
	});
	it("only counts sets with at least the given reps", () => {
		expect(extractPreviousBest(history, "current", 8)).toBe(52.5);
	});
	it("ignores warm-up sets and the current workout", () => {
		expect(extractPreviousBest(history, "current", 10)).not.toBe(70);
		expect(extractPreviousBest(history, "current", 10)).not.toBe(60);
	});
	it("returns null for an empty or malformed response", () => {
		expect(extractPreviousBest({ exercise_history: [] }, "x", 1)).toBeNull();
		expect(extractPreviousBest(undefined, "x", 1)).toBeNull();
	});
});

describe("classify", () => {
	it("flags a PR when the top set beats the previous best", async () => {
		const result = await classify(
			{
				id: "current",
				title: "Upper 2",
				start_time: "2026-10-22T10:00:00Z",
				exercises: [
					{
						title: "Incline Bench Press (Barbell)",
						exercise_template_id: "50DFDFAB",
						sets: [{ type: "normal", weight_kg: 55, reps: 10 }],
					},
				],
			},
			clientWith(history),
		);
		expect(result.classification).toBe("pr");
		expect(result.message).toContain("55 kg × 10 (prev best 50 kg)");
	});

	it("never flags weightless warm-up rows such as chin tucks", async () => {
		const client = clientWith(history);
		const result = await classify(
			{
				id: "current",
				title: "Lower 1",
				start_time: "2026-10-22T10:00:00Z",
				exercises: [
					{
						title: "Custom: Chin Tuck",
						exercise_template_id: "chin",
						sets: [{ type: "warmup", weight_kg: null, reps: 10, rpe: 10 }],
					},
				],
			},
			client,
		);
		expect(result.classification).toBe("normal");
		expect(client.getExerciseHistory).not.toHaveBeenCalled();
	});

	it("uses the RPE band of the week the workout happened in", async () => {
		// Week 4 (Block 1 working, 6-7): RPE 9 is +2 over the max -> flagged.
		// Under the Block 2 band (7-8) it would not be.
		const result = await classify(
			{
				id: "current",
				title: "Upper 1",
				start_time: "2026-09-29T10:00:00Z",
				exercises: [
					{
						title: "Bench Press (Barbell)",
						sets: [{ type: "normal", weight_kg: 55, reps: 8, rpe: 9 }],
					},
				],
			},
			clientWith({ exercise_history: [] }),
		);
		expect(result.classification).toBe("over_rpe");
		expect(result.message).toContain("target 6-7");
	});
});
