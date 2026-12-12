# frozen_string_literal: true

require_relative 'reader'

module Molecule
  module Providers
    module Transcripts
      # Combine adjacent assistant fragments, preserving per-turn model and file metadata.
      class Conversation < Reader
        PLATFORM = /\A\[(auto-continue|project-context)\]/
        ELIDED = /\A\[elided \d+ chars; the file is on disk\]\z/

        def initialize
          super('molecule-ide', 'Molecule IDE')
        end

        private

        def invalid(_name) = 'Not a Molecule IDE conversation: expected { messages: [...] } with tool calls.'

        def parse(text)
          data = json(text)
          data = { messages: data } if data.is_a?(Array)
          return unless data.is_a?(Hash) && valid_messages?(data[:messages])

          data if recognized?(data)
        end

        def recognized?(data)
          data.key?(:projectId) || data.key?(:aiContext) || data[:messages].any? { |msg| platform?(msg) }
        end

        def valid_messages?(messages)
          messages.is_a?(Array) && messages.any? &&
            messages.all? { |message| message.is_a?(Hash) && message[:role].is_a?(String) }
        end

        def platform?(message)
          message[:blocks].is_a?(Array) || objects(message[:toolCalls]).any? { |call| call[:name] && call[:input] }
        end

        def build(data)
          turns = []
          messages = data[:messages]
          messages.each { |msg| add_message(turns, msg) }
          turns.reject! { |item| item[:text].empty? && item[:files].empty? }
          models = assistant_models(messages)
          session(turns, model: models.one? ? models.first : nil,
                         startedAt: data[:createdAt] || messages.first[:timestamp])
        end

        def assistant_models(messages)
          messages.filter_map { |msg| msg[:model] if msg[:role] == 'assistant' }.uniq
        end

        def add_message(turns, message)
          text = clean(message[:content])
          if message[:role] == 'user'
            return if message[:hidden] || text.empty? || PLATFORM.match?(text)

            turns << turn('user', text, timestamp: message[:timestamp])
          elsif message[:role] == 'assistant'
            reply(turns, message, text)
          end
        end

        def reply(turns, message, text)
          turns << turn('assistant', '', timestamp: message[:timestamp]) unless turns.last&.dig(:role) == 'assistant'
          item = turns.last
          item[:model] ||= message[:model] if message[:model]
          item[:text] = [item[:text], text].reject(&:empty?).join("\n\n")
          add_files(item, message)
        end

        def add_files(item, message)
          objects(message[:toolCalls]).each { |call| item[:files].concat(writes(call)) }
        end

        def writes(call)
          input = call[:input]
          return [] unless input.is_a?(Hash) && !clean(input[:path]).empty?

          case call[:name]
          when 'write_file' then create_file(input[:path], input[:content])
          when 'edit_file' then edits(input)
          else []
          end
        end

        def create_file(path, content)
          return [] unless content.is_a?(String)

          complete = !ELIDED.match?(content)
          [Reader.write(path, 'create', complete ? content : '', complete: complete)]
        end

        def edits(input)
          changes = input[:replacements].is_a?(Array) ? objects(input[:replacements]) : [input]
          changes.filter_map do |change|
            text = change[:new_string]
            Reader.write(input[:path], 'edit', text) if text.is_a?(String)
          end
        end
      end
    end
  end
end
