package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.roundToInt

// ===========================================================================
// 1. feature-audio-effects-rack-{fw}: Serial DSP chain + presets
// ===========================================================================

enum class AudioEffectKind(
  val wire: String,
  val label: String,
) {
  Eq("eq", "EQ"),
  Compressor("compressor", "Compressor"),
  Reverb("reverb", "Reverb"),
  Delay("delay", "Delay"),
  Distortion("distortion", "Distortion"),
  Gate("gate", "Gate"),
  Limiter("limiter", "Limiter"),
  Chorus("chorus", "Chorus"),
  Flanger("flanger", "Flanger"),
  Phaser("phaser", "Phaser"),
}

data class AudioEffectParamSchema(
  val id: String,
  val min: Double,
  val max: Double,
  val step: Double,
  val defaultValue: Double,
)

val AUDIO_EFFECT_PARAM_SCHEMAS: Map<AudioEffectKind, List<AudioEffectParamSchema>> =
  mapOf(
    AudioEffectKind.Eq to
      listOf(
        AudioEffectParamSchema("low", -24.0, 24.0, 0.5, 0.0),
        AudioEffectParamSchema("mid", -24.0, 24.0, 0.5, 0.0),
        AudioEffectParamSchema("high", -24.0, 24.0, 0.5, 0.0),
      ),
    AudioEffectKind.Compressor to
      listOf(
        AudioEffectParamSchema("threshold", -60.0, 0.0, 0.5, -24.0),
        AudioEffectParamSchema("ratio", 1.0, 20.0, 0.1, 4.0),
        AudioEffectParamSchema("attack", 0.0, 1.0, 0.001, 0.003),
        AudioEffectParamSchema("release", 0.0, 1.0, 0.001, 0.25),
      ),
    AudioEffectKind.Reverb to
      listOf(
        AudioEffectParamSchema("mix", 0.0, 1.0, 0.01, 0.3),
        AudioEffectParamSchema("decay", 0.1, 10.0, 0.1, 2.0),
        AudioEffectParamSchema("predelay", 0.0, 0.5, 0.001, 0.01),
      ),
    AudioEffectKind.Delay to
      listOf(
        AudioEffectParamSchema("time", 0.0, 2.0, 0.001, 0.25),
        AudioEffectParamSchema("feedback", 0.0, 0.95, 0.01, 0.4),
        AudioEffectParamSchema("mix", 0.0, 1.0, 0.01, 0.3),
      ),
    AudioEffectKind.Distortion to
      listOf(
        AudioEffectParamSchema("drive", 0.0, 1.0, 0.01, 0.4),
        AudioEffectParamSchema("tone", 0.0, 1.0, 0.01, 0.5),
        AudioEffectParamSchema("mix", 0.0, 1.0, 0.01, 1.0),
      ),
    AudioEffectKind.Gate to
      listOf(
        AudioEffectParamSchema("threshold", -80.0, 0.0, 0.5, -40.0),
        AudioEffectParamSchema("attack", 0.0, 1.0, 0.001, 0.005),
        AudioEffectParamSchema("release", 0.0, 1.0, 0.001, 0.1),
      ),
    AudioEffectKind.Limiter to
      listOf(
        AudioEffectParamSchema("threshold", -24.0, 0.0, 0.5, -1.0),
        AudioEffectParamSchema("release", 0.0, 1.0, 0.001, 0.05),
      ),
    AudioEffectKind.Chorus to
      listOf(
        AudioEffectParamSchema("rate", 0.1, 10.0, 0.1, 1.5),
        AudioEffectParamSchema("depth", 0.0, 1.0, 0.01, 0.5),
        AudioEffectParamSchema("mix", 0.0, 1.0, 0.01, 0.5),
      ),
    AudioEffectKind.Flanger to
      listOf(
        AudioEffectParamSchema("rate", 0.1, 10.0, 0.1, 0.5),
        AudioEffectParamSchema("depth", 0.0, 1.0, 0.01, 0.6),
        AudioEffectParamSchema("feedback", 0.0, 0.95, 0.01, 0.5),
      ),
    AudioEffectKind.Phaser to
      listOf(
        AudioEffectParamSchema("rate", 0.1, 10.0, 0.1, 0.5),
        AudioEffectParamSchema("depth", 0.0, 1.0, 0.01, 0.5),
        AudioEffectParamSchema("feedback", 0.0, 0.95, 0.01, 0.4),
      ),
  )

data class AudioEffectNode(
  val id: String,
  val kind: AudioEffectKind,
  val enabled: Boolean = true,
  val wetDryMix: Double = 1.0,
  val params: Map<String, Double> = emptyMap(),
)

data class AudioEffectChangePatch(
  val id: String,
  val enabled: Boolean? = null,
  val paramId: String? = null,
  val paramValue: Double? = null,
  val wetDryMix: Double? = null,
)

data class AudioEffectPreset(
  val name: String,
  val effects: List<AudioEffectNode>,
)

fun resolveAudioEffectParam(
  effect: AudioEffectNode,
  schema: AudioEffectParamSchema,
): Double {
  val raw = effect.params[schema.id]
  val candidate = if (raw != null && raw.isFinite()) raw else schema.defaultValue
  return candidate.coerceIn(schema.min, schema.max)
}

fun reorderAudioEffects(
  effects: List<AudioEffectNode>,
  fromIndex: Int,
  toIndex: Int,
): List<AudioEffectNode> {
  if (effects.isEmpty()) return effects
  val from = fromIndex.coerceIn(effects.indices)
  val to = toIndex.coerceIn(effects.indices)
  if (from == to) return effects
  val copy = effects.toMutableList()
  val moved = copy.removeAt(from)
  copy.add(to, moved)
  return copy
}

class AudioEffectsRackController(
  initialEffects: List<AudioEffectNode> = emptyList(),
  initialPresets: List<AudioEffectPreset> = emptyList(),
) {
  var effects by mutableStateOf(initialEffects)
    private set
  var presets by mutableStateOf(initialPresets)
    private set
  var activePresetName by mutableStateOf<String?>(null)
    private set

  private var idCounter = initialEffects.size

  fun addEffect(kind: AudioEffectKind): AudioEffectNode {
    idCounter++
    val defaults = AUDIO_EFFECT_PARAM_SCHEMAS[kind].orEmpty().associate { it.id to it.defaultValue }
    val node = AudioEffectNode("fx-$idCounter", kind, enabled = true, wetDryMix = 1.0, params = defaults)
    effects = effects + node
    return node
  }

  fun removeEffect(id: String) {
    effects = effects.filterNot { it.id == id }
  }

  fun toggleBypass(id: String): AudioEffectChangePatch? {
    val target = effects.firstOrNull { it.id == id } ?: return null
    val nextEnabled = !target.enabled
    effects = effects.map { if (it.id == id) it.copy(enabled = nextEnabled) else it }
    return AudioEffectChangePatch(id = id, enabled = nextEnabled)
  }

  fun setParam(
    id: String,
    paramId: String,
    value: Double,
  ): AudioEffectChangePatch? {
    val target = effects.firstOrNull { it.id == id } ?: return null
    val schema = AUDIO_EFFECT_PARAM_SCHEMAS[target.kind].orEmpty().firstOrNull { it.id == paramId }
    val clamped =
      if (schema != null) {
        if (value.isFinite()) value.coerceIn(schema.min, schema.max) else schema.defaultValue
      } else {
        value
      }
    effects = effects.map { if (it.id == id) it.copy(params = it.params + (paramId to clamped)) else it }
    return AudioEffectChangePatch(id = id, paramId = paramId, paramValue = clamped)
  }

  fun setWetDryMix(
    id: String,
    mix: Double,
  ): AudioEffectChangePatch? {
    if (effects.none { it.id == id }) return null
    val clamped = if (mix.isFinite()) mix.coerceIn(0.0, 1.0) else 1.0
    effects = effects.map { if (it.id == id) it.copy(wetDryMix = clamped) else it }
    return AudioEffectChangePatch(id = id, wetDryMix = clamped)
  }

  fun reorder(
    fromIndex: Int,
    toIndex: Int,
  ) {
    effects = reorderAudioEffects(effects, fromIndex, toIndex)
  }

  fun savePreset(name: String): AudioEffectPreset {
    val preset = AudioEffectPreset(name, effects.map { it.copy(params = it.params.toMap()) })
    presets = presets.filterNot { it.name == name } + preset
    activePresetName = name
    return preset
  }

  fun loadPreset(name: String): Boolean {
    val preset = presets.firstOrNull { it.name == name } ?: return false
    effects = preset.effects.map { it.copy(params = it.params.toMap()) }
    activePresetName = name
    return true
  }

  fun activeChain(): List<AudioEffectNode> = effects.filter { it.enabled }
}

