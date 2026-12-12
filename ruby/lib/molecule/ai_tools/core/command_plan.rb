# frozen_string_literal: true

require 'base64'
require 'json'
require 'securerandom'
require 'stringio'
require 'zlib'
require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Gzip encoding, validation, and boundary scanning helpers for CommandPlan.
      module CommandPlanCodec
        MAX_PLAN_BYTES = 1024 * 1024

        module_function

        def gzip_string(str)
          io = StringIO.new
          io.set_encoding(Encoding::BINARY)
          Zlib::GzipWriter.wrap(io) { |gz| gz.write(str) }
          io.string
        end

        def decode_plan(b64)
          text = gunzip_bounded(Base64.decode64(b64))
          text ? JSON.parse(text, symbolize_names: true) : nil
        end

        def gunzip_bounded(bytes)
          Zlib::GzipReader.wrap(StringIO.new(bytes)) do |gz|
            data = gz.read(MAX_PLAN_BYTES + 1)
            return nil if data.nil? || data.bytesize > MAX_PLAN_BYTES

            data.force_encoding(Encoding::UTF_8)
          end
        end

        def valid_plan?(plan)
          return false unless plan.is_a?(Hash) && /\A[a-f0-9-]{36}\z/.match?(plan[:id].to_s)
          return false unless plan[:steps].is_a?(Array) && !plan[:steps].empty?

          plan[:steps].each_with_index.all? { |step, idx| valid_step?(step, plan[:id], idx) }
        end

        def valid_step?(step, plan_id, idx)
          step.is_a?(Hash) && step[:id].is_a?(String) && step[:command].is_a?(String) &&
            step[:startMarker] == "__MOL_COMMAND_STEP_#{plan_id}_#{idx}_START__" &&
            step[:endMarker] == "__MOL_COMMAND_STEP_#{plan_id}_#{idx}_END__"
        end

        def find_latest_step(steps, output)
          at = -1
          selected = nil
          offset = 0
          output.split("\n", -1).each do |line|
            at, selected = match_step_boundary(steps, line, offset, at, selected)
            offset += line.length + 1
          end
          [at, selected]
        end

        def match_step_boundary(steps, line, offset, at, selected)
          steps.each do |step|
            next unless [step[:startMarker], step[:endMarker]].include?(line)

            at = offset + line.length + 1
            selected = line == step[:startMarker] ? step : nil
          end
          [at, selected]
        end
      end

      # Logical commands and ordered log boundaries for launchers that execute opaque wrappers.
      module CommandPlan
        HEADER = '# mol-command-plan-v1 '
        TRUNCATED = '__MOL_COMMAND_LOG_TRUNCATED__'

        class << self
          def create_command_plan(steps)
            id = SecureRandom.uuid
            mapped = steps.each_with_index.map do |step, idx|
              { id: Support.lookup(step, :id).to_s, command: Support.lookup(step, :command).to_s,
                startMarker: "__MOL_COMMAND_STEP_#{id}_#{idx}_START__",
                endMarker: "__MOL_COMMAND_STEP_#{id}_#{idx}_END__" }
            end
            { id:, steps: mapped }
          end

          def command_with_plan(command, plan)
            encoded = Base64.strict_encode64(CommandPlanCodec.gzip_string(JSON.generate(plan)))
            "#{HEADER}#{encoded}\n#{command}"
          end

          def command_plan(command)
            header = command.to_s.split("\n", -1).find { |line| line.start_with?(HEADER) }
            return nil if header.nil? || header.length > CommandPlanCodec::MAX_PLAN_BYTES

            parsed = CommandPlanCodec.decode_plan(header.delete_prefix(HEADER))
            CommandPlanCodec.valid_plan?(parsed) ? parsed : nil
          rescue StandardError
            nil
          end

          def logical_command_text(command)
            plan = command_plan(command)
            plan ? plan[:steps].map { |step| step[:command] }.join(";\n") : command
          end

          def command_step_view(command, output)
            plan = command_plan(command)
            return { command:, output:, complete: true } unless plan

            at, selected = CommandPlanCodec.find_latest_step(plan[:steps], output)
            text = selected && at >= 0 ? output[at..] || '' : ''
            build_step_view(selected, text)
          end

          def command_plan_log_read(plan, limit)
            markers = Support.lookup(plan, :steps).flat_map do |step|
              [Support.lookup(step, :startMarker), Support.lookup(step, :endMarker)]
            end
            init = markers.map { |mark| "marks[\"#{mark}\"]=1" }.join('; ')
            "BEGIN { #{init} }\n$0 in marks { marker=$0; text=\"\"; cut=0; next }\n" \
              "{ text=text $0 \"\\n\"; if(length(text)>#{limit}) " \
              "{ text=substr(text,length(text)-#{limit}+1); cut=1 } }\n" \
              "END { if(marker!=\"\") { print marker; if(cut) print \"#{TRUNCATED}\"; printf \"%s\",text } }"
          end

          private

          def build_step_view(selected, text)
            res = { command: selected ? selected[:command] : '', output: text.sub("#{TRUNCATED}\n", ''),
                    complete: !text.start_with?(TRUNCATED) }
            res[:stepKey] = selected[:startMarker] if selected
            res
          end
        end
      end
    end
  end
end
