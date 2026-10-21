/**
 * Rules-based classifier for completed Hevy workouts.
 *
 * Given a workout payload (from Hevy's get_workout API) plus per-
 * exercise history (from get_exercise_history), classifies the
 * session into one of: pr, over_rpe, under_rpe, normal. Returns
 * notification copy ready to push.
 *
 * No Claude call. Deterministic. ~50 lines.
 */

import type { HevyClient } from "./client.js";
import {
	currentWeekNumber,
	targetRpeForWeek,
	todayPattern,
} from "./program-constants.js";

export type Classification = "pr" | "over_rpe" | "under_rpe" | "normal";

export interface ClassificationResult {
	classification: Classification;
	title: string;
	message: string;
	tags: string[];
}

interface HevySet {
	type?: string;
	weight_kg?: number | null;
	reps?: number | null;
	rpe?: number | null;
}

interface HevyExercise {
	title?: string;
	exercise_template_id?: string;
	sets?: HevySet[];
}

interface HevyWorkout {
	id: string;
	title?: string;
	start_time?: string;
	exercises?: HevyExercise[];
}

/** One set from GET /v1/exercise_history/{id} (api.json ExerciseHistoryEntry). */
interface ExerciseHistoryEntry {
	workout_id?: string;
	weight_kg?: number | null;
	reps?: number | null;
	set_type?: string;
}

/**
 * Inspect each exercise; for each, decide if it triggered a flag.
 * Priority of classification: pr > over_rpe > under_rpe > normal.
 * Returns the highest-priority flag detected across all exercises.
 */
export async function classify(
	workout: HevyWorkout,
	client: HevyClient,
): Promise<ClassificationResult> {
	// Judge RPE against the band of the week the workout happened in, not
	// the week it was saved or re-saved in (they differ for late logs).
	const startTime = workout.start_time ? new Date(workout.start_time) : null;
	const workoutDate =
		startTime && !Number.isNaN(startTime.getTime()) ? startTime : new Date();
	const weekN = currentWeekNumber(workoutDate);
	const rpeTarget = targetRpeForWeek(weekN);
	const pattern = todayPattern(workoutDate);

	let pr: {
		lift: string;
		weight: number;
		reps: number;
		prevBest: number;
	} | null = null;
	let highRpe: { lift: string; actual: number; target: string } | null = null;
	let lowRpe: { lift: string; actual: number; target: string } | null = null;

	for (const ex of workout.exercises ?? []) {
		const lift = ex.title ?? "(unknown)";
		const sets = ex.sets ?? [];
		const workingSets = sets.filter((s) => s.type !== "warmup");
		if (workingSets.length === 0) continue;

		// RPE classification (only if RPE was logged on any set).
		// Local name distinct from the `hasRpeSets` helper below to
		// avoid shadowing.
		const rpeLoggedSets = workingSets.filter((s) => typeof s.rpe === "number");
		if (rpeLoggedSets.length > 0) {
			const avgRpe =
				rpeLoggedSets.reduce((sum, s) => sum + (s.rpe as number), 0) /
				rpeLoggedSets.length;
			if (avgRpe >= rpeTarget.max + 2 && !highRpe) {
				highRpe = {
					lift,
					actual: Math.round(avgRpe * 10) / 10,
					target: `${rpeTarget.min}-${rpeTarget.max}`,
				};
			} else if (avgRpe <= rpeTarget.min - 2 && !lowRpe) {
				lowRpe = {
					lift,
					actual: Math.round(avgRpe * 10) / 10,
					target: `${rpeTarget.min}-${rpeTarget.max}`,
				};
			}
		}

		// PR detection: top weight × reps vs history. Only meaningful for
		// weight_reps-typed exercises (need weight AND reps logged).
		if (ex.exercise_template_id && pr === null) {
			const topSet = workingSets.reduce<HevySet | null>((best, s) => {
				if (typeof s.weight_kg !== "number") return best;
				if (best === null || (s.weight_kg ?? 0) > (best.weight_kg ?? 0))
					return s;
				return best;
			}, null);
			if (
				topSet &&
				typeof topSet.weight_kg === "number" &&
				typeof topSet.reps === "number"
			) {
				try {
					// Pull ~90 days of history for PR comparison
					const startDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
					const history = await client.getExerciseHistory(
						ex.exercise_template_id,
						{ start_date: startDate.toISOString() },
					);
					const prevBest = extractPreviousBest(
						history,
						workout.id,
						topSet.reps,
					);
					if (prevBest !== null && topSet.weight_kg > prevBest) {
						pr = {
							lift,
							weight: topSet.weight_kg,
							reps: topSet.reps,
							prevBest,
						};
					}
				} catch (err) {
					console.warn(`PR check failed for ${lift}:`, err);
				}
			}
		}
	}

	if (pr) {
		return {
			classification: "pr",
			title: "PR!",
			message: `💪 ${pr.lift}: ${pr.weight} kg × ${pr.reps} (prev best ${pr.prevBest} kg)`,
			tags: ["muscle", "trophy"],
		};
	}
	if (highRpe) {
		return {
			classification: "over_rpe",
			title: "Tough session flagged",
			message: `⚠️ ${highRpe.lift} graded RPE ${highRpe.actual} (target ${highRpe.target}). Tomorrow's refinement may cut load.`,
			tags: ["warning"],
		};
	}
	if (lowRpe) {
		return {
			classification: "under_rpe",
			title: "Light session flagged",
			message: `📈 ${lowRpe.lift} graded RPE ${lowRpe.actual} (target ${lowRpe.target}). Tomorrow's refinement may bump load.`,
			tags: ["chart_with_upwards_trend"],
		};
	}
	return {
		classification: "normal",
		title: "Session logged",
		message: `✅ ${workout.title ?? pattern} logged. ${hasRpeSets(workout) ? "On target." : "(No RPE logged — daily refinement will use rep-completion fallback.)"}`,
		tags: ["white_check_mark"],
	};
}

function hasRpeSets(workout: HevyWorkout): boolean {
	return (workout.exercises ?? []).some((ex) =>
		(ex.sets ?? []).some((s) => typeof s.rpe === "number"),
	);
}

/**
 * Finds the highest weight previously logged for this exercise at >= the
 * given rep count, from the flat set list Hevy returns in
 * `exercise_history`. Skips the current workout (by id) and warm-up sets.
 */
export function extractPreviousBest(
	history: { exercise_history?: ExerciseHistoryEntry[] } | null | undefined,
	currentWorkoutId: string,
	minReps: number,
): number | null {
	let best: number | null = null;
	for (const s of history?.exercise_history ?? []) {
		if (s.workout_id === currentWorkoutId) continue;
		if (s.set_type === "warmup") continue;
		if (
			typeof s.weight_kg === "number" &&
			typeof s.reps === "number" &&
			s.reps >= minReps
		) {
			if (best === null || s.weight_kg > best) best = s.weight_kg;
		}
	}
	return best;
}