@Composable
fun MoleculeAudioEffectsRack(
  controller: AudioEffectsRackController,
  modifier: Modifier = Modifier,
  onChange: (AudioEffectChangePatch) -> Unit = {},
  onReorder: (List<AudioEffectNode>) -> Unit = {},
  onAdd: (AudioEffectKind) -> Unit = {},
  onRemove: (String) -> Unit = {},
) {
  val rackLabel = t("audioEffectsRack.aria.rack", "Audio effects rack")
  val emptyLabel = t("audioEffectsRack.empty", "No effects in chain — add one to get started.")
  val bypassLabel = t("audioEffectsRack.button.bypass", "Bypass")
  val removeLabel = t("audioEffectsRack.button.remove", "Remove effect")
  val outline = MaterialTheme.colorScheme.outlineVariant
  val quickKinds =
    listOf(
      AudioEffectKind.Eq,
      AudioEffectKind.Compressor,
      AudioEffectKind.Reverb,
      AudioEffectKind.Delay,
      AudioEffectKind.Distortion,
      AudioEffectKind.Limiter,
    )

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = rackLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (kind in quickKinds) {
        val kindLabel = t("audioEffectsRack.kind.${kind.wire}", kind.label)
        OutlinedButton(onClick = {
          controller.addEffect(kind)
          onAdd(kind)
        }) { Text("+ $kindLabel") }
      }
    }

    if (controller.presets.isNotEmpty() || controller.effects.isNotEmpty()) {
      FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (preset in controller.presets) {
          FilterChip(
            selected = controller.activePresetName == preset.name,
            onClick = { controller.loadPreset(preset.name) },
            label = { Text(preset.name) },
          )
        }
        OutlinedButton(onClick = { controller.savePreset("Preset ${controller.presets.size + 1}") }) {
          Text("Save Preset")
        }
      }
    }

    if (controller.effects.isEmpty()) {
      Text(emptyLabel, style = MaterialTheme.typography.bodyMedium)
    } else {
      Row(
        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        controller.effects.forEachIndexed { index, effect ->
          val schemas = AUDIO_EFFECT_PARAM_SCHEMAS[effect.kind].orEmpty()
          val kindLabel = t("audioEffectsRack.kind.${effect.kind.wire}", effect.kind.label)
          Surface(
            modifier =
              Modifier
                .width(210.dp)
                .border(1.dp, outline, RoundedCornerShape(8.dp))
                .testTag("effect-card-${effect.id}"),
            shape = RoundedCornerShape(8.dp),
          ) {
            Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
              Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(kindLabel, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                Text(if (effect.enabled) "Active" else "Bypassed", style = MaterialTheme.typography.labelSmall)
              }
              Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                FilterChip(
                  selected = !effect.enabled,
                  onClick = { controller.toggleBypass(effect.id)?.let(onChange) },
                  label = { Text(bypassLabel) },
                )
                TextButton(
                  onClick = {
                    controller.reorder(index, index - 1)
                    onReorder(controller.effects)
                  },
                  enabled = index > 0,
                ) { Text("<") }
                TextButton(
                  onClick = {
                    controller.reorder(index, index + 1)
                    onReorder(controller.effects)
                  },
                  enabled = index < controller.effects.lastIndex,
                ) { Text(">") }
                TextButton(onClick = {
                  controller.removeEffect(effect.id)
                  onRemove(effect.id)
                }, modifier = Modifier.semantics { contentDescription = removeLabel }) { Text("×") }
              }
              Text("Wet/Dry: ${(effect.wetDryMix * 100.0).roundToInt()}%", style = MaterialTheme.typography.labelSmall)
              Slider(
                value = effect.wetDryMix.toFloat(),
                onValueChange = { controller.setWetDryMix(effect.id, it.toDouble())?.let(onChange) },
                valueRange = 0f..1f,
              )
              for (schema in schemas.take(2)) {
                val value = resolveAudioEffectParam(effect, schema)
                val paramName = t("audioEffectsRack.param.${effect.kind.wire}.${schema.id}", schema.id)
                Text("$paramName: ${formatStudioDecimal(value, 2)}", style = MaterialTheme.typography.labelSmall)
                Slider(
                  value = value.toFloat().coerceIn(schema.min.toFloat(), schema.max.toFloat()),
                  onValueChange = { controller.setParam(effect.id, schema.id, it.toDouble())?.let(onChange) },
                  valueRange = schema.min.toFloat()..schema.max.toFloat(),
                )
              }
            }
          }
        }
      }
    }
  }
}

// ===========================================================================
// 2. feature-audio-mixer-{fw}: Multi-channel console, dB math, solo/mute
// ===========================================================================

const val AUDIO_MIXER_MIN_LEVEL: Double = 0.0
const val AUDIO_MIXER_MAX_LEVEL: Double = 1.0
const val AUDIO_MIXER_MIN_PAN: Double = -1.0
const val AUDIO_MIXER_MAX_PAN: Double = 1.0

data class AudioMixerSend(
  val id: String,
  val label: String? = null,
  val level: Double = 0.0,
)

data class AudioMixerChannel(
  val id: String,
  val name: String,
  val level: Double = 0.75,
  val pan: Double = 0.0,
  val muted: Boolean = false,
  val solo: Boolean = false,
  val sends: List<AudioMixerSend> = emptyList(),
  val peakLevel: Double = 0.0,
  val color: String? = null,
)

data class AudioChannelChangePatch(
  val id: String,
  val level: Double? = null,
  val pan: Double? = null,
  val muted: Boolean? = null,
  val solo: Boolean? = null,
  val sendId: String? = null,
  val sendLevel: Double? = null,
)

fun clampMixerLevel(value: Double): Double =
  if (!value.isFinite()) AUDIO_MIXER_MIN_LEVEL else value.coerceIn(AUDIO_MIXER_MIN_LEVEL, AUDIO_MIXER_MAX_LEVEL)

