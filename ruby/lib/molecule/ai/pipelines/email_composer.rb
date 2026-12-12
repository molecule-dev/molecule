# frozen_string_literal: true

require_relative '../../interfaces/ai'
require_relative 'support'

module Molecule
  module Ai
    module Pipelines
      # AI-assisted email drafting (@molecule/api-ai-email-composer).
      module EmailComposer
        LENGTH_GUIDANCE = {
          'short' => "3\u20135 sentences, no fluff",
          'medium' => "1\u20132 short paragraphs",
          'long' => "2\u20134 paragraphs, with context and a clear ask"
        }.freeze

        TONE_GUIDANCE = {
          'professional' => 'measured, neutral, polite',
          'friendly' => 'warm, conversational, first names',
          'concise' => 'bullet-pointed when helpful, direct, no preamble',
          'persuasive' => 'lead with value, anticipate objections',
          'apologetic' => 'acknowledges the issue early, owns it, offers remediation',
          'enthusiastic' => 'energetic but not over-the-top'
        }.freeze

        PROMPT_TEMPLATE = <<~PROMPT.chomp
          You are drafting an email on behalf of {{SENDER}}.

          Brief: {{BRIEF}}
          Audience: {{AUDIENCE}}
          Tone: {{TONE_LABEL}} \u2014 {{TONE}}
          Length: {{LENGTH_LABEL}} \u2014 {{LENGTH}}
          {{REPLY_BLOCK}}
          Respond with ONLY a JSON object:
          {
            "subject": "...",
            "body": "...",
            "reasoning": "..."
          }

          Body should be the email text (no headers). Use \\n for line breaks. End with the sender's name if a sender was specified.
        PROMPT

        module_function

        def compose_email(opts)
          ai = Molecule::Ai.require_provider
          prompt = build_prompt(opts)
          request = { messages: [{ role: 'user', content: prompt }], model: Support.fetch(opts, :model),
                      temperature: 0.4 }.compact
          raw = Support.stream_text(ai.chat(**request))
          parse_draft(raw)
        end

        def build_prompt(opts)
          tone = Support.fetch(opts, :tone) || 'professional'
          length = Support.fetch(opts, :length) || 'medium'
          substitutions(opts, tone, length).reduce(PROMPT_TEMPLATE) do |text, (placeholder, val)|
            text.sub(placeholder) { val }
          end
        end

        def substitutions(opts, tone, length)
          [
            ['{{SENDER}}', Support.fetch(opts, :senderName) || 'the user'],
            ['{{BRIEF}}', Support.fetch(opts, :brief).to_s],
            ['{{AUDIENCE}}', Support.fetch(opts, :audience) || 'a general professional audience'],
            ['{{TONE_LABEL}}', tone],
            ['{{TONE}}', TONE_GUIDANCE[tone].to_s],
            ['{{LENGTH_LABEL}}', length],
            ['{{LENGTH}}', LENGTH_GUIDANCE[length].to_s],
            ['{{REPLY_BLOCK}}', reply_block(Support.fetch(opts, :inReplyTo))]
          ]
        end

        def reply_block(reply)
          return '' unless reply.is_a?(Hash)

          from = Support.fetch(reply, :from) || '(unknown)'
          subject = Support.fetch(reply, :subject) || '(no subject)'
          body = Support.fetch(reply, :body).to_s
          "\nThis is a REPLY to the following message:\nFrom: #{from}\nSubject: #{subject}\n#{body}\n"
        end

        def parse_draft(raw)
          Support.parse_json(raw)
        rescue JSON::ParserError
          { subject: '(draft failed)', body: raw, reasoning: 'malformed JSON' }
        end
      end
    end
  end
end
