@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.datetime.TimeZone
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Instant

class HealthTest {
  private class InMemoryHealthProvider : HealthProvider {
    val samples = mutableListOf<HealthSample>()
    val workouts = mutableListOf<WorkoutSample>()
    val sleepSamples = mutableListOf<SleepSample>()
    val statisticsOverrides = mutableMapOf<HealthDataType, HealthStatistics>()
    var healthAppOpened = false
    var authGranted = true
    var authStatus = HealthAuthStatus.Authorized

    override suspend fun requestAuthorization(
      readTypes: List<HealthDataType>,
      writeTypes: List<HealthDataType>?,
    ): Boolean = authGranted

    override suspend fun getAuthorizationStatus(
      type: HealthDataType,
      access: HealthAccess,
    ): HealthAuthStatus = authStatus

    override suspend fun querySamples(
      type: HealthDataType,
      options: HealthQueryOptions,
    ): List<HealthSample> {
      var list = samples.filter { it.type == type }
      if (options.limit != null) list = list.take(options.limit)
      return list
    }

    override suspend fun queryStatistics(
      type: HealthDataType,
      options: HealthQueryOptions,
    ): HealthStatistics {
      statisticsOverrides[type]?.let { return it }
      val matching = samples.filter { it.type == type }
      if (matching.isEmpty()) return HealthStatistics(count = 0)
      val values = matching.map { it.value }
      return HealthStatistics(
        sum = values.sum(),
        average = values.average(),
        min = values.min(),
        max = values.max(),
        count = values.size,
      )
    }

    override suspend fun writeSample(sample: HealthSampleInput) {
      samples.add(
        HealthSample(
          type = sample.type,
          value = sample.value,
          unit = sample.unit,
          startDate = sample.startDate,
          endDate = sample.endDate,
          sourceBundleId = sample.sourceBundleId,
          metadata = sample.metadata,
        ),
      )
    }

    override suspend fun queryWorkouts(options: HealthQueryOptions): List<WorkoutSample> = workouts.toList()

    override suspend fun writeWorkout(workout: WorkoutSampleInput) {
      workouts.add(
        WorkoutSample(
          workoutType = workout.workoutType,
          startDate = workout.startDate,
          endDate = workout.endDate,
          duration = workout.duration,
          activeEnergy = workout.activeEnergy,
          totalEnergy = workout.totalEnergy,
          distance = workout.distance,
          avgHeartRate = workout.avgHeartRate,
          maxHeartRate = workout.maxHeartRate,
          metadata = workout.metadata,
        ),
      )
    }

    override suspend fun querySleep(options: HealthQueryOptions): List<SleepSample> = sleepSamples.toList()

    override suspend fun deleteSamples(
      type: HealthDataType,
      options: HealthQueryOptions,
    ) {
      samples.removeAll { it.type == type }
    }

    override suspend fun openHealthApp() {
      healthAppOpened = true
    }

    override suspend fun getCapabilities(): HealthCapabilities =
      HealthCapabilities(
        supported = true,
        platform = HealthPlatform.Ios,
        readableTypes = listOf(HealthDataType.Steps, HealthDataType.HeartRate, HealthDataType.ActiveEnergy),
        writableTypes = listOf(HealthDataType.Steps, HealthDataType.ActiveEnergy),
        supportsBackgroundDelivery = true,
      )
  }

