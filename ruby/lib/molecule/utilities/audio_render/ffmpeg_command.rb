# frozen_string_literal: true

require_relative 'helpers'

module Molecule
  module Utilities
    module AudioRender
      # Effect translation and value validation for ffmpeg audio filter graphs.
      module FilterEffects
        UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f]/
        SAFE_CHANNEL_ID = /\A[A-Za-z0-9_-]{1,64}\z/
        SAFE_FILTER_VALUE = /\A[A-Za-z0-9._+-]+\z/

        module_function

        def sanitize_audio_path(value, label)
          raise "#{label}: must be a non-empty string" unless value.is_a?(String) && !value.empty?
          raise "#{label}: contains a control character" if UNSAFE_PATH_CHARS.match?(value)
          raise "#{label}: must not start with '-'" if value.start_with?('-')
          raise "#{label}: must not contain '..' path segments" if value.split(%r{[\\/]}).include?('..')

          value
        end

        def assert_safe_channel_id(value)
          return value if value.is_a?(String) && SAFE_CHANNEL_ID.match?(value)

          raise 'channel id must be 1-64 characters of [A-Za-z0-9_-]'
        end

        def escape_filter_value(value)
          if value.is_a?(Numeric)
            raise "Filter value must be finite, received #{value}" unless value.finite?

            return Helpers.format_number(value)
          end
          unless value.is_a?(String) && SAFE_FILTER_VALUE.match?(value)
            raise "Filter value must match /^[A-Za-z0-9._+-]+$/, received \"#{value}\""
          end

          value
        end

        def effect_to_filter(effect)
          params = Helpers.fetch(effect, :params) || {}
          case Helpers.fetch(effect, :kind)
          when 'gain' then gain_filter(params)
          when 'lowpass' then freq_filter('lowpass', params)
          when 'highpass' then freq_filter('highpass', params)
          when 'reverb' then reverb_filter(params)
          end
        end

        def gain_filter(params)
          gain = Helpers.fetch(params, :gain)
          gain = Helpers.fetch(params, :value) if gain.nil?
          gain.nil? ? nil : "volume=#{escape_filter_value(gain)}"
        end

        def freq_filter(name, params)
          freq = Helpers.fetch(params, :frequency)
          freq = Helpers.fetch(params, :f) if freq.nil?
          "#{name}=f=#{escape_filter_value(freq.nil? ? 1000 : freq)}"
        end

        def reverb_filter(params)
          delays = Helpers.fetch(params, :delays) || '60'
          decays = Helpers.fetch(params, :decays) || '0.4'
          "aecho=0.8:0.9:#{escape_filter_value(delays)}:#{escape_filter_value(decays)}"
        end
      end

      # Per-channel filter sub-graph construction (clips, mix, volume, pan, effects).
      module ChannelFilterBuilder
        module_function

        def build(channel, start_index)
          clips = Helpers.fetch(channel, :clips) || []
          return { filters: [], out_label: '', input_count: 0 } if clips.empty?

          filters, labels = build_clip_filters(channel, clips, start_index)
          mixed = append_mix_filter(filters, labels, Helpers.fetch(channel, :id))
          out_label = append_post_filters(filters, channel, mixed)
          { filters:, out_label:, input_count: clips.length }
        end

        def build_clip_filters(channel, clips, start_index)
          id = Helpers.fetch(channel, :id)
          filters = []
          labels = []
          clips.each_with_index do |clip, idx|
            label = "c#{id}_#{idx}"
            filters << "[#{start_index + idx}:a]#{clip_chain(clip).join(',')}[#{label}]"
            labels << "[#{label}]"
          end
          [filters, labels]
        end

        def clip_chain(clip)
          parts = []
          offset = Helpers.fetch(clip, :sourceOffset)
          parts << "atrim=start=#{FilterEffects.escape_filter_value(offset)}" if offset&.positive?
          duration = [0, Helpers.fetch(clip, :duration)].max
          parts << "atrim=duration=#{FilterEffects.escape_filter_value(duration)}"
          parts << 'asetpts=PTS-STARTPTS'
          start_ms = [0, (Helpers.fetch(clip, :startTime) * 1000).round].max
          parts << "adelay=#{start_ms}|#{start_ms}" if start_ms.positive?
          parts
        end

        def append_mix_filter(filters, labels, channel_id)
          mixed = "ch#{channel_id}_mixed"
          expr = if labels.length == 1
                   "#{labels[0]}anull[#{mixed}]"
                 else
                   "#{labels.join}amix=inputs=#{labels.length}:duration=longest:dropout_transition=0[#{mixed}]"
                 end
          filters << expr
          mixed
        end

        def append_post_filters(filters, channel, mixed)
          post = collect_post_filters(channel)
          return mixed if post.empty?

          final = "ch#{Helpers.fetch(channel, :id)}_out"
          filters << "[#{mixed}]#{post.join(',')}[#{final}]"
          final
        end

        def collect_post_filters(channel)
          post = volume_and_pan_filters(channel)
          (Helpers.fetch(channel, :effects) || []).each do |effect|
            frag = FilterEffects.effect_to_filter(effect)
            post << frag if frag
          end
          post
        end

        def volume_and_pan_filters(channel)
          post = []
          vol = Helpers.fetch(channel, :volume)
          post << "volume=#{FilterEffects.escape_filter_value(vol)}" if !vol.nil? && vol != 1
          pan = Helpers.fetch(channel, :pan)
          post << pan_filter(pan) if !pan.nil? && pan != 0
          post
        end

        def pan_filter(pan)
          left = FilterEffects.escape_filter_value(format('%.4f', [0.0, 1.0 - pan].max))
          right = FilterEffects.escape_filter_value(format('%.4f', [0.0, 1.0 + pan].max))
          "pan=stereo|c0=#{left}*c0|c1=#{right}*c1"
        end
      end

      # Pure argv builder for offline ffmpeg multi-track audio mixdown.
      module FfmpegCommand
        LOCAL_PROTOCOLS = 'file'
        REMOTE_PROTOCOLS = 'file,http,https,tcp,tls,crypto'

        module_function

        def sanitize_audio_path(value, label) = FilterEffects.sanitize_audio_path(value, label)
        def assert_safe_channel_id(value) = FilterEffects.assert_safe_channel_id(value)

        def build_ffmpeg_args(session, options, output_path)
          safe_out = sanitize_audio_path(output_path, 'outputPath')
          state = { args: ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error'],
                    fragments: [], labels: [], idx: 0 }
          collect_channels(session, options, state)
          out_label = finalize_mix(session, options, state)
          append_output_args(state[:args], state[:fragments], out_label, options, safe_out)
          { args: state[:args], filterGraph: state[:fragments].join(';'), outputStreamLabel: out_label }
        end

        def collect_channels(session, options, state)
          protocols = Helpers.fetch(options, :allowRemoteSources).equal?(true) ? REMOTE_PROTOCOLS : LOCAL_PROTOCOLS
          (Helpers.fetch(session, :channels) || []).each do |channel|
            next if Helpers.fetch(channel, :muted) || (Helpers.fetch(channel, :clips) || []).empty?

            add_channel(channel, protocols, state)
          end
        end

        def add_channel(channel, protocols, state)
          id = assert_safe_channel_id(Helpers.fetch(channel, :id))
          append_channel_inputs(channel, id, protocols, state[:args])
          built = ChannelFilterBuilder.build(channel, state[:idx])
          state[:fragments].concat(built[:filters])
          state[:labels] << "[#{built[:out_label]}]" unless built[:out_label].empty?
          state[:idx] += built[:input_count]
        end

        def append_channel_inputs(channel, id, protocols, args)
          Helpers.fetch(channel, :clips).each do |clip|
            url = sanitize_audio_path(Helpers.fetch(clip, :audioUrl), "channel #{id} clip audioUrl")
            args.push('-protocol_whitelist', protocols, '-i', url)
          end
        end

        def finalize_mix(session, options, state)
          out_label = mix_active_labels(session, options, state)
          master = Helpers.fetch(session, :masterVolume)
          return out_label if master.nil? || master == 1

          next_label = "#{out_label}_master"
          state[:fragments] << "[#{out_label}]volume=#{FilterEffects.escape_filter_value(master)}[#{next_label}]"
          next_label
        end

        def mix_active_labels(session, options, state)
          labels = state[:labels]
          return add_silent_input(session, options, state) if labels.empty?
          return labels[0][1..-2] if labels.length == 1

          state[:fragments] << "#{labels.join}amix=inputs=#{labels.length}:duration=longest:dropout_transition=0[mix]"
          'mix'
        end

        def add_silent_input(session, options, state)
          layout = Helpers.fetch(options, :channels) == 1 ? 'mono' : 'stereo'
          rate = FilterEffects.escape_filter_value(Helpers.fetch(options, :sampleRate))
          dur = FilterEffects.escape_filter_value(Helpers.fetch(session, :duration))
          state[:args].push('-f', 'lavfi', '-t', dur, '-i', "anullsrc=channel_layout=#{layout}:sample_rate=#{rate}")
          state[:fragments] << "[#{state[:idx]}:a]anull[silent]"
          'silent'
        end

        def append_output_args(args, fragments, out_label, options, safe_out)
          graph = fragments.join(';')
          args.push('-filter_complex', graph, '-map', "[#{out_label}]") unless graph.empty?
          args.push('-ar', FilterEffects.escape_filter_value(Helpers.fetch(options, :sampleRate)))
          args.push('-ac', FilterEffects.escape_filter_value(Helpers.fetch(options, :channels)))
          push_format_args(args, Helpers.fetch(options, :format), Helpers.fetch(options, :bitrate))
          args << safe_out
        end

        def push_format_args(args, format, bitrate)
          case format
          when 'wav' then args.push('-c:a', 'pcm_s16le', '-f', 'wav')
          when 'mp3'
            args.push('-c:a', 'libmp3lame', '-f', 'mp3')
            args.push('-b:a', FilterEffects.escape_filter_value(bitrate)) if bitrate && !bitrate.empty?
          when 'flac' then args.push('-c:a', 'flac', '-f', 'flac')
          end
        end
      end
    end
  end
end
