# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Shared bounds, flags, and Unicode glyphs for Playwright trace extraction and notes.
          module Constants
            MAX_TRACE_ARTIFACTS = 12
            MAX_TRACED_REQUESTS = 6
            MAX_TRACED_CONSOLE = 4
            MAX_TRACED_ACTIONS = 40
            MAX_TRACED_BODY_CHARS = 300
            MAX_TRACED_WEBSOCKET_CHARS = 600
            MAX_TRACE_NOTE_TESTS = 5
            MAX_COUNT_MATCHES = 6
            MAX_COUNT_TEXT_CHARS = 90
            MAX_COUNT_PATH_DEPTH = 4
            MAX_TRACE_NOTE_REQUESTS = 4
            TRACE_NOTE_LOOP_REPEATS = 20
            TRACE_NOTE_URL_CHARS = 96
            TRACE_NOTE_SENT_CHARS = 160
            TRACE_NOTE_GOT_CHARS = 120
            TRACE_NOTE_LEAD_GOT_CHARS = 200
            TRACE_NOTE_FAILURE_CHARS = 120
            RECURRENCE_LINE_WINDOW = 40
            DEFAULT_API_PREFIX = '/api'
            DIAGNOSIS_TRACE_FLAG = '--trace=retain-on-failure'

            ARROW = "\u2192"
            TIMES = "\u00D7"
            EM_DASH = "\u2014"
            ELLIPSIS = "\u2026"
            RIGHT_QUOTE = "\u2019"
          end
        end
      end
    end
  end
end
