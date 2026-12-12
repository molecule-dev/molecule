# frozen_string_literal: true

require 'base64'
require 'json'
require 'stringio'
require 'zlib'

module Molecule
  module Core
    module AiTools
      module Analysis
        module Support
          # Fallback reader for compressed command-plan headers when Part 1 Core::CommandPlan is absent.
          module CommandPlan
            HEADER = '# mol-command-plan-v1 '
            MAX_PLAN_BYTES = 1024 * 1024
            UUID_RE = /\A[a-f0-9-]{36}\z/

            module_function

            def command_plan(command)
              return nil unless command.is_a?(String)

              header = command.split("\n", -1).find { |line| line.start_with?(HEADER) }
              return nil if header.nil? || header.length > MAX_PLAN_BYTES

              parse_plan_header(header.byteslice(HEADER.bytesize..))
            rescue StandardError
              nil
            end

            def parse_plan_header(encoded)
              raw = gunzip_bounded(Base64.decode64(encoded))
              return nil if raw.nil?

              plan = JSON.parse(raw, symbolize_names: true)
              valid_plan?(plan) ? plan : nil
            end

            def gunzip_bounded(bytes)
              reader = Zlib::GzipReader.new(StringIO.new(bytes))
              chunk = reader.read(MAX_PLAN_BYTES + 1)
              return nil if chunk.nil? || chunk.bytesize > MAX_PLAN_BYTES

              chunk.force_encoding(Encoding::UTF_8)
            ensure
              reader&.close
            end

            def valid_plan?(plan)
              return false unless plan.is_a?(Hash) && UUID_RE.match?(plan[:id].to_s)
              return false unless plan[:steps].is_a?(Array) && !plan[:steps].empty?

              plan[:steps].each_with_index.all? { |step, idx| valid_step?(plan[:id], step, idx) }
            end

            def valid_step?(plan_id, step, idx)
              step.is_a?(Hash) &&
                step[:id].is_a?(String) &&
                step[:command].is_a?(String) &&
                step[:startMarker] == "__MOL_COMMAND_STEP_#{plan_id}_#{idx}_START__" &&
                step[:endMarker] == "__MOL_COMMAND_STEP_#{plan_id}_#{idx}_END__"
            end

            def logical_command_text(command)
              plan = command_plan(command)
              return command unless plan

              plan[:steps].map { |step| step[:command] }.join(";\n")
            end
          end
        end
      end
    end
  end
end
