@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule

@JsFun("value=>value.toFixed(2)")
private external fun fixedNumber(value: Double): String

internal actual fun fixedGpa(value: Double) = fixedNumber(value)
