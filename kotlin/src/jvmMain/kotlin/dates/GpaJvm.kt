package dev.molecule

import java.math.BigDecimal
import java.math.RoundingMode

internal actual fun fixedGpa(value: Double) = BigDecimal(value).setScale(2, RoundingMode.HALF_UP).toPlainString()
