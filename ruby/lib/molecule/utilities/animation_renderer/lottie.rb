# frozen_string_literal: true

require_relative 'interpolate'
require_relative 'snapshot'

module Molecule
  module Utilities
    module AnimationRenderer
      # Track, shape, and easing serialization helpers for Lottie output.
      module LottieHelpers
        SHAPE_TYPES = {
          'rect' => 'rc', 'ellipse' => 'el', 'line' => 'sh', 'path' => 'sh',
          'text' => 'tx', 'image' => 'im', 'group' => 'gr'
        }.freeze

        EASINGS = {
          nil => { 'i' => { 'x' => [1].freeze, 'y' => [1].freeze }.freeze,
                   'o' => { 'x' => [0].freeze, 'y' => [0].freeze }.freeze }.freeze,
          'linear' => { 'i' => { 'x' => [1].freeze, 'y' => [1].freeze }.freeze,
                        'o' => { 'x' => [0].freeze, 'y' => [0].freeze }.freeze }.freeze,
          'step' => { 'h' => 1 }.freeze,
          'ease-in' => { 'i' => { 'x' => [1].freeze, 'y' => [1].freeze }.freeze,
                         'o' => { 'x' => [0.42].freeze, 'y' => [0].freeze }.freeze }.freeze,
          'ease-out' => { 'i' => { 'x' => [0.58].freeze, 'y' => [1].freeze }.freeze,
                          'o' => { 'x' => [0].freeze, 'y' => [0].freeze }.freeze }.freeze,
          'ease-in-out' => { 'i' => { 'x' => [0.58].freeze, 'y' => [1].freeze }.freeze,
                             'o' => { 'x' => [0.42].freeze, 'y' => [0].freeze }.freeze }.freeze
        }.freeze

        module_function

        def track_value_at(track, idx, fallback)
          return fallback unless track && !track.empty?

          frame = track[[idx, track.length - 1].min]
          val = Snapshot.fetch(frame, :value)
          val.is_a?(Numeric) ? val : fallback
        end

        def scalar_track(track, static_val, fps, scale100: false)
          return { 'a' => 0, 'k' => static_val } if track.nil? || track.empty?

          if track.length == 1
            raw = Snapshot.fetch(track[0], :value)
            val = raw.is_a?(Numeric) ? raw : static_val
            return { 'a' => 0, 'k' => scale100 ? val * 100 : val }
          end
          { 'a' => 1, 'k' => build_scalar_keyframes(track, fps, scale100) }
        end

        def build_scalar_keyframes(track, fps, scale100)
          track.map do |frame|
            raw = Snapshot.fetch(frame, :value)
            num = raw.is_a?(Numeric) ? raw : 0
            scaled = scale100 ? num * 100 : num
            { 't' => Interpolate.js_round(Snapshot.fetch(frame, :time) * fps), 's' => [scaled] }
              .merge(easing_to_lottie(Snapshot.fetch(frame, :easing)))
          end
        end

        def easing_to_lottie(easing)
          EASINGS.fetch(easing) { raise StandardError, "Unknown easing: #{easing}" }
        end

        def to_shape(layer)
          kind = Snapshot.fetch(layer, :kind)
          ty = SHAPE_TYPES.fetch(kind.to_s) { raise StandardError, "Unknown shape kind: #{kind}" }
          {
            'ty' => ty,
            'nm' => "#{Snapshot.fetch(layer, :id)}-shape",
            'kind' => kind,
            'payload' => Snapshot.fetch(layer, :shape)
          }
        end

        def track_for(tracks, name)
          tracks[name] || tracks[name.to_sym]
        end

        def num_or(hash, key, fallback)
          val = Snapshot.fetch(hash, key)
          val.nil? ? fallback : val
        end

        def merge_keyframe_times(track_a, track_b)
          times = ((track_a || []) + (track_b || [])).map { |frame| Snapshot.fetch(frame, :time) }
          times.uniq.sort
        end
      end

      # Lottie 5.7.6 JSON serializer for AnimationDocuments.
      module Lottie
        LOTTIE_VERSION = '5.7.6'

        module_function

        def to_lottie(doc, options)
          fps = Snapshot.fetch(options, :fps)
          total_frames = [1, (Snapshot.fetch(doc, :duration).to_f * fps).floor].max
          layers = (Snapshot.fetch(doc, :layers) || []).each_with_index.map do |layer, idx|
            to_lottie_layer(layer, idx, total_frames, fps)
          end
          build_root(fps, total_frames, options, layers)
        end

        def build_root(fps, total_frames, options, layers)
          {
            'v' => LOTTIE_VERSION, 'fr' => fps, 'ip' => 0, 'op' => total_frames,
            'w' => Snapshot.fetch(options, :width), 'h' => Snapshot.fetch(options, :height),
            'nm' => 'molecule-animation', 'ddd' => 0, 'assets' => [], 'layers' => layers
          }
        end

        def to_lottie_layer(layer, index, total_frames, fps)
          {
            'nm' => Snapshot.fetch(layer, :id), 'ty' => 4, 'ind' => index, 'sr' => 1,
            'ip' => 0, 'op' => total_frames, 'st' => 0, 'bm' => 0,
            'ks' => to_lottie_transform(layer, fps), 'shapes' => [LottieHelpers.to_shape(layer)]
          }
        end

        def to_lottie_transform(layer, fps)
          tracks = Snapshot.fetch(layer, :tracks) || {}
          transform = Snapshot.fetch(layer, :transform) || {}
          {
            'a' => { 'a' => 0, 'k' => [0, 0, 0] },
            'p' => position_track(tracks, transform, fps),
            's' => scaled_track(tracks, transform, :scaleX, fps, 1),
            'r' => LottieHelpers.scalar_track(LottieHelpers.track_for(tracks, 'transform.rotation'),
                                              LottieHelpers.num_or(transform, :rotation, 0), fps),
            'o' => scaled_track(tracks, transform, :opacity, fps, 1)
          }
        end

        def scaled_track(tracks, transform, field, fps, default_val)
          track = LottieHelpers.track_for(tracks, "transform.#{field}")
          LottieHelpers.scalar_track(track, LottieHelpers.num_or(transform, field, default_val) * 100, fps,
                                     scale100: true)
        end

        def position_track(tracks, transform, fps)
          pair = [LottieHelpers.track_for(tracks, 'transform.x'), LottieHelpers.track_for(tracks, 'transform.y')]
          unless pair[0] || pair[1]
            return { 'a' => 0, 'k' => [LottieHelpers.num_or(transform, :x, 0),
                                       LottieHelpers.num_or(transform, :y, 0), 0] }
          end

          times = LottieHelpers.merge_keyframe_times(pair[0], pair[1])
          context = { transform:, fps: }
          { 'a' => 1, 'k' => times.each_with_index.map { |time, idx| position_kf(time, idx, pair, context) } }
        end

        def position_kf(time, idx, pair, context)
          coords = [axis_value(pair[0], idx, context[:transform], :x),
                    axis_value(pair[1], idx, context[:transform], :y), 0]
          { 't' => Interpolate.js_round(time * context[:fps]), 's' => coords }
            .merge(LottieHelpers.easing_to_lottie(keyframe_easing(pair, idx)))
        end

        def keyframe_easing(pair, idx)
          ref_kf = (pair[0] && pair[0][idx]) || (pair[1] && pair[1][idx])
          ref_kf ? Snapshot.fetch(ref_kf, :easing) : nil
        end

        def axis_value(track, idx, transform, axis)
          LottieHelpers.track_value_at(track, idx, LottieHelpers.num_or(transform, axis, 0))
        end
      end
    end
  end
end
