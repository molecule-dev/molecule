# frozen_string_literal: true

require_relative 'opencode'

module Molecule
  module Providers
    module Transcripts
      # Markdown exports interleave activity blocks and dialogue.
      module CodexMarkdown
        ROLE = /\A## (User|Assistant|Activity)\s*\z/
        FILE = /\A(Add|Update(?: \{[^}]*\})?): (.+)\z/
        BOUNDARY = /\A(?:Add: .|(?:Update|Delete)(?: \{[^}]*\})?: |file changes: )/

        private

        def markdown?(rows)
          /\A# Codex conversation\s*\z/.match?(rows.first) && rows.any? do |row|
            /\A## (User|Assistant)\s*\z/.match?(row)
          end
        end

        def markdown(rows)
          turns = []
          current = nil
          sections(rows).each do |title, *body|
            if ROLE.match(title)[1] == 'User'
              current = prompt(turns, body)
            else
              section(current ||= new_reply(turns), title, body)
            end
          end
          session(visible(turns))
        end

        def sections(rows) = rows.drop_while { |row| !ROLE.match?(row) }.slice_before(ROLE)

        def visible(turns)
          turns.reject { |t| t[:text].empty? && t[:files].empty? }
        end

        def prompt(turns, body)
          text = body.join("\n").strip
          turns << turn('user', text) unless text.empty?
          nil
        end

        def new_reply(turns)
          turns << turn('assistant', '')
          turns.last
        end

        def section(current, title, body)
          return add_text(current, body.join("\n").strip) if title.strip == '## Assistant'

          rows = body.map { |line| line.delete_prefix('    ') }
          rows.slice_before(BOUNDARY).each do |heading, *content|
            match = FILE.match(heading)
            current[:files] << activity(match, content) if match
          end
        end

        def activity(match, content)
          create = match[1] == 'Add'
          content = content.grep(/\A\+(?!\+\+)/).map { |line| line[1..] } unless create
          content.map!(&:rstrip)
          content.pop while content.last == ''
          Reader.write(match[2].strip, create ? 'create' : 'edit', content.join("\n"))
        end
      end

      # Extract dialogue and patches from recorded JSONL events without executing their contents.
      module Rollout
        include OpenCodeFiles

        INJECTED = %r{\A\s*<([a-z_][a-z0-9_]*)\b[^>]*>.*</\1>\s*\z}im
        PATCH = /\*\*\* Begin Patch.*?\*\*\* End Patch/m
        QUOTED = /"(?:[^"\\]|\\.)*?\*\*\* Begin Patch(?:[^"\\]|\\.)*?"/

        private

        def rollout(events)
          turns = []
          models = []
          meta = {}
          events.each { |event| record(turns, models, meta, event) }
          session(turns, **meta, model: models.uniq.one? ? models.first : nil)
        end

        def record(turns, models, meta, event)
          data = event[:payload] || {}
          case event[:type]
          when 'session_meta'
            meta.merge!(harnessVersion: data[:cli_version], startedAt: data[:timestamp] || event[:timestamp])
          when 'turn_context'
            models << data[:model] if data[:model]
          when 'response_item'
            response(turns, data, timestamp: event[:timestamp], model: models.last)
          end
        end

        def response(turns, data, **info)
          return message(turns, data, **info) if data[:type] == 'message'
          return unless data[:type].to_s.end_with?('call')

          files = patches(data[:input] || data[:arguments] || '')
          reply(turns, info)[:files].concat(files) unless files.empty?
        end

        def patches(input)
          quoted = input.scan(QUOTED).flat_map { |raw| json(raw).to_s.scan(PATCH) }
          list = quoted.empty? ? input.scan(PATCH) : quoted
          list.flat_map { |text| patch(text.gsub(/^\*\*\* Move to:.*$/, '')) }
        end

        def reply(turns, info)
          turns << turn('assistant', '', **info) unless turns.last&.dig(:role) == 'assistant'
          turns.last
        end

        def message(turns, data, **info)
          parts = objects(data[:content])
          case data[:role]
          when 'user'
            typed = parts.select { |part| typed?(part) }
            turns << turn('user', prose(typed), timestamp: info[:timestamp]) unless typed.empty?
          when 'assistant'
            text = output_text(parts)
            add_text(reply(turns, info), text) unless text.empty?
          end
        end

        def output_text(parts) = prose(parts.select { |part| part[:type] == 'output_text' })

        def typed?(part)
          part[:type] == 'input_text' && !part[:text].to_s.empty? && !INJECTED.match?(part[:text])
        end

        def prose(parts) = parts.map { |part| clean(part[:text]) }.reject(&:empty?).join("\n\n")
      end

      # Codex CLI accepts both Markdown exports and raw session rollouts.
      class Codex < Reader
        include CodexMarkdown
        include Rollout

        def initialize
          super('codex', 'Codex CLI')
        end

        private

        def invalid(name)
          "Not a Codex CLI transcript#{file(name)}: expected a rollout .jsonl or a Markdown export."
        end

        def parse(text)
          rows = lines(text).drop_while { |line| line.strip.empty? }
          return if rows.empty?
          return rows if markdown?(rows)

          head = json(rows.first)
          rows.filter_map { |row| json(row) }.grep(Hash) if head.is_a?(Hash) && head[:type] == 'session_meta'
        end

        def build(data) = data.first.is_a?(String) ? markdown(data) : rollout(data)
      end
    end
  end
end
