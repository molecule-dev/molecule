# frozen_string_literal: true

require 'json'
require_relative '../../interfaces/ai'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # AI-assisted quiz generation and free-response grading (@molecule/api-ai-quiz-generation).
      module QuizGeneration
        GENERATE_PROMPT = <<~PROMPT.chomp
          Generate a quiz from the following source material.

          Requirements:
          - {{COUNT}} questions
          - Question types: {{TYPES}}
          - Difficulty: {{DIFFICULTY}}
          - Each question must be answerable from the source

          Return ONLY a JSON object:
          {
            "source_summary": "1-2 sentence summary of the material",
            "questions": [
              {
                "id": "q1",
                "type": "multiple_choice",
                "prompt": "...",
                "options": ["A", "B", "C", "D"],
                "answer": "B",
                "explanation": "...",
                "difficulty": "medium"
              }
            ]
          }

          Source:
          {{SOURCE}}
        PROMPT

        GRADE_PROMPT = <<~PROMPT.chomp
          Grade these student responses against the answer key.

          For each response:
          - "correct" \u2014 boolean
          - "score" \u2014 0..1 (partial credit for short_answer if substantively correct but not exact)
          - "feedback" \u2014 1-2 sentences explaining the grade

          Return ONLY a JSON array:
          [{"question_id": "q1", "submitted": "...", "correct": true, "score": 1.0, "feedback": "..."}]

          Answer key:
          {{ANSWER_KEY}}

          Student responses:
          {{RESPONSES}}
        PROMPT

        module_function

        def generate_quiz(opts)
          prompt = build_generate_prompt(opts)
          raw = call_ai(prompt, Support.fetch(opts, :model))
          safe_parse(raw) || { questions: [] }
        end

        def grade_responses(opts)
          questions = Support.fetch(Support.fetch(opts, :quiz), :questions) || []
          prompt = build_grade_prompt(questions, Support.fetch(opts, :responses) || [])
          raw = call_ai(prompt, Support.fetch(opts, :model))
          parsed = safe_parse(raw) || []
          build_grade_result(parsed, questions.length)
        end

        def build_generate_prompt(opts)
          count = Support.fetch(opts, :questionCount) || 5
          types = (Support.fetch(opts, :types) || %w[multiple_choice short_answer]).join(', ')
          difficulty = Support.fetch(opts, :difficulty) || 'medium'
          source = Support.fetch(opts, :source).to_s
          GENERATE_PROMPT.sub('{{COUNT}}') { count.to_s }.sub('{{TYPES}}') { types }
                         .sub('{{DIFFICULTY}}') { difficulty }.sub('{{SOURCE}}') { source }
        end

        def build_grade_prompt(questions, responses)
          answer_key = questions.map { |q| answer_key_entry(q) }
          GRADE_PROMPT.sub('{{ANSWER_KEY}}') { JSON.pretty_generate(answer_key) }
                      .sub('{{RESPONSES}}') { JSON.pretty_generate(responses) }
        end

        def answer_key_entry(question)
          {
            id: Support.fetch(question, :id), type: Support.fetch(question, :type),
            prompt: Support.fetch(question, :prompt), answer: Support.fetch(question, :answer),
            options: Support.fetch(question, :options)
          }.compact
        end

        def call_ai(prompt, model = nil, temperature = 0.3)
          ai = Molecule::Ai.require_provider
          request = { messages: [{ role: 'user', content: prompt }], model:, temperature: }.compact
          Support.stream_text(ai.chat(**request))
        end

        def safe_parse(raw)
          Support.parse_json(raw)
        rescue JSON::ParserError
          nil
        end

        def build_grade_result(parsed, total)
          earned = parsed.sum { |row| score_value(row) }
          rounded = Support.normalize_number((earned * 100).round / 100.0)
          percentage = total.positive? ? ((earned / total.to_f) * 100).round : 0
          { responses: parsed, total:, earned: rounded, percentage: }
        end

        def score_value(row)
          val = Support.fetch(row, :score)
          val.is_a?(Numeric) ? val : 0
        end
      end
    end
  end
end