fun clampMixerPan(value: Double): Double = if (!value.isFinite()) 0.0 else value.coerceIn(AUDIO_MIXER_MIN_PAN, AUDIO_MIXER_MAX_PAN)

fun dbToLinearGain(db: Double): Double {
  if (!db.isFinite() || db <= -60.0) return 0.0
  return 10.0.pow(db / 20.0)
}

fun linearGainToDb(gain: Double): Double {
  if (!gain.isFinite() || gain <= 1e-6) return Double.NEGATIVE_INFINITY
  return 20.0 * log10(gain)
}

fun faderLevelToDb(level: Double): Double {
  val clamped = clampMixerLevel(level)
  if (clamped <= 0.0) return Double.NEGATIVE_INFINITY
  return -60.0 + clamped * 66.0
}

fun formatDecibels(db: Double): String = if (!db.isFinite() || db <= -60.0) "-∞ dB" else "${formatStudioDecimal(db, 1)} dB"

fun effectiveChannelGain(
  channel: AudioMixerChannel,
  allChannels: List<AudioMixerChannel>,
  master: AudioMixerChannel? = null,
): Double {
  if (master != null && master.muted) return 0.0
  val anySolo = allChannels.any { it.solo }
  if (anySolo && !channel.solo) return 0.0
  if (channel.muted && !channel.solo) return 0.0
  val chGain = dbToLinearGain(faderLevelToDb(channel.level))
  val masterGain = if (master != null) dbToLinearGain(faderLevelToDb(master.level)) else 1.0
  return chGain * masterGain
}

class AudioMixerController(
  initialChannels: List<AudioMixerChannel>,
  initialMaster: AudioMixerChannel? = AudioMixerChannel("master", "Master", level = 0.8),
  val exclusiveSolo: Boolean = false,
) {
  var channels by mutableStateOf(initialChannels)
    private set
  var master by mutableStateOf(initialMaster)
    private set

  fun setLevel(
    channelId: String,
    level: Double,
  ): AudioChannelChangePatch {
    val clamped = clampMixerLevel(level)
    channels = channels.map { if (it.id == channelId) it.copy(level = clamped) else it }
    return AudioChannelChangePatch(id = channelId, level = clamped)
  }

  fun setPan(
    channelId: String,
    pan: Double,
  ): AudioChannelChangePatch {
    val clamped = clampMixerPan(pan)
    channels = channels.map { if (it.id == channelId) it.copy(pan = clamped) else it }
    return AudioChannelChangePatch(id = channelId, pan = clamped)
  }

  fun toggleMute(channelId: String): AudioChannelChangePatch? {
    val ch = channels.firstOrNull { it.id == channelId } ?: return null
    val nextMuted = !ch.muted
    channels = channels.map { if (it.id == channelId) it.copy(muted = nextMuted) else it }
    return AudioChannelChangePatch(id = channelId, muted = nextMuted)
  }

  fun toggleSolo(
    channelId: String,
    exclusive: Boolean = exclusiveSolo,
  ): AudioChannelChangePatch? {
    val ch = channels.firstOrNull { it.id == channelId } ?: return null
    val nextSolo = !ch.solo
    channels =
      channels.map { entry ->
        when {
          entry.id == channelId -> entry.copy(solo = nextSolo)
          exclusive && nextSolo -> entry.copy(solo = false)
          else -> entry
        }
      }
    return AudioChannelChangePatch(id = channelId, solo = nextSolo)
  }

  fun setSendLevel(
    channelId: String,
    sendId: String,
    level: Double,
  ): AudioChannelChangePatch {
    val clamped = clampMixerLevel(level)
    channels =
      channels.map { ch ->
        if (ch.id == channelId) {
          ch.copy(sends = ch.sends.map { s -> if (s.id == sendId) s.copy(level = clamped) else s })
        } else {
          ch
        }
      }
    return AudioChannelChangePatch(id = channelId, sendId = sendId, sendLevel = clamped)
  }

  fun setPeakLevel(
    channelId: String,
    peak: Double,
  ) {
    val clamped = clampMixerLevel(peak)
    if (master?.id == channelId) {
      master = master?.copy(peakLevel = clamped)
    } else {
      channels = channels.map { if (it.id == channelId) it.copy(peakLevel = clamped) else it }
    }
  }

  fun setMasterLevel(level: Double): AudioChannelChangePatch? {
    val cur = master ?: return null
    val clamped = clampMixerLevel(level)
    master = cur.copy(level = clamped)
    return AudioChannelChangePatch(id = cur.id, level = clamped)
  }

  fun toggleMasterMute(): AudioChannelChangePatch? {
    val cur = master ?: return null
    val next = !cur.muted
    master = cur.copy(muted = next)
    return AudioChannelChangePatch(id = cur.id, muted = next)
  }

  fun effectiveGain(channelId: String): Double {
    val ch = channels.firstOrNull { it.id == channelId } ?: return 0.0
    return effectiveChannelGain(ch, channels, master)
  }
}

