# frozen_string_literal: true

require 'fileutils'
require 'open3'
require 'tmpdir'
require_relative 'm3u8'
require_relative 'validate'

module Molecule
  module Providers
    # HLS media streaming provider backed by ffmpeg and pure-Ruby M3U8 generation.
    module MediaStreaming
      # Builds ffmpeg CLI argument lists for HLS segmentation and transcoding.
      module FfmpegArgs
        module_function

        def stream(input_path, seg_dur, output_dir)
          [
            '-protocol_whitelist', 'file,crypto', '-i', input_path, '-codec', 'copy',
            '-start_number', '0', '-hls_time', seg_dur.to_s, '-hls_list_size', '0',
            '-hls_segment_filename', File.join(output_dir, 'seg-%03d.ts'),
            '-f', 'hls', File.join(output_dir, 'index.m3u8')
          ]
        end

        def transcode(input_path, prof, prof_dir, seg_dur)
          codec = (prof[:codec] || 'h264').to_s
          [
            '-protocol_whitelist', 'file,crypto', '-i', input_path,
            '-c:v', codec == 'h264' ? 'libx264' : codec, '-b:v', prof[:videoBitrate].to_s,
            '-c:a', 'aac', '-b:a', prof[:audioBitrate].to_s,
            '-vf', "scale=#{prof[:width]}:#{prof[:height]}", '-start_number', '0',
            '-hls_time', seg_dur.to_s, '-hls_list_size', '0',
            '-hls_segment_filename', File.join(prof_dir, 'seg-%03d.ts'),
            '-f', 'hls', File.join(prof_dir, 'index.m3u8')
          ]
        end
      end

      # HLS implementation of StreamingProvider matching @molecule/api-media-streaming-hls.
      class HlsProvider
        @counter = 0

        class << self
          def next_stream_id
            @counter += 1
            "hls-#{(Time.now.to_f * 1000).to_i}-#{@counter}"
          end
        end

        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @ffmpeg_path = cfg.fetch(:ffmpegPath, 'ffmpeg')
          @output_base_path = cfg.fetch(:outputBasePath, Dir.tmpdir)
          @segment_duration = cfg.fetch(:segmentDuration, 6)
          @hls_version = cfg.fetch(:hlsVersion, 3)
          @runner = cfg[:runner] || method(:run_ffmpeg)
          @segment_store = {}
        end

        def create_stream(input, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          stream_id = self.class.next_stream_id
          seg_dur = opts[:segmentDuration] || @segment_duration
          output_dir = File.join(opts[:outputPath] || @output_base_path, stream_id)
          FileUtils.mkdir_p(output_dir)
          @runner.call(@ffmpeg_path, FfmpegArgs.stream(prepare_input(input, output_dir), seg_dur, output_dir))
          build_stream_manifest(stream_id, output_dir, seg_dur)
        end

        def transcode(input, profiles)
          stream_id = self.class.next_stream_id
          output_dir = File.join(@output_base_path, stream_id)
          FileUtils.mkdir_p(output_dir)
          input_path = prepare_input(input, output_dir)
          variants = profiles.map { |prof| transcode_profile(stream_id, output_dir, input_path, prof) }
          File.write(File.join(output_dir, 'master.m3u8'), M3u8.generate_master_playlist(variants))
          { id: stream_id, masterManifestUri: "/#{stream_id}/master.m3u8", variants: }
        end

        def generate_manifest(segments, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          M3u8.generate_media_playlist(segments, version: @hls_version,
                                                 targetDuration: opts[:segmentDuration] || @segment_duration)
        end

        def get_segment(stream_id, segment_index)
          Validate.assert_safe_path_component(stream_id, 'stream id')
          Validate.assert_segment_index(segment_index)
          cached = @segment_store["#{stream_id}:#{segment_index}"]
          return cached if cached

          path = Validate.resolve_within_base(@output_base_path, stream_id, format('seg-%03d.ts', segment_index))
          File.binread(path)
        end

        private

        def prepare_input(input, dir)
          if input.is_a?(String) && input.encoding != Encoding::ASCII_8BIT
            return Validate.assert_local_input_path(input)
          end

          path = File.join(dir, 'input.tmp')
          File.binwrite(path, input.b)
          path
        end

        def build_stream_manifest(stream_id, output_dir, seg_dur)
          segments = parse_segments(output_dir, "/#{stream_id}", seg_dur)
          segments.each do |seg|
            fname = seg[:uri].split('/').last
            @segment_store["#{stream_id}:#{seg[:index]}"] = File.binread(File.join(output_dir, fname))
          end
          { id: stream_id, protocol: 'hls', manifestUri: "/#{stream_id}/index.m3u8",
            duration: segments.sum { |s| s[:duration] }, segments: }
        end

        def parse_segments(dir, base_uri, seg_dur)
          Dir.children(dir).select { |f| f.end_with?('.ts') }.sort.each_with_index.map do |file, idx|
            { index: idx, duration: seg_dur, uri: "#{base_uri}/#{file}" }
          end
        end

        def transcode_profile(stream_id, output_dir, input_path, raw_profile)
          prof = raw_profile.transform_keys(&:to_sym)
          Validate.assert_safe_path_component(prof[:name], 'profile name')
          prof_dir = Validate.resolve_within_base(output_dir, prof[:name])
          FileUtils.mkdir_p(prof_dir)
          @runner.call(@ffmpeg_path, FfmpegArgs.transcode(input_path, prof, prof_dir, @segment_duration))
          { profile: prof[:name], uri: "/#{stream_id}/#{prof[:name]}/index.m3u8",
            width: prof[:width], height: prof[:height], bitrate: prof[:videoBitrate] }
        end

        def run_ffmpeg(bin, args)
          _out, err, status = Open3.capture3(bin, *args)
          raise "ffmpeg failed: #{err.strip}" unless status.success?
        end
      end

      module_function

      def create_provider(config = {}) = HlsProvider.new(config)
      def generate_media_playlist(segments, options = {}) = M3u8.generate_media_playlist(segments, options)
      def generate_master_playlist(variants) = M3u8.generate_master_playlist(variants)
      def assert_safe_path_component(value, label) = Validate.assert_safe_path_component(value, label)
      def assert_segment_index(index) = Validate.assert_segment_index(index)
      def resolve_within_base(base, *parts) = Validate.resolve_within_base(base, *parts)
    end
  end
end
