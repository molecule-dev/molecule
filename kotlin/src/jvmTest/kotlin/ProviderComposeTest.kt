package dev.molecule

import androidx.compose.material3.Text
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import org.junit.Rule
import org.junit.Test

class ProviderComposeTest {
  @get:Rule
  val compose = createComposeRule()

  @Test
  fun flowAndSnapshotUpdatesEachTriggerRecomposition() {
    val flow = FlowStateProvider.createStore(1)
    val snapshot = ComposeStateProvider.createStore(2)
    compose.setContent { Text("${flow.observe()} / ${snapshot.observe()}") }
    compose.onNodeWithText("1 / 2").assertIsDisplayed()
    compose.runOnIdle { flow.value = 3 }
    compose.onNodeWithText("3 / 2").assertIsDisplayed()
    compose.runOnIdle { snapshot.value = 4 }
    compose.onNodeWithText("3 / 4").assertIsDisplayed()
  }
}
