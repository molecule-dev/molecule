# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module CodeSandbox
      class Docker
        # Docker Engine API streaming-response error validation.
        module Request
          module_function

          def assert_no_stream_error(response, operation)
            return nil unless response.is_a?(String)

            response.split("\n").each do |line|
              msg = extract_stream_error(line.strip)
              raise "Docker #{operation} failed: #{msg}" unless msg.nil? || msg == ''
            end
            nil
          end

          def extract_stream_error(trimmed)
            return nil unless trimmed.start_with?('{')

            parsed = JSON.parse(trimmed)
            return nil unless parsed.is_a?(Hash)

            detail = parsed['errorDetail'].is_a?(Hash) ? parsed['errorDetail']['message'] : nil
            detail.nil? ? parsed['error'] : detail
          rescue JSON::ParserError
            nil
          end
        end
      end
    end
  end
end
