package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class CaptionTest {
  @Test fun overlappingCuesIgnoreNotesErrorsAndExpiredText() {
    val sample = """WEBVTT English

NOTE ignore
00:00.000 --> 00:01.000
Not a cue

intro
00:01.000 --> 00:02.500 align:center
Hello
again

00:00:01.000 --> 00:03.000
Long

00:02.000 --> 00:02.000
Invalid

00:60.000 --> 00:61.000
Bad clock

12:00:00.123 --> 12:00:04.456
Later
"""
    val cues = parseWebVtt("\uFEFF" + sample.replace("\n", "\r\n"))
    assertEquals(3, cues.size)
    assertEquals("Long\nHello\nagain", activeWebVttText(cues, 1.0))
    assertEquals("Long", activeWebVttText(cues, 2.5))
    assertEquals("", activeWebVttText(cues, 3.0))
    assertEquals("Later", activeWebVttText(cues, 43200.123))
    assertTrue(parseWebVtt("X" + sample).isEmpty())
  }
}
