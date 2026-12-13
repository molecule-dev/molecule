# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # VS Code export with inline references, groups of edits and system-initiated continuations.
      class Copilot < Reader
        def initialize
          super('copilot-chat', 'GitHub Copilot Chat')
        end

        private

        def invalid(name)
          "Not a GitHub Copilot Chat transcript#{file(name)}: expected the chat.json VS Code's \"Export Chat…\" saves."
        end

        def parse(text)
          data = json(text)
          return unless data.is_a?(Hash) && data[:responderUsername].is_a?(String)

          rows = data[:requests]
          data if rows.is_a?(Array) && rows.all? { |row| request?(row) }
        end

        def request?(row)
          row.is_a?(Hash) && [String, Hash, Array].any? { |type| row[:message].is_a?(type) } &&
            (row[:response].nil? || row[:response].is_a?(Array))
        end

        def build(data)
          turns = []
          data[:requests].each { |req| consume(turns, req) unless req[:hiddenFromTranscript] }
          name = data[:responderUsername]
          harness = /copilot/i.match?(name) ? label : "VS Code Chat (#{name})"
          session(turns, harness: harness, startedAt: turns.first&.dig(:timestamp),
                         model: unique_model(turns))
        end

        def prompt(message)
          clean(message.is_a?(Hash) ? message[:text] : message)
        end

        def render_parts(parts, files) = objects(parts).map { |part| render(part, files) }.join.strip

        def consume(turns, req)
          text = prompt(req[:message])
          time = timestamp(req[:timestamp])
          turns << turn('user', text, timestamp: time) unless text.empty? || req[:isSystemInitiated]
          files = []
          reply = render_parts(req[:response], files)
          return if reply.empty? && files.empty?

          respond(turns, reply, files, time, req[:modelId])
        end

        def respond(turns, reply, files, time, model)
          if turns.last&.dig(:role) == 'assistant'
            add_text(turns.last, reply)
            turns.last[:files].concat(files)
          else
            turns << turn('assistant', reply, timestamp: time, model: model, files: files)
          end
        end

        def path_of(uri)
          uri = uri[:uri] while uri.is_a?(Hash) && uri[:uri]
          uri.is_a?(Hash) ? uri[:fsPath] || uri[:path] || '' : ''
        end

        def render(part, files)
          return part[:value] if !part.key?(:kind) && part[:value].is_a?(String)
          return reference(part) if part[:kind] == 'inlineReference'

          record(files, part) if part[:kind] == 'textEditGroup'
          nil
        end

        def reference(part)
          name = part[:name] || path_of(part[:inlineReference]).split('/', -1).last
          "`#{name}`" unless name.to_s.empty?
        end

        def insertions(groups)
          edits = groups.grep(Array).flatten(1).grep(Hash)
          edits.map { |e| e[:text] }.grep(String).reject(&:empty?)
        end

        def record(files, part)
          path = path_of(part[:uri])
          return if path.empty? || !part[:edits].is_a?(Array)

          inserted = insertions(part[:edits])
          files << Reader.write(path, 'edit', inserted.join("\n")) unless inserted.empty?
        end
      end
    end
  end
end
