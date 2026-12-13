# frozen_string_literal: true

require_relative 'helpers'

module Molecule
  module Utilities
    module VideoRender
      # Validation primitives for video render timelines, clips, tracks, and effects.
      module Validators
        SAFE_PATH_RE = %r{\A[A-Za-z0-9_./:\-+@%]+\z}
        ALLOWED_FORMATS = %w[mp4 webm].freeze
        ALLOWED_CODECS = %w[libx264 libx265 libvpx libvpx-vp9 libaom-av1].freeze

        module_function

        def assert_safe_path(value, label)
          raise TypeError, "#{label} must be a string" unless value.is_a?(String)
          raise TypeError, "#{label} length out of range" if value.empty? || value.length > 2048
          if value.start_with?('-')
            raise TypeError, "#{label} must not start with '-' (would be parsed as ffmpeg option)"
          end
          unless SAFE_PATH_RE.match?(value)
            raise TypeError, "#{label} contains characters outside the safe set [A-Za-z0-9_./:\\-+@%]"
          end
          raise TypeError, "#{label} must not contain '..' path segments" if value.split('/').include?('..')

          nil
        end

        def assert_allowed_format(value)
          return value if value.is_a?(String) && ALLOWED_FORMATS.include?(value)

          raise TypeError, "options.format must be one of: #{ALLOWED_FORMATS.join(', ')}"
        end

        def assert_allowed_codec(value)
          return value if value.is_a?(String) && ALLOWED_CODECS.include?(value)

          raise TypeError, "options.codec must be one of: #{ALLOWED_CODECS.join(', ')}"
        end

        def assert_finite_non_negative(value, label, max = 86_400)
          unless Helpers.finite_number?(value) && value >= 0
            raise TypeError, "#{label} must be a finite non-negative number"
          end
          raise TypeError, "#{label} exceeds maximum of #{max}" if value > max

          value
        end

        def assert_even_dimension(value, label)
          raise TypeError, "#{label} must be a positive integer" unless Helpers.integral?(value) && value.positive?

          int_val = value.to_i
          raise TypeError, "#{label} must be even" if int_val.odd?
          raise TypeError, "#{label} exceeds maximum of 8192" if int_val > 8192

          int_val
        end

        def assert_valid_clip(clip, track_id)
          id = Helpers.fetch(clip, :id)
          raise TypeError, "track[#{track_id}].clip.id must be a non-empty string" unless id.is_a?(String) && !id.empty?

          prefix = "track[#{track_id}].clip[#{id}]"
          validate_clip_fields(clip, prefix)
          clip
        end

        def validate_clip_fields(clip, prefix)
          assert_safe_path(Helpers.fetch(clip, :source), "#{prefix}.source")
          assert_finite_non_negative(Helpers.fetch(clip, :start), "#{prefix}.start")
          assert_finite_non_negative(Helpers.fetch(clip, :duration), "#{prefix}.duration")
          src_start = Helpers.fetch(clip, :sourceStart)
          assert_finite_non_negative(src_start, "#{prefix}.sourceStart") unless src_start.nil?
          validate_clip_volume(Helpers.fetch(clip, :volume), prefix)
        end

        def validate_clip_volume(volume, prefix)
          return if volume.nil?
          return if Helpers.finite_number?(volume) && volume >= 0 && volume <= 8

          raise TypeError, "#{prefix}.volume must be in [0, 8]"
        end

        def assert_valid_track(track)
          id = assert_track_header(track)
          clips = Helpers.fetch(track, :clips)
          raise TypeError, "track[#{id}].clips must be an array" unless clips.is_a?(Array)

          clips.each { |clip| assert_valid_clip(clip, id) }
          (Helpers.fetch(track, :effects) || []).each { |effect| EffectFilters.effect_to_filter(effect) }
          track
        end

        def assert_track_header(track)
          id = Helpers.fetch(track, :id)
          raise TypeError, 'track.id must be a non-empty string' unless id.is_a?(String) && !id.empty?
          unless %w[video audio].include?(Helpers.fetch(track, :kind))
            raise TypeError, "track[#{id}].kind must be 'video' or 'audio'"
          end

          id
        end

        def assert_valid_timeline(timeline)
          assert_finite_non_negative(Helpers.fetch(timeline, :duration), 'timeline.duration')
          res = Helpers.fetch(timeline, :resolution) || {}
          assert_even_dimension(Helpers.fetch(res, :width), 'timeline.resolution.width')
          assert_even_dimension(Helpers.fetch(res, :height), 'timeline.resolution.height')
          validate_fps_and_tracks(timeline)
          timeline
        end

        def validate_fps_and_tracks(timeline)
          fps = Helpers.fetch(timeline, :fps)
          unless Helpers.finite_number?(fps) && fps.positive? && fps <= 240
            raise TypeError, "timeline.fps must be a finite positive number \u2264 240"
          end

          tracks = Helpers.fetch(timeline, :tracks)
          raise TypeError, 'timeline.tracks must be an array' unless tracks.is_a?(Array)

          tracks.each { |track| assert_valid_track(track) }
        end
      end

      # Allow-listed ffmpeg filter translation for VideoEffect definitions.
      module EffectFilters
        module_function

        def effect_to_filter(effect)
          start = Validators.assert_finite_non_negative(Helpers.fetch(effect, :start), 'effect.start')
          duration = Validators.assert_finite_non_negative(Helpers.fetch(effect, :duration), 'effect.duration')
          params = Helpers.fetch(effect, :params) || {}
          translate_effect(Helpers.fetch(effect, :kind), start, duration, params)
        end

        def translate_effect(kind, start, duration, params)
          case kind
          when 'fade-in', 'crossfade' then fade_filter('in', start, duration)
          when 'fade-out' then fade_filter('out', start, duration)
          when 'crop' then crop_filter(params)
          when 'scale' then scale_filter(params)
          when 'volume' then volume_filter(params)
          else raise TypeError, "Unsupported effect kind: #{kind}"
          end
        end

        def fade_filter(direction, start, duration)
          "fade=t=#{direction}:st=#{Helpers.format_number(start)}:d=#{Helpers.format_number(duration)}"
        end

        def crop_filter(params)
          width = Validators.assert_even_dimension(Helpers.fetch(params, :width), 'effect.params.width')
          height = Validators.assert_even_dimension(Helpers.fetch(params, :height), 'effect.params.height')
          x_val = Validators.assert_finite_non_negative(Helpers.fetch(params, :x) || 0, 'effect.params.x', 8192)
          y_val = Validators.assert_finite_non_negative(Helpers.fetch(params, :y) || 0, 'effect.params.y', 8192)
          "crop=#{width}:#{height}:#{Helpers.format_number(x_val)}:#{Helpers.format_number(y_val)}"
        end

        def scale_filter(params)
          width = Validators.assert_even_dimension(Helpers.fetch(params, :width), 'effect.params.width')
          height = Validators.assert_even_dimension(Helpers.fetch(params, :height), 'effect.params.height')
          "scale=#{width}:#{height}"
        end

        def volume_filter(params)
          level = Helpers.fetch(params, :level)
          unless Helpers.finite_number?(level) && level >= 0 && level <= 8
            raise TypeError, 'effect.params.level must be a finite number in [0, 8]'
          end

          "volume=#{Helpers.format_number(level)}"
        end
      end

      # Pure argv builder turning a VideoTimeline + options into a frozen ffmpeg argument vector.
      module BuildFfmpegArgs
        LOCAL_PROTOCOLS = 'file'
        REMOTE_PROTOCOLS = 'file,http,https,tcp,tls,crypto'

        module_function

        def effect_to_filter(effect) = EffectFilters.effect_to_filter(effect)

        def build_ffmpeg_args(message)
          timeline = Helpers.fetch(message, :timeline)
          options = Helpers.fetch(message, :options)
          validate_message(timeline, options)
          args = ['-nostdin']
          input_count = append_clip_inputs(args, timeline, options)
          append_effect_filters(args, timeline)
          append_encoding_flags(args, timeline, options)
          verify_input_count(args, input_count)
          args.freeze
        end

        def validate_message(timeline, options)
          Validators.assert_valid_timeline(timeline)
          Validators.assert_safe_path(Helpers.fetch(options, :outputPath), 'options.outputPath')
          Validators.assert_allowed_format(Helpers.fetch(options, :format))
          Validators.assert_allowed_codec(Helpers.fetch(options, :codec))
        end

        def append_clip_inputs(args, timeline, options)
          protocols = Helpers.fetch(options, :allowRemoteSources).equal?(true) ? REMOTE_PROTOCOLS : LOCAL_PROTOCOLS
          clips = Helpers.fetch(timeline, :tracks).flat_map { |track| Helpers.fetch(track, :clips) }
          clips.each { |clip| append_clip_arg(args, clip, protocols) }
          clips.length
        end

        def append_clip_arg(args, clip, protocols)
          src_start = Helpers.fetch(clip, :sourceStart)
          args.push('-ss', Helpers.format_number(src_start)) if src_start&.positive?
          args.push('-t', Helpers.format_number(Helpers.fetch(clip, :duration)))
          args.push('-protocol_whitelist', protocols, '-i', Helpers.fetch(clip, :source))
        end

        def append_effect_filters(args, timeline)
          tokens = Helpers.fetch(timeline, :tracks).flat_map do |track|
            (Helpers.fetch(track, :effects) || []).map { |effect| effect_to_filter(effect) }
          end
          args.push('-filter_complex', tokens.join(',')) unless tokens.empty?
        end

        def append_encoding_flags(args, timeline, options)
          args.push('-c:v', Helpers.fetch(options, :codec))
          args.push('-r', Helpers.format_number(Helpers.fetch(options, :fps) || Helpers.fetch(timeline, :fps)))
          args.push('-s', format_resolution(timeline, options))
          append_crf(args, Helpers.fetch(options, :crf))
          args.push('-f', Helpers.fetch(options, :format), '-y', Helpers.fetch(options, :outputPath))
        end

        def format_resolution(timeline, options)
          res = Helpers.fetch(options, :resolution)
          t_res = Helpers.fetch(timeline, :resolution)
          width = (res.is_a?(Hash) ? Helpers.fetch(res, :width) : nil) || Helpers.fetch(t_res, :width)
          height = (res.is_a?(Hash) ? Helpers.fetch(res, :height) : nil) || Helpers.fetch(t_res, :height)
          "#{Helpers.format_number(width)}x#{Helpers.format_number(height)}"
        end

        def append_crf(args, crf)
          return if crf.nil?
          unless Helpers.finite_number?(crf) && crf >= 0 && crf <= 63
            raise TypeError, 'options.crf must be a finite number in [0, 63]'
          end

          args.push('-crf', Helpers.format_number(crf))
        end

        def verify_input_count(args, expected)
          actual = args.count('-i')
          return if actual == expected

          raise "internal: argv has #{actual} -i flags, expected #{expected}"
        end
      end
    end
  end
end