@Composable
fun MoleculeAudioMixer(
  controller: AudioMixerController,
  modifier: Modifier = Modifier,
  onChannelChange: (AudioChannelChangePatch) -> Unit = {},
  onMasterChange: (AudioChannelChangePatch) -> Unit = {},
) {
  val consoleLabel = t("audioMixer.aria.console", "Audio mixer console")
  val muteInitial = t("audioMixer.button.muteInitial", "M")
  val soloInitial = t("audioMixer.button.soloInitial", "S")
  val masterTitle = t("audioMixer.master", "Master")
  val outline = MaterialTheme.colorScheme.outlineVariant
  val primary = MaterialTheme.colorScheme.primary

  Row(
    modifier =
      modifier
        .fillMaxWidth()
        .horizontalScroll(rememberScrollState())
        .semantics { contentDescription = consoleLabel },
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    for (channel in controller.channels) {
      val dbText = formatDecibels(faderLevelToDb(channel.level))
      Surface(
        modifier =
          Modifier
            .width(132.dp)
            .border(1.dp, outline, RoundedCornerShape(8.dp))
            .testTag("mixer-channel-${channel.id}"),
        shape = RoundedCornerShape(8.dp),
      ) {
        Column(modifier = Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Box(
            modifier =
              Modifier
                .fillMaxWidth()
                .height(4.dp)
                .background(parseStudioColor(channel.color, primary)),
          )
          Text(channel.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
          LinearProgressIndicator(
            progress = { channel.peakLevel.toFloat().coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth(),
          )
          Text(dbText, style = MaterialTheme.typography.labelSmall)
          Slider(
            value = channel.level.toFloat(),
            onValueChange = { onChannelChange(controller.setLevel(channel.id, it.toDouble())) },
            valueRange = 0f..1f,
          )
          Text("Pan: ${formatStudioDecimal(channel.pan, 2)}", style = MaterialTheme.typography.labelSmall)
          Slider(
            value = channel.pan.toFloat(),
            onValueChange = { onChannelChange(controller.setPan(channel.id, it.toDouble())) },
            valueRange = -1f..1f,
          )
          Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            FilterChip(
              selected = channel.muted,
              onClick = { controller.toggleMute(channel.id)?.let(onChannelChange) },
              modifier = Modifier.testTag("mixer-mute-${channel.id}"),
              label = { Text(muteInitial) },
            )
            FilterChip(
              selected = channel.solo,
              onClick = { controller.toggleSolo(channel.id)?.let(onChannelChange) },
              modifier = Modifier.testTag("mixer-solo-${channel.id}"),
              label = { Text(soloInitial) },
            )
          }
          for (send in channel.sends) {
            Text("${send.label ?: send.id}: ${(send.level * 100.0).roundToInt()}%", style = MaterialTheme.typography.labelSmall)
          }
        }
      }
    }

    controller.master?.let { masterChannel ->
      Surface(
        modifier =
          Modifier
            .width(136.dp)
            .border(2.dp, primary, RoundedCornerShape(8.dp))
            .testTag("mixer-master-bus"),
        shape = RoundedCornerShape(8.dp),
      ) {
        Column(modifier = Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(masterTitle, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
          LinearProgressIndicator(
            progress = { masterChannel.peakLevel.toFloat().coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth(),
          )
          Text(formatDecibels(faderLevelToDb(masterChannel.level)), style = MaterialTheme.typography.labelSmall)
          Slider(
            value = masterChannel.level.toFloat(),
            onValueChange = { controller.setMasterLevel(it.toDouble())?.let(onMasterChange) },
            valueRange = 0f..1f,
          )
          FilterChip(
            selected = masterChannel.muted,
            onClick = { controller.toggleMasterMute()?.let(onMasterChange) },
            modifier = Modifier.testTag("mixer-master-mute"),
            label = { Text(if (masterChannel.muted) "Muted" else "Active") },
          )
        }
      }
    }
  }
}

// ===========================================================================
// 3. feature-piano-roll-{fw}: MIDI note grid, quantize, transpose, scale snap
// ===========================================================================

const val PIANO_KEYS_WIDTH_PX: Double = 56.0
const val MIN_MIDI_NOTE_DURATION_BEATS: Double = 1.0 / 32.0
const val DEFAULT_MIDI_VELOCITY: Int = 96

private val PIANO_BLACK_KEY_CLASSES = setOf(1, 3, 6, 8, 10)
private val MIDI_NOTE_NAMES = listOf("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")

data class MidiNoteItem(
  val id: String,
  val pitch: Int,
  val startBeat: Double,
  val durationBeats: Double,
  val velocity: Int = DEFAULT_MIDI_VELOCITY,
)

enum class PianoRollSnap(
  val label: String,
  val beats: Double,
) {
  Sixteenth("1/16", 0.25),
  Eighth("1/8", 0.5),
  Quarter("1/4", 1.0),
  Half("1/2", 2.0),
  Whole("1", 4.0),
}

enum class MusicalScale(
  val label: String,
  val intervals: Set<Int>,
) {
  Chromatic("Chromatic", setOf(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)),
  Major("Major", setOf(0, 2, 4, 5, 7, 9, 11)),
  Minor("Minor", setOf(0, 2, 3, 5, 7, 8, 10)),
  PentatonicMajor("Pent Major", setOf(0, 2, 4, 7, 9)),
  PentatonicMinor("Pent Minor", setOf(0, 3, 5, 7, 10)),
  Blues("Blues", setOf(0, 3, 5, 6, 7, 10)),
  Dorian("Dorian", setOf(0, 2, 3, 5, 7, 9, 10)),
}

fun pianoSnapToBeats(snap: PianoRollSnap): Double = snap.beats

fun pianoSnapBeatFloor(
  beat: Double,
  snap: PianoRollSnap,
): Double {
  if (!beat.isFinite()) return 0.0
  val step = snap.beats
  return max(0.0, floor(beat / step) * step)
}

fun pianoSnapBeatRound(
  beat: Double,
  snap: PianoRollSnap,
): Double {
  if (!beat.isFinite()) return 0.0
  val step = snap.beats
  return max(0.0, round(beat / step) * step)
}

fun pianoPixelsToBeats(
  pixels: Double,
  pixelsPerBeat: Double,
): Double = pixels / (if (pixelsPerBeat > 0.0) pixelsPerBeat else 1.0)

fun pianoBeatsToPixels(
  beats: Double,
  pixelsPerBeat: Double,
): Double = beats * (if (pixelsPerBeat > 0.0) pixelsPerBeat else 1.0)

fun pianoYToPitch(
  y: Double,
  noteHeight: Double,
  highestPitch: Int,
  lowestPitch: Int,
): Int {
  val safeH = if (noteHeight > 0.0) noteHeight else 1.0
  val row = floor(y / safeH).toInt()
  return (highestPitch - row).coerceIn(lowestPitch, highestPitch)
}

fun pianoPitchToY(
  pitch: Int,
  noteHeight: Double,
  highestPitch: Int,
): Double = (highestPitch - pitch) * noteHeight

fun isPianoBlackKey(pitch: Int): Boolean {
  val pc = ((pitch % 12) + 12) % 12
  return pc in PIANO_BLACK_KEY_CLASSES
}

fun midiPitchLabel(pitch: Int): String {
  val pc = ((pitch % 12) + 12) % 12
  val octave = floor(pitch / 12.0).toInt() - 1
  return "${MIDI_NOTE_NAMES[pc]}$octave"
}

fun snapPitchToScale(
  pitch: Int,
  rootPitchClass: Int,
  scale: MusicalScale,
): Int {
  val clamped = pitch.coerceIn(0, 127)
  if (scale == MusicalScale.Chromatic) return clamped
  val root = ((rootPitchClass % 12) + 12) % 12
  val rel = (((clamped - root) % 12) + 12) % 12
  if (rel in scale.intervals) return clamped
  for (offset in 1..6) {
    val down = clamped - offset
    if (down >= 0 && ((((down - root) % 12) + 12) % 12) in scale.intervals) return down
    val up = clamped + offset
    if (up <= 127 && ((((up - root) % 12) + 12) % 12) in scale.intervals) return up
  }
  return clamped
}

fun quantizeMidiNotes(
  notes: List<MidiNoteItem>,
  snap: PianoRollSnap,
  strength: Double = 1.0,
): List<MidiNoteItem> {
  val s = strength.coerceIn(0.0, 1.0)
  return notes.map { note ->
    val target = pianoSnapBeatRound(note.startBeat, snap)
    val start = note.startBeat + (target - note.startBeat) * s
    val dur = max(MIN_MIDI_NOTE_DURATION_BEATS, pianoSnapBeatRound(note.durationBeats, snap))
    note.copy(startBeat = max(0.0, start), durationBeats = dur)
  }
}

fun transposeMidiNotes(
  notes: List<MidiNoteItem>,
  semitones: Int,
  minPitch: Int = 0,
  maxPitch: Int = 127,
): List<MidiNoteItem> =
  notes.map { note ->
    note.copy(pitch = (note.pitch + semitones).coerceIn(minPitch, maxPitch))
  }

class PianoRollController(
  initialNotes: List<MidiNoteItem> = emptyList(),
  initialSnap: PianoRollSnap = PianoRollSnap.Sixteenth,
  initialScale: MusicalScale = MusicalScale.Chromatic,
  val scaleRoot: Int = 0,
  val lowestPitch: Int = 48,
  val highestPitch: Int = 72,
) {
  var notes by mutableStateOf(initialNotes)
    private set
  private var snapState by mutableStateOf(initialSnap)
  val snap: PianoRollSnap get() = snapState
  private var scaleState by mutableStateOf(initialScale)
  val scale: MusicalScale get() = scaleState
  var playheadBeat by mutableDoubleStateOf(0.0)
    private set

  private var noteCounter = initialNotes.size

  val beatsCount: Int
    get() {
      val maxEnd = notes.maxOfOrNull { it.startBeat + it.durationBeats } ?: 0.0
      return max(16, ceil(maxEnd + 4.0).toInt())
    }

  fun setSnap(next: PianoRollSnap) {
    snapState = next
  }

  fun setScale(next: MusicalScale) {
    scaleState = next
  }

  fun setPlayhead(beat: Double) {
    playheadBeat = max(0.0, beat)
  }

  fun addNote(
    pitch: Int,
    startBeat: Double,
    durationBeats: Double = snap.beats,
    velocity: Int = DEFAULT_MIDI_VELOCITY,
  ): MidiNoteItem {
    noteCounter++
    val snappedPitch = snapPitchToScale(pitch.coerceIn(lowestPitch, highestPitch), scaleRoot, scale)
    val note =
      MidiNoteItem(
        id = "note-$noteCounter",
        pitch = snappedPitch,
        startBeat = pianoSnapBeatFloor(startBeat, snap),
        durationBeats = max(MIN_MIDI_NOTE_DURATION_BEATS, durationBeats),
        velocity = velocity.coerceIn(0, 127),
      )
    notes = notes + note
    return note
  }

  fun moveNote(
    id: String,
    startBeat: Double,
    pitch: Int,
  ) {
    val snappedPitch = snapPitchToScale(pitch.coerceIn(lowestPitch, highestPitch), scaleRoot, scale)
    val snappedStart = pianoSnapBeatRound(startBeat, snap)
    notes = notes.map { if (it.id == id) it.copy(startBeat = snappedStart, pitch = snappedPitch) else it }
  }

  fun resizeNote(
    id: String,
    durationBeats: Double,
  ) {
    val snapped = max(MIN_MIDI_NOTE_DURATION_BEATS, pianoSnapBeatRound(durationBeats, snap))
    notes = notes.map { if (it.id == id) it.copy(durationBeats = snapped) else it }
  }

  fun deleteNote(id: String) {
    notes = notes.filterNot { it.id == id }
  }

  fun quantizeAll(strength: Double = 1.0) {
    notes = quantizeMidiNotes(notes, snap, strength)
  }

  fun transposeAll(semitones: Int) {
    notes = transposeMidiNotes(notes, semitones, lowestPitch, highestPitch)
  }
}

@Composable
fun MoleculePianoRoll(
  controller: PianoRollController,
  modifier: Modifier = Modifier,
  canvasHeight: Dp = 180.dp,
  onNoteAdd: (MidiNoteItem) -> Unit = {},
) {
  val rollLabel = t("pianoRoll.aria.roll", "Piano roll")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val surfaceVariant = MaterialTheme.colorScheme.surfaceVariant
  val errorColor = MaterialTheme.colorScheme.error

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = rollLabel },
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      for (snapOpt in PianoRollSnap.entries) {
        FilterChip(
          selected = controller.snap == snapOpt,
          onClick = { controller.setSnap(snapOpt) },
          label = { Text(snapOpt.label) },
        )
      }
      for (scaleOpt in listOf(MusicalScale.Chromatic, MusicalScale.Major, MusicalScale.Minor)) {
        FilterChip(
          selected = controller.scale == scaleOpt,
          onClick = { controller.setScale(scaleOpt) },
          label = { Text(scaleOpt.label) },
        )
      }
    }

    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      OutlinedButton(onClick = { controller.quantizeAll() }) { Text("Quantize") }
      OutlinedButton(onClick = { controller.transposeAll(1) }) { Text("+1 st") }
      OutlinedButton(onClick = { controller.transposeAll(-1) }) { Text("-1 st") }
      OutlinedButton(onClick = {
        val added = controller.addNote(60, controller.playheadBeat)
        onNoteAdd(added)
      }) { Text("Add C4") }
      Text("Notes: ${controller.notes.size}", style = MaterialTheme.typography.labelMedium)
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(canvasHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("piano-roll-grid"),
    ) {
      val keyW = PIANO_KEYS_WIDTH_PX.toFloat()
      val pitchSpan = max(1, controller.highestPitch - controller.lowestPitch + 1)
      val rowH = size.height / pitchSpan
      val gridW = max(1f, size.width - keyW)
      val pxPerBeat = gridW / controller.beatsCount.toFloat()

      for (p in controller.lowestPitch..controller.highestPitch) {
        val y = (controller.highestPitch - p) * rowH
        val black = isPianoBlackKey(p)
        drawRect(
          color = if (black) Color(0xFF1F2937) else Color(0xFFF8FAFC),
          topLeft = Offset(0f, y),
          size = Size(keyW, rowH),
        )
        if (black) {
          drawRect(surfaceVariant.copy(alpha = 0.55f), Offset(keyW, y), Size(gridW, rowH))
        }
        drawLine(outline.copy(alpha = 0.35f), Offset(0f, y), Offset(size.width, y), 1f)
      }

      for (beat in 0..controller.beatsCount) {
        val bx = keyW + beat * pxPerBeat
        val isBar = beat % 4 == 0
        drawLine(
          outline.copy(alpha = if (isBar) 0.8f else 0.3f),
          Offset(bx, 0f),
          Offset(bx, size.height),
          if (isBar) 1.5f else 1f,
        )
      }

      for (note in controller.notes) {
        if (note.pitch !in controller.lowestPitch..controller.highestPitch) continue
        val nx = keyW + (note.startBeat * pxPerBeat).toFloat()
        val nw = max(4f, (note.durationBeats * pxPerBeat).toFloat())
        val ny = (controller.highestPitch - note.pitch) * rowH
        val alpha = (0.45 + (note.velocity.coerceIn(0, 127) / 127.0) * 0.55).toFloat()
        drawRoundRect(
          color = primary.copy(alpha = alpha),
          topLeft = Offset(nx, ny + 1f),
          size = Size(nw, max(2f, rowH - 2f)),
          cornerRadius = CornerRadius(3f, 3f),
        )
      }

      val phX = keyW + (controller.playheadBeat * pxPerBeat).toFloat()
      drawLine(errorColor, Offset(phX, 0f), Offset(phX, size.height), 2f)
    }
  }
}

