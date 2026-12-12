package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class ScoreCardsTest {
  @Test fun scoresIgnoreInvalidSamplesAndSupportCustomTiers() {
    val result = computeNps(listOf(0, 6, 7, 8, 9, 10, 10, 10, 3.2, Double.NaN, -1, 11, Double.POSITIVE_INFINITY))
    assertEquals(11, result.buckets.size)
    assertEquals(8, result.total)
    assertEquals(2, result.detractors)
    assertEquals(2, result.passives)
    assertEquals(4, result.promoters)
    assertEquals(25, result.score)
    assertEquals(NpsBucket(10, 3, NpsTier.Promoter), result.buckets.last())
    assertEquals(0, computeNps(emptyList()).score)
    assertEquals(-12, computeNps(listOf(0, 5, 5, 5, 5, 5, 5, 5), 2, 5).score)
  }

  @Test fun biasAndReliabilityUseAsymmetricThresholdsAndClamp() {
    assertEquals(BiasBucket.entries, listOf(-0.6, -0.2, 0.0, 0.2, 0.6).map(::biasToBucket))
    assertEquals(ReliabilityTier.entries, listOf(0.75, 0.5, 0.25, Double.NaN).map(::reliabilityToTier))
    assertEquals(0.0, biasToPercent(Double.NaN))
    assertEquals(50.0, biasToPercent(0.0))
    assertEquals(100.0, biasToPercent(2.0))
  }

  @Test fun tiersSaturateAndStopAtPlatinum() {
    assertEquals(listOf(LoyaltyTier.Silver, LoyaltyTier.Gold, LoyaltyTier.Platinum, null), LoyaltyTier.entries.map { it.next() })
    assertEquals(0f, loyaltyProgress(null, 10))
    assertEquals(0f, loyaltyProgress(5, 0))
    assertEquals(0f, loyaltyProgress(-1, 5))
    assertEquals(0.5f, loyaltyProgress(5, 10))
    assertEquals(1f, loyaltyProgress(15, 10))
  }
}
