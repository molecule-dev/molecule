# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Reassemble wrapped prose, lists and numbered edits in plain terminal exports.
      module Terminal
        BOUNDARY = /\A(?:[❯>●⏺]|✻ )/
        TOOL = /\A([A-Z][A-Za-z]*)\((.*)\)\s*\z/
        MORE = /…\s*\+?\d+ lines?|ctrl\+o to expand/

        private

        def terminal?(text)
          /^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v\d/.match?(text[0, 600]) ||
            (/^[❯>] \S/.match?(text) && /^[●⏺] \S/.match?(text))
        end

        def terminal(rows)
          version = rows.take(8).join("\n")[/Claude Code v([\d.]+)/, 1]
          model = model_name(rows)
          turns = []
          rows.slice_before(BOUNDARY).each { |head, *body| block(turns, head, body, model) }
          session(visible(turns), model: model, harnessVersion: version)
        end

        def model_name(rows)
          row = rows.take(6).find { |line| line.include?(' · ') && !line.include?('Claude Code v') }
          name = row.to_s.sub(/\A[\s▐▛█▜▝▘▀▄▌▗▖]+/, '').split(' · ').first.to_s.strip
          name unless name.empty?
        end

        def block(turns, head, body, model)
          return unless head.start_with?('❯', '>', '●', '⏺')

          first = head[1..].delete_prefix(' ')
          return prompt(turns, first, body) if head.start_with?('❯', '>')

          turns << turn('assistant', '', model: model) unless turns.last&.dig(:role) == 'assistant'
          answer(turns.last, first, body)
        end

        def prompt(turns, first, body)
          rest = body.take_while { |line| !line.strip.empty? }
          turns << turn('user', unwrap(first, rest).gsub("\n\n", ' ').strip)
        end

        def answer(item, first, body)
          call = TOOL.match(first)
          return add_text(item, unwrap(first, body)) unless call
          return unless %w[Write Update Edit MultiEdit].include?(call[1])

          item[:files] << write(call, body)
        end

        def write(call, body)
          kind = call[1] == 'Write' ? 'create' : 'edit'
          text = numbered(body, kind)
          complete = body.grep(MORE).empty? && !text.empty?
          Reader.write(call[2].strip, kind, text.join("\n"), complete: complete)
        end

        def numbered(body, kind)
          output = []
          kept = false
          body.grep_v(MORE).grep_v(/\A\s*⎿/).each do |line|
            if (match = /\A\s{2,}\d+ ?(.*)\z/.match(line))
              kept = numbered_line?(output, kind, match[1].rstrip)
            elsif kept
              output[-1] += line.strip
            end
          end
          output
        end

        def numbered_line?(output, kind, text)
          return false if text.include?('No newline at end of file')
          return false if kind == 'edit' && !text.start_with?('+')

          output << (kind == 'edit' ? text[1..] : text)
          true
        end

        def unwrap(first, body)
          rows = [first, *body.map { |line| line.delete_prefix('  ') }]
          paragraphs = []
          mode = nil
          rows.each do |raw|
            line = raw.rstrip
            mode = continue_line(paragraphs, line, mode)
          end
          paragraphs.join("\n\n")
        end

        def continue_line(paragraphs, line, mode)
          return if line.empty?

          item = /\A(?:[-*•]|\d+\.) /.match?(line)
          list = item || (mode == :list && /\A\s+\S/.match?(line))
          current = list ? :list : :prose
          if current == mode
            paragraphs[-1] += (item ? "\n" : ' ') + line.strip
          else
            paragraphs << line.strip
          end
          current
        end
      end
    end
  end
end
