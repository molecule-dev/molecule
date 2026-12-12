# frozen_string_literal: true

require_relative 'animation_renderer/interpolate'
require_relative 'animation_renderer/snapshot'
require_relative 'animation_renderer/lottie'
require_relative 'animation_renderer/queue'
require_relative 'animation_renderer/renderer'
require_relative 'animation_renderer/validator'
require_relative 'animation_renderer/handler'

module Molecule
  module Utilities
    # Keyframe animation interpolation, Lottie export, render queue, and HTTP handlers.
    module AnimationRenderer
      module_function

      def apply_easing(progress, easing = nil)
        Interpolate.apply_easing(progress, easing)
      end

      def lerp(start_val, end_val, progress)
        Interpolate.lerp(start_val, end_val, progress)
      end

      def lerp_color(color_a, color_b, progress)
        Interpolate.lerp_color(color_a, color_b, progress)
      end

      def value_at_time(track, time)
        Interpolate.value_at_time(track, time)
      end

      def snapshot_at_time(doc, time)
        Snapshot.snapshot_at_time(doc, time)
      end

      def to_lottie(doc, options)
        Lottie.to_lottie(doc, options)
      end

      def make_standard_runner(adapters)
        StandardRunner.make_standard_runner(adapters)
      end

      def create_animation_renderer(config = {})
        Renderer.new(DefaultQueue.create_queue(config))
      end

      def configure_animation_renderer(config = {})
        DefaultQueue.configure(config)
      end

      def render_animation(doc, options = {})
        DefaultQueue.ensure_renderer.render_animation(doc, options)
      end

      def get_render_status(job_id)
        DefaultQueue.ensure_renderer.get_render_status(job_id)
      end

      def cancel_render?(job_id)
        DefaultQueue.ensure_renderer.cancel_render?(job_id)
      end

      def create_animation_render_handler(handler_options = {})
        Handler.create_animation_render_handler(handler_options)
      end

      def create_animation_status_handler
        Handler.create_animation_status_handler
      end

      def create_animation_cancel_handler
        Handler.create_animation_cancel_handler
      end
    end
  end
end
