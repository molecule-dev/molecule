@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.plus
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonElement
import kotlin.math.floor
import kotlin.math.truncate
import kotlin.time.Clock
import kotlin.time.Instant

enum class HealthDataType(
  val wire: String,
) {
  // Activity
  Steps("steps"),
  Distance("distance"),
  ActiveEnergy("activeEnergy"),
  BasalEnergy("basalEnergy"),
  Flights("flights"),
  ExerciseTime("exerciseTime"),
  StandTime("standTime"),
  MoveMinutes("moveMinutes"),

  // Body measurements
  Weight("weight"),
  Height("height"),
  BodyMass("bodyMass"),
  BodyFat("bodyFat"),
  Bmi("bmi"),
  LeanBodyMass("leanBodyMass"),
  WaistCircumference("waistCircumference"),

  // Vitals
  HeartRate("heartRate"),
  RestingHeartRate("restingHeartRate"),
  HeartRateVariability("heartRateVariability"),
  BloodPressureSystolic("bloodPressureSystolic"),
  BloodPressureDiastolic("bloodPressureDiastolic"),
  RespiratoryRate("respiratoryRate"),
  OxygenSaturation("oxygenSaturation"),
  BodyTemperature("bodyTemperature"),
  BloodGlucose("bloodGlucose"),

  // Sleep
  SleepAnalysis("sleepAnalysis"),
  SleepInBed("sleepInBed"),
  SleepAsleep("sleepAsleep"),
  SleepAwake("sleepAwake"),
  SleepRem("sleepRem"),
  SleepDeep("sleepDeep"),
  SleepCore("sleepCore"),

  // Nutrition
  Water("water"),
  Caffeine("caffeine"),
  Calories("calories"),
  Protein("protein"),
  Carbohydrates("carbohydrates"),
  Fat("fat"),
  Fiber("fiber"),
  Sugar("sugar"),
  Sodium("sodium"),

  // Workouts
  Workout("workout"),

  // Mindfulness
  MindfulMinutes("mindfulMinutes"),
}

enum class WorkoutType(
  val wire: String,
) {
  Running("running"),
  Walking("walking"),
  Cycling("cycling"),
  Swimming("swimming"),
  Hiking("hiking"),
  Yoga("yoga"),
  Strength("strength"),
  HighIntensityInterval("highIntensityInterval"),
  Rowing("rowing"),
  Elliptical("elliptical"),
  StairClimbing("stairClimbing"),
  Other("other"),
}

enum class SleepStageType(
  val wire: String,
) {
  InBed("inBed"),
  Asleep("asleep"),
  Awake("awake"),
  Rem("rem"),
  Deep("deep"),
  Core("core"),
}

data class SleepStage(
  val type: SleepStageType,
  val startDate: String,
  val endDate: String,
  val duration: Double,
)

data class SleepSample(
  val startDate: String,
  val endDate: String,
  val stages: List<SleepStage>? = null,
  val timeInBed: Double,
  val timeAsleep: Double,
  val efficiency: Double? = null,
  val sourceName: String? = null,
)

data class HealthSample(
  val type: HealthDataType,
  val value: Double,
  val unit: String,
  val startDate: String,
  val endDate: String,
  val sourceName: String? = null,
  val sourceBundleId: String? = null,
  val device: String? = null,
  val metadata: Map<String, JsonElement>? = null,
)

data class HealthSampleInput(
  val type: HealthDataType,
  val value: Double,
  val unit: String,
  val startDate: String,
  val endDate: String,
  val sourceBundleId: String? = null,
  val metadata: Map<String, JsonElement>? = null,
)

data class WorkoutSample(
  val workoutType: WorkoutType,
  val startDate: String,
  val endDate: String,
  val duration: Double,
  val activeEnergy: Double? = null,
  val totalEnergy: Double? = null,
  val distance: Double? = null,
  val avgHeartRate: Double? = null,
  val maxHeartRate: Double? = null,
  val sourceName: String? = null,
  val metadata: Map<String, JsonElement>? = null,
)

data class WorkoutSampleInput(
  val workoutType: WorkoutType,
  val startDate: String,
  val endDate: String,
  val duration: Double,
  val activeEnergy: Double? = null,
  val totalEnergy: Double? = null,
  val distance: Double? = null,
  val avgHeartRate: Double? = null,
  val maxHeartRate: Double? = null,
  val metadata: Map<String, JsonElement>? = null,
)

enum class HealthAggregateInterval(
  val wire: String,
) {
  Hour("hour"),
  Day("day"),
  Week("week"),
  Month("month"),
}

data class HealthQueryOptions(
  val startDate: String,
  val endDate: String,
  val limit: Int? = null,
  val ascending: Boolean? = null,
  val aggregateBy: HealthAggregateInterval? = null,
)

