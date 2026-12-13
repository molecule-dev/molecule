# frozen_string_literal: true

require 'securerandom'
require 'tmpdir'
require_relative '../../queue'
require_relative 'ffmpeg_command'
require_relative 'helpers'
require_relative 'job_store'

module Molecule
  module Utilities
    module AudioRender
      # Session validation and option resolution for audio render jobs.
      module SessionValidator
        FORMATS = %w[wav mp3 flac].freeze

        module_function

        def assert_allowed_audio_format(value)
          return value if value.is_a?(String) && FORMATS.include?(value)

          raise 'options.format must be one of: wav, mp3, flac'
        end

        def resolve_options(options = {})
          opts = options || {}
          format = assert_allowed_audio_format(Helpers.fetch(opts, :format) || 'mp3')
          {
            format:,
            sampleRate: Helpers.fetch(opts, :sampleRate) || 44_100,
            channels: Helpers.fetch(opts, :channels) || 2,
            bitrate: default_bitrate(opts, format),
            outputPath: resolve_output_path(opts, format),
            queueName: Helpers.fetch(opts, :queueName) || RenderAudio::DEFAULT_AUDIO_RENDER_QUEUE
          }
        end

        def default_bitrate(opts, format)
          Helpers.fetch(opts, :bitrate) || (format == 'mp3' ? '192k' : nil)
        end

        def resolve_output_path(opts, format)
          explicit = Helpers.fetch(opts, :outputPath)
          return FfmpegCommand.sanitize_audio_path(explicit, 'options.outputPath') if explicit && !explicit.empty?

          File.join(Dir.tmpdir, "audio-render-#{SecureRandom.uuid}.#{format}")
        end

        def validate_session(session)
          raise 'session must be an object' unless session.is_a?(Hash)
          raise 'session.channels must be an array' unless Helpers.fetch(session, :channels).is_a?(Array)
          unless Helpers.non_negative_finite?(Helpers.fetch(session, :duration))
            raise 'session.duration must be a non-negative finite number'
          end

          Helpers.fetch(session, :channels).each { |channel| validate_channel(channel) }
        end

        def validate_channel(channel)
          id = channel.is_a?(Hash) ? Helpers.fetch(channel, :id) : nil
          raise 'every channel requires a non-empty string id' unless id.is_a?(String) && !id.empty?

          FfmpegCommand.assert_safe_channel_id(id)
          clips = Helpers.fetch(channel, :clips)
          raise "channel #{id}: clips must be an array" unless clips.is_a?(Array)

          clips.each { |clip| validate_clip(clip, id) }
        end

        def validate_clip(clip, channel_id)
          url = clip.is_a?(Hash) ? Helpers.fetch(clip, :audioUrl) : nil
          FfmpegCommand.sanitize_audio_path(url, "channel #{channel_id} clip audioUrl")
          unless Helpers.non_negative_finite?(Helpers.fetch(clip, :startTime))
            raise "channel #{channel_id}: clip.startTime must be non-negative finite"
          end
          return if Helpers.non_negative_finite?(Helpers.fetch(clip, :duration))

          raise "channel #{channel_id}: clip.duration must be non-negative finite"
        end
      end

      # Public dispatch, status lookup, and cancellation for audio render jobs.
      module RenderAudio
        DEFAULT_AUDIO_RENDER_QUEUE = 'audio-render'
        TERMINAL_STATES = %w[completed failed cancelled].freeze

        module_function

        def render_audio(session, options = {})
          SessionValidator.validate_session(session)
          resolved = SessionValidator.resolve_options(options)
          job_id = SecureRandom.uuid
          job = build_job(job_id, session, resolved)
          payload = build_payload(job_id, session, options || {}, resolved)
          dispatch_job(job, payload)
        end

        def get_render_status(job_id)
          JobStore.get_job(job_id)
        end

        def cancel_render?(job_id)
          job = JobStore.get_job(job_id)
          return false if job.nil? || TERMINAL_STATES.include?(job[:status])

          JobStore.update_job(job_id, { status: 'cancelled', finishedAt: Time.now.utc })
          true
        end

        def build_job(job_id, session, resolved)
          opts = {
            format: resolved[:format], sampleRate: resolved[:sampleRate],
            channels: resolved[:channels], bitrate: resolved[:bitrate]
          }.compact
          {
            id: job_id, status: 'queued', queueName: resolved[:queueName],
            outputPath: resolved[:outputPath], format: resolved[:format],
            session:, options: opts, enqueuedAt: Time.now.utc
          }
        end

        def build_payload(job_id, session, options, resolved)
          {
            jobId: job_id, session:, options:,
            outputPath: resolved[:outputPath], format: resolved[:format]
          }
        end

        def dispatch_job(job, payload)
          store = JobStore.audio_job_store
          store.register(job.dup)
          Molecule::Queue.send_message(job[:queueName], id: job[:id], body: payload)
          job
        rescue StandardError
          rollback_registration(store, job[:id])
          raise
        end

        def rollback_registration(store, job_id)
          if store.respond_to?(:remove)
            store.remove(job_id)
          else
            store.update(job_id, { status: 'failed', error: 'Unable to queue audio render.',
                                   finishedAt: Time.now.utc })
          end
        end
      end
    end
  end
end
