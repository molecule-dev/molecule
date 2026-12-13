# frozen_string_literal: true

require_relative 'video_render/helpers'
require_relative 'video_render/build_ffmpeg_args'
require_relative 'video_render/ffmpeg'
require_relative 'video_render/job_store'
require_relative 'video_render/media_paths'
require_relative 'video_render/render_video'
require_relative 'video_render/worker'
require_relative 'video_render/handler'

module Molecule
  module Utilities
    # Server-side ffmpeg video rendering (@molecule/api-video-render).
    module VideoRender
      module_function

      def assert_safe_path(value, label) = Validators.assert_safe_path(value, label)
      def assert_allowed_format(value) = Validators.assert_allowed_format(value)
      def assert_allowed_codec(value) = Validators.assert_allowed_codec(value)

      def assert_finite_non_negative(value, label, max = 86_400)
        Validators.assert_finite_non_negative(value, label, max)
      end

      def assert_even_dimension(value, label) = Validators.assert_even_dimension(value, label)
      def effect_to_filter(effect) = BuildFfmpegArgs.effect_to_filter(effect)
      def assert_valid_clip(clip, track_id) = Validators.assert_valid_clip(clip, track_id)
      def assert_valid_track(track) = Validators.assert_valid_track(track)
      def assert_valid_timeline(timeline) = Validators.assert_valid_timeline(timeline)
      def build_ffmpeg_args(message) = BuildFfmpegArgs.build_ffmpeg_args(message)

      def ffmpeg_binary_path=(path)
        Ffmpeg.ffmpeg_binary_path = path
      end

      def ffmpeg_binary_path = Ffmpeg.ffmpeg_binary_path
      def to_actionable_spawn_error(error, binary_path) = Ffmpeg.to_actionable_spawn_error(error, binary_path)
      def default_ffmpeg_runner(args) = Ffmpeg.default_ffmpeg_runner(args)
      def ffmpeg_runner = Ffmpeg.ffmpeg_runner

      def ffmpeg_runner=(runner)
        Ffmpeg.ffmpeg_runner = runner
      end

      def parse_ffmpeg_progress_seconds(chunk) = Ffmpeg.parse_ffmpeg_progress_seconds(chunk)
      def create_memory_job_store = JobStore.create_memory_job_store
      def job_store = JobStore.job_store

      def job_store=(store)
        JobStore.job_store = store
      end

      def traversal_segment?(value) = MediaPaths.traversal_segment?(value)
      def resolve_media_source(source, media_root, label) = MediaPaths.resolve_media_source(source, media_root, label)
      def create_output_path(output_dir, extension) = MediaPaths.create_output_path(output_dir, extension)
      def generate_job_id = RenderVideo.generate_job_id
      def render_video(timeline, options) = RenderVideo.render_video(timeline, options)
      def get_render_status(job_id) = RenderVideo.get_render_status(job_id)
      def cancel_render(job_id) = RenderVideo.cancel_render(job_id)
      def process_render_job(message, deps = {}) = Worker.process_render_job(message, deps)
      def create_enqueue_render_handler(options) = Handler.create_enqueue_render_handler(options)
      def create_get_render_status_handler = Handler.create_get_render_status_handler
      def create_cancel_render_handler = Handler.create_cancel_render_handler
    end
  end
end
