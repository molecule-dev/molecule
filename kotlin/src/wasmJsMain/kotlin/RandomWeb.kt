@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

@JsFun(
  """bound => {
 const limit = Math.floor(4294967296/bound)*bound;
 const sample = new Uint32Array(1);
 do { globalThis.crypto.getRandomValues(sample); } while (sample[0] >= limit);
 return sample[0] % bound;
}""",
)
private external fun webIndex(bound: Int): Int

internal actual fun secureIndex(bound: Int): Int {
  require(bound > 0)
  return webIndex(bound)
}
