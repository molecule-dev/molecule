package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class BluetoothTest {
  private class InMemoryBluetoothProvider : BluetoothProvider {
    var adapterState: BluetoothState = BluetoothState.PoweredOn
    var permission: BluetoothPermissionStatus = BluetoothPermissionStatus.Granted
    var settingsOpened = false
    val devices = mutableListOf<BluetoothDevice>()
    val connections = mutableMapOf<String, BluetoothConnectionState>()
    val servicesByDevice = mutableMapOf<String, List<BluetoothService>>()
    val values = mutableMapOf<Triple<String, String, String>, ByteArray>()
    val writeLog = mutableListOf<Pair<ByteArray, BluetoothWriteOptions?>>()
    val scanCallbacks = mutableListOf<(BluetoothDevice) -> Unit>()
    val stateListeners = mutableListOf<(BluetoothState) -> Unit>()
    val disconnectListeners = mutableMapOf<String, MutableList<() -> Unit>>()
    val notificationListeners = mutableMapOf<Triple<String, String, String>, MutableList<(ByteArray) -> Unit>>()

    override fun startScan(
      callback: (BluetoothDevice) -> Unit,
      options: BluetoothScanOptions?,
    ): () -> Unit {
      scanCallbacks.add(callback)
      val filtered =
        if (options?.services != null) {
          val wanted = options.services.map { normalizeBluetoothUuid(it) }.toSet()
          devices.filter { dev -> dev.serviceUUIDs.orEmpty().any { normalizeBluetoothUuid(it) in wanted } }
        } else {
          devices.toList()
        }
      for (device in filtered) callback(device)
      return { scanCallbacks.remove(callback) }
    }

    override suspend fun scanOnce(options: BluetoothScanOptions?): List<BluetoothDevice> =
      if (options?.services != null) {
        val wanted = options.services.map { normalizeBluetoothUuid(it) }.toSet()
        devices.filter { dev -> dev.serviceUUIDs.orEmpty().any { normalizeBluetoothUuid(it) in wanted } }
      } else {
        devices.toList()
      }

    override suspend fun connect(
      deviceId: String,
      options: BluetoothConnectOptions?,
    ) {
      connections[deviceId] = BluetoothConnectionState.Connected
    }

    override suspend fun disconnect(deviceId: String) {
      connections[deviceId] = BluetoothConnectionState.Disconnected
      disconnectListeners[deviceId]?.toList()?.forEach { it() }
    }

    override suspend fun getConnectionState(deviceId: String): BluetoothConnectionState =
      connections[deviceId] ?: BluetoothConnectionState.Disconnected

    override suspend fun discoverServices(deviceId: String): List<BluetoothService> = servicesByDevice[deviceId].orEmpty()

    override suspend fun read(
      deviceId: String,
      serviceUuid: String,
      characteristicUuid: String,
    ): ByteArray = values[Triple(deviceId, serviceUuid, characteristicUuid)] ?: ByteArray(0)

    override suspend fun write(
      deviceId: String,
      serviceUuid: String,
      characteristicUuid: String,
      value: ByteArray,
      options: BluetoothWriteOptions?,
    ) {
      values[Triple(deviceId, serviceUuid, characteristicUuid)] = value.copyOf()
      writeLog.add(value.copyOf() to options)
      notificationListeners[Triple(deviceId, serviceUuid, characteristicUuid)]?.toList()?.forEach { it(value.copyOf()) }
    }

    override fun startNotifications(
      deviceId: String,
      serviceUuid: String,
      characteristicUuid: String,
      callback: (ByteArray) -> Unit,
    ): () -> Unit {
      val key = Triple(deviceId, serviceUuid, characteristicUuid)
      val list = notificationListeners.getOrPut(key) { mutableListOf() }
      list.add(callback)
      return { list.remove(callback) }
    }

    override suspend fun getState(): BluetoothState = adapterState

    override suspend fun isEnabled(): Boolean = adapterState == BluetoothState.PoweredOn

    override suspend fun requestEnable(): Boolean {
      adapterState = BluetoothState.PoweredOn
      stateListeners.toList().forEach { it(adapterState) }
      return true
    }

    override suspend fun openSettings() {
      settingsOpened = true
    }

    override suspend fun getPermissionStatus(): BluetoothPermissionStatus = permission

    override suspend fun requestPermission(): BluetoothPermissionStatus {
      permission = BluetoothPermissionStatus.Granted
      return permission
    }

    override fun onStateChange(callback: (BluetoothState) -> Unit): () -> Unit {
      stateListeners.add(callback)
      return { stateListeners.remove(callback) }
    }

    override fun onDisconnect(
      deviceId: String,
      callback: () -> Unit,
    ): () -> Unit {
      val list = disconnectListeners.getOrPut(deviceId) { mutableListOf() }
      list.add(callback)
      return { list.remove(callback) }
    }

    override suspend fun getCapabilities(): BluetoothCapabilities =
      BluetoothCapabilities(
        supported = true,
        state = adapterState,
        canScan = true,
        canConnect = true,
        canWrite = true,
        canNotify = true,
      )
  }

  @Test
  fun registryBondingAndProviderLifecycleWorkEndToEnd() =
    runTest {
      val registry = Registry()
      assertFalse(registry.isBonded(bluetoothKey))
      assertFailsWith<IllegalStateException> { registry.getProvider(bluetoothKey) }

      val provider = InMemoryBluetoothProvider()
      val device =
        BluetoothDevice(
          id = "AA:BB:CC:DD:EE:FF",
          name = "HR Strap",
          localName = "HR Strap Local",
          rssi = -52,
          manufacturerData = mapOf("004c" to byteArrayOf(0x01, 0x02)),
          serviceData = mapOf("180d" to byteArrayOf(0x55)),
          serviceUUIDs = listOf("180d", "180f"),
          connectable = true,
          txPowerLevel = -20,
        )
      provider.devices.add(device)
      provider.servicesByDevice[device.id] =
        listOf(
          BluetoothService(
            uuid = StandardBluetoothServices.HEART_RATE,
            isPrimary = true,
            characteristics =
              listOf(
                BluetoothCharacteristic(
                  uuid = StandardBluetoothCharacteristics.HEART_RATE_MEASUREMENT,
                  serviceUuid = StandardBluetoothServices.HEART_RATE,
                  properties =
                    BluetoothCharacteristicProperties(
                      read = true,
                      write = true,
                      writeWithoutResponse = false,
                      notify = true,
                      indicate = false,
                    ),
                ),
              ),
          ),
        )

      registry.bond(bluetoothKey, provider)
      assertTrue(registry.isBonded(bluetoothKey))
      assertSame(provider, registry.getProvider(bluetoothKey))

      val discovered = mutableListOf<BluetoothDevice>()
      val stopScan =
        provider.startScan(
          { discovered.add(it) },
          BluetoothScanOptions(
            services = listOf("180D"),
            allowDuplicates = false,
            timeout = 5000L,
            scanMode = BluetoothScanMode.LowLatency,
          ),
        )
      assertEquals(listOf(device), discovered)
      stopScan()
      assertTrue(provider.scanCallbacks.isEmpty())
      assertEquals(listOf(device), provider.scanOnce(BluetoothScanOptions(services = listOf("180f"))))

      assertEquals(BluetoothConnectionState.Disconnected, provider.getConnectionState(device.id))
      provider.connect(device.id, BluetoothConnectOptions(timeout = 10_000L, autoConnect = true))
      assertEquals(BluetoothConnectionState.Connected, provider.getConnectionState(device.id))

      val services = provider.discoverServices(device.id)
      assertEquals(1, services.size)
      assertEquals(StandardBluetoothServices.HEART_RATE, services.single().uuid)

      val notified = mutableListOf<ByteArray>()
      val stopNotify =
        provider.startNotifications(
          device.id,
          StandardBluetoothServices.HEART_RATE,
          StandardBluetoothCharacteristics.HEART_RATE_MEASUREMENT,
        ) { notified.add(it) }

      val payload = utf8ToBytes("72bpm")
      provider.write(
        device.id,
        StandardBluetoothServices.HEART_RATE,
        StandardBluetoothCharacteristics.HEART_RATE_MEASUREMENT,
        payload,
        BluetoothWriteOptions(withoutResponse = true),
      )
      assertContentEquals(
        payload,
        provider.read(device.id, StandardBluetoothServices.HEART_RATE, StandardBluetoothCharacteristics.HEART_RATE_MEASUREMENT),
      )
      assertEquals(1, notified.size)
      assertEquals("72bpm", bytesToUtf8(notified.single()))
      assertEquals(
        true,
        provider.writeLog
          .single()
          .second
          ?.withoutResponse,
      )
      stopNotify()

      var disconnectedCount = 0
      val unsubDisconnect = provider.onDisconnect(device.id) { disconnectedCount++ }
      provider.disconnect(device.id)
      assertEquals(BluetoothConnectionState.Disconnected, provider.getConnectionState(device.id))
      assertEquals(1, disconnectedCount)
      unsubDisconnect()

      val states = mutableListOf<BluetoothState>()
      val unsubState = provider.onStateChange { states.add(it) }
      provider.adapterState = BluetoothState.PoweredOff
      assertFalse(provider.isEnabled())
      assertTrue(provider.requestEnable())
      assertTrue(provider.isEnabled())
      assertEquals(listOf(BluetoothState.PoweredOn), states)
      unsubState()

      provider.permission = BluetoothPermissionStatus.Prompt
      assertEquals(BluetoothPermissionStatus.Prompt, provider.getPermissionStatus())
      assertEquals(BluetoothPermissionStatus.Granted, provider.requestPermission())
      provider.openSettings()
      assertTrue(provider.settingsOpened)

      val caps = provider.getCapabilities()
      assertTrue(caps.supported && caps.canScan && caps.canConnect && caps.canWrite && caps.canNotify)
      assertEquals(BluetoothState.PoweredOn, caps.state)
    }

  @Test
  fun hexAndUtf8ByteConversionsRoundtripAndHandleEdgeCases() {
    assertEquals("", bytesToHex(ByteArray(0)))
    assertEquals("010203ff", bytesToHex(byteArrayOf(0x01, 0x02, 0x03, 0xff.toByte())))
    assertEquals("000a0f", bytesToHex(byteArrayOf(0x00, 0x0a, 0x0f)))

    assertEquals(0, hexToBytes("").size)
    assertContentEquals(byteArrayOf(0x01, 0x02, 0x03, 0xff.toByte()), hexToBytes("010203ff"))
    assertContentEquals(byteArrayOf(0x0a, 0x0b, 0x0c), hexToBytes("0A0B0C"))
    assertContentEquals(byteArrayOf(0xaa.toByte(), 0xbb.toByte(), 0xcc.toByte()), hexToBytes("aAbBcC"))

    val originalBytes = byteArrayOf(0x12, 0x34, 0x56, 0x78, 0x9a.toByte(), 0xbc.toByte(), 0xde.toByte(), 0xf0.toByte())
    assertContentEquals(originalBytes, hexToBytes(bytesToHex(originalBytes)))

    assertEquals("", bytesToUtf8(ByteArray(0)))
    assertEquals(0, utf8ToBytes("").size)
    val sentence = "The quick brown fox jumps over the lazy dog"
    assertEquals(sentence, bytesToUtf8(utf8ToBytes(sentence)))
    assertEquals("Caf\u00e9", bytesToUtf8(utf8ToBytes("Caf\u00e9")))
  }

  @Test
  fun standardBluetoothUuidsAndUuidExpansionNormalizationMatchSpec() {
    assertEquals("00001800-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.GENERIC_ACCESS)
    assertEquals("00001801-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.GENERIC_ATTRIBUTE)
    assertEquals("0000180a-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.DEVICE_INFORMATION)
    assertEquals("0000180f-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.BATTERY)
    assertEquals("0000180d-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.HEART_RATE)
    assertEquals("00001809-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.HEALTH_THERMOMETER)
    assertEquals("00001810-0000-1000-8000-00805f9b34fb", StandardBluetoothServices.BLOOD_PRESSURE)

    assertEquals("00002a00-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.DEVICE_NAME)
    assertEquals("00002a01-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.APPEARANCE)
    assertEquals("00002a19-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.BATTERY_LEVEL)
    assertEquals("00002a29-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.MANUFACTURER_NAME)
    assertEquals("00002a24-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.MODEL_NUMBER)
    assertEquals("00002a25-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.SERIAL_NUMBER)
    assertEquals("00002a26-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.FIRMWARE_REVISION)
    assertEquals("00002a37-0000-1000-8000-00805f9b34fb", StandardBluetoothCharacteristics.HEART_RATE_MEASUREMENT)

    assertEquals("0000180d-0000-1000-8000-00805f9b34fb", expandBluetoothUuid("180d"))
    assertEquals("0000180d-0000-1000-8000-00805f9b34fb", expandBluetoothUuid("0000180d"))
    assertEquals("0000180D-0000-1000-8000-00805f9b34fb", expandBluetoothUuid("180D"))
    assertEquals(
      "0000180d-0000-1000-8000-00805f9b34fb",
      expandBluetoothUuid("0000180d-0000-1000-8000-00805f9b34fb"),
    )

    assertEquals(
      "0000180d-0000-1000-8000-00805f9b34fb",
      normalizeBluetoothUuid("0000180D-0000-1000-8000-00805F9B34FB"),
    )
    assertEquals(
      "0000180d-0000-1000-8000-00805f9b34fb",
      normalizeBluetoothUuid("0000180D00001000800000805F9B34FB"),
    )
    assertEquals("0000180d-0000-1000-8000-00805f9b34fb", normalizeBluetoothUuid("180D"))
    assertEquals("0000180d-0000-1000-8000-00805f9b34fb", normalizeBluetoothUuid("0000180D"))
    assertEquals(
      "0000180d-0000-1000-8000-00805f9b34fb",
      normalizeBluetoothUuid("0000180d-0000-1000-8000-00805f9b34fb"),
    )
  }
}
