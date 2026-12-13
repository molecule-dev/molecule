package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals

class RecognitionTest {
  @Test fun reputationHandlesCustomMilestonesAndNegativeScores() {
    val cutoffs = ReputationThresholds(1, 2, 3, 4)
    assertEquals(ReputationLevel.entries.toList(), (0..4).map { levelForScore(it.toDouble(), cutoffs) })
    assertEquals(ReputationLevel.Trusted, levelForScore(500.0))
    assertEquals("0", reputationScore(Double.NaN))
    assertEquals("-12.3k", reputationScore(-12300.0))
    assertEquals("1.3m", reputationScore(1250000.0))
    assertEquals("10k", reputationScore(10000.0))
  }

  @Test fun articlesAndDocumentsHandleShortContentDifferently() {
    assertEquals(0f, readingFraction(0f, 0f))
    assertEquals(1f, readingFraction(0f, -1f, true))
    assertEquals(0f, readingFraction(-1f, -1f, true))
    assertEquals(0.5f, readingFraction(10f, 20f, true))
    assertEquals(1f, readingFraction(35f, 20f))
  }

  @Test fun stageAndServiceStatusRespectBoundaryCases() {
    assertEquals(StageStatus.Upcoming, stageStatus(0, -1))
    assertEquals(StageStatus.Current, stageStatus(2, 2))
    assertEquals(StageStatus.Completed, stageStatus(2, 3))
    assertEquals(ComponentHealth.Operational, overallHealth(emptyList()))
    for (health in ComponentHealth.entries) {
      val services =
        ComponentHealth.entries
          .take(health.ordinal + 1)
          .reversed()
          .map { MonitoredService(it.name, it.name, it) }
      assertEquals(health, overallHealth(listOf(ServiceGroup("one", "all", services))))
    }
  }
}