  @Test
  fun registryThrowsWhenUnbondedAndDelegatesAllProviderAndConvenienceCalls() =
    runTest {
      val registry = Registry()
      assertFalse(registry.isBonded(healthKey))
      assertFailsWith<IllegalStateException> { registry.getProvider(healthKey) }
      assertFailsWith<IllegalStateException> { registry.getStepsToday() }
      assertFailsWith<IllegalStateException> { registry.getActiveEnergyToday() }
      assertFailsWith<IllegalStateException> { registry.getLastNightSleep() }

      val provider = InMemoryHealthProvider()
      registry.bond(healthKey, provider)
      assertTrue(registry.isBonded(healthKey))
      assertSame(provider, registry.getProvider(healthKey))

      assertTrue(provider.requestAuthorization(listOf(HealthDataType.Steps), listOf(HealthDataType.Steps)))
      assertEquals(HealthAuthStatus.Authorized, provider.getAuthorizationStatus(HealthDataType.Steps, HealthAccess.Read))

      val fixedNow = Instant.parse("2024-06-15T14:30:00Z")
      val query =
        HealthQueryOptions(
          "2024-06-15T00:00:00Z",
          "2024-06-15T23:59:59Z",
          limit = 10,
          ascending = true,
          aggregateBy = HealthAggregateInterval.Day,
        )

      provider.writeSample(
        HealthSampleInput(
          type = HealthDataType.Steps,
          value = 3500.0,
          unit = "count",
          startDate = "2024-06-15T08:00:00Z",
          endDate = "2024-06-15T09:00:00Z",
        ),
      )
      provider.writeSample(
        HealthSampleInput(
          type = HealthDataType.Steps,
          value = 5000.0,
          unit = "count",
          startDate = "2024-06-15T12:00:00Z",
          endDate = "2024-06-15T13:00:00Z",
        ),
      )
      assertEquals(2, provider.querySamples(HealthDataType.Steps, query).size)
      assertEquals(8500.0, registry.getStepsToday(fixedNow, TimeZone.UTC))

      provider.statisticsOverrides[HealthDataType.ActiveEnergy] = HealthStatistics(sum = 450.0, count = 4)
      assertEquals(450.0, registry.getActiveEnergyToday(fixedNow, TimeZone.UTC))

      provider.statisticsOverrides[HealthDataType.Steps] = HealthStatistics(count = 0)
      assertEquals(0.0, registry.getStepsToday(fixedNow, TimeZone.UTC))

      provider.writeWorkout(
        WorkoutSampleInput(
          workoutType = WorkoutType.Running,
          startDate = "2024-06-15T07:00:00Z",
          endDate = "2024-06-15T08:00:00Z",
          duration = 3600.0,
          activeEnergy = 500.0,
          distance = 5000.0,
        ),
      )
      assertEquals(1, provider.queryWorkouts(query).size)
      assertEquals(WorkoutType.Running, provider.queryWorkouts(query).single().workoutType)

      assertNull(registry.getLastNightSleep(fixedNow, TimeZone.UTC))
      val nightSleep =
        SleepSample(
          startDate = "2024-06-14T22:00:00Z",
          endDate = "2024-06-15T06:00:00Z",
          stages =
            listOf(
              SleepStage(SleepStageType.Deep, "2024-06-14T23:00:00Z", "2024-06-15T01:00:00Z", 7200.0),
              SleepStage(SleepStageType.Rem, "2024-06-15T03:00:00Z", "2024-06-15T05:00:00Z", 7200.0),
            ),
          timeInBed = 28800.0,
          timeAsleep = 25200.0,
          efficiency = 0.875,
        )
      provider.sleepSamples.add(nightSleep)
      val fetchedSleep = registry.getLastNightSleep(fixedNow, TimeZone.UTC)
      assertNotNull(fetchedSleep)
      assertEquals(28800.0, fetchedSleep.timeInBed)
      assertEquals(25200.0, fetchedSleep.timeAsleep)

      provider.deleteSamples(HealthDataType.Steps, query)
      assertTrue(provider.querySamples(HealthDataType.Steps, query).isEmpty())

      provider.openHealthApp()
      assertTrue(provider.healthAppOpened)

      val caps = provider.getCapabilities()
      assertTrue(caps.supported && caps.supportsBackgroundDelivery)
      assertEquals(HealthPlatform.Ios, caps.platform)
    }

