@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.await
import kotlin.js.Promise

@JsFun("()=>typeof navigator.setAppBadge==='function' && typeof navigator.clearAppBadge==='function'")
private external fun hasAppBadge(): Boolean

@JsFun("n=>n===0?navigator.clearAppBadge():navigator.setAppBadge(n)")
private external fun updateBadge(n: Int): Promise<JsAny?>

fun browserBadge(): BadgeProvider = AppBadge(BadgeCapabilities(hasAppBadge(), false)) { updateBadge(it).await<JsAny?>() }
