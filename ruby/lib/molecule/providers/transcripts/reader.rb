# frozen_string_literal: true

require 'json'
require 'time'

module Molecule
  module Providers
    module Transcripts
      # Parsing never executes tool calls or opens paths named by a transcript.
      class Reader
        attr_reader :format, :label

        def initialize(format, label)
          @format = format
          @label = label
        end

        def detect?(input) = !parse(input.fetch(:text)).nil?
        alias detect detect?

        def self.write(path, kind, text, complete: true)
          { path: path, kind: kind, text: text, complete: complete }
        end

        def read(input)
          data = parse(input.fetch(:text))
          raise ArgumentError, invalid(input[:fileName]) unless data

          build(data)
        end

        private

        def lines(text) = text.gsub(/\r\n?/, "\n").split("\n", -1)
        def file(name) = name.to_s.empty? ? '' : " (#{name})"
        def clean(value) = value.is_a?(String) ? value.strip : ''
        def objects(value) = value.is_a?(Array) ? value.grep(Hash) : []

        def json(text)
          JSON.parse(text, symbolize_names: true)
        rescue JSON::ParserError
          nil
        end

        def unique_model(turns)
          models = turns.filter_map { |t| t[:model] }.uniq
          models.first if models.one?
        end

        def session(turns, **info)
          { format: format, harness: label, turns: turns, **info }.compact
        end

        def turn(role, text, **info)
          { role: role, text: text, files: [], **info }.compact
        end

        def add_text(item, text)
          item[:text] = [item[:text], text].reject(&:empty?).join("\n\n")
        end

        def timestamp(milliseconds)
          Time.at(milliseconds.to_r / 1000).utc.iso8601(3) if milliseconds.is_a?(Numeric)
        end

        def append(turns, role, text)
          return if text.empty?

          if turns.last&.fetch(:role) == role
            turns.last[:text] += "\n\n#{text}"
          else
            turns << turn(role, text)
          end
        end
      end
    end
  end
end
