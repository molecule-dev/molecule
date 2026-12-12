# frozen_string_literal: true

require_relative 'lottie'
require_relative 'snapshot'
require_relative 'queue'

module Molecule
  module Utilities
    module AnimationRenderer
      # Option normalization and validation for animation render jobs.
      module OptionResolver
        DEFAULT_FPS = 30
        FORMATS = %w[lottie mp4 gif].freeze

        module_function

        def resolve_options(doc, options)
          validate_doc_basics(doc)
          format = (Snapshot.fetch(options, :format) || 'lottie').to_s
          fps = resolve_fps(doc, options)
          width, height = resolve_dimensions(doc, options)
          validate_values(doc, format, fps, width, height)
          total_frames = compute_total_frames(doc, format, fps, width, height)
          options.merge(format:, fps:, width:, height:, totalFrames: total_frames)
        end

        def validate_doc_basics(doc)
          unless Snapshot.fetch(doc, :width).is_a?(Numeric) && Snapshot.fetch(doc, :height).is_a?(Numeric)
            raise TypeError, 'renderAnimation: doc.width and doc.height must be numbers'
          end
          return if Snapshot.fetch(doc, :duration).is_a?(Numeric) && Snapshot.fetch(doc, :duration).positive?

          raise TypeError, 'renderAnimation: doc.duration must be a positive number'
        end

        def resolve_fps(doc, options)
          fps = Snapshot.fetch(options, :fps) || Snapshot.fetch(doc, :fps) || DEFAULT_FPS
          raise TypeError, 'renderAnimation: fps must be > 0' unless fps.is_a?(Numeric) && fps.positive?

          fps
        end

        def resolve_dimensions(doc, options)
          res = Snapshot.fetch(options, :resolution)
          width = (res.is_a?(Hash) ? Snapshot.fetch(res, :width) : nil) || Snapshot.fetch(doc, :width)
          height = (res.is_a?(Hash) ? Snapshot.fetch(res, :height) : nil) || Snapshot.fetch(doc, :height)
          [width, height]
        end

        def validate_values(doc, format, fps, width, height)
          nums = [fps, width, height, Snapshot.fetch(doc, :duration)]
          unless nums.all? { |num| num.is_a?(Numeric) && num.finite? && num.positive? }
            raise TypeError, 'Animation duration, dimensions and fps must be positive finite numbers'
          end
          raise TypeError, 'Animation format must be lottie, mp4 or gif' unless FORMATS.include?(format)
        end

        def compute_total_frames(doc, format, fps, width, height)
          total = [1, (Snapshot.fetch(doc, :duration).to_f * fps).floor].max
          raise TypeError, 'Animation frame count must be finite' unless total.finite?
          return total if format == 'lottie'

          unless integral?(width) && integral?(height) && total <= 10_000
            raise TypeError, 'Raster animation requires integral dimensions and at most 10,000 frames'
          end

          total
        end

        def integral?(num)
          num.is_a?(Integer) || (num.is_a?(Float) && num.finite? && num == num.to_i)
        end
      end

      # Bound renderer wrapping a dedicated RenderQueue instance.
      class Renderer
        attr_reader :queue

        def initialize(queue)
          @queue = queue
          @counter = 0
          @mutex = Mutex.new
        end

        def render_animation(doc, options = {})
          opts = options || {}
          resolved = OptionResolver.resolve_options(doc, opts)
          job_id = Snapshot.fetch(opts, :jobId) || generate_job_id
          @queue.submit(doc, resolved, job_id)
        end

        def get_render_status(job_id)
          @queue.snapshot(job_id)
        end

        def cancel_render?(job_id)
          @queue.cancel?(job_id)
        end

        private

        def generate_job_id
          seq = @mutex.synchronize { @counter = (@counter + 1) % 1_000_000 }
          "anim-#{(Time.now.to_f * 1000).to_i}-#{seq}"
        end
      end

      # Singleton state holder matching defaultAnimationQueue in TypeScript.
      module DefaultQueue
        @current = nil
        @renderer = nil

        class << self
          attr_accessor :current, :renderer

          def create_queue(config = {})
            cfg = config || {}
            runner = StandardRunner.make_standard_runner(
              canvas: Snapshot.fetch(cfg, :canvas),
              ffmpeg: Snapshot.fetch(cfg, :ffmpeg),
              toLottie: Lottie.method(:to_lottie),
              snapshotAtTime: Snapshot.method(:snapshot_at_time)
            )
            RenderQueue.new(concurrency: Snapshot.fetch(cfg, :concurrency), runner:)
          end

          def configure(config = {})
            queue = create_queue(config)
            @current = queue
            @renderer = Renderer.new(queue)
          end

          def ensure_renderer
            @renderer || configure
          end
        end
      end
    end
  end
end
