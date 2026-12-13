package dev.molecule

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Button
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

data class QuizOption(
  val id: String,
  val label: @Composable () -> Unit,
)

@Composable
fun MoleculeQuizCard(
  question: @Composable () -> Unit,
  options: List<QuizOption>,
  correctId: String? = null,
  onAnswer: (String, Boolean?) -> Unit = { _, _ -> },
  progress: (@Composable () -> Unit)? = null,
  timer: (@Composable () -> Unit)? = null,
  explanation: (@Composable () -> Unit)? = null,
) {
  val ids = options.map { it.id }
  require(ids.distinct().size == ids.size)
  var selected by remember(ids) { mutableStateOf<String?>(null) }
  var submitted by remember(ids) { mutableStateOf(false) }
  MoleculeCard {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
      progress?.invoke()
      timer?.invoke()
    }
    question()
    Column(Modifier.selectableGroup()) {
      for (option in options) {
        val chosen = option.id == selected
        Row(
          Modifier.fillMaxWidth().selectable(chosen, !submitted, Role.RadioButton) { selected = option.id },
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
        ) {
          RadioButton(chosen, null, enabled = !submitted)
          Row(Modifier.weight(1f)) { option.label() }
          if (submitted && correctId != null) {
            if (option.id == correctId) {
              Text(t("quizCard.correct", "Correct"), color = MaterialTheme.colorScheme.primary)
            } else if (chosen) {
              Text(t("quizCard.wrong", "Incorrect"), color = MaterialTheme.colorScheme.error)
            }
          }
        }
      }
    }
    if (submitted) {
      explanation?.invoke()
    } else {
      Button(enabled = selected != null, onClick = {
        val answer = selected
        if (answer != null && !submitted) {
          submitted = true
          onAnswer(answer, correctId?.let { it == answer })
        }
      }) { Text(t("quizCard.submit", "Submit answer")) }
    }
  }
}

enum class Vote(
  val value: Int,
) {
  Up(1),
  None(0),
  Down(-1),
}

@Composable
fun MoleculeVoteCluster(
  score: Int,
  myVote: Vote? = null,
  defaultVote: Vote = Vote.None,
  disabled: Boolean = false,
  horizontal: Boolean = false,
  ariaLabel: String? = null,
  modifier: Modifier = Modifier,
  onVote: (Vote) -> Unit,
) {
  var internal by remember { mutableStateOf(defaultVote) }
  val active = myVote ?: internal
  val args = mapOf("score" to score.toString())
  val label = ariaLabel ?: t("vote-cluster.group", "Vote cluster, current score {{score}}", args)
  val group = modifier.semantics { contentDescription = label }
  val row: @Composable () -> Unit = {
    for (vote in Vote.entries) {
      if (vote == Vote.None) {
        val scoreLabel = t("vote-cluster.score", "Score: {{score}}", args)
        Text(score.toString(), Modifier.semantics { contentDescription = scoreLabel })
      } else {
        val pressed = active == vote
        val up = vote == Vote.Up
        val name =
          when {
            pressed && up -> t("vote-cluster.removeUpvote", "Remove upvote")
            pressed -> t("vote-cluster.removeDownvote", "Remove downvote")
            up -> t("vote-cluster.upvote", "Upvote")
            else -> t("vote-cluster.downvote", "Downvote")
          }
        IconToggleButton(pressed, {
          if (!disabled) {
            val next = if (pressed)Vote.None else vote
            if (myVote == null) internal = next
            onVote(next)
          }
        }, Modifier.semantics { contentDescription = name }, enabled = !disabled) { Text(if (up)"▲" else "▼") }
      }
    }
  }
  if (horizontal) {
    Row(group, verticalAlignment = Alignment.CenterVertically) { row() }
  } else {
    Column(group, horizontalAlignment = Alignment.CenterHorizontally) { row() }
  }
}