// ===========================================================================
// 4. feature-track-lane-{fw}: Clips, trim/split/loop, automation, snap
// ===========================================================================

const val MIN_TRACK_CLIP_DURATION: Double = 0.05

data class TrackAutomationPoint(
  val time: Double,
  val value: Double,
)

data class TrackClip(
  val id: String,
  val startTime: Double,
  val duration: Double,
  val offset: Double = 0.0,
  val loopEnabled: Boolean = false,
  val loopLength: Double = duration,
  val color: String? = null,
  val label: String? = null,
)

data class TrackClipPixels(
  val left: Double,
  val width: Double,
)

fun trackClipToPixels(
  clip: TrackClip,
  pixelsPerSecond: Double,
): TrackClipPixels {
  val safeScale = if (pixelsPerSecond > 0.0) pixelsPerSecond else 1.0
  return TrackClipPixels(
    left = clip.startTime * safeScale,
    width = max(1.0, clip.duration * safeScale),
  )
}

fun trackPixelsToTime(
  pixels: Double,
  pixelsPerSecond: Double,
): Double {
  val safeScale = if (pixelsPerSecond > 0.0) pixelsPerSecond else 1.0
  return max(0.0, pixels / safeScale)
}

fun clampTrackClipMove(proposedStartTime: Double): Double =
  if (!proposedStartTime.isFinite() || proposedStartTime < 0.0) 0.0 else proposedStartTime

