// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The sync errors you closed, and the run they were from: the next run shows the same error again. */
export interface Dismissed {
  run: number
  errors: string[]
}
interface Run {
  completedRuns?: number
  running: boolean
  errors: string[]
}

// The same number while a run is under way and after it ended.
const runOf = (s: Run): number => (s.completedRuns ?? 0) + (s.running ? 1 : 0)

export const shownErrors = (s: Run, d: Dismissed): string[] => (runOf(s) === d.run ? s.errors.filter((e) => !d.errors.includes(e)) : s.errors)

export const dismissError = (d: Dismissed, s: Run, error: string): Dismissed => ({
  run: runOf(s),
  errors: runOf(s) === d.run ? [...d.errors, error] : [error],
})
