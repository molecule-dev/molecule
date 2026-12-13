# frozen_string_literal: true

require_relative '../media_service'

module Molecule
  module Providers
    module Speech
      # Text-to-speech, live byte streaming and the voice catalog.
      class ElevenLabs < Media::Service
        LABEL = 'ElevenLabs'
        PREFIX = 'ELEVENLABS'
        URL = 'https://api.elevenlabs.io'
        ERROR_FIELD = 'detail'
        RETRY = [429, 503].freeze
        PCM = %w[pcm_16000 pcm_22050 pcm_24000 pcm_44100].to_h { |key| [key, 'audio/pcm'] }.freeze
        FORMATS = PCM.merge('ulaw_8000' => 'audio/basic', 'opus' => 'audio/opus', 'aac' => 'audio/aac',
                            'flac' => 'audio/flac').freeze

        def name = 'elevenlabs'

        def synthesize_speech(params)
          response = call_api(path(params), body: payload(params))
          { audio: response[:data].b, contentType: FORMATS.fetch(format_for(params), 'audio/mpeg') }
        end

        def synthesize_stream(params)
          return enum_for(__method__, params) unless block_given?

          response = call_api(path(params, '/stream'), body: payload(params)) { |chunk| yield chunk.b }
          raise 'ElevenLabs API returned no response body for streaming' if response[:data].nil?

          yield response[:data].b unless response[:data].empty?
        end

        def list_voices
          response = call_api('/v1/voices')
          JSON.parse(response[:data], symbolize_names: true).fetch(:voices).map do |voice|
            voice.slice(:voice_id, :name, :category, :labels, :preview_url)
                 .transform_keys(voice_id: :voiceId, preview_url: :previewUrl)
          end
        end

        private

        def headers(body)
          values = { 'xi-api-key' => @key }
          values['content-type'] = 'application/json' if body
          values
        end

        def format_for(params) = params[:outputFormat] || @config[:defaultOutputFormat] || 'mp3_44100_128'

        def path(params, suffix = '')
          voice = params[:voiceId]
          voice = @config[:defaultVoiceId] || 'JBFqnCBsd6RMkjVDRZzb' if voice.to_s.empty?
          id = URI.encode_uri_component(voice)
          "/v1/text-to-speech/#{id}#{suffix}?output_format=#{URI.encode_uri_component(format_for(params))}"
        end

        def payload(params)
          model = params[:model] || @config[:defaultModel] || 'eleven_multilingual_v2'
          body = { text: params.fetch(:text), model_id: model, voice_settings: settings(params) }
          body[:language_code] = params[:languageCode] unless params[:languageCode].to_s.empty?
          body
        end

        def settings(params)
          optional = params.slice(:style, :speed, :useSpeakerBoost).transform_keys(useSpeakerBoost: :use_speaker_boost)
          optional.merge(stability: params[:stability] || @config[:defaultStability] || 0.5,
                         similarity_boost: params[:similarityBoost] || @config[:defaultSimilarityBoost] || 0.75)
        end
      end
    end
  end
end