fun snapTrackTime(
  time: Double,
  gridSeconds: Double,
): Double {
  val safe = clampTrackClipMove(time)
  if (!gridSeconds.isFinite() || gridSeconds <= 0.0) return safe
  return max(0.0, round(safe / gridSeconds) * gridSeconds)
}

fun trimTrackClip(
  clip: TrackClip,
  newStartTime: Double,
  newDuration: Double,
): TrackClip {
  val clampedStart = clampTrackClipMove(newStartTime)
  val deltaStart = clampedStart - clip.startTime
  val clampedDur = max(MIN_TRACK_CLIP_DURATION, newDuration)
  return clip.copy(
    startTime = clampedStart,
    duration = clampedDur,
    offset = max(0.0, clip.offset + deltaStart),
  )
}

fun splitTrackClip(
  clip: TrackClip,
  splitTime: Double,
  secondClipId: String,
): Pair<TrackClip, TrackClip>? {
  val firstDur = splitTime - clip.startTime
  val secondDur = (clip.startTime + clip.duration) - splitTime
  if (firstDur < MIN_TRACK_CLIP_DURATION || secondDur < MIN_TRACK_CLIP_DURATION) return null
  val first = clip.copy(duration = firstDur)
  val second =
    clip.copy(
      id = secondClipId,
      startTime = splitTime,
      duration = secondDur,
      offset = clip.offset + firstDur,
    )
  return first to second
}

fun evaluateTrackAutomation(
  points: List<TrackAutomationPoint>,
  time: Double,
): Double {
  if (points.isEmpty()) return 1.0
  val sorted = points.sortedBy { it.time }
  if (time <= sorted.first().time) return sorted.first().value.coerceIn(0.0, 1.0)
  if (time >= sorted.last().time) return sorted.last().value.coerceIn(0.0, 1.0)
  for (i in 0 until sorted.lastIndex) {
    val a = sorted[i]
    val b = sorted[i + 1]
    if (time >= a.time && time <= b.time) {
      val span = b.time - a.time
      val frac = if (span <= 0.0) 0.0 else (time - a.time) / span
      return (a.value + (b.value - a.value) * frac).coerceIn(0.0, 1.0)
    }
  }
  return sorted.last().value.coerceIn(0.0, 1.0)
}

class TrackLaneController(
  val id: String,
  val name: String,
  initialClips: List<TrackClip> = emptyList(),
  initialAutomation: List<TrackAutomationPoint> = emptyList(),
  val snapSeconds: Double = 0.25,
) {
  var clips by mutableStateOf(initialClips)
    private set
  var automationPoints by mutableStateOf(initialAutomation.sortedBy { it.time })
    private set
  var selectedClipId by mutableStateOf(initialClips.firstOrNull()?.id)
    private set

  private var splitCounter = 0

  fun selectClip(clipId: String?) {
    selectedClipId = clipId
  }

  fun moveClip(
    clipId: String,
    proposedStart: Double,
    snap: Boolean = true,
  ) {
    val nextStart = if (snap) snapTrackTime(proposedStart, snapSeconds) else clampTrackClipMove(proposedStart)
    clips = clips.map { if (it.id == clipId) it.copy(startTime = nextStart) else it }
  }

  fun resizeClip(
    clipId: String,
    proposedDuration: Double,
  ) {
    val nextDur = max(MIN_TRACK_CLIP_DURATION, proposedDuration)
    clips = clips.map { if (it.id == clipId) it.copy(duration = nextDur) else it }
  }

  fun splitClip(
    clipId: String,
    splitTime: Double,
  ): Boolean {
    val idx = clips.indexOfFirst { it.id == clipId }
    if (idx == -1) return false
    splitCounter++
    val pair = splitTrackClip(clips[idx], splitTime, "$clipId-part-$splitCounter") ?: return false
    val mutable = clips.toMutableList()
    mutable.removeAt(idx)
    mutable.add(idx, pair.first)
    mutable.add(idx + 1, pair.second)
    clips = mutable
    return true
  }

  fun toggleLoop(clipId: String) {
    clips = clips.map { if (it.id == clipId) it.copy(loopEnabled = !it.loopEnabled) else it }
  }

  fun addAutomationPoint(
    time: Double,
    value: Double,
  ) {
    val point = TrackAutomationPoint(max(0.0, time), value.coerceIn(0.0, 1.0))
    automationPoints = (automationPoints.filterNot { abs(it.time - point.time) < 1e-6 } + point).sortedBy { it.time }
  }
}

@Composable
fun MoleculeTrackLane(
  controller: TrackLaneController,
  modifier: Modifier = Modifier,
  pixelsPerSecond: Double = 24.0,
  laneHeight: Dp = 64.dp,
  onClipClick: (String) -> Unit = {},
) {
  val laneLabel = t("trackLane.aria.lane", "Track lane {{name}}", mapOf("name" to controller.name))
  val primary = MaterialTheme.colorScheme.primary
  val secondary = MaterialTheme.colorScheme.secondary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val selected = controller.clips.firstOrNull { it.id == controller.selectedClipId }

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = laneLabel },
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(controller.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
      for (clip in controller.clips) {
        FilterChip(
          selected = clip.id == controller.selectedClipId,
          onClick = {
            controller.selectClip(clip.id)
            onClipClick(clip.id)
          },
          label = { Text(clip.label ?: clip.id) },
        )
      }
      OutlinedButton(
        onClick = {
          if (selected != null) {
            controller.splitClip(selected.id, selected.startTime + selected.duration / 2.0)
          }
        },
        enabled = selected != null,
      ) { Text("Split Clip") }
      OutlinedButton(
        onClick = { if (selected != null) controller.toggleLoop(selected.id) },
        enabled = selected != null,
      ) { Text(if (selected?.loopEnabled == true) "Loop On" else "Loop Off") }
    }

    Canvas(
      modifier =
        Modifier
          .fillMaxWidth()
          .height(laneHeight)
          .clipToBounds()
          .border(1.dp, outline, RoundedCornerShape(6.dp))
          .testTag("track-lane-canvas-${controller.id}"),
    ) {
      for (clip in controller.clips) {
        val geom = trackClipToPixels(clip, pixelsPerSecond)
        val col = parseStudioColor(clip.color, primary)
        drawRoundRect(
          color = col.copy(alpha = 0.75f),
          topLeft = Offset(geom.left.toFloat(), 6f),
          size = Size(geom.width.toFloat(), size.height - 12f),
          cornerRadius = CornerRadius(4f, 4f),
        )
        if (clip.id == controller.selectedClipId) {
          drawRoundRect(
            color = primary,
            topLeft = Offset(geom.left.toFloat(), 6f),
            size = Size(geom.width.toFloat(), size.height - 12f),
            cornerRadius = CornerRadius(4f, 4f),
            style = Stroke(2.5f),
          )
        }
      }
      if (controller.automationPoints.size >= 2) {
        val path = Path()
        controller.automationPoints.forEachIndexed { idx, pt ->
          val x = (pt.time * pixelsPerSecond).toFloat()
          val y = ((1.0 - pt.value.coerceIn(0.0, 1.0)) * (size.height - 8f) + 4f).toFloat()
          if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path, secondary, style = Stroke(2f, cap = StrokeCap.Round))
      }
    }
  }
}

