# frozen_string_literal: true

require 'time'
require_relative 'helpers'
require_relative 'media_paths'
require_relative 'render_audio'

module Molecule
  module Utilities
    module AudioRender
      # Validates and confines untrusted HTTP enqueue payloads for audio rendering.
      module EnqueueParser
        module_function

        def parse(body, media_root, output_dir)
          err = validate_envelope(body)
          return { error: err } if err

          build_confined(Helpers.fetch(body, :session), Helpers.fetch(body, :options) || {}, media_root, output_dir)
        rescue StandardError => e
          { error: e.message || 'Invalid request' }
        end

        def validate_envelope(body)
          return 'Request body must be a JSON object' unless Helpers.plain_object?(body)

          session = Helpers.fetch(body, :session)
          return 'Request body must include `session` (an AudioSession object)' unless Helpers.plain_object?(session)
          return 'session.channels must be an array' unless Helpers.fetch(session, :channels).is_a?(Array)

          raw_options = Helpers.fetch(body, :options)
          return '`options` must be an object' unless raw_options.nil? || Helpers.plain_object?(raw_options)

          nil
        end

        def build_confined(session, client, media_root, output_dir)
          options = parse_client_options(client, output_dir)
          return options if options.key?(:error)
          unless valid_session?(session)
            return { error: 'session has an invalid duration, masterVolume, channel or clip' }
          end

          { session: confine_session(session, media_root), options: }
        end

        def parse_client_options(client, output_dir)
          fmt_raw = Helpers.fetch(client, :format)
          format = fmt_raw.nil? ? 'mp3' : SessionValidator.assert_allowed_audio_format(fmt_raw)
          sr = Helpers.fetch(client, :sampleRate)
          ch = Helpers.fetch(client, :channels)
          br = Helpers.fetch(client, :bitrate)
          unless Helpers.optional_number?(sr) && Helpers.optional_number?(ch) && Helpers.optional_string?(br)
            return { error: 'options has an invalid sampleRate, channels or bitrate' }
          end

          { format:, outputPath: MediaPaths.create_output_path(output_dir, format),
            sampleRate: sr, channels: ch, bitrate: br }.compact
        end

        def valid_session?(session)
          Helpers.finite_number?(Helpers.fetch(session, :duration)) &&
            Helpers.optional_number?(Helpers.fetch(session, :masterVolume)) &&
            Helpers.fetch(session, :channels).all? { |ch| valid_channel?(ch) }
        end

        def valid_channel?(channel)
          return false unless Helpers.plain_object?(channel) && Helpers.fetch(channel, :id).is_a?(String)
          return false unless valid_channel_scalars?(channel)

          clips = Helpers.fetch(channel, :clips)
          effects = Helpers.fetch(channel, :effects)
          clips.is_a?(Array) && clips.all? { |clip| valid_clip?(clip) } && valid_effects?(effects)
        end

        def valid_channel_scalars?(channel)
          Helpers.optional_string?(Helpers.fetch(channel, :label)) &&
            Helpers.optional_number?(Helpers.fetch(channel, :volume)) &&
            Helpers.optional_number?(Helpers.fetch(channel, :pan)) &&
            Helpers.optional_bool?(Helpers.fetch(channel, :muted))
        end

        def valid_clip?(clip)
          Helpers.plain_object?(clip) &&
            Helpers.fetch(clip, :audioUrl).is_a?(String) &&
            Helpers.finite_number?(Helpers.fetch(clip, :startTime)) &&
            Helpers.finite_number?(Helpers.fetch(clip, :duration)) &&
            Helpers.optional_number?(Helpers.fetch(clip, :sourceOffset)) &&
            Helpers.optional_string?(Helpers.fetch(clip, :id))
        end

        def valid_effects?(effects)
          return true if effects.nil?

          effects.is_a?(Array) && effects.all? { |effect| valid_effect?(effect) }
        end

        def valid_effect?(effect)
          return false unless Helpers.plain_object?(effect) && Helpers.fetch(effect, :kind).is_a?(String)

          params = Helpers.fetch(effect, :params)
          return true if params.nil?

          Helpers.plain_object?(params) && params.values.all? { |v| Helpers.finite_number?(v) || v.is_a?(String) }
        end

        def confine_session(session, media_root)
          channels = Helpers.fetch(session, :channels).map { |ch| confine_channel(ch, media_root) }
          session.merge(channels:, duration: Helpers.fetch(session, :duration),
                        masterVolume: Helpers.fetch(session, :masterVolume)).compact
        end

        def confine_channel(channel, media_root)
          id = Helpers.fetch(channel, :id)
          clips = Helpers.fetch(channel, :clips).map do |clip|
            label = "channel #{id} clip audioUrl"
            url = MediaPaths.resolve_media_source(Helpers.fetch(clip, :audioUrl), media_root, label)
            clip.merge(audioUrl: url)
          end
          channel.merge(clips:)
        end
      end

      # Bundle of framework-neutral HTTP route handlers for audio rendering.
      class Routes
        def initialize(media_root, output_dir, validator)
          @media_root = media_root
          @output_dir = output_dir
          @validator = validator
        end

        def enqueue(req, res)
          parsed = EnqueueParser.parse(Helpers.fetch(req, :body), @media_root, @output_dir)
          return send_error(res, 400, parsed[:error]) if parsed.key?(:error)

          submit_enqueue(parsed, res)
        end

        def status(req, res)
          id = extract_id(req)
          return send_error(res, 400, 'Missing :id parameter') unless id

          job = RenderAudio.get_render_status(id)
          return send_error(res, 404, 'Job not found') unless job

          respond(res, 200, serialize_job(job))
        end

        def cancel(req, res)
          id = extract_id(req)
          return send_error(res, 400, 'Missing :id parameter') unless id
          return handle_not_cancelled(id, res) unless RenderAudio.cancel_render?(id)

          job = RenderAudio.get_render_status(id)
          respond(res, 200, job ? serialize_job(job) : { id:, status: 'cancelled' })
        end

        private

        def submit_enqueue(parsed, res)
          @validator&.call(parsed[:session], parsed[:options])
          job = RenderAudio.render_audio(parsed[:session], parsed[:options])
          respond(res, 202, serialize_job(job))
        rescue StandardError => e
          send_error(res, 400, e.message || 'Bad request')
        end

        def handle_not_cancelled(id, res)
          job = RenderAudio.get_render_status(id)
          return send_error(res, 404, 'Job not found') unless job

          send_error(res, 409, "Job already #{job[:status]}")
        end

        def extract_id(req)
          params = Helpers.fetch(req, :params)
          id = params.is_a?(Hash) ? Helpers.fetch(params, :id) : nil
          id.is_a?(String) && !id.empty? ? id : nil
        end

        def serialize_job(job)
          {
            id: job[:id], status: job[:status], queueName: job[:queueName],
            outputPath: job[:outputPath], format: job[:format], options: job[:options],
            enqueuedAt: format_time(job[:enqueuedAt]), startedAt: format_time(job[:startedAt]),
            finishedAt: format_time(job[:finishedAt]), error: job[:error]
          }.compact
        end

        def format_time(value)
          value.is_a?(Time) ? value.utc.iso8601(3) : value
        end

        def send_error(res, code, message) = respond(res, code, { error: message })

        def respond(res, code, body)
          call_res(res, :setStatus, code)
          call_res(res, :sendJson, body)
        end

        def call_res(res, name, arg)
          fn = res.is_a?(Hash) ? Helpers.fetch(res, name) : nil
          return fn.call(arg) if fn

          res.public_send(name, arg)
        end
      end

      # Factory for framework-neutral audio-render HTTP route handlers.
      module Handlers
        module_function

        def create_audio_render_routes(route_options)
          opts = route_options || {}
          media_root = Helpers.fetch(opts, :mediaRoot)
          output_dir = Helpers.fetch(opts, :outputDir)
          raise TypeError, 'createAudioRenderRoutes requires a mediaRoot directory' unless valid_dir?(media_root)
          raise TypeError, 'createAudioRenderRoutes requires an outputDir directory' unless valid_dir?(output_dir)

          Routes.new(media_root, output_dir, Helpers.fetch(opts, :validate))
        end

        def valid_dir?(path) = path.is_a?(String) && !path.empty?
      end
    end
  end
end
