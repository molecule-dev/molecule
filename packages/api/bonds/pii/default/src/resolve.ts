/**
 * Overlap resolution: turns possibly-overlapping detector candidates into
 * non-overlapping, sorted spans, so replacements never collide and indices
 * never shift under each other.
 *
 * @module
 */

import { type Candidate, TYPE_PRIORITY } from './detectors.js'

/**
 * Whether `a` should represent a cluster ahead of `b`: higher type priority,
 * then the longer span, then the higher confidence.
 *
 * @param a - A candidate.
 * @param b - The current representative.
 * @returns `true` when `a` is better.
 */
const outranks = (a: Candidate, b: Candidate): boolean => {
  const priority = TYPE_PRIORITY[a.type] - TYPE_PRIORITY[b.type]
  if (priority !== 0) return priority > 0
  const length = a.end - a.start - (b.end - b.start)
  if (length !== 0) return length > 0
  return a.confidence > b.confidence
}

/**
 * Collapses one cluster of transitively overlapping candidates into a single
 * span covering all of them, so no character any detector flagged survives.
 * A candidate that covers the whole cluster names it (the highest-priority
 * one when several do); otherwise the highest-priority member does.
 *
 * @param cluster - Overlapping candidates, sorted by start.
 * @param end - The cluster's furthest end.
 * @returns The merged candidate.
 */
const mergeCluster = (cluster: readonly Candidate[], end: number): Candidate => {
  const start = cluster[0].start
  const covering = cluster.filter((candidate) => candidate.start === start && candidate.end === end)
  const pool = covering.length > 0 ? covering : cluster
  let best = pool[0]
  for (const candidate of pool) if (outranks(candidate, best)) best = candidate
  return best.start === start && best.end === end ? best : { ...best, start, end }
}

/**
 * Resolves overlapping candidates into non-overlapping spans sorted by start.
 * Exact duplicates collapse into one; a span containing others wins; spans
 * that only partly overlap merge into one span named by the highest-priority
 * type. Adjacent spans (one ends where the next starts) stay separate.
 *
 * @param candidates - Detector output in any order.
 * @returns Non-overlapping candidates sorted by `start`.
 */
export const resolveOverlaps = (candidates: readonly Candidate[]): Candidate[] => {
  if (candidates.length === 0) return []
  const sorted = [...candidates].sort((a, b) => a.start - b.start || b.end - a.end)
  const resolved: Candidate[] = []
  let cluster: Candidate[] = [sorted[0]]
  let clusterEnd = sorted[0].end
  for (let i = 1; i < sorted.length; i++) {
    const candidate = sorted[i]
    if (candidate.start < clusterEnd) {
      cluster.push(candidate)
      if (candidate.end > clusterEnd) clusterEnd = candidate.end
      continue
    }
    resolved.push(mergeCluster(cluster, clusterEnd))
    cluster = [candidate]
    clusterEnd = candidate.end
  }
  resolved.push(mergeCluster(cluster, clusterEnd))
  return resolved
}