// ===========================================================================
// 5. feature-video-timeline-{fw}: Multi-track video/audio/caption + SMPTE
// ===========================================================================

const val VIDEO_TIMELINE_ZOOM_WHEEL_FACTOR: Double = 1.1
const val VIDEO_TIMELINE_MIN_TICK_PX: Double = 60.0

enum class VideoTrackKind(
  val wire: String,
  val label: String,
) {
  Video("video", "Video"),
  Audio("audio", "Audio"),
  Subtitle("subtitle", "Subtitle"),
}

enum class VideoTimelineMode(
  val label: String,
) {
  Ripple("Ripple"),
  Insert("Insert"),
}

enum class VideoTransitionKind(
  val label: String,
) {
  Cut("Cut"),
  Crossfade("Crossfade"),
  DipToBlack("Dip to Black"),
  Wipe("Wipe"),
}

data class VideoTransition(
  val id: String,
  val fromClipId: String,
  val toClipId: String,
  val kind: VideoTransitionKind,
  val durationSeconds: Double = 0.5,
)

data class VideoTimelineTrack(
  val id: String,
  val kind: VideoTrackKind,
  val clips: List<TrackClip>,
  val name: String? = null,
)

data class VideoRulerTick(
  val time: Double,
  val pixel: Double,
)

data class TimelineClipUpdate(
  val id: String,
  val startTime: Double,
)

fun clampTimelineZoom(
  value: Double,
  minZoom: Double = 2.0,
  maxZoom: Double = 200.0,
): Double = if (!value.isFinite()) minZoom else value.coerceIn(minZoom, maxZoom)

fun timelineZoomFromWheelDelta(
  current: Double,
  deltaY: Double,
  minZoom: Double = 2.0,
  maxZoom: Double = 200.0,
): Double {
  if (deltaY == 0.0) return clampTimelineZoom(current, minZoom, maxZoom)
  val factor = if (deltaY < 0.0) VIDEO_TIMELINE_ZOOM_WHEEL_FACTOR else 1.0 / VIDEO_TIMELINE_ZOOM_WHEEL_FACTOR
  return clampTimelineZoom(current * factor, minZoom, maxZoom)
}

fun computeTimelineRulerTicks(
  duration: Double,
  pixelsPerSecond: Double,
): List<VideoRulerTick> {
  if (duration <= 0.0 || pixelsPerSecond <= 0.0) return listOf(VideoRulerTick(0.0, 0.0))
  val minSec = VIDEO_TIMELINE_MIN_TICK_PX / pixelsPerSecond
  val candidates = listOf(0.1, 0.2, 0.5, 1.0, 2.0, 5.0, 10.0, 15.0, 30.0, 60.0, 120.0, 300.0, 600.0, 1800.0, 3600.0)
  val interval = candidates.firstOrNull { it >= minSec } ?: candidates.last()
  val ticks = mutableListOf<VideoRulerTick>()
  var step = 0
  while (step <= 10000) {
    val time = step * interval
    if (time > duration + 1e-9) break
    ticks.add(VideoRulerTick(time, time * pixelsPerSecond))
    step++
  }
  return ticks
}

fun formatTimelineTickTime(seconds: Double): String {
  if (!seconds.isFinite() || seconds < 0.0) return "0s"
  if (seconds < 60.0) {
    return if (seconds == floor(seconds)) "${seconds.toInt()}s" else "${formatStudioDecimal(seconds, 1)}s"
  }
  val m = floor(seconds / 60.0).toInt()
  val s = floor(seconds - m * 60.0).toInt()
  return "$m:${s.toString().padStart(2, '0')}"
}

fun formatSmpteTimecode(
  seconds: Double,
  fps: Double = 24.0,
): String {
  val safeFps = if (fps.isFinite() && fps > 0.0) fps else 24.0
  val clamped = if (seconds.isFinite() && seconds > 0.0) seconds else 0.0
  val totalFrames = floor(clamped * safeFps + 1e-9).toLong()
  val framesPerSec = max(1L, safeFps.roundToInt().toLong())
  val frames = (totalFrames % framesPerSec).toInt()
  val totalSecs = totalFrames / framesPerSec
  val secs = (totalSecs % 60L).toInt()
  val totalMins = totalSecs / 60L
  val mins = (totalMins % 60L).toInt()
  val hours = (totalMins / 60L).toInt()
  return "${hours.toString().padStart(2, '0')}:" +
    "${mins.toString().padStart(2, '0')}:" +
    "${secs.toString().padStart(2, '0')}:" +
    frames.toString().padStart(2, '0')
}

fun computeTimelineRippleUpdates(
  clips: List<TrackClip>,
  draggedClipId: String,
  proposedStartTime: Double,
): List<TimelineClipUpdate> {
  val dragged = clips.firstOrNull { it.id == draggedClipId } ?: return emptyList()
  val clamped = clampTrackClipMove(proposedStartTime)
  val delta = clamped - dragged.startTime
  if (delta == 0.0) return listOf(TimelineClipUpdate(dragged.id, clamped))
  val updates = mutableListOf(TimelineClipUpdate(dragged.id, clamped))
  for (clip in clips) {
    if (clip.id != dragged.id && clip.startTime > dragged.startTime) {
      updates.add(TimelineClipUpdate(clip.id, max(0.0, clip.startTime + delta)))
    }
  }
  return updates
}

fun rippleDeleteTrackClip(
  clips: List<TrackClip>,
  clipId: String,
): List<TrackClip> {
  val target = clips.firstOrNull { it.id == clipId } ?: return clips
  return clips.mapNotNull { clip ->
    when {
      clip.id == clipId -> null
      clip.startTime > target.startTime -> clip.copy(startTime = max(0.0, clip.startTime - target.duration))
      else -> clip
    }
  }
}

