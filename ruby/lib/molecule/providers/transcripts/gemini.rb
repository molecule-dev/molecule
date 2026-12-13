# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Checkpoints store role/parts histories. JSONL sessions replay updates and rewinds by ID.
      module GeminiRecords
        private

        def parse(text)
          text = text.strip
          whole = json(text)
          return replay(text) if !whole && log?(text)

          history = whole.is_a?(Hash) ? whole[:history] : whole
          return checkpoint(history) if history?(history)

          whole if header?(whole) && whole[:messages].is_a?(Array)
        end

        def log?(text) = header?(json(text.lines.first.to_s))

        def header?(data)
          data.is_a?(Hash) && data[:sessionId].is_a?(String) && data[:projectHash].is_a?(String)
        end

        def history?(data)
          data.is_a?(Array) && data.all? { |row| history_row?(row) } && data.any? { |row| row[:role] == 'model' }
        end

        def history_row?(row)
          row.is_a?(Hash) && %w[user model].include?(row[:role]) && row[:parts].is_a?(Array)
        end

        def checkpoint(rows)
          { messages: checkpoint_messages(rows) }
        end

        def checkpoint_messages(rows)
          skip = false
          rows.filter_map do |row|
            entry = checkpoint_entry(row)
            user = entry[:type] == 'user'
            entry = nil if !user && skip && entry[:toolCalls].empty?
            skip = user && injected?(entry[:content])
            entry
          end
        end

        def checkpoint_entry(row)
          content = part_text(row[:parts])
          return { type: 'user', content: content } if row[:role] == 'user'

          calls = objects(row[:parts]).filter_map { |part| part[:functionCall] }
          { type: 'gemini', content: content, toolCalls: calls.map { |call| call.merge(status: 'success') } }
        end

        def replay(text)
          meta = {}
          messages = {}
          text.each_line do |line|
            row = json(line)
            replay_record(meta, messages, row) if row.is_a?(Hash)
          end
          meta.merge(messages: messages.values)
        end

        def replay_record(meta, messages, row)
          rewind = row[:$rewindTo]
          if rewind.is_a?(String)
            keys = messages.keys
            keys.drop(keys.index(rewind) || 0).each { |key| messages.delete(key) }
          elsif row[:id].is_a?(String)
            messages[row[:id]] = row
          else
            change_meta(meta, messages, row)
          end
        end

        def change_meta(meta, messages, row)
          replacing = row[:$set].is_a?(Hash)
          return unless replacing || header?(row)

          update = replacing ? row[:$set] : row
          meta.merge!(update)
          messages.clear if replacing && update[:messages].is_a?(Array)
          insert(messages, update[:messages])
        end

        def insert(messages, rows)
          objects(rows).each { |entry| messages[entry[:id]] = entry if entry[:id].is_a?(String) }
        end
      end

      # Only successful file writes contribute content. Thought and platform records stay private.
      class Gemini < Reader
        include GeminiRecords

        def initialize
          super('gemini-cli', 'Gemini CLI')
        end

        private

        def invalid(name)
          "Not a Gemini CLI transcript#{file(name)}: expected a session .jsonl/.json or a /chat save checkpoint."
        end

        def part_text(value)
          parts = value.is_a?(Array) ? value : [value]
          parts.filter_map do |item|
            next item if item.is_a?(String)

            item[:text] if item.is_a?(Hash) && item[:thought] != true && item[:text].is_a?(String)
          end.join.strip
        end

        def injected?(text) = text.start_with?('/', '?', '<session_context>', '<hook_context>')

        def build(data)
          turns = []
          objects(data[:messages]).each { |msg| add_record(turns, msg) }
          models = turns.filter_map { |item| item[:model] }.uniq
          start = data[:startTime] if data[:startTime].is_a?(String)
          session(turns, startedAt: start, model: models.one? ? models.first : nil)
        end

        def add_record(turns, msg)
          text = part_text(msg[:displayContent] || msg[:content])
          time = msg[:timestamp] if msg[:timestamp].is_a?(String)
          case msg[:type]
          when 'user'
            turns << turn('user', text, timestamp: time) unless text.empty? || injected?(text)
          when 'gemini'
            assistant(turns, msg, text, time)
          end
        end

        def assistant(turns, msg, text, time)
          turns << turn('assistant', '', timestamp: time) unless turns.last&.dig(:role) == 'assistant'
          item = turns.last
          item[:model] ||= msg[:model] if msg[:model].is_a?(String)
          add_text(item, text)
          item[:files].concat(writes(msg))
        end

        def writes(msg) = objects(msg[:toolCalls]).filter_map { |call| written(call) }

        def written(call)
          args = call[:args]
          return unless call[:status] == 'success' && args.is_a?(Hash)
          return if clean(args[:file_path]).empty?

          kind, key = { 'write_file' => ['create', :content], 'replace' => ['edit', :new_string] }[call[:name]]
          Reader.write(args[:file_path], kind, args[key]) if kind && args[key].is_a?(String)
        end
      end
    end
  end
end
