# frozen_string_literal: true

require 'base64'

module Molecule
  module Providers
    module Speech
      # Prompt building, media-type inference and speaker-line parsing for LLM transcription.
      module LlmPrompt
        MEDIA_TYPES = {
          'wav' => 'audio/wav', 'mp3' => 'audio/mpeg', 'mpga' => 'audio/mpeg', 'mpeg' => 'audio/mpeg',
          'm4a' => 'audio/mp4', 'mp4' => 'audio/mp4', 'aac' => 'audio/aac', 'ogg' => 'audio/ogg',
          'oga' => 'audio/ogg', 'opus' => 'audio/ogg', 'webm' => 'audio/webm', 'flac' => 'audio/flac'
        }.freeze
        BASE_RULES = [
          'You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.',
          '- Output only the transcript: no commentary, no markdown fences, no preamble.',
          '- Transcribe in the language spoken; do not translate, summarize or correct the speaker.',
          '- Inaudible words become a single "?" each — never guess a plausible word.',
          '- If the audio contains no speech, return an empty response.'
        ].freeze
        DIARIZE_RULE = '- Label who is speaking: start every line with "speaker_<n>: " where speakers are ' \
                       'numbered 0, 1, 2, … in the order they first speak, and start a new line whenever ' \
                       'the speaker changes.'
        SPEAKER_RE = /\A\**\s*speaker[_\s-]?(\d+)\s*\**\s*:\s*(.*)\z/i
        FENCE_RE = /\A```[a-zA-Z]*\n([\s\S]*?)\n```\z/

        module_function

        def audio_media_type(filename)
          extension = filename.to_s.split('.').last&.downcase.to_s
          MEDIA_TYPES.fetch(extension, 'audio/wav')
        end

        def system_prompt(diarize: false, max_speakers: nil, instructions: nil)
          lines = BASE_RULES.dup
          if diarize
            lines << DIARIZE_RULE
            lines << "- There are at most #{max_speakers} speakers." if max_speakers && !max_speakers.zero?
          end
          lines << "- #{instructions}" unless instructions.to_s.empty?
          lines.join("\n")
        end

        def user_prompt(language = nil, context = nil)
          lang = language.to_s.empty? ? '' : %( The speech is expected to be in "#{language}".)
          hint = context.to_s.empty? ? '' : " Context and spellings to expect: #{context}"
          "Transcribe this audio.#{lang}#{hint}"
        end

        def strip_fences(text)
          match = FENCE_RE.match(text)
          match ? match[1] : text
        end

        def parse_speaker_lines(transcript)
          segments = []
          transcript.split("\n").each { |line| append_line(segments, line.strip) }
          return nil unless segments.any? { |seg| seg.key?(:speaker) }

          { segments:, text: segments.map { |seg| seg[:text] }.join("\n") }
        end

        def append_line(segments, trimmed)
          return if trimmed.empty?

          match = SPEAKER_RE.match(trimmed)
          if match
            segments << { id: segments.length, start: 0, end: 0, text: match[2].strip,
                          speaker: "speaker_#{match[1].to_i}" }
          elsif !segments.empty?
            segments.last[:text] = "#{segments.last[:text]} #{trimmed}"
          else
            segments << { id: 0, start: 0, end: 0, text: trimmed }
          end
        end
      end

      # Batch speech-to-text provider delegating audio transcription to a chat model.
      class Llm
        # Keep the originating AI localization key on transcription model errors.
        class ModelError < StandardError
          attr_reader :error_key

          def initialize(event)
            @error_key = event[:errorKey]
            super("Transcription model error: #{event[:message]}")
          end
        end

        def initialize(**config)
          @config = config
        end

        def name = 'llm'

        def transcribe(params)
          validate_format(params[:responseFormat] || 'json')
          language = resolve_language(params)
          transcript = LlmPrompt.strip_fences(collect_answer(params, language).strip)
          build_result(transcript, language, params[:diarize])
        end

        private

        def validate_format(format)
          return unless %w[srt vtt].include?(format)

          raise "The llm speech provider cannot produce '#{format}' — a chat model returns no timings"
        end

        def resolve_language(params)
          params[:language].nil? ? @config[:language] : params[:language]
        end

        def build_result(transcript, language, diarize)
          lang = language.to_s.empty? ? nil : language
          if diarize && (parsed = LlmPrompt.parse_speaker_lines(transcript))
            return { text: parsed[:text], segments: parsed[:segments], language: lang }.compact
          end

          { text: transcript, language: lang }.compact
        end

        def collect_answer(params, language)
          answer = +''
          ai_provider.chat(**build_request(params, language)).each do |event|
            answer << event[:content] if event[:type] == 'text'
            raise ModelError, event if event[:type] == 'error'
          end
          answer
        end

        def build_request(params, language)
          bytes = audio_bytes(params.fetch(:audio))
          model = params[:model] || @config[:model]
          { system: build_system(params), messages: build_messages(bytes, params, language),
            maxTokens: max_tokens(bytes.bytesize),
            model: model.to_s.empty? ? nil : model,
            temperature: params[:temperature] }.compact
        end

        def build_system(params)
          LlmPrompt.system_prompt(diarize: params[:diarize] == true,
                                  max_speakers: params[:maxSpeakers],
                                  instructions: @config[:instructions])
        end

        def build_messages(bytes, params, language)
          [{ role: 'user', content: [
            { type: 'audio', mediaType: LlmPrompt.audio_media_type(params[:filename]),
              data: Base64.strict_encode64(bytes) },
            { type: 'text', text: LlmPrompt.user_prompt(language, params[:prompt]) }
          ] }]
        end

        def max_tokens(byte_length)
          return @config[:maxOutputTokens] if @config[:maxOutputTokens]

          (byte_length / 64.0).ceil.clamp(1024, 32_000)
        end

        def audio_bytes(audio) = audio.is_a?(Array) ? audio.pack('C*') : audio.to_s.b

        def ai_provider
          return @config[:ai] if @config[:ai]

          require_relative '../../interfaces/ai'
          Molecule::Ai.require_provider
        end
      end
    end
  end
end
