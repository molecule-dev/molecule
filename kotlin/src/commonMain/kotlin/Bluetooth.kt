package dev.molecule

enum class BluetoothState(
  val wire: String,
) {
  PoweredOn("poweredOn"),
  PoweredOff("poweredOff"),
  Resetting("resetting"),
  Unauthorized("unauthorized"),
  Unsupported("unsupported"),
  Unknown("unknown"),
}

enum class BluetoothConnectionState(
  val wire: String,
) {
  Disconnected("disconnected"),
  Connecting("connecting"),
  Connected("connected"),
  Disconnecting("disconnecting"),
}

enum class BluetoothPermissionStatus(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Prompt("prompt"),
  Limited("limited"),
  Unsupported("unsupported"),
}

enum class BluetoothScanMode(
  val wire: String,
) {
  LowPower("lowPower"),
  Balanced("balanced"),
  LowLatency("lowLatency"),
}

private fun byteArrayMapEquals(
  first: Map<String, ByteArray>?,
  second: Map<String, ByteArray>?,
): Boolean {
  if (first === second) return true
  if (first == null || second == null || first.size != second.size) return false
  for ((key, value) in first) {
    val other = second[key] ?: return false
    if (!value.contentEquals(other)) return false
  }
  return true
}

private fun byteArrayMapHashCode(map: Map<String, ByteArray>?): Int {
  if (map == null) return 0
  var hash = 0
  for ((key, value) in map) {
    hash += key.hashCode() xor value.contentHashCode()
  }
  return hash
}

data class BluetoothDevice(
  val id: String,
  val name: String? = null,
  val localName: String? = null,
  val rssi: Int? = null,
  val manufacturerData: Map<String, ByteArray>? = null,
  val serviceData: Map<String, ByteArray>? = null,
  val serviceUUIDs: List<String>? = null,
  val connectable: Boolean? = null,
  val txPowerLevel: Int? = null,
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is BluetoothDevice) return false
    return id == other.id &&
      name == other.name &&
      localName == other.localName &&
      rssi == other.rssi &&
      byteArrayMapEquals(manufacturerData, other.manufacturerData) &&
      byteArrayMapEquals(serviceData, other.serviceData) &&
      serviceUUIDs == other.serviceUUIDs &&
      connectable == other.connectable &&
      txPowerLevel == other.txPowerLevel
  }

  override fun hashCode(): Int {
    var result = id.hashCode()
    result = 31 * result + (name?.hashCode() ?: 0)
    result = 31 * result + (localName?.hashCode() ?: 0)
    result = 31 * result + (rssi ?: 0)
    result = 31 * result + byteArrayMapHashCode(manufacturerData)
    result = 31 * result + byteArrayMapHashCode(serviceData)
    result = 31 * result + (serviceUUIDs?.hashCode() ?: 0)
    result = 31 * result + (connectable?.hashCode() ?: 0)
    result = 31 * result + (txPowerLevel ?: 0)
    return result
  }
}

data class BluetoothCharacteristicProperties(
  val read: Boolean,
  val write: Boolean,
  val writeWithoutResponse: Boolean,
  val notify: Boolean,
  val indicate: Boolean,
)

data class BluetoothCharacteristic(
  val uuid: String,
  val serviceUuid: String,
  val properties: BluetoothCharacteristicProperties,
  val value: String? = null,
)

data class BluetoothService(
  val uuid: String,
  val isPrimary: Boolean,
  val characteristics: List<BluetoothCharacteristic>,
)

data class BluetoothScanOptions(
  val services: List<String>? = null,
  val allowDuplicates: Boolean? = null,
  val timeout: Long? = null,
  val scanMode: BluetoothScanMode? = null,
)

data class BluetoothConnectOptions(
  val timeout: Long? = null,
  val autoConnect: Boolean? = null,
)

data class BluetoothWriteOptions(
  val withoutResponse: Boolean = false,
)

data class BluetoothCapabilities(
  val supported: Boolean,
  val state: BluetoothState,
  val canScan: Boolean,
  val canConnect: Boolean,
  val canWrite: Boolean,
  val canNotify: Boolean,
)

interface BluetoothProvider {
  fun startScan(
    callback: (BluetoothDevice) -> Unit,
    options: BluetoothScanOptions? = null,
  ): () -> Unit

  suspend fun scanOnce(options: BluetoothScanOptions? = null): List<BluetoothDevice>

  suspend fun connect(
    deviceId: String,
    options: BluetoothConnectOptions? = null,
  )