  @Test
  fun all42HealthDataTypesAnd12WorkoutTypesAndUnitsMatchSpec() {
    assertEquals(42, HealthDataType.entries.size)
    assertEquals(12, WorkoutType.entries.size)

    val expectedUnits =
      mapOf(
        HealthDataType.Steps to "count",
        HealthDataType.Distance to "m",
        HealthDataType.ActiveEnergy to "kcal",
        HealthDataType.BasalEnergy to "kcal",
        HealthDataType.Flights to "count",
        HealthDataType.ExerciseTime to "min",
        HealthDataType.StandTime to "min",
        HealthDataType.MoveMinutes to "min",
        HealthDataType.Weight to "kg",
        HealthDataType.Height to "cm",
        HealthDataType.BodyMass to "kg",
        HealthDataType.BodyFat to "%",
        HealthDataType.Bmi to "kg/m\u00B2",
        HealthDataType.LeanBodyMass to "kg",
        HealthDataType.WaistCircumference to "cm",
        HealthDataType.HeartRate to "bpm",
        HealthDataType.RestingHeartRate to "bpm",
        HealthDataType.HeartRateVariability to "ms",
        HealthDataType.BloodPressureSystolic to "mmHg",
        HealthDataType.BloodPressureDiastolic to "mmHg",
        HealthDataType.RespiratoryRate to "breaths/min",
        HealthDataType.OxygenSaturation to "%",
        HealthDataType.BodyTemperature to "\u00B0C",
        HealthDataType.BloodGlucose to "mg/dL",
        HealthDataType.SleepAnalysis to "min",
        HealthDataType.SleepInBed to "min",
        HealthDataType.SleepAsleep to "min",
        HealthDataType.SleepAwake to "min",
        HealthDataType.SleepRem to "min",
        HealthDataType.SleepDeep to "min",
        HealthDataType.SleepCore to "min",
        HealthDataType.Water to "mL",
        HealthDataType.Caffeine to "mg",
        HealthDataType.Calories to "kcal",
        HealthDataType.Protein to "g",
        HealthDataType.Carbohydrates to "g",
        HealthDataType.Fat to "g",
        HealthDataType.Fiber to "g",
        HealthDataType.Sugar to "g",
        HealthDataType.Sodium to "mg",
        HealthDataType.Workout to "min",
        HealthDataType.MindfulMinutes to "min",
      )
    assertEquals(42, expectedUnits.size)
    for ((type, unit) in expectedUnits) {
      assertEquals(unit, getHealthUnitForType(type), "Mismatch for $type")
    }

    assertEquals(
      listOf(
        HealthDataType.Steps,
        HealthDataType.Distance,
        HealthDataType.ActiveEnergy,
        HealthDataType.BasalEnergy,
        HealthDataType.Flights,
        HealthDataType.ExerciseTime,
      ),
      HealthDataTypeGroups.activity,
    )
    assertEquals(
      listOf(
        HealthDataType.Weight,
        HealthDataType.Height,
        HealthDataType.BodyFat,
        HealthDataType.Bmi,
        HealthDataType.LeanBodyMass,
      ),
      HealthDataTypeGroups.body,
    )
    assertEquals(
      listOf(
        HealthDataType.HeartRate,
        HealthDataType.RestingHeartRate,
        HealthDataType.BloodPressureSystolic,
        HealthDataType.BloodPressureDiastolic,
        HealthDataType.OxygenSaturation,
        HealthDataType.BodyTemperature,
      ),
      HealthDataTypeGroups.vitals,
    )
    assertEquals(
      listOf(
        HealthDataType.SleepAnalysis,
        HealthDataType.SleepInBed,
        HealthDataType.SleepAsleep,
        HealthDataType.SleepAwake,
        HealthDataType.SleepRem,
        HealthDataType.SleepDeep,
      ),
      HealthDataTypeGroups.sleep,
    )
    assertEquals(
      listOf(
        HealthDataType.Water,
        HealthDataType.Caffeine,
        HealthDataType.Calories,
        HealthDataType.Protein,
        HealthDataType.Carbohydrates,
        HealthDataType.Fat,
      ),
      HealthDataTypeGroups.nutrition,
    )
  }