data class HealthStatistics(
  val sum: Double? = null,
  val average: Double? = null,
  val min: Double? = null,
  val max: Double? = null,
  val count: Int,
)

enum class HealthAccess(
  val wire: String,
) {
  Read("read"),
  Write("write"),
}

enum class HealthAuthStatus(
  val wire: String,
) {
  Authorized("authorized"),
  Denied("denied"),
  NotDetermined("notDetermined"),
  SharingDenied("sharingDenied"),
  Unsupported("unsupported"),
}

enum class HealthPlatform(
  val wire: String,
) {
  Ios("ios"),
  Android("android"),
}

data class HealthCapabilities(
  val supported: Boolean,
  val platform: HealthPlatform? = null,
  val readableTypes: List<HealthDataType>,
  val writableTypes: List<HealthDataType>,
  val supportsBackgroundDelivery: Boolean,
)

data class HealthDateRange(
  val startDate: String,
  val endDate: String,
) {
  fun toQueryOptions(): HealthQueryOptions = HealthQueryOptions(startDate = startDate, endDate = endDate)
}

interface HealthProvider {
  suspend fun requestAuthorization(
    readTypes: List<HealthDataType>,
    writeTypes: List<HealthDataType>? = null,
  ): Boolean

  suspend fun getAuthorizationStatus(
    type: HealthDataType,
    access: HealthAccess,
  ): HealthAuthStatus

  suspend fun querySamples(
    type: HealthDataType,
    options: HealthQueryOptions,
  ): List<HealthSample>

  suspend fun queryStatistics(
    type: HealthDataType,
    options: HealthQueryOptions,
  ): HealthStatistics

  suspend fun writeSample(sample: HealthSampleInput)

  suspend fun queryWorkouts(options: HealthQueryOptions): List<WorkoutSample>

  suspend fun writeWorkout(workout: WorkoutSampleInput)

  suspend fun querySleep(options: HealthQueryOptions): List<SleepSample>

  suspend fun deleteSamples(
    type: HealthDataType,
    options: HealthQueryOptions,
  )

  suspend fun openHealthApp()

  suspend fun getCapabilities(): HealthCapabilities
}

val healthKey = Key<HealthProvider>("health")

fun getHealthUnitForType(type: HealthDataType): String =
  when (type) {
    HealthDataType.Steps -> "count"
    HealthDataType.Distance -> "m"
    HealthDataType.ActiveEnergy -> "kcal"
    HealthDataType.BasalEnergy -> "kcal"
    HealthDataType.Flights -> "count"
    HealthDataType.ExerciseTime -> "min"
    HealthDataType.StandTime -> "min"
    HealthDataType.MoveMinutes -> "min"
    HealthDataType.Weight -> "kg"
    HealthDataType.Height -> "cm"
    HealthDataType.BodyMass -> "kg"
    HealthDataType.BodyFat -> "%"
    HealthDataType.Bmi -> "kg/m\u00B2"
    HealthDataType.LeanBodyMass -> "kg"
    HealthDataType.WaistCircumference -> "cm"
    HealthDataType.HeartRate -> "bpm"
    HealthDataType.RestingHeartRate -> "bpm"
    HealthDataType.HeartRateVariability -> "ms"
    HealthDataType.BloodPressureSystolic -> "mmHg"
    HealthDataType.BloodPressureDiastolic -> "mmHg"
    HealthDataType.RespiratoryRate -> "breaths/min"
    HealthDataType.OxygenSaturation -> "%"
    HealthDataType.BodyTemperature -> "\u00B0C"
    HealthDataType.BloodGlucose -> "mg/dL"
    HealthDataType.SleepAnalysis -> "min"
    HealthDataType.SleepInBed -> "min"
    HealthDataType.SleepAsleep -> "min"
    HealthDataType.SleepAwake -> "min"
    HealthDataType.SleepRem -> "min"
    HealthDataType.SleepDeep -> "min"
    HealthDataType.SleepCore -> "min"
    HealthDataType.Water -> "mL"
    HealthDataType.Caffeine -> "mg"
    HealthDataType.Calories -> "kcal"
    HealthDataType.Protein -> "g"
    HealthDataType.Carbohydrates -> "g"
    HealthDataType.Fat -> "g"
    HealthDataType.Fiber -> "g"
    HealthDataType.Sugar -> "g"
    HealthDataType.Sodium -> "mg"
    HealthDataType.Workout -> "min"
    HealthDataType.MindfulMinutes -> "min"
  }

