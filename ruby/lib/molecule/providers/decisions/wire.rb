# frozen_string_literal: true

module Molecule
  module Providers
    module Decisions
      # Translate between the public decision schema and the System One wire protocol.
      module Wire
        module_function

        def question(id, item)
          return item.slice(:type, :instructions, :criteria) if %w[choice score].include?(item[:type])
          raise %(ai-decisions: question "#{id}" has unknown type "#{item[:type]}") unless item[:type] == 'yesNo'

          criteria = { 'true' => item.dig(:criteria, :yes), 'false' => item.dig(:criteria, :no) }
          criteria.delete_if { |_, value| value.to_s.empty? }
          result = { type: 'noul', instructions: item[:instructions] }
          result[:criteria] = criteria unless criteria.empty?
          result
        end

        def number(value, fallback = 0)
          value.is_a?(Numeric) && value.finite? ? value : fallback
        end

        def choice(labels, wire)
          probabilities = labels.to_h { |key| [key, number(wire.dig(:probabilities, key)).clamp(0, 1)] }
          key = wire[:choice].to_s.to_sym
          key = probabilities.max_by(&:last)&.first unless wire[:choice].is_a?(String) && labels.include?(key)
          { type: 'choice', choice: key.to_s, probabilities:, confidence: probabilities.fetch(key, 0) }
        end

        def score(criteria, wire)
          probabilities = levels(criteria, wire)
          level = probabilities.index(probabilities.max) || 0
          expected = probabilities.each_with_index.reduce(0) { |sum, (p, index)| sum + (p * index) }
          { type: 'score', score: number(wire[:score], expected), level:, probabilities:,
            confidence: probabilities.fetch(level, 0) }
        end

        def levels(criteria, wire)
          criteria.each_index.map do |index|
            number(wire.dig(:probabilities, index.to_s.to_sym)).clamp(0, 1)
          end
        end

        def boolean(id, wire)
          value = number(wire[:noul], nil)
          raise %(ai-decisions: the provider's answer to "#{id}" has no noul probability) unless value

          probability = value.clamp(0, 1)
          { type: 'yesNo', probability:, answer: probability >= 0.5, confidence: [probability, 1 - probability].max }
        end

        def answer(id, item, wire)
          raise %(ai-decisions: the provider returned no answer for question "#{id}") unless wire.is_a?(Hash)

          case item[:type]
          when 'choice' then choice(item[:criteria].keys, wire)
          when 'score' then score(item[:criteria], wire)
          else boolean(id, wire)
          end
        end

        def result(input, response)
          threshold = input[:minConfidence]
          answers = input[:questions].to_h do |id, item|
            value = answer(id, item, response.dig(:answers, id))
            value[:lowConfidence] = value[:confidence] < threshold if threshold.is_a?(Numeric)
            [id, value]
          end
          metadata(response).merge(answers:)
        end

        def metadata(response)
          output = {}
          output[:model] = response[:model] if response[:model].is_a?(String)
          usage = response[:usage]
          if usage
            output[:usage] =
              { inputTokens: number(usage[:input_tokens]), outputTokens: number(usage[:output_tokens]) }
          end
          output
        end
      end
    end
  end
end
