# frozen_string_literal: true

require_relative 'renderer'
require_relative 'validator'

module Molecule
  module Utilities
    module AnimationRenderer
      # Framework-neutral HTTP handlers for animation render, status, and cancel.
      module Handler
        SAFE_ID_RE = /\A[a-zA-Z0-9_.-]+\z/

        module_function

        def create_animation_render_handler(handler_options = {})
          opts = handler_options || {}
          ->(req, res) { handle_submit(req, res, opts) }
        end

        def create_animation_status_handler
          ->(req, res) { handle_status(req, res) }
        end

        def create_animation_cancel_handler
          ->(req, res) { handle_cancel(req, res) }
        end

        def handle_submit(req, res, handler_options)
          parsed = RequestValidator.parse_request_body(Snapshot.fetch(req, :body))
          return send_error(res, 400, parsed[:error]) if parsed[:error]

          return unless custom_validator_passed?(parsed, handler_options, res)

          submit_job(parsed, res)
        end

        def custom_validator_passed?(parsed, handler_options, res)
          validator = Snapshot.fetch(handler_options, :validate)
          return true unless validator

          validator.call(parsed[:doc], parsed[:options])
          true
        rescue StandardError => e
          send_error(res, 400, e.message || 'Validation failed')
          false
        end

        def submit_job(parsed, res)
          job = DefaultQueue.ensure_renderer.render_animation(parsed[:doc], parsed[:options])
          call_res(res, :setStatus, 202)
          call_res(res, :sendJson, {
                     'id' => job[:id], 'status' => job[:status],
                     'format' => job[:format], 'totalFrames' => job[:totalFrames]
                   })
        rescue StandardError => e
          send_error(res, 400, e.message || 'Render failed')
        end

        def handle_status(req, res)
          id, snap = lookup_job(req, res)
          return unless snap

          call_res(res, :setStatus, 200)
          result = download_requested?(req) ? DefaultQueue.current&.result(id) : nil
          return send_download(res, id, result) if result

          call_res(res, :sendJson, snap)
        end

        def send_download(res, id, result)
          name = SAFE_ID_RE.match?(id) ? id : 'animation'
          call_res(res, :setHeader, 'Content-Type', result[:contentType])
          call_res(res, :setHeader, 'Content-Length', result[:buffer].bytesize.to_s)
          call_res(res, :setHeader, 'Content-Disposition', %(attachment; filename="#{name}.#{result[:extension]}"))
          call_res(res, :sendBuffer, result[:buffer])
        end

        def handle_cancel(req, res)
          id, snap = lookup_job(req, res)
          return unless snap

          return send_error(res, 409, 'Job already finished') unless DefaultQueue.ensure_renderer.cancel_render?(id)

          call_res(res, :setStatus, 200)
          call_res(res, :sendJson, { 'id' => id, 'status' => 'cancelled' })
        end

        def lookup_job(req, res)
          params = Snapshot.fetch(req, :params)
          id = params.is_a?(Hash) ? Snapshot.fetch(params, :id) : nil
          return send_missing(res, 400, 'Missing job id') if id.nil? || id.empty?

          snap = DefaultQueue.ensure_renderer.get_render_status(id)
          return send_missing(res, 404, 'Job not found') unless snap

          [id, snap]
        end

        def send_missing(res, status, message)
          send_error(res, status, message)
          [nil, nil]
        end

        def download_requested?(req)
          query = Snapshot.fetch(req, :query)
          query.is_a?(Hash) && Snapshot.fetch(query, :download) == '1'
        end

        def send_error(res, status, message)
          call_res(res, :setStatus, status)
          call_res(res, :sendJson, { 'error' => message })
        end

        def call_res(res, name, *)
          fn = res.is_a?(Hash) ? (res[name] || res[name.to_s]) : nil
          return fn.call(*) if fn

          res.public_send(name, *)
        end
      end
    end
  end
end
