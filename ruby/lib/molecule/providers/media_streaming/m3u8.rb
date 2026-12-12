# frozen_string_literal: true

module Molecule
  module Providers
    module MediaStreaming
      # Pure-Ruby M3U8 media and master playlist builders matching @molecule/api-media-streaming-hls.
      module M3u8
        module_function

        def generate_media_playlist(segments, options = {})
          opts = (options || {}).transform_keys(&:to_sym)
          version = opts.fetch(:version, 3)
          target_duration = opts[:targetDuration] || max_duration(segments)
          media_seq = opts.fetch(:mediaSequence, 0)
          ptype = opts.fetch(:playlistType, 'vod').to_s.upcase
          lines = media_header(version, target_duration, media_seq, ptype)
          append_segments(lines, segments)
          lines.push('#EXT-X-ENDLIST', '').join("\n")
        end

        def max_duration(segments)
          durations = segments.map { |seg| (seg[:duration] || seg['duration']).to_f }
          (durations.max || 0.0).ceil
        end

        def media_header(version, target_duration, media_seq, ptype)
          [
            '#EXTM3U',
            "#EXT-X-VERSION:#{version}",
            "#EXT-X-TARGETDURATION:#{target_duration}",
            "#EXT-X-MEDIA-SEQUENCE:#{media_seq}",
            "#EXT-X-PLAYLIST-TYPE:#{ptype}"
          ]
        end

        def append_segments(lines, segments)
          segments.each do |raw|
            seg = raw.transform_keys(&:to_sym)
            lines << "#EXTINF:#{format('%.6f', seg[:duration].to_f)},"
            lines << seg[:uri].to_s
          end
        end

        def generate_master_playlist(variants)
          lines = ['#EXTM3U']
          variants.each do |raw|
            var = raw.transform_keys(&:to_sym)
            lines << "#EXT-X-STREAM-INF:BANDWIDTH=#{var[:bitrate]},RESOLUTION=#{var[:width]}x#{var[:height]}," \
                     "NAME=\"#{var[:profile]}\""
            lines << var[:uri].to_s
          end
          lines.push('').join("\n")
        end
      end
    end
  end
end
