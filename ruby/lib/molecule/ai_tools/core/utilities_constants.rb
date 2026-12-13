# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      # Shared constants for `@molecule/api-ai-tools` utilities.
      module UtilitiesConstants
        PLAYWRIGHT_FAILURES_INLINE_ENV = 'PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE'
        MAX_BRACE_GLOB_ALTERNATIVES = 16
        BRACE_GLOB_HINT = [
          "or one brace group of up to #{MAX_BRACE_GLOB_ALTERNATIVES} comma-separated ",
          'alternatives such as *.{ts,tsx}.'
        ].join.freeze

        MAX_READ_SIZE = 5 * 1024 * 1024
        MAX_WRITE_SIZE = 10 * 1024 * 1024
        MAX_OUTPUT_SIZE = 100 * 1024
        MAX_SEARCH_CONTEXT_LINES = 40
        MAX_BATCH_READ_FILES = 25
        MAX_READ_CALL_CHARS = 60_000
        READ_RESULT_ENVELOPE_CHARS = 1_000
        MAX_READ_RETURN_CHARS = MAX_READ_CALL_CHARS - READ_RESULT_ENVELOPE_CHARS
        SMALL_FILE_WHOLE_CHARS = MAX_READ_RETURN_CHARS
        MAX_HTML_INLINE_CHARS = 16 * 1024
        MAX_HTML_OUTLINE_LINES = 200
        MAX_SEARCH_RESULTS = 50
        MAX_FIND_RESULTS = 100

        DEFAULT_SEARCH_EXCLUDED_DIRS = %w[
          node_modules bower_components .git .svn .hg CVS dist .next .vite molecule
        ].freeze

        RUNNING_FAILURE_LINES = 40
        RUNNING_TAIL_BYTES = 1000
        RUNNING_FAILURE_LINE_RE =
          '^[[:space:]]*(✘|✗|×|✖|✕|[0-9]+\\)|[0-9]+ (passed|failed|flaky|skipped|did not run)' \
          '|FAIL|FAILED|ERROR|Error:|error:|Traceback|AssertionError)'

        REPEATING_CAUSE_TAIL_BYTES = 40_000
        COMMAND_PLAN_LOG_CHARS = 4_000_000
        RUNNING_LOG_READ_BYTES = REPEATING_CAUSE_TAIL_BYTES
        REPEATING_FAILURE_MIN = 3
        REPEATING_FAILURE_LISTED = 5
        TOOL_RESULT_CHARS = 8000
        FAILURE_CAUSES_CHARS = TOOL_RESULT_CHARS - 2600
        FAILURE_CAUSES_LISTED = 12
        FAILURE_CAUSE_TESTS_LISTED = 6
        UNIVERSAL_CAUSE_FILES = 3
        EMPTY_PAGE_CAUSE_TESTS = 3
        CONNECTION_CAUSE_TESTS = 3

        PARSE_CHECKABLE = /\.(m?js|cjs|jsx|ts|tsx|mts|cts|json)\z/
        SAME_MODULE_MARK = 'MOL_SAME_MODULE '
      end
    end
  end
end
