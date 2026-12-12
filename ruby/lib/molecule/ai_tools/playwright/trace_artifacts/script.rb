# frozen_string_literal: true

require_relative 'constants'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Emits the standalone sandbox Node.js program that reads Playwright trace.zip archives.
          module Script
            HEADER_PREFIX = "const fs = require('node:fs')\nconst path = require('node:path')\n" \
                            "const zlib = require('node:zlib')\n\nconst ROOT = process.argv[2] || '/workspace'"
            HEADER_CONSTANTS = [
              ['MAX_TRACES', Constants::MAX_TRACE_ARTIFACTS],
              ['MAX_REQUESTS', Constants::MAX_TRACED_REQUESTS],
              ['MAX_NOTE', Constants::MAX_TRACE_NOTE_REQUESTS],
              ['MAX_CONSOLE', Constants::MAX_TRACED_CONSOLE],
              ['MAX_ACTIONS', Constants::MAX_TRACED_ACTIONS],
              ['MAX_BODY', Constants::MAX_TRACED_BODY_CHARS],
              ['MAX_WS', Constants::MAX_TRACED_WEBSOCKET_CHARS],
              ['LOOP_REPEATS', Constants::TRACE_NOTE_LOOP_REPEATS],
              ['MAX_COUNT_MATCHES', Constants::MAX_COUNT_MATCHES],
              ['MAX_COUNT_TEXT', Constants::MAX_COUNT_TEXT_CHARS],
              ['MAX_COUNT_PATH_DEPTH', Constants::MAX_COUNT_PATH_DEPTH]
            ].freeze

            module_function

            def trace_artifacts_script
              "\n#{header}\n#{BODY}\n"
            end

            def header
              lines = HEADER_CONSTANTS.map { |name, value| "const #{name} = #{value}" }
              ([HEADER_PREFIX] + lines).join("\n")
            end
          end
        end
      end
    end
  end
end

require_relative 'script_body'
