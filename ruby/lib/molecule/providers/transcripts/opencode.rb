# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Keep only additions from completed patches. Paths are metadata, never file inputs.
      module OpenCodeFiles
        private

        def patch(text)
          lines(text).slice_before(/\A\*\*\* /).filter_map do |heading, *body|
            match = /\A\*\*\* (Add|Update) File: (.+)\z/.match(heading)
            next unless match

            content = body.grep(/\A\+/).map { |line| line[1..] }.join("\n")
            Reader.write(match[2].strip, match[1] == 'Add' ? 'create' : 'edit', content)
          end
        end

        def writes(part)
          state = part[:state]
          return [] unless part[:type] == 'tool' && state.is_a?(Hash) && state[:status] == 'completed'

          input = state[:input]
          return [] unless input.is_a?(Hash)
          return patch(input[:patchText]) if part[:tool] == 'apply_patch' && input[:patchText].is_a?(String)

          direct(part[:tool], input)
        end

        def direct(tool, input)
          path = input[:filePath]
          kind, key = { 'write' => ['create', :content], 'edit' => ['edit', :newString] }[tool]
          return [] unless kind && path.is_a?(String) && !path.empty? && input[key].is_a?(String)

          [Reader.write(path, kind, input[key])]
        end
      end

      # OpenCode JSON exports separate model text from synthetic context and tool state.
      class OpenCode < Reader
        include OpenCodeFiles

        def initialize
          super('opencode', 'OpenCode')
        end

        private

        def invalid(name)
          "Not an OpenCode transcript#{file(name)}: expected the JSON `opencode export` prints."
        end

        def parse(text)
          data = json(text)
          return unless data.is_a?(Hash) && header?(data[:info])

          rows = data[:messages]
          data if rows.is_a?(Array) && rows.all? { |row| message?(row) }
        end

        def header?(info)
          info.is_a?(Hash) && info[:id].is_a?(String) && info[:time].is_a?(Hash) && info[:time][:created].is_a?(Numeric)
        end

        def message?(msg)
          msg.is_a?(Hash) && msg[:info].is_a?(Hash) && %w[user assistant].include?(msg[:info][:role]) &&
            msg[:parts].is_a?(Array)
        end

        def build(data)
          turns = []
          data[:messages].each { |msg| consume(turns, msg[:info], objects(msg[:parts])) }
          turns.reject! { |t| t[:text].empty? && t[:files].empty? }
          summarize(turns, data[:info])
        end

        def summarize(turns, info)
          version = info[:version] if info[:version].is_a?(String)
          session(turns, startedAt: timestamp(info.dig(:time, :created)), harnessVersion: version,
                         model: unique_model(turns))
        end

        def prose(parts)
          selected = parts.select { |p| p[:type] == 'text' && !p[:synthetic] && !p[:ignored] }
          selected.map { |p| clean(p[:text]) }.reject(&:empty?).join("\n\n")
        end

        def consume(turns, info, parts)
          time = timestamp(info.dig(:time, :created))
          text = prose(parts)
          if info[:role] == 'user'
            turns << turn('user', text, timestamp: time) unless text.empty?
          else
            start_reply(turns, info[:modelID], time)
            add_text(turns.last, text)
            turns.last[:files].concat(files(parts))
          end
        end

        def files(parts) = parts.flat_map { |part| writes(part) }

        def start_reply(turns, model, time)
          turns << turn('assistant', '', timestamp: time, model: model) unless turns.last&.dig(:role) == 'assistant'
        end
      end
    end
  end
end