  suspend fun disconnect(deviceId: String)

  suspend fun getConnectionState(deviceId: String): BluetoothConnectionState

  suspend fun discoverServices(deviceId: String): List<BluetoothService>

  suspend fun read(
    deviceId: String,
    serviceUuid: String,
    characteristicUuid: String,
  ): ByteArray

  suspend fun write(
    deviceId: String,
    serviceUuid: String,
    characteristicUuid: String,
    value: ByteArray,
    options: BluetoothWriteOptions? = null,
  )

  fun startNotifications(
    deviceId: String,
    serviceUuid: String,
    characteristicUuid: String,
    callback: (ByteArray) -> Unit,
  ): () -> Unit

  suspend fun getState(): BluetoothState

  suspend fun isEnabled(): Boolean

  suspend fun requestEnable(): Boolean

  suspend fun openSettings()

  suspend fun getPermissionStatus(): BluetoothPermissionStatus

  suspend fun requestPermission(): BluetoothPermissionStatus

  fun onStateChange(callback: (BluetoothState) -> Unit): () -> Unit

  fun onDisconnect(
    deviceId: String,
    callback: () -> Unit,
  ): () -> Unit

  suspend fun getCapabilities(): BluetoothCapabilities
}

val bluetoothKey = Key<BluetoothProvider>("bluetooth")

private const val HEX_DIGITS = "0123456789abcdef"

fun bytesToHex(bytes: ByteArray): String {
  if (bytes.isEmpty()) return ""
  val out = CharArray(bytes.size * 2)
  for (index in bytes.indices) {
    val value = bytes[index].toInt() and 0xFF
    out[index * 2] = HEX_DIGITS[value ushr 4]
    out[index * 2 + 1] = HEX_DIGITS[value and 0x0F]
  }
  return out.concatToString()
}

fun hexToBytes(hex: String): ByteArray {
  if (hex.isEmpty()) return ByteArray(0)
  val parts = hex.chunked(2)
  return ByteArray(parts.size) { index -> parts[index].toInt(16).toByte() }
}

fun bytesToUtf8(bytes: ByteArray): String = bytes.decodeToString()

fun utf8ToBytes(value: String): ByteArray = value.encodeToByteArray()

object StandardBluetoothServices {
  const val GENERIC_ACCESS = "00001800-0000-1000-8000-00805f9b34fb"
  const val GENERIC_ATTRIBUTE = "00001801-0000-1000-8000-00805f9b34fb"
  const val DEVICE_INFORMATION = "0000180a-0000-1000-8000-00805f9b34fb"
  const val BATTERY = "0000180f-0000-1000-8000-00805f9b34fb"
  const val HEART_RATE = "0000180d-0000-1000-8000-00805f9b34fb"
  const val HEALTH_THERMOMETER = "00001809-0000-1000-8000-00805f9b34fb"
  const val BLOOD_PRESSURE = "00001810-0000-1000-8000-00805f9b34fb"
}

object StandardBluetoothCharacteristics {
  const val DEVICE_NAME = "00002a00-0000-1000-8000-00805f9b34fb"
  const val APPEARANCE = "00002a01-0000-1000-8000-00805f9b34fb"
  const val BATTERY_LEVEL = "00002a19-0000-1000-8000-00805f9b34fb"
  const val MANUFACTURER_NAME = "00002a29-0000-1000-8000-00805f9b34fb"
  const val MODEL_NUMBER = "00002a24-0000-1000-8000-00805f9b34fb"
  const val SERIAL_NUMBER = "00002a25-0000-1000-8000-00805f9b34fb"
  const val FIRMWARE_REVISION = "00002a26-0000-1000-8000-00805f9b34fb"
  const val HEART_RATE_MEASUREMENT = "00002a37-0000-1000-8000-00805f9b34fb"
}

fun expandBluetoothUuid(shortUuid: String): String =
  when (shortUuid.length) {
    4 -> "0000$shortUuid-0000-1000-8000-00805f9b34fb"
    8 -> "$shortUuid-0000-1000-8000-00805f9b34fb"
    else -> shortUuid
  }

fun normalizeBluetoothUuid(uuid: String): String {
  val clean = uuid.lowercase().replace("-", "")
  if (clean.length == 32) {
    return "${clean.substring(0, 8)}-${clean.substring(8, 12)}-${clean.substring(12, 16)}-${clean.substring(16, 20)}-${clean.substring(20)}"
  }
  return expandBluetoothUuid(clean)
}
