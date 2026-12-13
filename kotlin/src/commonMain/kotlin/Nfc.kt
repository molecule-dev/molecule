package dev.molecule

enum class NdefRecordType(
  val wire: String,
) {
  Text("text"),
  Uri("uri"),
  Mime("mime"),
  External("external"),
  Empty("empty"),
  Unknown("unknown"),
}

data class NdefRecord(
  val type: NdefRecordType,
  val payload: String,
  val tnf: Int? = null,
  val recordType: String? = null,
  val id: String? = null,
  val languageCode: String? = null,
  val mimeType: String? = null,
)

data class NdefMessage(
  val records: List<NdefRecord>,
)

data class NfcTag(
  val id: String,
  val techTypes: List<String>,
  val maxSize: Int? = null,
  val isWritable: Boolean? = null,
  val canMakeReadOnly: Boolean? = null,
  val message: NdefMessage? = null,
)

data class NfcScanOptions(
  val keepSessionAlive: Boolean? = null,
  val alertMessage: String? = null,
  val timeout: Long? = null,
)

data class NfcWriteOptions(
  val makeReadOnly: Boolean? = null,
  val alertMessage: String? = null,
)

data class NfcCapabilities(
  val supported: Boolean,
  val enabled: Boolean,
  val canRead: Boolean,
  val canWrite: Boolean,
  val canReadBackground: Boolean,
  val supportedTagTypes: List<String>,
)

enum class NfcPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Prompt("prompt"),
  Disabled("disabled"),
  Unsupported("unsupported"),
}

interface NfcProvider {
  fun startScan(
    callback: (NfcTag) -> Unit,
    options: NfcScanOptions? = null,
  ): () -> Unit

  suspend fun scanOnce(options: NfcScanOptions? = null): NfcTag

  suspend fun write(
    message: NdefMessage,
    options: NfcWriteOptions? = null,
  )

  suspend fun erase()

  suspend fun makeReadOnly()

  suspend fun isAvailable(): Boolean

  suspend fun isEnabled(): Boolean

  suspend fun openSettings()

  suspend fun getPermissionStatus(): NfcPermissionStatus

  suspend fun requestPermission(): NfcPermissionStatus

  suspend fun getCapabilities(): NfcCapabilities
}

val nfcKey = Key<NfcProvider>("nfc")

suspend fun Registry.isNfcAvailable(): Boolean {
  val provider = get(nfcKey) ?: return false
  return provider.isAvailable()
}

fun createTextNdefRecord(
  text: String,
  languageCode: String = "en",
): NdefRecord =
  NdefRecord(
    type = NdefRecordType.Text,
    payload = text,
    languageCode = languageCode,
  )

fun createUriNdefRecord(uri: String): NdefRecord =
  NdefRecord(
    type = NdefRecordType.Uri,
    payload = uri,
  )

fun createMimeNdefRecord(
  mimeType: String,
  payload: String,
): NdefRecord =
  NdefRecord(
    type = NdefRecordType.Mime,
    payload = payload,
    mimeType = mimeType,
  )

fun createExternalNdefRecord(
  domain: String,
  type: String,
  payload: String,
): NdefRecord =
  NdefRecord(
    type = NdefRecordType.External,
    recordType = "$domain:$type",
    payload = payload,
  )

fun createNdefMessage(vararg records: NdefRecord): NdefMessage = NdefMessage(records.toList())

fun getNdefText(message: NdefMessage): String? = message.records.firstOrNull { it.type == NdefRecordType.Text }?.payload

fun getNdefUri(message: NdefMessage): String? = message.records.firstOrNull { it.type == NdefRecordType.Uri }?.payload

fun getNdefTextRecords(message: NdefMessage): List<NdefRecord> = message.records.filter { it.type == NdefRecordType.Text }

fun getNdefUriRecords(message: NdefMessage): List<NdefRecord> = message.records.filter { it.type == NdefRecordType.Uri }

suspend fun writeNfcText(
  provider: NfcProvider,
  text: String,
  options: NfcWriteOptions? = null,
) {
  provider.write(createNdefMessage(createTextNdefRecord(text)), options)
}

suspend fun writeNfcUrl(
  provider: NfcProvider,
  url: String,
  options: NfcWriteOptions? = null,
) {
  provider.write(createNdefMessage(createUriNdefRecord(url)), options)
}

private val nfcHexPattern = Regex("^[0-9A-Fa-f]+$")

fun formatNfcTagId(id: String): String {
  if (nfcHexPattern.matches(id)) {
    return id.chunked(2).joinToString(":").uppercase()
  }
  return id
}

fun isNfcDeepLink(uri: String): Boolean = !uri.startsWith("http://") && !uri.startsWith("https://")
