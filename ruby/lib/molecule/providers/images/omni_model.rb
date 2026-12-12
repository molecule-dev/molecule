# frozen_string_literal: true

module Molecule
  module Providers
    module Images
      # Shape requests around the native size and control limits of the selected model.
      class OmniModel
        QWEN = 'Qwen/Qwen-Image-2.1'
        MINIMAX = 'MiniMaxAI/MiniMax-H3-Image'
        RATIO = %w[1:1 4:3 3:4 3:2 2:3 16:9 9:16].freeze
        QWEN_SIZES = RATIO.zip(%w[2048x2048 2400x1792 1792x2400 2528x1696 1696x2528 2752x1536 1536x2752]).to_h.freeze
        H3_SIZES = (RATIO + ['21:9']).zip(%w[4096x4096 4736x3552 3552x4736 5024x3360
                                             3360x5024 5472x3072 3072x5472 6272x2688]).to_h.freeze

        attr_reader :name

        def initialize(name)
          @name = name
          @sizes = H3_SIZES if minimax?
          @sizes = QWEN_SIZES if qwen?
        end

        def minimax? = /minimax-h3-image/i.match?(name)
        def qwen? = /qwen-image-2\.1\z/i.match?(name)

        def self.transparent_prompt(description)
          text = description.strip.sub(/\.+\z/, '')
          "This is an RGBA image with transparency. #{text}. " \
            'The image has alpha channel and the background is transparent.'
        end

        def default_size = ('4096x4096' if minimax?)

        def size(value)
          return default_size if value.to_s.empty?
          return value unless @sizes && /\A\d+x\d+\z/.match?(value.strip)

          width, height = value.split('x').map(&:to_f)
          return value if width.zero? || height.zero?

          nearest(width / height)
        end

        def dimensions(params)
          width, height = params.values_at(:width, :height)
          return size("#{width}x#{height}") if width.to_i.nonzero? && height.to_i.nonzero?

          ratio = params[:aspectRatio].to_s.strip
          return size(nil) if ratio.empty? || !@sizes

          @sizes[ratio] || from_ratio(ratio)
        end

        def validate_edit(params, count)
          if minimax? && params.key?(:mask)
            raise "#{name} has no masked editing — its edits API has no mask field. " \
                  'Describe the edit in the prompt and pass reference images instead.'
          end
          cap = qwen? ? 10 : 16
          return unless @sizes && count > cap

          raise "#{name} accepts at most #{cap} reference images per edit; got #{count} (image + images)."
        end

        def validate(params, edit: false)
          return unless minimax?

          check_controls(params)
          return unless edit && params.key?(:outputFormat) && params[:outputFormat] != 'png'

          raise "#{name} always returns PNG — output_format is not supported."
        end

        private

        def check_controls(params)
          if params.fetch(:steps, 6) != 6
            raise "#{name} accepts 6 inference steps or none (it is distilled to 6 NFEs) — got #{params[:steps]}."
          end
          if params.fetch(:guidanceScale, 1) != 1
            raise "#{name} accepts a guidance scale of 1 or none (no classifier-free guidance) — " \
                  "got #{params[:guidanceScale]}."
          end
          raise "#{name} has no negative-prompt support — the server rejects the field." if params.key?(:negativePrompt)
        end

        def from_ratio(ratio)
          width, height = ratio.split(':').map(&:to_i)
          return size(nil) if width.to_i.zero? || height.to_i.zero?

          size("#{width}x#{height}")
        end

        def nearest(ratio)
          @sizes.values.min_by do |candidate|
            width, height = candidate.split('x').map(&:to_f)
            (Math.log(width / height) - Math.log(ratio)).abs
          end
        end
      end
    end
  end
end
