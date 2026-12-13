package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role

data class Step(
  val label: String,
  val description: String? = null,
  val icon: String? = null,
  val optional: Boolean = false,
  val error: String? = null,
  val completed: Boolean = false,
) {
  val done get() = completed || optional
}

enum class Orientation { Horizontal, Vertical }

data class StepperOptions(
  val steps: List<Step>,
  val activeStep: Int = 0,
  val orientation: Orientation = Orientation.Horizontal,
  val linear: Boolean = false,
  val onStepChange: (Int) -> Unit = {},
)

interface StepperInstance {
  val activeStep: Int

  fun next()

  fun previous()

  fun goTo(step: Int)

  fun isComplete(): Boolean

  fun validate(): Boolean

  fun destroy()
}

interface StepperProvider {
  val name: String

  fun createStepper(options: StepperOptions): StepperInstance
}

val stepperKey = Key<StepperProvider>("stepper")

object DefaultStepper : StepperProvider {
  override val name = "default"

  override fun createStepper(options: StepperOptions): StepperInstance =
    object : StepperInstance {
      private val steps = options.steps.toList()
      private var notify = options.onStepChange
      override var activeStep by mutableIntStateOf(options.activeStep)
        private set

      private fun change(step: Int) {
        activeStep = step
        notify(step)
      }

      override fun next() {
        if (activeStep + 1 in steps.indices && (!options.linear || steps[activeStep].done)) change(activeStep + 1)
      }

      override fun previous() {
        if (activeStep > 0) change(activeStep - 1)
      }

      override fun goTo(step: Int) {
        if (step in steps.indices && (!options.linear || (0 until step).all { steps[it].done })) change(step)
      }

      override fun isComplete() = steps.all { it.done }

      override fun validate() = steps.getOrNull(activeStep)?.let { it.error.isNullOrEmpty() } ?: false

      override fun destroy() {
        notify = {}
      }
    }
}

@Composable
fun MoleculeStepper(
  options: StepperOptions,
  instance: StepperInstance,
) {
  val items: @Composable () -> Unit = {
    options.steps.forEachIndexed { index, step ->
      Column(Modifier.selectable(selected = instance.activeStep == index, role = Role.Tab, onClick = { instance.goTo(index) })) {
        Text(listOfNotNull(step.icon, step.label).joinToString(" "), style = MaterialTheme.typography.titleMedium)
        step.description?.let { Text(it) }
        step.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
      }
    }
  }
  if (options.orientation == Orientation.Horizontal) {
    Row(Modifier.selectableGroup()) {
      items()
    }
  } else {
    Column(Modifier.selectableGroup()) { items() }
  }
}
