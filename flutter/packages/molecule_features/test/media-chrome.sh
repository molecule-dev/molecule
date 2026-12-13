#!/usr/bin/env bash
# Allow the test oscillator to generate audio without a physical click.
exec "${MEDIA_TEST_CHROME:-google-chrome}" --autoplay-policy=no-user-gesture-required "$@"
