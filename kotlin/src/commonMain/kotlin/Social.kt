package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

enum class SocialPlatform(
  val icon: String,
  val label: String,
) {
  Twitter("𝕏", "Twitter"),
  X("𝕏", "X"),
  LinkedIn("in", "LinkedIn"),
  Facebook("f", "Facebook"),
  Reddit("r", "Reddit"),
  Email("✉", "Email"),
  Copy("⧉", "Copy"),
}

private fun component(
  value: String,
  form: Boolean = false,
) = buildString {
  val safe = if (form)"*-._" else "-_.!~*'()"
  for (byte in value.encodeToByteArray()) {
    val n = byte.toInt() and 255
    val c = n.toChar()
    when {
      c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c in safe -> append(c)
      form && c == ' ' -> append('+')
      else -> {
        append('%')
        append(n.toString(16).padStart(2, '0').uppercase())
      }
    }
  }
}

object SocialUrls {
  private fun encode(value: String) = component(value, true)

  fun twitter(
    text: String,
    url: String? = null,
  ) = "https://twitter.com/intent/tweet?text=${encode(text)}" + (if (url.isNullOrEmpty())"" else "&url=${encode(url)}")

  fun facebook(url: String) = "https://www.facebook.com/sharer/sharer.php?u=${encode(url)}"

  fun linkedin(url: String) = "https://www.linkedin.com/sharing/share-offsite/?url=${encode(url)}"

  fun whatsapp(text: String) = "https://wa.me/?text=${encode(text)}"

  fun telegram(
    url: String,
    text: String? = null,
  ) = "https://t.me/share/url?url=${encode(url)}" + (if (text.isNullOrEmpty())"" else "&text=${encode(text)}")

  fun email(
    subject: String,
    body: String,
  ) = "mailto:?subject=${encode(subject)}&body=${encode(body)}"
}

fun SocialPlatform.destination(
  url: String,
  title: String = "",
): String {
  val u = component(url)
  val subject = component(title)
  return when (this) {
    SocialPlatform.Twitter, SocialPlatform.X -> "https://twitter.com/intent/tweet?url=$u&text=$subject"
    SocialPlatform.LinkedIn -> "https://www.linkedin.com/sharing/share-offsite/?url=$u"
    SocialPlatform.Facebook -> "https://www.facebook.com/sharer/sharer.php?u=$u"
    SocialPlatform.Reddit -> "https://www.reddit.com/submit?url=$u&title=$subject"
    SocialPlatform.Email -> "mailto:?subject=$subject&body=$u"
    SocialPlatform.Copy -> url
  }
}

@Composable
fun MoleculeSocialShareButtons(
  url: String,
  clipboard: Clipboard,
  title: String = "",
  platforms: List<SocialPlatform> = listOf(SocialPlatform.Twitter, SocialPlatform.LinkedIn, SocialPlatform.Facebook, SocialPlatform.Copy),
  small: Boolean = true,
  open: (String) -> Unit,
) {
  val scope = rememberCoroutineScope()
  var copied by remember(url) { mutableStateOf(0) }
  LaunchedEffect(copied, url) {
    if (copied > 0) {
      delay(1500)
      copied = 0
    }
  }
  FlowRow(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    for (platform in platforms) {
      val label = t("share." + platform.name.lowercase(), platform.label)
      val copy = platform == SocialPlatform.Copy
      OutlinedButton(modifier = Modifier.semantics { contentDescription = label }, onClick = {
        if (copy) {
          scope.launch {
            try {
              clipboard.write(url)
              copied++
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (_: Exception) {
              copied = 0
            }
          }
        } else {
          open(platform.destination(url, title))
        }
      }) {
        Text(
          if (copy &&
            copied > 0
          ) {
            t("share.copied", "Copied!")
          } else {
            platform.icon
          },
          style = if (small)MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium,
        )
      }
    }
  }
}
