# frozen_string_literal: true

require 'digest'
require 'fileutils'
require 'json'

module Molecule
  module Providers
    module Summaries
      # Share the versioned JSON cache with Node build scripts.
      class Cache
        attr_reader :file

        def self.key(input)
          text = input.fetch(:text).gsub(/[[:space:]\uFEFF]+/, ' ').strip
          fields = input.values_at(:maxWords, :sentences, :maxLength, :format, :focus, :model)
          Digest::SHA256.hexdigest(JSON.generate([text, *fields]))
        end

        def initialize(file)
          @file = file
          @data = read
        end

        def entries = @data.dup
        def get(key) = @data[key]
        def set(key, value) = @data[key] = value

        def save
          FileUtils.mkdir_p(File.dirname(file))
          File.write(file, "#{JSON.pretty_generate(version: 1, entries: @data)}\n")
        end

        def summarize(input, summarizer: nil)
          key = self.class.key(input)
          hit = get(key)
          return hit.merge(cached: true, key:) if hit

          result = (summarizer || default_provider).summarize(input)
          set(key, result.slice(:summary, :withinCap)) if result[:withinCap] != false && !result[:summary].to_s.empty?
          result.merge(cached: false, key:)
        end

        private

        def read
          data = JSON.parse(File.read(file))['entries'] || {}
          data.transform_values { |value| value.transform_keys(&:to_sym) }
        rescue JSON::ParserError, Errno::ENOENT
          {}
        end

        def default_provider
          require_relative '../../interfaces/ai_summarization'
          Molecule::AiSummarization.require_provider
        end
      end
    end
  end
end