fun formatHealthDuration(
  seconds: Double,
  translate: ((key: String, defaultValue: String, values: Map<String, String>) -> String)? = null,
): String {
  val safeSeconds = if (seconds.isFinite() && seconds > 0.0) seconds else 0.0
  val hours = floor(safeSeconds / 3600.0).toLong()
  val minutes = floor((safeSeconds % 3600.0) / 60.0).toLong()
  return if (hours > 0L) {
    val fallback = "${hours}h ${minutes}m"
    translate?.invoke(
      "health.durationHoursMinutes",
      fallback,
      mapOf("hours" to "$hours", "minutes" to "$minutes"),
    ) ?: fallback
  } else {
    val fallback = "${minutes}m"
    translate?.invoke(
      "health.durationMinutes",
      fallback,
      mapOf("minutes" to "$minutes"),
    ) ?: fallback
  }
}

fun formatHealthDuration(
  seconds: Int,
  translate: ((key: String, defaultValue: String, values: Map<String, String>) -> String)? = null,
): String = formatHealthDuration(seconds.toDouble(), translate)

fun calculateSleepEfficiency(sleep: SleepSample): Double {
  if (!sleep.timeInBed.isFinite() || !sleep.timeAsleep.isFinite() || sleep.timeInBed <= 0.0) {
    return 0.0
  }
  return sleep.timeAsleep / sleep.timeInBed
}

fun getHealthTodayRange(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): HealthDateRange {
  val today = now.toLocalDateTime(timeZone).date
  val start = today.atStartOfDayIn(timeZone)
  val end = today.plus(1, DateTimeUnit.DAY).atStartOfDayIn(timeZone)
  return HealthDateRange(startDate = start.toString(), endDate = end.toString())
}

fun getHealthLastDaysRange(
  days: Double,
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): HealthDateRange {
  val today = now.toLocalDateTime(timeZone).date
  val safeDays = if (days.isFinite()) truncate(days) else 0.0
  val start =
    if (safeDays >= -100_000_000.0 && safeDays <= 100_000_000.0) {
      runCatching { today.plus(-safeDays.toInt(), DateTimeUnit.DAY).atStartOfDayIn(timeZone) }
        .getOrElse { today.atStartOfDayIn(timeZone) }
    } else {
      today.atStartOfDayIn(timeZone)
    }
  return HealthDateRange(startDate = start.toString(), endDate = now.toString())
}

fun getHealthLastDaysRange(
  days: Int,
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): HealthDateRange = getHealthLastDaysRange(days.toDouble(), now, timeZone)

object HealthDataTypeGroups {
  val activity: List<HealthDataType> =
    listOf(
      HealthDataType.Steps,
      HealthDataType.Distance,
      HealthDataType.ActiveEnergy,
      HealthDataType.BasalEnergy,
      HealthDataType.Flights,
      HealthDataType.ExerciseTime,
    )
  val body: List<HealthDataType> =
    listOf(
      HealthDataType.Weight,
      HealthDataType.Height,
      HealthDataType.BodyFat,
      HealthDataType.Bmi,
      HealthDataType.LeanBodyMass,
    )
  val vitals: List<HealthDataType> =
    listOf(
      HealthDataType.HeartRate,
      HealthDataType.RestingHeartRate,
      HealthDataType.BloodPressureSystolic,
      HealthDataType.BloodPressureDiastolic,
      HealthDataType.OxygenSaturation,
      HealthDataType.BodyTemperature,
    )
  val sleep: List<HealthDataType> =
    listOf(
      HealthDataType.SleepAnalysis,
      HealthDataType.SleepInBed,
      HealthDataType.SleepAsleep,
      HealthDataType.SleepAwake,
      HealthDataType.SleepRem,
      HealthDataType.SleepDeep,
    )
  val nutrition: List<HealthDataType> =
    listOf(
      HealthDataType.Water,
      HealthDataType.Caffeine,
      HealthDataType.Calories,
      HealthDataType.Protein,
      HealthDataType.Carbohydrates,
      HealthDataType.Fat,
    )
}

suspend fun HealthProvider.getStepsToday(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): Double = queryStatistics(HealthDataType.Steps, getHealthTodayRange(now, timeZone).toQueryOptions()).sum ?: 0.0

suspend fun HealthProvider.getActiveEnergyToday(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): Double = queryStatistics(HealthDataType.ActiveEnergy, getHealthTodayRange(now, timeZone).toQueryOptions()).sum ?: 0.0

suspend fun HealthProvider.getLastNightSleep(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): SleepSample? = querySleep(getHealthLastDaysRange(1, now, timeZone).toQueryOptions()).firstOrNull()

suspend fun Registry.getStepsToday(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): Double = getProvider(healthKey).getStepsToday(now, timeZone)

suspend fun Registry.getActiveEnergyToday(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): Double = getProvider(healthKey).getActiveEnergyToday(now, timeZone)

suspend fun Registry.getLastNightSleep(
  now: Instant = Clock.System.now(),
  timeZone: TimeZone = TimeZone.currentSystemDefault(),
): SleepSample? = getProvider(healthKey).getLastNightSleep(now, timeZone)
