# frozen_string_literal: true

require_relative 'terminal'

module Molecule
  module Providers
    module Transcripts
      # Offline text and JSONL parser. No client, model calls or evaluation of logged tools.
      class Claude < Reader
        include Terminal

        INJECTED = /\A\s*<(?:command-(?:name|message|args)|local-command-(?:stdout|stderr|caveat)|
                      system-reminder|bash-(?:input|stdout|stderr))>/x

        def initialize
          super('claude-code', 'Claude Code')
        end

        private

        def invalid(name)
          "Not a Claude Code transcript#{file(name)}: expected a session .jsonl or a /export text."
        end

        def parse(text)
          rows = lines(text)
          return rows.filter_map { |line| json(line) }.grep(Hash) if log?(rows)

          rows if terminal?(text)
        end

        def log?(rows)
          rows.reject { |row| row.strip.empty? }.take(21).each do |row|
            data = json(row)
            return false unless data.is_a?(Hash)
            return true if record?(data)
          end
          false
        end

        def record?(data)
          %w[user assistant].include?(data[:type]) && data[:message] && (data[:sessionId] || data[:uuid])
        end

        def build(rows)
          return terminal(rows) if rows.first.is_a?(String)

          turns = []
          models = []
          active = rows.select { |row| active?(row) }
          active.each { |row| consume(turns, models, row) }
          summary(turns, models, active)
        end

        def summary(turns, models, active)
          version = active.filter_map { |row| row[:version] }.first
          start = active.filter_map { |row| row[:timestamp] }.first
          session(visible(turns), harnessVersion: version, startedAt: start,
                                  model: models.uniq.one? ? models.first : nil)
        end

        def active?(row) = %w[user assistant].include?(row[:type]) && !row[:isSidechain] && !row[:isMeta]

        def visible(turns)
          turns.reject { |turn| turn[:role] != 'user' && turn[:text].empty? && turn[:files].empty? }
        end

        def consume(turns, models, row)
          msg = row[:message] || {}
          blocks, texts = parts(msg[:content])
          return user(turns, texts, row[:timestamp]) if row[:type] == 'user'

          item = assistant(turns, row[:timestamp], models, msg[:model])
          texts.each { |text| add_text(item, text.strip) }
          attach_files(item, blocks)
        end

        def attach_files(item, blocks)
          blocks.each { |b| item[:files].concat(files(b)) if b[:type] == 'tool_use' }
        end

        def parts(content)
          blocks = content.is_a?(String) ? [{ type: 'text', text: content }] : objects(content)
          texts = blocks.select { |b| b[:type] == 'text' }.map { |b| b[:text] }.grep(String)
          [blocks, texts]
        end

        def user(turns, texts, time)
          typed = texts.grep_v(INJECTED)
          turns << turn('user', typed.join("\n\n").strip, timestamp: time) unless typed.empty?
        end

        def assistant(turns, time, models, model)
          turns << turn('assistant', '', timestamp: time) unless turns.last&.dig(:role) == 'assistant'
          if model && !model.start_with?('<')
            turns.last[:model] ||= model
            models << model
          end
          turns.last
        end

        def file_path(input) = input[:file_path] || input[:path]

        def files(block)
          input = block[:input] || {}
          path = file_path(input)
          return [] unless path.is_a?(String) && !path.empty?
          if block[:name] == 'Write' && input[:content].is_a?(String)
            return [Reader.write(path, 'create',
                                 input[:content])]
          end

          edits(block[:name], input).map { |text| Reader.write(path, 'edit', text) }
        end

        def edits(name, input)
          return [input[:new_string]].grep(String) if name == 'Edit'
          return [] unless name == 'MultiEdit'

          objects(input[:edits]).map { |edit| edit[:new_string] }.grep(String)
        end
      end
    end
  end
end
