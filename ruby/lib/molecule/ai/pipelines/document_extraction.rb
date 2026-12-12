# frozen_string_literal: true

require_relative '../../interfaces/ai'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # Structured field extraction from text (@molecule/api-ai-document-extraction).
      module DocumentExtraction
        module_function

        def extract_fields(opts)
          ai = Molecule::Ai.require_provider
          prompt = build_extraction_prompt(opts)
          request = build_chat_request(prompt, opts)
          raw = Support.stream_text(ai.chat(**request))
          parse_extraction(raw)
        end

        def missing_required_fields(result, fields)
          data = Support.fetch(result, :data) || {}
          fields.each_with_object([]) do |field, missing|
            next unless Support.fetch(field, :required)

            name = Support.fetch(field, :name)
            missing << name if Support.fetch(data, name).nil?
          end
        end

        def build_chat_request(prompt, opts)
          temp = Support.fetch(opts, :temperature)
          {
            messages: [{ role: 'user', content: prompt }],
            model: Support.fetch(opts, :model),
            temperature: temp.nil? ? 0 : temp
          }.compact
        end

        def parse_extraction(raw)
          Support.parse_json(raw)
        rescue JSON::ParserError
          { data: {}, reasoning: 'AI returned malformed JSON' }
        end

        def describe_field(field)
          req = Support.fetch(field, :required) ? ' (REQUIRED)' : ''
          "- \"#{Support.fetch(field, :name)}\" (#{Support.fetch(field, :type)})#{req}: " \
            "#{Support.fetch(field, :description)}"
        end

        PROMPT_TEMPLATE = <<~PROMPT.chomp
          You are extracting structured data from a document.

          {{CONTEXT}}Extract the following fields. Return null for fields you cannot find.

          Fields to extract:
          {{FIELDS}}

          Respond with ONLY a JSON object in this shape:
          {
            "data": { "<field_name>": <value or null>, ... },
            "confidence": { "<field_name>": 0.0-1.0, ... },
            "reasoning": "..."
          }

          Document text:
          {{TEXT}}
        PROMPT

        def build_extraction_prompt(opts)
          ctx = Support.fetch(opts, :context)
          ctx_block = ctx && !ctx.empty? ? "Document context: #{ctx}\n\n" : ''
          field_lines = (Support.fetch(opts, :fields) || []).map { |f| describe_field(f) }.join("\n")
          PROMPT_TEMPLATE.sub('{{CONTEXT}}') { ctx_block }
                         .sub('{{FIELDS}}') { field_lines }
                         .sub('{{TEXT}}') { Support.fetch(opts, :text).to_s }
        end
      end
    end
  end
end
