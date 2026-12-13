# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # An edit is attributable only when the history includes an application receipt.
      module AiderEdits
        private

        def writes(text, paths)
          rows = lines(text)
          blocks = edits(rows)
          paths.flat_map do |path|
            own = blocks.select { |name,| name == path || name.end_with?("/#{path}") || path.end_with?("/#{name}") }
            next [whole(rows, path)] if own.empty?

            own.map { |_, kind, content| Reader.write(path, kind, content) }
          end
        end

        def whole(rows, path)
          rows.each_cons(2).with_index do |(title, line), index|
            next unless title.strip == path && (fence = line.strip[/\A`{3,}/])

            body = rows.drop(index + 2).take_while { |row| row.strip != fence }
            return Reader.write(path, 'create', body.join("\n"))
          end
          Reader.write(path, 'edit', '', complete: false)
        end

        def edits(rows)
          blocks = []
          stream = rows.each_with_index
          loop do
            line, index = stream.next
            next unless line.strip == '<<<<<<< SEARCH'

            path = title(rows, index)
            edit = replacement(stream)
            blocks << [path, *edit] unless path.empty?
          end
          blocks
        end

        def replacement(stream)
          search = consume_until(stream, '=======')
          [search.strip.empty? ? 'create' : 'edit', consume_until(stream, '>>>>>>> REPLACE')]
        end

        def consume_until(stream, marker)
          result = []
          loop do
            row = stream.next.first
            break if row.strip == marker

            result << row
          end
          result.join("\n")
        end

        def title(rows, index)
          preceding = rows[[index - 3, 0].max...index]
          title = preceding.reverse.map(&:strip).find { |v| !v.empty? && !v.start_with?('```') }
          title.to_s.gsub(/\A[*`#\s]+|[*`:\s]+\z/, '')
        end
      end

      # Aider uses Markdown hard breaks to distinguish prompts and console output.
      class Aider < Reader
        include AiderEdits

        START = /\A# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*\z/

        def initialize
          super('aider', 'Aider')
        end

        private

        def invalid(name)
          "Not an Aider transcript#{file(name)}: expected a .aider.chat.history.md file."
        end

        def parse(text)
          rows = lines(text).drop_while { |line| !START.match?(line) }
          rows.slice_before(START).to_a unless rows.empty?
        end

        def build(groups)
          start = START.match(groups.first.first).captures.join('T')
          models = []
          turns = groups.flat_map { |rows| segment(rows.drop(1), models) }
          session(turns, startedAt: start, model: models.uniq.one? ? models.first : nil)
        end

        def classify(line)
          return ['user', Regexp.last_match(1)] if /\A#### (.*?) {2}\z/ =~ line
          return ['tool', Regexp.last_match(1).to_s] if /\A>(?: (.*?))? {2}\z/ =~ line

          ['assistant', line]
        end

        def segment(rows, models)
          turns = []
          applied = {}
          rows.map { |line| classify(line) }.chunk(&:first).each do |role, block|
            body = block.map(&:last)
            next tools(body, models, applied[turns.size]) if role == 'tool'

            message(turns, role, body.join("\n").strip, models.last, applied)
          end
          finish(turns, applied)
        end

        def tools(body, models, paths)
          body.each do |line|
            models << Regexp.last_match(1) if /\A(?:Main model|Model): (\S+) with / =~ line
            paths << Regexp.last_match(1).strip if paths && /\AApplied edit to (.+)/ =~ line
          end
        end

        def command?(text) = text == '<blank>' || text.start_with?('/')

        def message(turns, role, text, model, applied)
          return if text.empty?
          return if role == 'user' && command?(text)
          return add_text(turns.last, text) if role == 'assistant' && applied.key?(turns.size)

          return turns << turn(role, text) if role == 'user'

          turns << turn(role, text, model: model)
          applied[turns.size] = []
        end

        def finish(turns, applied)
          applied.each do |key, paths|
            item = turns[key - 1]
            item[:files] = writes(item[:text], paths) unless paths.empty?
          end
          turns
        end
      end
    end
  end
end
