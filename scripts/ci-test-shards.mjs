#!/usr/bin/env node
/* global console, process */
/**
 * Computes the GitHub Actions test-matrix shard count from the affected-project
 * filter produced by `scripts/affected-projects.mjs`.
 *
 * Small pushes/PRs used to spawn all 8 Ubuntu runners (each paying checkout +
 * `npm ci` + dist unpack) to run a handful of packages, starving `main` CI in
 * the Actions queue. Scaling shards with the affected set keeps small changes
 * on 1–2 runners while preserving full 8-way sharding for large changes and
 * the daily scheduled full-fleet run (empty filter -> fail-closed 8 shards).
 *
 * @module
 */
import { isMainModule } from './lib/is-main.mjs'

/**
 * Determine shard list and total from a whitespace-separated affected filter.
 *
 * @param filter - Space-separated project paths, or empty for full fleet.
 * @returns Shard configuration.
 */
export function computeTestShards(filter) {
  const paths = (filter ?? '').trim().split(/\s+/).filter(Boolean)
  let shardTotal = 12
  if (paths.length > 0 && paths.length <= 16) shardTotal = 1
  else if (paths.length > 16 && paths.length <= 48) shardTotal = 2
  else if (paths.length > 48 && paths.length <= 160) shardTotal = 4
  else if (paths.length > 160 && paths.length <= 320) shardTotal = 8
  const shards = Array.from({ length: shardTotal }, (_, index) => index + 1)
  return { shardTotal, shards }
}

if (isMainModule(import.meta.url)) {
  const { shardTotal, shards } = computeTestShards(process.env.FILTER)
  console.error(`ci-test-shards: ${shardTotal} shard(s)`)
  process.stdout.write(`shards=${JSON.stringify(shards)}\nshard_total=${shardTotal}\n`)
}
