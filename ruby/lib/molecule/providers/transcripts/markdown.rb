# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Parse speaker markers while retaining the original line breaks inside a turn.
      class Dialogue < Reader
        private

        def dialogue(rows)
          turns = []
          rows.slice_before { |_, marker| marker }.each do |group|
            _, marker = group.shift
            next unless marker

            role, rest = marker
            append(turns, role, content([rest, *group.map(&:first)].compact))
          end
          turns
        end

        def content(body) = body.join("\n").strip
      end

      # Cursor's Markdown export includes a versioned header and a repeated divider.
      class Cursor < Dialogue
        HEADER = /\A_Exported on .+ from Cursor(?: \(([^)]+)\))?_\s*\z/
        SPEAKER = /\A\*\*(User|Cursor)\*\*\s*\z/

        def initialize
          super('cursor', 'Cursor')
        end

        private

        def invalid(name)
          %(Not a Cursor transcript#{file(name)}: expected a Cursor "Export Chat" Markdown file.)
        end

        def parse(text)
          rows = lines(text)
          visible = rows.reject { |line| line.strip.empty? }
          return unless visible.length > 2 && visible.first.start_with?('# ') && visible[1].match?(HEADER)
          return unless visible.any? { |line| line.match?(SPEAKER) }

          [rows, visible[1][HEADER, 1]]
        end

        def build(data)
          rows, version = data
          pairs = rows.map do |line|
            name = line[SPEAKER, 1]
            [line, name && [name == 'User' ? 'user' : 'assistant']]
          end
          session(dialogue(pairs), harnessVersion: version)
        end

        def content(body)
          body.pop while body.last&.strip == ''
          body.pop if body.last&.strip == '---'
          super
        end
      end

      # The first marker determines the dialogue style. Ignore markers in fenced examples.
      class MarkdownChat < Dialogue
        USERS = %w[user human you me].freeze
        ASSISTANTS = %w[assistant ai bot model agent claude chatgpt gpt gemini copilot cursor].freeze
        NAMES = (USERS + ASSISTANTS).join('|').freeze
        STYLES = [/\A\#{1,4}\s+(#{NAMES})\s*:?\s*\z/i,
                  /\A\*\*(#{NAMES})(?::\*\*|\*\*:?)\s*(.*)\z/i,
                  /\A(#{NAMES}):\s*(.*)\z/i].freeze

        def initialize
          super('markdown-chat', 'Markdown chat')
        end

        private

        def invalid(name)
          "Not a Markdown chat#{file(name)}: expected User and Assistant speaker markers " \
            '(`## User`, `**User:**` or `User:`).'
        end

        def parse(text)
          style = nil
          rows = fenced_lines(text).map do |line, fenced|
            next [line, nil] if fenced

            style ||= STYLES.find { |pattern| line.match?(pattern) }
            [line, marker(style&.match(line))]
          end
          rows if both?(rows)
        end

        def both?(rows)
          rows.filter_map { |_, entry| entry&.first }.uniq.size == 2
        end

        def marker(match)
          return unless match

          [USERS.include?(match[1].downcase) ? 'user' : 'assistant', match[2].to_s.strip]
        end

        def fenced_lines(text)
          fence = nil
          lines(text).map do |line|
            boundary = line[/\A\s*(`{3,}|~{3,})/, 1]&.slice(0)
            inside = fence || boundary
            fence = next_fence(fence, boundary)
            [line, inside]
          end
        end

        def next_fence(fence, boundary)
          return boundary unless fence

          fence unless boundary == fence
        end

        def build(rows)
          turns = dialogue(rows)
          turns.each { |item| item[:text] = item[:text].sub(/\n+-{3,}\s*\z/, '').strip }
          session(turns)
        end
      end
    end
  end
end
