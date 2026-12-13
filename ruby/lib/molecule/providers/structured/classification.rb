# frozen_string_literal: true

require_relative 'completion'

module Molecule
  module Providers
    module Structured
      # Limit output to the supplied labels and keep ties in their original order.
      class Classification < Completion
        INVALID = 'AI classification could not parse a JSON scores object from the model output: [redacted]'
        LABELS = 'classify() requires a non-empty `labels` array of candidate labels.'
        FORMAT = 'Respond with ONLY a JSON object of the form {"scores": {"<label>": <number between 0 and 1>, ...}} ' \
                 'that includes EVERY candidate label. No preamble, no explanation, no code fences.'

        def classify(input)
          labels = input[:labels]
          raise LABELS unless labels.is_a?(Array) && !labels.empty?

          adapter = resolve(input[:provider])
          raw, usage = complete(adapter, **request(input))
          scores = parse(raw, labels)
          { labels: scores, top: scores.first[:label], usage: }.compact
        end

        private

        def failure(_event) = 'The AI provider returned an error'
        def missing(named) = "AI provider \"#{named}\" is not bonded. Bond it before classifying."

        def request(input)
          content = "Candidate labels: #{JSON.generate(input[:labels])}\n\nText to classify:\n#{input[:text]}"
          input.slice(:model, :signal).merge(system: prompt(input), messages: [{ role: 'user', content: }],
                                             temperature: 0)
        end

        def prompt(input)
          scoring = if input[:multiLabel]
                      'Multiple labels may apply; score each label independently.'
                    else
                      'Exactly one label best applies; give the single best label the highest score.'
                    end
          lines = ['You are a strict text classifier.',
                   'Classify the text against ONLY the provided candidate labels — never invent new labels.', scoring]
          lines << "Additional guidance: #{input[:instructions]}" unless input[:instructions].to_s.empty?
          lines.push(FORMAT).join("\n")
        end

        def parse(raw, labels)
          scores = JSON.parse(ObjectReader.extract(raw).to_s)['scores']
          raise INVALID unless scores.is_a?(Hash)

          labels.map { |label| { label:, score: number(scores[label]) } }
                .sort_by.with_index { |item, i| [-item[:score], i] }
        rescue JSON::ParserError
          raise INVALID
        end
      end
    end
  end
end
