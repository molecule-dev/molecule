# frozen_string_literal: true

module Molecule
  module Testing
    module MockServer
      # Configurable response states, status mapping, and delay clamping.
      module States
        MAX_MOCK_DELAY_MS = 60_000
        VALID_STATES = %w[success empty error unauthorized].freeze

        DEFAULT_STATES = {
          success: { state: 'success' }.freeze,
          empty: { state: 'empty' }.freeze,
          error: { state: 'error', statusCode: 500 }.freeze,
          unauthorized: { state: 'unauthorized', statusCode: 401 }.freeze
        }.freeze

        module_function

        def get_status_code(state, method)
          explicit = fetch(state, :statusCode)
          return explicit if explicit && !explicit.zero?

          case fetch(state, :state).to_s
          when 'success' then success_status(method.to_s.upcase)
          when 'error' then 500
          when 'unauthorized' then 401
          else 200
          end
        end

        def success_status(method)
          return 201 if method == 'POST'
          return 204 if method == 'DELETE'

          200
        end

        def get_response_body(state, method, fixture)
          case fetch(state, :state).to_s
          when 'success' then method.to_s.upcase == 'DELETE' ? nil : fetch(fixture, :successResponse)
          when 'empty' then fetch(fixture, :emptyResponse)
          when 'error' then fetch(fixture, :errorResponse)
          when 'unauthorized' then { 'error' => 'Unauthorized' }
          else fetch(fixture, :successResponse)
          end
        end

        def parse_state(state_str)
          normalized = state_str.to_s.downcase.strip
          DEFAULT_STATES.fetch(normalized.to_sym, DEFAULT_STATES[:success])
        end

        def apply_delay(state)
          requested = fetch(state, :delay)
          return nil unless requested.is_a?(Numeric) && requested.positive?

          delay = [requested, MAX_MOCK_DELAY_MS].min
          sleep(delay / 1000.0)
          delay
        end

        def parse_request_state(query, headers, base_state)
          state = base_state.dup
          invalid = apply_state_param(state, extract_param(query, headers, '_state', 'x-mock-state'))
          apply_delay_param(state, extract_param(query, headers, '_delay', 'x-mock-delay'))
          apply_status_param(state, extract_param(query, headers, '_status', 'x-mock-status'))
          { state:, invalid_state: invalid }
        end

        def extract_param(query, headers, qkey, hkey)
          qval = query[qkey]
          return qval if qval.is_a?(String) && !qval.empty?

          hval = headers[hkey]
          hval.is_a?(String) && !hval.empty? ? hval : nil
        end

        def apply_state_param(state, raw)
          return nil unless raw

          normalized = raw.downcase.strip
          if VALID_STATES.include?(normalized)
            state[:state] = normalized
            nil
          else
            raw
          end
        end

        def apply_delay_param(state, raw)
          return unless raw

          num = Float(raw, exception: false)
          state[:delay] = num if num && num >= 0
        end

        def apply_status_param(state, raw)
          return unless raw

          num = Integer(raw, 10, exception: false)
          state[:statusCode] = num if num && num >= 100 && num < 600
        end

        def fetch(hash, key)
          return nil unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end
      end
    end
  end
end
