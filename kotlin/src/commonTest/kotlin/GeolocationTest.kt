package dev.molecule
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class GeolocationTest {
  private class Stream(
    val denied: Boolean = false,
  ) : GeolocationProvider {
    val cleared = mutableListOf<String>()
    var next = 0

    override suspend fun checkPermission() = LocationPermission.Prompt

    override fun watchPosition(
      onSuccess: (Position) -> Unit,
      onError: (PositionException) -> Unit,
      options: PositionOptions,
    ): String {
      if (denied) {
        onError(PositionException(LocationFailure.PermissionDenied))
      } else {
        listOf(0.0, 0.00001, 0.001).forEachIndexed { i, lon -> onSuccess(Position(GeoPoint(0.0, lon), 1.0, i.toLong())) }
      }
      return (++next).toString()
    }

    override fun clearWatch(id: String) {
      cleared.add(id)
    }
  }

  @Test fun streamsFilterNearbyReadingsAndCancelEachWatch() =
    runTest {
      val registry = Registry()
      val stream = Stream()
      registry.setProvider(geolocationKey, stream)
      val provider = registry.getProvider(geolocationKey)
      val positions = provider.positions(PositionOptions(distanceFilter = 50.0)).take(2).toList()
      assertEquals(listOf(0L, 2L), positions.map { it.timestamp })
      assertEquals(111.195, provider.calculateDistance(positions.first().point, positions.last().point), 0.001)
      assertEquals(0L, provider.getCurrentPosition().timestamp)
      assertEquals(LocationPermission.Granted, provider.requestPermission())
      assertEquals(listOf("1", "2", "3"), stream.cleared)
      val denied = Stream(true)
      assertEquals(LocationPermission.Denied, denied.requestPermission())
      assertEquals(LocationFailure.PermissionDenied, assertFailsWith<PositionException> { denied.getCurrentPosition() }.code)
      assertEquals(listOf("1", "2"), denied.cleared)
    }

  @Test fun positionDecodingPreservesOptionalFieldsAndRejectsBadCoordinates() {
    val json = """{"latitude":45,"longitude":-60,"accuracy":3.5,"altitude":null,"speed":4,"heading":80,"timestamp":1234567890123}"""
    val fix = decodePosition(json)
    assertEquals(GeoPoint(45.0, -60.0), fix.point)
    assertEquals(1234567890123L, fix.timestamp)
    assertEquals(80.0, fix.heading)
    assertEquals(4.0, fix.speed)
    assertNull(fix.altitude)
    assertFailsWith<IllegalArgumentException> { decodePosition(json.replace("45,", "95,")) }
    assertFailsWith<IllegalArgumentException> { PositionOptions(timeout = -1) }
  }
}
