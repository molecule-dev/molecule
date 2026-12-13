package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class ChartTest {
  @Test fun visibilityMutationsAndInvalidBatchesStayConsistent() {
    val series = ChartSeries("sales", "Sales", listOf(ChartPoint(1.0, 12.0)))
    val model = composeCharts.createChart(ChartConfig(ChartType.Line, "Sales", listOf(series), listOf("May")))
    model.addDataset(series.copy(id = "other", label = "Expenses"))
    model.hideDataset(0)
    assertEquals(listOf(1), model.getVisibleDatasets())
    model.toggleDataset(1)
    assertTrue(model.getVisibleDatasets().isEmpty())
    model.showDataset(0)
    val previous = model.config
    assertFailsWith<IllegalArgumentException> { model.addData("June", listOf(10.0, Double.NaN)) }
    assertFailsWith<IllegalArgumentException> { model.addDataset(series) }
    assertEquals(previous, model.config)
    model.addData("June", listOf(24.0, 6.0))
    assertEquals(listOf(24.0, 6.0), model.config.datasets.map { it.points.last().y })
    model.removeData(0)
    assertEquals(listOf("June"), model.config.labels)
    model.setData(0, listOf(ChartPoint(2.0, -2.0)))
    model.removeDataset(1)
    assertEquals(
      -2.0,
      model.config.datasets
        .single()
        .points
        .single()
        .y,
    )
    model.destroy()
    assertFailsWith<IllegalStateException> { model.update(previous) }
  }

  @Test fun circularSeriesNormalizeLargeAndSignedMagnitudes() {
    fun weights(vararg values: Double) = chartFractions(values.mapIndexed { i, y -> ChartPoint(i.toDouble(), y) })
    assertEquals(listOf(0.5f, 0.5f), weights(Double.MAX_VALUE, -Double.MAX_VALUE))
    assertEquals(listOf(0f, 0f), weights(0.0, 0.0))
    assertEquals(listOf(0.25f, 0.75f), weights(-1.0, 3.0))
  }
}