  @Test
  fun durationFormattingSleepEfficiencyAndDateRangesHandleEdgeCases() {
    assertEquals("0m", formatHealthDuration(0))
    assertEquals("5m", formatHealthDuration(300))
    assertEquals("30m", formatHealthDuration(1800))
    assertEquals("59m", formatHealthDuration(3599))
    assertEquals("1h 0m", formatHealthDuration(3600))
    assertEquals("1h 1m", formatHealthDuration(3660))
    assertEquals("2h 30m", formatHealthDuration(9000))
    assertEquals("24h 0m", formatHealthDuration(86400))
    assertEquals("0m", formatHealthDuration(-120))
    assertEquals("0m", formatHealthDuration(Double.NaN))
    assertEquals("0m", formatHealthDuration(Double.POSITIVE_INFINITY))
    assertEquals(
      "2 Std 15 Min",
      formatHealthDuration(8100) { key, _, values ->
        assertEquals("health.durationHoursMinutes", key)
        "${values["hours"]} Std ${values["minutes"]} Min"
      },
    )

    assertEquals(
      0.875,
      calculateSleepEfficiency(SleepSample("2024-01-01T22:00:00Z", "2024-01-02T06:00:00Z", timeInBed = 28800.0, timeAsleep = 25200.0)),
    )
    assertEquals(
      1.0,
      calculateSleepEfficiency(SleepSample("2024-01-01T22:00:00Z", "2024-01-02T06:00:00Z", timeInBed = 28800.0, timeAsleep = 28800.0)),
    )
    assertEquals(
      0.0,
      calculateSleepEfficiency(SleepSample("2024-01-01T22:00:00Z", "2024-01-02T06:00:00Z", timeInBed = 0.0, timeAsleep = 0.0)),
    )
    assertEquals(
      0.0,
      calculateSleepEfficiency(SleepSample("2024-01-01T22:00:00Z", "2024-01-02T06:00:00Z", timeInBed = -10.0, timeAsleep = 100.0)),
    )
    assertEquals(
      0.0,
      calculateSleepEfficiency(SleepSample("2024-01-01T22:00:00Z", "2024-01-02T06:00:00Z", timeInBed = Double.NaN, timeAsleep = 100.0)),
    )

    val fixedNow = Instant.parse("2024-06-15T14:30:00Z")
    val todayRange = getHealthTodayRange(fixedNow, TimeZone.UTC)
    assertEquals("2024-06-15T00:00:00Z", todayRange.startDate)
    assertEquals("2024-06-16T00:00:00Z", todayRange.endDate)

    val last7 = getHealthLastDaysRange(7, fixedNow, TimeZone.UTC)
    assertEquals("2024-06-08T00:00:00Z", last7.startDate)
    assertEquals("2024-06-15T14:30:00Z", last7.endDate)

    val last30 = getHealthLastDaysRange(30, fixedNow, TimeZone.UTC)
    assertEquals("2024-05-16T00:00:00Z", last30.startDate)
    assertEquals("2024-06-15T14:30:00Z", last30.endDate)

    // Non-finite and extreme day counts never throw and fall back safely to today's start
    val nanRange = getHealthLastDaysRange(Double.NaN, fixedNow, TimeZone.UTC)
    assertEquals("2024-06-15T00:00:00Z", nanRange.startDate)
    assertEquals("2024-06-15T14:30:00Z", nanRange.endDate)

    val infRange = getHealthLastDaysRange(Double.POSITIVE_INFINITY, fixedNow, TimeZone.UTC)
    assertEquals("2024-06-15T00:00:00Z", infRange.startDate)

    val hugeRange = getHealthLastDaysRange(1e15, fixedNow, TimeZone.UTC)
    assertEquals("2024-06-15T00:00:00Z", hugeRange.startDate)
  }
}
