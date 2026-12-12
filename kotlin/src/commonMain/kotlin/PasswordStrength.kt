package dev.molecule

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import kotlin.math.log2

private val commonFragments =
  setOf(
    "1111",
    "1231",
    "1234",
    "1q2w",
    "1qaz",
    "2312",
    "2345",
    "2w3e",
    "2wsx",
    "3123",
    "3456",
    "3e4r",
    "4567",
    "5678",
    "6789",
    "7890",
    "@ssw",
    "abc1",
    "acce",
    "aceb",
    "admi",
    "adow",
    "aggi",
    "agon",
    "amil",
    "amsu",
    "an23",
    "anan",
    "andr",
    "ange",
    "anie",
    "appl",
    "arle",
    "arli",
    "arse",
    "arwa",
    "asdf",
    "aseb",
    "assi",
    "assw",
    "aste",
    "atev",
    "atma",
    "ator",
    "atth",
    "autu",
    "aylo",
    "az2w",
    "azws",
    "ball",
    "bana",
    "base",
    "batm",
    "bc12",
    "book",
    "bust",
    "c123",
    "ccer",
    "cces",
    "cebo",
    "cess",
    "chae",
    "char",
    "chee",
    "chel",
    "choc",
    "ckey",
    "cola",
    "come",
    "comp",
    "cook",
    "corv",
    "craf",
    "cvbn",
    "dan2",
    "dani",
    "dfgh",
    "dmin",
    "dona",
    "drag",
    "drea",
    "drew",
    "easd",
    "ebal",
    "eboo",
    "ecra",
    "edom",
    "eedo",
    "eese",
    "elco",
    "ello",
    "else",
    "emon",
    "enal",
    "enni",
    "eorg",
    "eppe",
    "erma",
    "erne",
    "erpo",
    "erra",
    "erty",
    "essi",
    "etme",
    "ette",
    "ever",
    "eyou",
    "face",
    "fami",
    "ferr",
    "fghj",
    "flow",
    "foot",
    "fort",
    "free",
    "geor",
    "gger",
    "ggie",
    "ghjk",
    "goog",
    "hado",
    "hael",
    "harl",
    "hate",
    "hees",
    "hell",
    "hels",
    "hine",
    "hjkl",
    "hock",
    "hoco",
    "homa",
    "horn",
    "icha",
    "ifer",
    "igge",
    "ille",
    "ilov",
    "ince",
    "inec",
    "inis",
    "inte",
    "istr",
    "iver",
    "jenn",
    "jess",
    "jord",
    "josh",
    "kemo",
    "kill",
    "late",
    "lcom",
    "letm",
    "live",
    "ller",
    "llo1",
    "llow",
    "lo12",
    "logi",
    "love",
    "lowe",
    "lowo",
    "lsea",
    "magg",
    "mast",
    "matt",
    "mein",
    "mich",
    "mily",
    "mine",
    "mini",
    "mmer",
    "monk",
    "mput",
    "msun",
    "must",
    "nald",
    "nana",
    "nces",
    "ndre",
    "necr",
    "niel",
    "nife",
    "nist",
    "nite",
    "nkey",
    "nnif",
    "noop",
    "nshi",
    "nter",
    "o123",
    "occe",
    "ocke",
    "ocol",
    "ogin",
    "ogle",
    "okem",
    "okie",
    "olat",
    "omas",
    "ome1",
    "ompu",
    "onal",
    "onke",
    "oogl",
    "ooki",
    "oopy",
    "ootb",
    "oran",
    "orda",
    "orge",
    "orld",
    "orny",
    "orsc",
    "ortn",
    "orve",
    "oshu",
    "otba",
    "ovey",
    "ower",
    "owor",
    "p@ss",
    "pass",
    "pepp",
    "perm",
    "poke",
    "pool",
    "pors",
    "pper",
    "pple",
    "prin",
    "pute",
    "q2w3",
    "qaz2",
    "qazw",
    "qwea",
    "qwer",
    "raft",
    "rago",
    "rang",
    "rari",
    "rato",
    "rdan",
    "reed",
    "rinc",
    "ring",
    "rley",
    "rlie",
    "rman",
    "rnet",
    "root",
    "rpoo",
    "rrar",
    "rsch",
    "rsen",
    "rtni",
    "rty1",
    "rtyu",
    "rust",
    "rvet",
    "rwar",
    "sams",
    "sche",
    "sdfg",
    "seba",
    "sena",
    "sexy",
    "shad",
    "shin",
    "shua",
    "sica",
    "sion",
    "snoo",
    "socc",
    "spri",
    "ssic",
    "ssio",
    "ssw0",
    "sswo",
    "stan",
    "star",
    "ster",
    "stno",
    "stra",
    "summ",
    "sung",
    "suns",
    "supe",
    "sw0r",
    "swor",
    "tang",
    "tarw",
    "tayl",
    "tbal",
    "tern",
    "teve",
    "thew",
    "thom",
    "tigg",
    "tman",
    "tmei",
    "tnit",
    "tno1",
    "trat",
    "trus",
    "tthe",
    "tumn",
    "ty12",
    "tyui",
    "uiop",
    "umme",
    "unsh",
    "uper",
    "usta",
    "uste",
    "ustn",
    "uter",
    "utum",
    "vbnm",
    "verp",
    "vett",
    "veyo",
    "w0rd",
    "w3e4",
    "wars",
    "weas",
    "welc",
    "wert",
    "what",
    "wint",
    "word",
    "worl",
    "xcvb",
    "y123",
    "ylor",
    "yuio",
    "z2ws",
    "zwsx",
    "zxcv",
  )

