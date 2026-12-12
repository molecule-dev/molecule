# frozen_string_literal: true

require_relative '../media_service'

module Molecule
  module Providers
    module Speech
      # OpenAI audio endpoints accept JSON for synthesis and multipart uploads for recognition.
      class OpenAI < Media::Service
        LABEL = 'OpenAI Speech'
        PREFIX = 'OPENAI'
        URL = 'https://api.openai.com'
        ERROR_FIELD = 'error'
        RETRY = [429, 503, 529].freeze
        FORMATS = %w[opus aac flac wav pcm].to_h { |key| [key, "audio/#{key}"] }.merge('mp3' => 'audio/mpeg').freeze

        def name = 'openai'

        def synthesize(params)
          format = params[:responseFormat] || @config[:defaultResponseFormat] || 'mp3'
          response = call_api('/v1/audio/speech', body: speech_body(params, format))
          content_type = FORMATS[format] || response.dig(:headers, 'content-type') || 'application/octet-stream'
          { audio: response[:data].b, contentType: content_type }
        end

        def transcribe(params) = recognize(params, 'transcriptions')
        def translate(params) = recognize(params, 'translations')

        private

        def headers(body)
          type = body.is_a?(Media::Form) ? body.content_type : 'application/json'
          { 'authorization' => "Bearer #{@key}", 'content-type' => type }
        end

        def speech_body(params, format)
          params.slice(:input, :instructions).merge(model: params[:model] || @config[:defaultTTSModel] || 'tts-1',
                                                    voice: params[:voice] || @config[:defaultVoice] || 'alloy',
                                                    response_format: format,
                                                    speed: params[:speed] || @config[:defaultSpeed] || 1)
        end

        def recognize(params, action)
          format = params[:responseFormat] || 'verbose_json'
          transcribe = action == 'transcriptions'
          form = audio_form(params, format, transcribe)
          data = call_api("/v1/audio/#{action}", body: form).fetch(:data)
          return { text: data } if %w[text srt vtt].include?(format)

          project(JSON.parse(data, symbolize_names: true), transcribe)
        end

        def audio_form(params, format, transcribe)
          form = Media::Form.new
          audio = params.fetch(:audio)
          form.add('file', audio.is_a?(Array) ? audio.pack('C*') : audio, filename: params[:filename] || 'audio.wav')
          form.add('model', params[:model] || @config[:defaultSTTModel] || 'whisper-1')
          form.add('response_format', format)
          audio_options(form, params, transcribe)
          form
        end

        def audio_options(form, params, transcribe)
          form.add('language', params[:language]) if transcribe && params.key?(:language)
          form.add('prompt', params[:prompt]) if params.key?(:prompt)
          form.add('temperature', params[:temperature]) if params.key?(:temperature)
          timestamps(form, params[:timestampGranularity]) if transcribe
          form
        end

        def timestamps(form, granularity)
          %w[word segment].each do |part|
            form.add('timestamp_granularities[]', part) if [part, 'both'].include?(granularity)
          end
        end

        def project(data, transcribe)
          result = data.slice(:text, :language, :duration)
          result[:segments] = data[:segments].map { |s| s.slice(:id, :start, :end, :text) } if data[:segments]
          result[:words] = data[:words].map { |w| w.slice(:word, :start, :end) } if transcribe && data[:words]
          result
        end
      end
    end
  end
end
