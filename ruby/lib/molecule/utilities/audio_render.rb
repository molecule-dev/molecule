# frozen_string_literal: true

require_relative 'audio_render/helpers'
require_relative 'audio_render/ffmpeg_command'
require_relative 'audio_render/media_paths'
require_relative 'audio_render/job_store'
require_relative 'audio_render/render_audio'
require_relative 'audio_render/worker'
require_relative 'audio_render/handlers'

module Molecule
  module Utilities
    # Offline multi-track audio mixdown (@molecule/api-audio-render).
    module AudioRender
      DEFAULT_AUDIO_RENDER_QUEUE = RenderAudio::DEFAULT_AUDIO_RENDER_QUEUE

      module_function

      def sanitize_audio_path(value, label) = FfmpegCommand.sanitize_audio_path(value, label)
      def assert_safe_channel_id(value) = FfmpegCommand.assert_safe_channel_id(value)

      def build_ffmpeg_args(session, options, output_path)
        FfmpegCommand.build_ffmpeg_args(session, options, output_path)
      end

      def traversal_segment?(value) = MediaPaths.traversal_segment?(value)
      def resolve_media_source(source, media_root, label) = MediaPaths.resolve_media_source(source, media_root, label)
      def create_output_path(output_dir, extension) = MediaPaths.create_output_path(output_dir, extension)
      def create_in_memory_audio_job_store = JobStore.create_in_memory_audio_job_store
      def audio_job_store = JobStore.audio_job_store

      def audio_job_store=(store)
        JobStore.audio_job_store = store
      end

      def register_job(job) = JobStore.register_job(job)
      def get_job(job_id) = JobStore.get_job(job_id)
      def update_job(job_id, patch) = JobStore.update_job(job_id, patch)
      def reset_job_store = JobStore.reset_job_store
      def list_job_ids = JobStore.list_job_ids
      def assert_allowed_audio_format(value) = SessionValidator.assert_allowed_audio_format(value)
      def render_audio(session, options = {}) = RenderAudio.render_audio(session, options)
      def get_render_status(job_id) = RenderAudio.get_render_status(job_id)
      def cancel_render?(job_id) = RenderAudio.cancel_render?(job_id)
      def resolve_ffmpeg_path(explicit = nil) = Worker.resolve_ffmpeg_path(explicit)
      def describe_spawn_failure(error, ffmpeg_path) = Worker.describe_spawn_failure(error, ffmpeg_path)
      def process_audio_render_job(payload, options = {}) = Worker.process_audio_render_job(payload, options)
      def start_audio_render_worker(options = {}) = Worker.start_audio_render_worker(options)
      def create_audio_render_routes(route_options) = Handlers.create_audio_render_routes(route_options)
    end
  end
end