data class PasswordChecklist(
  val length: Boolean,
  val upper: Boolean,
  val lower: Boolean,
  val digit: Boolean,
  val symbol: Boolean,
  val noCommon: Boolean,
)

data class PasswordScore(
  val score: Int,
  val entropyBits: Double,
  val checklist: PasswordChecklist,
)

/** Matches the app's visual strength heuristic. Server policy is authoritative. */
fun scorePassword(password: String): PasswordScore {
  val lower = password.lowercase()
  val checklist =
    PasswordChecklist(
      password.length >= 12,
      password.any { it in 'A'..'Z' },
      password.any { it in 'a'..'z' },
      password.any {
        it in
          '0'..'9'
      },
      password.any { it !in '0'..'9' && it !in 'A'..'Z' && it !in 'a'..'z' },
      (0..lower.length - 4).none {
        lower.substring(it, it + 4) in
          commonFragments
      },
    )
  var pool = 0
  if (checklist.lower) pool += 26
  if (checklist.upper) pool += 26
  if (checklist.digit) pool += 10
  if (checklist.symbol) pool += 32
  val bits = password.length * log2(pool.coerceAtLeast(1).toDouble())
  val score =
    when {
      password.length < 6 || (!checklist.noCommon && password.length <= 8) -> 0
      !checklist.noCommon -> if (bits >= 28) 1 else 0
      bits >= 80 -> 4
      bits >= 60 -> 3
      bits >= 36 -> 2
      bits >= 28 -> 1
      else -> 0
    }
  return PasswordScore(score, bits, checklist)
}

@Composable
fun MoleculePasswordStrengthMeter(
  password: String,
  modifier: Modifier = Modifier,
  minScore: Int = 2,
  showLabel: Boolean = true,
  showChecklist: Boolean = false,
  onScore: (Int) -> Unit = {},
) {
  require(minScore in 0..4)
  val result = remember(password) { scorePassword(password) }
  val score = result.score
  LaunchedEffect(score, onScore) { onScore(score) }
  val label = t("passwordStrengthMeter.label.$score", listOf("Very weak", "Weak", "Fair", "Good", "Strong")[score])
  val summary =
    t(
      "passwordStrengthMeter.ariaValueText",
      "Password strength: {{label}} ({{score}} of 4)",
      mapOf(
        "label" to label,
        "score" to score.toString(),
      ),
    )
  val title = t("passwordStrengthMeter.barLabel", "Password strength")
  val tone =
    when {
      score >= minScore -> Tone.Success
      score < 2 -> Tone.Error
      else -> Tone.Warning
    }
  Column(modifier, verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    LinearProgressIndicator(
      progress = { score / 4f },
      modifier =
        Modifier.fillMaxWidth().semantics {
          contentDescription = title
          stateDescription = summary
        },
      color = LocalTokens.current.color(tone.key),
    )
    if (showLabel) Text(label)
    if (showChecklist) {
      val rules =
        with(result.checklist) {
          listOf(
            Triple("length", "At least 12 characters", length),
            Triple("upper", "Contains an uppercase letter", upper),
            Triple("lower", "Contains a lowercase letter", lower),
            Triple("digit", "Contains a digit", digit),
            Triple("symbol", "Contains a symbol", symbol),
            Triple("noCommon", "Not a common password", noCommon),
          )
        }
      for ((key, fallback, passed) in rules) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Checkbox(passed, onCheckedChange = null)
          Text(t("passwordStrengthMeter.rule.$key", fallback))
        }
      }
    }
  }
}
