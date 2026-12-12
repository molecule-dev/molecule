# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Trace the active branch back to its root, tolerating cycles and incomplete final lines.
      module PiRecords
        private

        def parse(text)
          first, *rest = text.lines
          header = json(first.to_s)
          return unless header.is_a?(Hash) && header[:type] == 'session' && valid_header?(header)

          [header, rest.filter_map { |line| json(line) }.grep(Hash)]
        end

        def valid_header?(header)
          return false unless header[:id].is_a?(String) && header[:cwd].is_a?(String)

          !header.key?(:version) || (header[:version].is_a?(Numeric) && header[:version].between?(1, 3))
        end

        def conversation(rows)
          entries = rows.select { |r| r[:id].is_a?(String) }
          return stream(rows) if entries.empty?

          branch(entries).filter_map do |r|
            [r[:message], r[:timestamp]] if r[:type] == 'message' && r[:message].is_a?(Hash)
          end
        end

        def stream(rows)
          rows.filter_map do |row|
            msg = row[:message]
            [msg, timestamp(msg[:timestamp])] if row[:type] == 'message_end' && msg.is_a?(Hash)
          end
        end

        def branch(entries)
          by_id = entries.to_h { |row| [row[:id], row] }
          current = entries.last
          result = []
          while current && by_id.delete(current[:id])
            result << current
            current = by_id[current[:parentId]]
          end
          result.reverse
        end

        def successes(rows, messages)
          calls = rows.select { |row| row[:type] == 'tool_execution_end' && row[:isError] == false }
          results = messages.map(&:first).select { |msg| msg[:role] == 'toolResult' && msg[:isError] != true }
          (calls + results).to_set { |item| item[:toolCallId] }
        end
      end

      # Pi session files and event streams use different timestamp and result envelopes.
      class Pi < Reader
        include PiRecords

        def initialize
          super('pi', 'Pi')
        end

        private

        def invalid(name)
          "Not a Pi transcript#{file(name)}: expected a Pi session .jsonl whose first line is " \
            '{"type":"session",…}.'
        end

        def build(data)
          header, rows = data
          messages = conversation(rows)
          succeeded = successes(rows, messages)
          turns = []
          messages.each { |msg, at| consume(turns, msg, at, succeeded) }
          turns.reject! { |t| t[:text].empty? && t[:files].empty? }
          summarize(turns, header)
        end

        def summarize(turns, header)
          models = turns.filter_map { |t| t[:model] }.uniq
          session(turns, startedAt: header[:timestamp], model: models.one? ? models.first : nil)
        end

        def consume(turns, msg, at, succeeded)
          content = msg[:content]
          text = prose(content)
          if msg[:role] == 'user'
            turns << turn('user', text, timestamp: at) unless text.empty?
          elsif msg[:role] == 'assistant'
            assistant(turns, msg, at)
            add_text(turns.last, text)
            turns.last[:files].concat(files(content, succeeded))
          end
        end

        def assistant(turns, msg, at)
          return if turns.last&.dig(:role) == 'assistant'

          turns << turn('assistant', '', timestamp: at, model: msg[:model])
        end

        def prose(content)
          return content.strip if content.is_a?(String)

          parts = objects(content).select { |b| b[:type] == 'text' }
          parts.map { |b| clean(b[:text]) }.reject(&:empty?).join("\n\n")
        end

        def files(content, succeeded)
          calls = objects(content).select { |b| b[:type] == 'toolCall' && succeeded.include?(b[:id]) }
          calls.flat_map { |call| writes(call[:name], call[:arguments] || {}) }
        end

        def writes(name, args)
          path = args[:path]
          return [] unless path.is_a?(String) && !path.empty?
          return [Reader.write(path, 'create', args[:content])] if name == 'write' && args[:content].is_a?(String)
          return [] unless name == 'edit'

          edits(args).map { |text| Reader.write(path, 'edit', text) }
        end

        def edits(args)
          rows = args[:edits]
          if rows.is_a?(String)
            rows = json(rows)
            return [] unless rows
          end
          list = objects(rows.is_a?(Array) ? rows : [rows])
          list << args if args[:oldText].is_a?(String)
          list.map { |e| e[:newText] }.grep(String)
        end
      end
    end
  end
end
