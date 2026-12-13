package dev.molecule

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.datetime.LocalDate

enum class ColorFormat { Hex, Rgb, Hsl }

data class ColorPickerOptions(
  val value: String = "#000000",
  val format: ColorFormat? = null,
  val presets: List<String> = emptyList(),
  val showAlpha: Boolean = false,
  val showInput: Boolean = true,
  val onChange: (String) -> Unit = {},
)

interface ColorPickerInstance {
  var value: String
  var format: ColorFormat

  fun destroy()
}

interface ColorPickerProvider {
  val name: String

  fun createPicker(options: ColorPickerOptions): ColorPickerInstance
}

val colorPickerKey = Key<ColorPickerProvider>("color-picker")

class DefaultColorPicker(
  private val defaultFormat: ColorFormat = ColorFormat.Hex,
) : ColorPickerProvider {
  override val name = "default"

  override fun createPicker(options: ColorPickerOptions): ColorPickerInstance =
    object : ColorPickerInstance {
      private var notify = options.onChange
      private var selected by mutableStateOf(options.value)
      override var value: String
        get() = selected
        set(value) {
          selected = value
          notify(value)
        }
      override var format by mutableStateOf(options.format ?: defaultFormat)

      override fun destroy() {
        notify = {}
      }
    }
}

data class DateRange(
  val startDate: LocalDate,
  val endDate: LocalDate,
)

data class DatePreset(
  val label: String,
  val range: DateRange,
)

data class DateRangeOptions(
  val startDate: LocalDate? = null,
  val endDate: LocalDate? = null,
  val minDate: LocalDate? = null,
  val maxDate: LocalDate? = null,
  val presets: List<DatePreset> = emptyList(),
  val singleDate: Boolean? = null,
  val onChange: (DateRange) -> Unit = {},
)

interface DateRangeInstance {
  val value: DateRange?
  val isOpen: Boolean

  fun setValue(range: DateRange)

  fun clear()

  fun open()

  fun close()

  fun destroy()
}

interface DateRangePickerProvider {
  val name: String

  fun createPicker(options: DateRangeOptions): DateRangeInstance
}

val dateRangeKey = Key<DateRangePickerProvider>("date-range-picker")

class DefaultDateRangePicker(
  private val singleDate: Boolean = false,
) : DateRangePickerProvider {
  override val name = "default"

  override fun createPicker(options: DateRangeOptions): DateRangeInstance =
    object : DateRangeInstance {
      private val single = options.singleDate ?: singleDate

      private fun normalize(range: DateRange): DateRange {
        fun clamp(day: LocalDate) = day.coerceIn(options.minDate, options.maxDate)
        return DateRange(clamp(range.startDate), clamp(if (single) range.startDate else range.endDate))
      }

      private var selected by mutableStateOf(
        options.startDate?.let { start ->
          if (single || options.endDate != null) normalize(DateRange(start, options.endDate ?: start)) else null
        },
      )
      override val value get() = selected
      override var isOpen by mutableStateOf(false)
        private set

      override fun setValue(range: DateRange) {
        val normalized = normalize(range)
        selected = normalized
        options.onChange(normalized)
      }

      override fun clear() {
        selected = null
      }

      override fun open() {
        isOpen = true
      }

      override fun close() {
        isOpen = false
      }

      override fun destroy() {
        close()
        clear()
      }
    }
}
