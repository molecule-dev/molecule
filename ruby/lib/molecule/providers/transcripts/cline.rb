# frozen_string_literal: true

require_relative 'opencode'

module Molecule
  module Providers
    module Transcripts
      # Cline and Roo Code use two related diff formats and may repeat the same edit on approval.
      module ClineEdits
        include OpenCodeFiles

        SEARCH = /\A(?:-{7,}|<{7}) SEARCH\z/
        REPLACE = /\A(?:\+{7,}|>{7}) REPLACE\z/

        private

        def changes(text)
          tool = json(text)
          return [] unless tool.is_a?(Hash) && %w[editedExistingFile appliedDiff newFileCreated].include?(tool[:tool])
          return [] unless tool[:path].is_a?(String) && !tool[:path].empty?

          extract(tool, tool[:path], tool[:content])
        end

        def extract(tool, path, content)
          full = Reader.write(path, 'create', content) if content.is_a?(String)
          return [full] if full && tool[:tool] == 'newFileCreated'

          writes = replacements(tool[:diff].to_s, path)
          return writes unless writes.empty?

          [full || Reader.write(path, 'edit', '', complete: false)]
        end

        def replacements(diff, path)
          rows = lines(diff)
          if rows.any? { |row| SEARCH.match?(row.strip) }
            rows.slice_before { |row| SEARCH.match?(row.strip) }.filter_map { |block| replacement(block, path) }
          elsif rows.grep(/\A\*\*\* Begin Patch/).any?
            patch(diff).map { |file| file.merge(path: path) }
          else
            []
          end
        end

        def replacement(block, path)
          return unless SEARCH.match?(block.first.strip)

          search = block.drop(1).take_while { |line| line.strip != '=======' }
          body = block.drop(search.size + 2)
          ending = replace_index(body)
          return unless ending

          Reader.write(path, kind(search), body.take(ending).join("\n"))
        end

        def replace_index(body) = body.index { |line| REPLACE.match?(line.strip) }

        def kind(search)
          prior = search.map(&:strip).grep_v(/\A(?::start_line:\d+|-{7})\z/).join
          prior.empty? ? 'create' : 'edit'
        end
      end

      # Read a local ui_messages export, omitting partial responses and tool chatter.
      class Cline < Reader
        include ClineEdits

        def initialize
          super('cline', 'Cline / Roo Code')
        end

        private

        def invalid(name)
          "Not a Cline / Roo Code transcript#{file(name)}: expected a task's ui_messages.json."
        end

        def parse(text)
          data = json(text)
          return unless data.is_a?(Array) && data.all? { |item| message?(item) }

          data if data.any? { |msg| %w[task text user_feedback].include?(msg[:say]) }
        end

        def message?(msg)
          msg.is_a?(Hash) && msg[:ts].is_a?(Numeric) && %w[ask say].include?(msg[:type])
        end

        def build(rows)
          cline = rows.any? { |row| row[:say] == 'task' }
          turns = read_messages(rows, cline)
          session(turns, harness: cline ? 'Cline' : 'Roo Code', startedAt: timestamp(rows.first[:ts]))
        end

        def opening(rows) = rows.find { |row| row[:type] == 'say' && row[:say] == 'text' }

        def read_messages(rows, cline)
          turns = []
          seen = Set.new
          active = rows.reject { |row| row[:partial] }
          first = opening(active) unless cline
          active.each { |row| consume(turns, seen, row, row.equal?(first)) }
          turns.reject! { |t| t[:text].empty? && t[:files].empty? }
          turns
        end

        def consume(turns, seen, row, first)
          text = clean(row[:text])
          time = timestamp(row[:ts])
          case first ? 'task' : row[row[:type].to_sym]
          when 'task', 'user_feedback'
            turns << turn('user', text, timestamp: time) unless text.empty?
          when 'text', 'completion_result' then reply(turns, time, text)
          when 'followup', 'plan_mode_respond' then reply(turns, time, question(text))
          when 'tool' then files(turns, time, seen, changes(text))
          end
        end

        def question(text)
          obj = json(text)
          return text unless obj.is_a?(Hash)

          [obj[:question], obj[:response], text].find { |v| v.is_a?(String) }.strip
        end

        def reply(turns, time, text)
          turns << turn('assistant', '', timestamp: time) unless turns.last&.dig(:role) == 'assistant'
          item = turns.last
          add_text(item, text) unless item[:text].end_with?(text)
          item
        end

        def files(turns, time, seen, writes)
          return if writes.empty?

          item = reply(turns, time, '')
          writes.each { |entry| item[:files] << entry if seen.add?(entry.values_at(:path, :kind, :text)) }
        end
      end
    end
  end
end
