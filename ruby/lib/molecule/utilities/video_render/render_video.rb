# frozen_string_literal: true

require 'securerandom'
require_relative '../../queue'
require_relative 'build_ffmpeg_args'
require_relative 'helpers'
require_relative 'job_store'

module Molecule
  module Utilities
    module VideoRender
      # Public entry points: render_video, get_render_status, cancel_render, generate_job_id.
      module RenderVideo
        DEFAULT_QUEUE_NAME = 'video-render'
        DEFAULT_FORMAT = 'mp4'
        CODEC_DEFAULTS = { 'mp4' => 'libx264', 'webm' => 'libvpx-vp9' }.freeze

        module_function

        def generate_job_id
          "vrj_#{SecureRandom.uuid.delete('-')[0, 16]}"
        end

        def render_video(timeline, options)
          resolved = resolve_and_validate(timeline, options)
          message = { jobId: resolved[:job_id], timeline:, options: resolved[:options] }
          enqueue_job(resolved[:job_id], resolved[:queue_name], message)
          { jobId: resolved[:job_id], status: 'queued', queueName: resolved[:queue_name] }
        end

        def get_render_status(job_id)
          assert_job_id(job_id)
          JobStore.job_store.get(job_id) || { status: 'failed', error: 'Unknown jobId' }
        end

        def cancel_render(job_id)
          assert_job_id(job_id)
          store = JobStore.job_store
          JobStore.with_job_status(store, job_id) do
            current = store.get(job_id)
            next { status: 'failed', error: 'Unknown jobId' } unless current
            next current if JobStore.terminal?(current)

            store.patch(job_id, { status: 'cancelled', finishedAt: Time.now.utc })
          end
        end

        def resolve_and_validate(timeline, options)
          Validators.assert_valid_timeline(timeline)
          output_path = Helpers.fetch(options, :outputPath)
          raise TypeError, 'options.outputPath is required' unless output_path.is_a?(String)

          Validators.assert_safe_path(output_path, 'options.outputPath')
          build_resolved_options(options)
        end

        def build_resolved_options(options)
          format = Validators.assert_allowed_format(Helpers.fetch(options, :format) || DEFAULT_FORMAT)
          codec = Validators.assert_allowed_codec(Helpers.fetch(options, :codec) || CODEC_DEFAULTS[format])
          queue_name = Helpers.fetch(options, :queueName) || DEFAULT_QUEUE_NAME
          job_id = resolve_job_id(options)
          merged = options.merge(format:, codec:, queueName: queue_name, jobId: job_id)
          { job_id:, queue_name:, options: merged }
        end

        def resolve_job_id(options)
          raw = Helpers.fetch(options, :jobId)
          job_id = raw.nil? ? generate_job_id : raw
          assert_job_id(job_id)
          job_id
        end

        def assert_job_id(job_id)
          raise TypeError, 'jobId must be a non-empty string' unless job_id.is_a?(String) && !job_id.empty?
        end

        def enqueue_job(job_id, queue_name, message)
          store = JobStore.job_store
          JobStore.with_job_status(store, job_id) do
            raise 'Video render job id is already in use' if store.get(job_id)

            store.set(job_id, { status: 'queued' })
          end
          dispatch_queue(store, job_id, queue_name, message)
        end

        def dispatch_queue(store, job_id, queue_name, message)
          Molecule::Queue.send_message(queue_name, id: job_id, body: message)
        rescue StandardError
          store.delete(job_id)
          raise
        end
      end
    end
  end
end