class VideoTimelineController(
  initialTracks: List<VideoTimelineTrack>,
  val duration: Double = 60.0,
  val fps: Double = 24.0,
  initialMode: VideoTimelineMode = VideoTimelineMode.Ripple,
  initialPixelsPerSecond: Double = 20.0,
  val zoomMin: Double = 2.0,
  val zoomMax: Double = 200.0,
) {
  var tracks by mutableStateOf(initialTracks)
    private set
  var transitions by mutableStateOf<List<VideoTransition>>(emptyList())
    private set
  var currentTime by mutableDoubleStateOf(0.0)
    private set
  private var modeState by mutableStateOf(initialMode)
  val mode: VideoTimelineMode get() = modeState
  var pixelsPerSecond by mutableDoubleStateOf(clampTimelineZoom(initialPixelsPerSecond, zoomMin, zoomMax))
    private set
  var selectedTrackId by mutableStateOf(initialTracks.firstOrNull()?.id)
    private set
  var selectedClipId by mutableStateOf(
    initialTracks
      .firstOrNull()
      ?.clips
      ?.firstOrNull()
      ?.id,
  )
    private set

  private var splitCounter = 0

  fun seek(time: Double) {
    currentTime = if (time.isFinite()) time.coerceIn(0.0, max(0.0, duration)) else 0.0
  }

  fun setMode(next: VideoTimelineMode) {
    modeState = next
  }

  fun setZoom(pps: Double) {
    pixelsPerSecond = clampTimelineZoom(pps, zoomMin, zoomMax)
  }

  fun zoomByWheel(deltaY: Double) {
    pixelsPerSecond = timelineZoomFromWheelDelta(pixelsPerSecond, deltaY, zoomMin, zoomMax)
  }

  fun selectClip(
    trackId: String,
    clipId: String,
  ) {
    selectedTrackId = trackId
    selectedClipId = clipId
  }

  fun moveClip(
    trackId: String,
    clipId: String,
    proposedStart: Double,
  ) {
    tracks =
      tracks.map { track ->
        if (track.id != trackId) {
          track
        } else if (mode == VideoTimelineMode.Insert) {
          track.copy(clips = track.clips.map { if (it.id == clipId) it.copy(startTime = clampTrackClipMove(proposedStart)) else it })
        } else {
          val updates = computeTimelineRippleUpdates(track.clips, clipId, proposedStart).associate { it.id to it.startTime }
          track.copy(clips = track.clips.map { c -> updates[c.id]?.let { c.copy(startTime = it) } ?: c })
        }
      }
  }

  fun razorSplitAtPlayhead(
    trackId: String = selectedTrackId ?: "",
    clipId: String = selectedClipId ?: "",
  ): Boolean {
    var didSplit = false
    tracks =
      tracks.map { track ->
        if (track.id != trackId) {
          track
        } else {
          val idx = track.clips.indexOfFirst { it.id == clipId }
          if (idx == -1) {
            track
          } else {
            val clip = track.clips[idx]
            val cut =
              if (currentTime > clip.startTime + MIN_TRACK_CLIP_DURATION &&
                currentTime < clip.startTime + clip.duration - MIN_TRACK_CLIP_DURATION
              ) {
                currentTime
              } else {
                clip.startTime + clip.duration / 2.0
              }
            splitCounter++
            val pair = splitTrackClip(clip, cut, "${clip.id}-cut-$splitCounter")
            if (pair == null) {
              track
            } else {
              didSplit = true
              val next = track.clips.toMutableList()
              next.removeAt(idx)
              next.add(idx, pair.first)
              next.add(idx + 1, pair.second)
              track.copy(clips = next)
            }
          }
        }
      }
    return didSplit
  }

  fun rippleDeleteSelected(): Boolean {
    val tId = selectedTrackId ?: return false
    val cId = selectedClipId ?: return false
    var removed = false
    tracks =
      tracks.map { track ->
        if (track.id != tId) {
          track
        } else {
          val next =
            if (mode == VideoTimelineMode.Ripple) {
              rippleDeleteTrackClip(track.clips, cId)
            } else {
              track.clips.filterNot { it.id == cId }
            }
          if (next.size < track.clips.size) removed = true
          track.copy(clips = next)
        }
      }
    if (removed) selectedClipId = null
    return removed
  }

  fun addTransition(transition: VideoTransition) {
    transitions = transitions.filterNot { it.id == transition.id } + transition
  }

  fun timecode(): String = formatSmpteTimecode(currentTime, fps)
}

@Composable
fun MoleculeVideoTimeline(
  controller: VideoTimelineController,
  modifier: Modifier = Modifier,
  onSeek: (Double) -> Unit = {},
) {
  val rootLabel = t("videoTimeline.aria.root", "Video timeline")
  val rippleLabel = t("videoTimeline.mode.ripple", "Ripple")
  val insertLabel = t("videoTimeline.mode.insert", "Insert")
  val primary = MaterialTheme.colorScheme.primary
  val outline = MaterialTheme.colorScheme.outlineVariant
  val errorColor = MaterialTheme.colorScheme.error
  val ticks = computeTimelineRulerTicks(controller.duration, controller.pixelsPerSecond)

  Column(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = rootLabel },
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      FilterChip(
        selected = controller.mode == VideoTimelineMode.Ripple,
        onClick = { controller.setMode(VideoTimelineMode.Ripple) },
        label = { Text(rippleLabel) },
      )
      FilterChip(
        selected = controller.mode == VideoTimelineMode.Insert,
        onClick = { controller.setMode(VideoTimelineMode.Insert) },
        label = { Text(insertLabel) },
      )
      Button(onClick = { controller.razorSplitAtPlayhead() }, enabled = controller.selectedClipId != null) {
        Text("Razor Split")
      }
      OutlinedButton(onClick = { controller.rippleDeleteSelected() }, enabled = controller.selectedClipId != null) {
        Text("Ripple Delete")
      }
      Text(
        controller.timecode(),
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.Bold,
        modifier = Modifier.testTag("video-timeline-timecode"),
      )
    }

    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedButton(onClick = { controller.zoomByWheel(1.0) }) { Text(t("videoTimeline.zoom.out.icon", "−")) }
      Slider(
        value = controller.currentTime.toFloat().coerceIn(0f, max(0.01, controller.duration).toFloat()),
        onValueChange = {
          controller.seek(it.toDouble())
          onSeek(controller.currentTime)
        },
        valueRange = 0f..max(0.01, controller.duration).toFloat(),
        modifier = Modifier.weight(1f).testTag("video-timeline-scrubber"),
      )
      OutlinedButton(onClick = { controller.zoomByWheel(-1.0) }) { Text(t("videoTimeline.zoom.in.icon", "+")) }
      Text("${ticks.size} ticks", style = MaterialTheme.typography.labelSmall)
    }

    HorizontalDivider()

    for (track in controller.tracks) {
      val trackName = track.name ?: t("videoTimeline.trackKind.${track.kind.wire}", track.kind.label)
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
          Text(trackName, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
          for (clip in track.clips) {
            FilterChip(
              selected = controller.selectedTrackId == track.id && controller.selectedClipId == clip.id,
              onClick = { controller.selectClip(track.id, clip.id) },
              label = { Text(clip.label ?: clip.id) },
            )
          }
        }
        Canvas(
          modifier =
            Modifier
              .fillMaxWidth()
              .height(34.dp)
              .clipToBounds()
              .border(1.dp, outline, RoundedCornerShape(4.dp)),
        ) {
          val safeDur = max(1.0, controller.duration)
          for (clip in track.clips) {
            val left = ((clip.startTime / safeDur) * size.width).toFloat()
            val width = max(4f, ((clip.duration / safeDur) * size.width).toFloat())
            val color =
              when (track.kind) {
                VideoTrackKind.Video -> primary
                VideoTrackKind.Audio -> Color(0xFF10B981)
                VideoTrackKind.Subtitle -> Color(0xFFF59E0B)
              }
            drawRoundRect(
              color = color.copy(alpha = 0.78f),
              topLeft = Offset(left, 3f),
              size = Size(width, size.height - 6f),
              cornerRadius = CornerRadius(3f, 3f),
            )
          }
          val phX = ((controller.currentTime / safeDur) * size.width).toFloat()
          drawLine(errorColor, Offset(phX, 0f), Offset(phX, size.height), 2f)
        }
      }
    }
  }
}
