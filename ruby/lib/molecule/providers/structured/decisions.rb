# frozen_string_literal: true

require_relative 'completion'

module Molecule
  module Providers
    module Structured
      # Translate a typed question into its prompt and expected answer shape.
      module Questions
        SYSTEM = [
          'You answer typed questions about a piece of state with calibrated probabilities.',
          'Use ONLY the given option keys and level indexes. Probabilities within one question sum to 1.',
          'Respond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences.'
        ].join("\n").freeze

        private

        def describe(id, question)
          prefix = "- #{JSON.generate(id.to_s)}"
          instructions = question[:instructions]
          criteria = question[:criteria]
          case question[:type]
          when 'choice' then choices(prefix, instructions, criteria)
          when 'score' then scale(prefix, instructions, criteria)
          else binary(prefix, instructions, criteria || {})
          end
        end

        def choices(prefix, instructions, criteria)
          lines = criteria.map { |key, value| "    - #{JSON.generate(key.to_s)}: #{value}" }
          ["#{prefix} (pick exactly one option): #{instructions}", '  Options:', *lines,
           '  Answer: {"probabilities": {<every option key>: <0..1>}}'].join("\n")
        end

        def scale(prefix, instructions, criteria)
          lines = criteria.map.with_index { |value, i| "    #{i}: #{value}" }
          ["#{prefix} (rate on an ordered scale, lowest first): #{instructions}", '  Levels:', *lines,
           '  Answer: {"probabilities": [<one 0..1 per level, in order>]}'].join("\n")
        end

        def binary(prefix, instructions, criteria)
          text = "#{prefix} (how likely is this statement true): #{instructions}"
          text << " Yes means: #{criteria[:yes]}." unless criteria[:yes].to_s.empty?
          text << " No means: #{criteria[:no]}." unless criteria[:no].to_s.empty?
          "#{text}\n  Answer: {\"probability\": <0..1>}"
        end

        def content(input)
          images = input[:images] || []
          state = input[:state]
          lines = ['State:', state.is_a?(String) ? state : JSON.generate(state)]
          lines.push('', "The #{images.size} attached image(s) are part of the state.") unless images.empty?
          lines.push('', 'Questions:')
          input[:questions].each { |key, question| lines << describe(key, question) }
          blocks(images, lines.join("\n"))
        end

        def blocks(images, text)
          return text if images.empty?

          images.map do |item|
            { type: 'image', mediaType: item[:mimeType], data: item[:data] }
          end << { type: 'text', text: }
        end
      end

      # Normalize each question independently. Break equal scores in declaration order.
      module Answers
        private

        def normalize(values)
          weights = values.map { |value| number(value).to_f }
          total = weights.reduce(0.0, :+)
          weights.map { |value| total.positive? ? value / total : 1.0 / weights.length }
        end

        def answer(id, question, raw, threshold)
          unless raw.is_a?(Hash) || raw.is_a?(Array)
            raise "ai-decisions-llm: the model returned no answer for question \"#{id}\""
          end

          result = convert(id, question, raw.is_a?(Hash) ? raw : {})
          result[:lowConfidence] = result[:confidence] < threshold if threshold.is_a?(Numeric)
          result
        end

        def convert(id, question, raw)
          case question[:type]
          when 'choice' then choice(question[:criteria].keys, raw['probabilities'])
          when 'score' then score(question[:criteria].size, raw['probabilities'])
          else yes_no(id, raw)
          end
        end

        def choice(labels, values)
          values = {} unless values.is_a?(Hash)
          weights = normalize(labels.map { |label| values[label.to_s] })
          probabilities = labels.zip(weights).to_h
          best = probabilities.max_by(&:last)
          { type: 'choice', choice: best.first.to_s, probabilities:, confidence: best.last }
        end

        def score(size, values)
          values = [] unless values.is_a?(Array)
          probabilities = normalize(Array.new(size) { |i| values[i] })
          level = probabilities.index(probabilities.max)
          score = probabilities.each_with_index.reduce(0.0) { |total, (value, i)| total + (value * i) }
          { type: 'score', score:, level:, probabilities:, confidence: probabilities[level] }
        end

        def yes_no(id, raw)
          raise "ai-decisions-llm: the model's answer to \"#{id}\" has no probability" unless raw.key?('probability')

          probability = number(raw['probability'])
          { type: 'yesNo', probability:, answer: probability >= 0.5, confidence: [probability, 1 - probability].max }
        end
      end

      # Use the configured AI adapter for a batch of related decisions.
      class Decisions < Completion
        include Questions
        include Answers

        def decide(input)
          validate(input)
          raw, usage = complete(resolve, **request(input))
          parsed = parse(raw)
          answers = input[:questions].to_h do |key, question|
            [key, answer(key, question, parsed[key.to_s], input[:minConfidence])]
          end
          { answers:, usage: usage&.slice(:inputTokens, :outputTokens) }.compact
        end

        private

        def validate(input)
          raise 'ai-decisions: decide() requires a `state`' if input[:state].nil?
          raise 'ai-decisions: decide() requires at least one question' if input[:questions].to_h.empty?
        end

        def request(input)
          messages = [{ role: 'user', content: content(input) }]
          @config.slice(:temperature).merge(messages:, model: input[:model] || @config[:model],
                                            signal: input[:signal], system: SYSTEM)
        end

        def missing(named) = "ai-decisions-llm: AI provider \"#{named}\" is not bonded"
        def failure(event) = event[:message]

        def parse(text)
          JSON.parse(ObjectReader.extract(text).to_s)
        rescue JSON::ParserError
          raise "ai-decisions-llm: could not parse a JSON answer object from the model output: #{text[0, 200]}"
        end
      end
    end
  end
end
