# frozen_string_literal: true

require_relative 'claude'
require_relative 'codex'
require_relative 'conversation'
require_relative 'gemini'
require_relative 'cline'
require_relative 'pi'
require_relative 'copilot'
require_relative 'markdown'
require_relative 'aider'

module Molecule
  module Providers
    module Transcripts
      # More specific signatures must precede generic Markdown chat.
      class Autodetect < Reader
        READERS = [Claude, Codex, Conversation, Gemini, Cline, OpenCode, Pi, Copilot, Cursor, Aider,
                   MarkdownChat].freeze

        def initialize(readers = READERS.map(&:new))
          @readers = readers.dup.freeze
          super('autodetect', readers.map(&:label).join(', '))
        end

        def detect?(input) = !pick(input).nil?
        alias detect detect?

        def read(input)
          reader = pick(input)
          return reader.read(input) if reader

          name = input[:fileName] || 'this file'
          raise ArgumentError, "No transcript reader recognizes #{name}. Readers tried: #{label}."
        end

        private

        def pick(input) = @readers.find { |reader| reader.detect(input) }
      end

      FACTORIES = [*Autodetect::READERS, Autodetect].to_h do |klass|
        ["agent-transcript-#{klass.new.format}", [:'agent-transcript', -> { klass.new }]]
      end.freeze
    end
  end
end
