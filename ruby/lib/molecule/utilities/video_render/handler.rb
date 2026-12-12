# frozen_string_literal: true

require_relative 'build_ffmpeg_args'
require_relative 'helpers'
require_relative 'media_paths'
require_relative 'render_video'

module Molecule
  module Utilities
    module VideoRender
      # Validates and confines untrusted video-render HTTP request payloads.
      module EnqueueBodyParser
        module_function

        def parse(body, media_root, output_dir)
          err = validate_body(body)
          return { error: err } if err

          timeline = Helpers.fetch(body, :timeline) || Helpers.fetch(body, :video)
          build_result(timeline, Helpers.fetch(body, :options) || {}, media_root, output_dir)
        rescue StandardError => e
          { error: e.message || 'Invalid request' }
        end

        def validate_body(body)
          return 'Request body must be a JSON object' unless body.is_a?(Hash)

          timeline = Helpers.fetch(body, :timeline) || Helpers.fetch(body, :video)
          return 'Request body must contain `timeline`' unless timeline.is_a?(Hash)

          raw_opts = Helpers.fetch(body, :options)
          return '`options` must be an object' unless raw_opts.nil? || raw_opts.is_a?(Hash)

          nil
        end

        def build_result(timeline, client, media_root, output_dir)
          fmt_raw = Helpers.fetch(client, :format)
          format = fmt_raw.nil? ? 'mp4' : Validators.assert_allowed_format(fmt_raw)
          options = build_options(client, format, output_dir)
          { timeline: confine_timeline(timeline, media_root), options: }
        end

        def build_options(client, format, output_dir)
          {
            format:,
            outputPath: MediaPaths.create_output_path(output_dir, format),
            resolution: Helpers.fetch(client, :resolution),
            fps: Helpers.fetch(client, :fps),
            codec: Helpers.fetch(client, :codec),
            crf: Helpers.fetch(client, :crf)
          }.compact
        end

        def confine_timeline(timeline, media_root)
          tracks = Helpers.fetch(timeline, :tracks)
          return timeline unless tracks.is_a?(Array)

          timeline.merge(tracks: tracks.map { |track| confine_track(track, media_root) })
        end

        def confine_track(track, media_root)
          return track unless track.is_a?(Hash) && Helpers.fetch(track, :clips).is_a?(Array)

          track_id = Helpers.fetch(track, :id)
          clips = Helpers.fetch(track, :clips).map { |clip| confine_clip(clip, track_id, media_root) }
          track.merge(clips:)
        end

        def confine_clip(clip, track_id, media_root)
          clip_id = clip.is_a?(Hash) ? Helpers.fetch(clip, :id) : nil
          src = clip.is_a?(Hash) ? Helpers.fetch(clip, :source) : nil
          resolved = MediaPaths.resolve_media_source(src, media_root, "track[#{track_id}].clip[#{clip_id}].source")
          (clip.is_a?(Hash) ? clip : {}).merge(source: resolved)
        end
      end

      # Framework-neutral HTTP handlers for video render enqueue, status, and cancel.
      module Handler
        module_function

        def create_enqueue_render_handler(handler_options)
          opts = handler_options || {}
          media_root = Helpers.fetch(opts, :mediaRoot)
          output_dir = Helpers.fetch(opts, :outputDir)
          raise TypeError, 'createEnqueueRenderHandler requires a mediaRoot directory' unless valid_dir?(media_root)
          raise TypeError, 'createEnqueueRenderHandler requires an outputDir directory' unless valid_dir?(output_dir)

          validator = Helpers.fetch(opts, :validate)
          ->(req, res) { handle_enqueue(req, res, media_root, output_dir, validator) }
        end

        def create_get_render_status_handler
          ->(req, res) { handle_status(req, res) }
        end

        def create_cancel_render_handler
          ->(req, res) { handle_cancel(req, res) }
        end

        def valid_dir?(value)
          value.is_a?(String) && !value.empty?
        end

        def handle_enqueue(req, res, media_root, output_dir, validator)
          parsed = EnqueueBodyParser.parse(Helpers.fetch(req, :body), media_root, output_dir)
          return respond(res, 400, { error: parsed[:error] }) if parsed.key?(:error)
          return unless run_validator?(validator, parsed, res)

          submit_render(parsed, res)
        end

        def run_validator?(validator, parsed, res)
          return true unless validator

          validator.call(parsed[:timeline], parsed[:options])
          true
        rescue StandardError => e
          respond(res, 400, { error: e.message || 'Validation failed' })
          false
        end

        def submit_render(parsed, res)
          job = RenderVideo.render_video(parsed[:timeline], parsed[:options])
          respond(res, 202, job)
        rescue StandardError => e
          respond(res, 400, { error: e.message || 'Render failed' })
        end

        def handle_status(req, res)
          id = extract_id(req)
          return respond(res, 400, { error: 'Missing :id path parameter' }) unless id

          status = RenderVideo.get_render_status(id)
          code = unknown_job?(status) ? 404 : 200
          respond(res, code, status)
        end

        def handle_cancel(req, res)
          id = extract_id(req)
          return respond(res, 400, { error: 'Missing :id path parameter' }) unless id

          status = RenderVideo.cancel_render(id)
          code = unknown_job?(status) ? 404 : 200
          respond(res, code, status)
        end

        def unknown_job?(status)
          status[:status] == 'failed' && status[:error] == 'Unknown jobId'
        end

        def extract_id(req)
          params = Helpers.fetch(req, :params)
          id = params.is_a?(Hash) ? Helpers.fetch(params, :id) : nil
          id.is_a?(String) && !id.empty? ? id : nil
        end

        def respond(res, code, body)
          call_res(res, :setStatus, code)
          call_res(res, :sendJson, body)
        end

        def call_res(res, name, arg)
          fn = res.is_a?(Hash) ? Helpers.fetch(res, name) : nil
          return fn.call(arg) if fn

          res.public_send(name, arg)
        end
      end
    end
  end
end
