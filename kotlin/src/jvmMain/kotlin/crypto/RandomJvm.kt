package dev.molecule
import java.security.SecureRandom

private val entropy = SecureRandom()

internal actual fun secureIndex(bound: Int): Int = entropy.nextInt(bound)
