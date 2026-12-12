# frozen_string_literal: true

require_relative 'snapshot'

module Molecule
  module Utilities
    module AnimationRenderer
      # Request-body validators for animation render HTTP endpoints.
      module RequestValidator
        LAYER_KINDS = %w[rect ellipse line path text image group].freeze
        EASINGS = %w[linear step ease-in ease-out ease-in-out].freeze
        FORMATS = %w[lottie mp4 gif].freeze
        TRANSFORM_KEYS = %i[x y rotation scaleX scaleY opacity].freeze

        module_function

        def parse_request_body(body)
          return { error: 'Request body must be a JSON object' } unless body.is_a?(Hash)

          doc = Snapshot.fetch(body, :doc) || Snapshot.fetch(body, :document)
          return { error: 'Request body must contain `doc` (the animation document)' } unless doc.is_a?(Hash)

          err = validate_doc(doc)
          return { error: err } if err

          raw_opts = Snapshot.fetch(body, :options)
          opts = raw_opts.is_a?(Hash) ? raw_opts : {}
          opt_err = validate_options(opts)
          return { error: opt_err } if opt_err

          { doc:, options: opts }
        end

        def validate_doc(doc)
          return 'doc.layers must be an array' unless Snapshot.fetch(doc, :layers).is_a?(Array)
          return 'doc.width and doc.height must be numbers' unless dims_numeric?(doc)
          return 'doc.duration must be a positive number' unless positive_duration?(doc)
          return 'doc has invalid dimensions, duration, fps or background' unless valid_doc_fields?(doc)
          return 'doc.layers contains a malformed animation layer' unless layers_valid?(Snapshot.fetch(doc, :layers))

          nil
        end

        def dims_numeric?(doc)
          Snapshot.fetch(doc, :width).is_a?(Numeric) && Snapshot.fetch(doc, :height).is_a?(Numeric)
        end

        def positive_duration?(doc)
          dur = Snapshot.fetch(doc, :duration)
          dur.is_a?(Numeric) && dur.positive?
        end

        def valid_doc_fields?(doc)
          finite_number?(Snapshot.fetch(doc, :width)) &&
            finite_number?(Snapshot.fetch(doc, :height)) &&
            finite_number?(Snapshot.fetch(doc, :duration)) &&
            optional_number?(Snapshot.fetch(doc, :fps)) &&
            optional_string?(Snapshot.fetch(doc, :background))
        end

        def validate_options(opts)
          fmt = Snapshot.fetch(opts, :format)
          return 'options.format must be one of: lottie, mp4, gif' unless fmt.nil? || FORMATS.include?(fmt)

          res = Snapshot.fetch(opts, :resolution)
          valid = optional_number?(Snapshot.fetch(opts, :fps)) &&
                  optional_string?(Snapshot.fetch(opts, :jobId)) &&
                  (res.nil? || valid_resolution?(res))
          valid ? nil : 'options has an invalid resolution, fps or jobId'
        end

        def layers_valid?(layers, depth = 0)
          layers.all? { |layer| valid_layer?(layer, depth) }
        end

        def valid_layer?(val, depth = 0)
          return false unless valid_layer_head?(val, depth)

          valid_children?(Snapshot.fetch(val, :children), depth) &&
            valid_transform?(Snapshot.fetch(val, :transform)) &&
            valid_tracks?(Snapshot.fetch(val, :tracks))
        end

        def valid_layer_head?(val, depth)
          depth < 64 && val.is_a?(Hash) &&
            Snapshot.fetch(val, :id).is_a?(String) &&
            Snapshot.fetch(val, :shape).is_a?(Hash) &&
            LAYER_KINDS.include?(Snapshot.fetch(val, :kind))
        end

        def valid_children?(children, depth)
          children.nil? || (children.is_a?(Array) && layers_valid?(children, depth + 1))
        end

        def valid_transform?(transform)
          return true if transform.nil?

          transform.is_a?(Hash) && TRANSFORM_KEYS.all? { |key| optional_number?(Snapshot.fetch(transform, key)) }
        end

        def valid_tracks?(tracks)
          return true if tracks.nil?

          tracks.is_a?(Hash) && tracks.values.all? do |track|
            track.is_a?(Array) && track.all? { |frame| valid_keyframe?(frame) }
          end
        end

        def valid_keyframe?(frame)
          return false unless frame.is_a?(Hash) && finite_number?(Snapshot.fetch(frame, :time))

          val = Snapshot.fetch(frame, :value)
          easing = Snapshot.fetch(frame, :easing)
          (finite_number?(val) || val.is_a?(String)) && (easing.nil? || EASINGS.include?(easing))
        end

        def valid_resolution?(res)
          res.is_a?(Hash) && finite_number?(Snapshot.fetch(res, :width)) && finite_number?(Snapshot.fetch(res, :height))
        end

        def finite_number?(val)
          val.is_a?(Numeric) && val.finite?
        end

        def optional_number?(val)
          val.nil? || finite_number?(val)
        end

        def optional_string?(val)
          val.nil? || val.is_a?(String)
        end
      end
    end
  end
end
