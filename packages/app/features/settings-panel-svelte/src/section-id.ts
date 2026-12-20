/**
 * Unique per-instance id generator for settings section headings and regions.
 *
 * @module
 */

let idCounter = 0

/**
 * Generates a unique id for a settings section heading or collapsible region.
 *
 * @returns A fresh unique id string.
 */
export function nextSectionId(): string {
  idCounter += 1
  return `mol-settings-sec-${idCounter}`
}
