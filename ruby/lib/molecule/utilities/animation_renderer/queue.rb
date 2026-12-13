# frozen_string_literal: true

require 'json'
require_relative 'snapshot'

module Molecule
  module Utilities
    module AnimationRenderer
      # Minimal thread-safe cancellation signal mirroring AbortSignal.
      class AbortSignal
        def initialize
          @aborted = false
          @mutex = Mutex.new
        end

        def aborted?
          @mutex.synchronize { @aborted }
        end

        def abort!
          @mutex.synchronize { @aborted = true }
        end
      end

      # Thread-safe future representing a RenderJob's `done` completion promise.
      class RenderFuture
        def initialize
          @mutex = Mutex.new
          @cv = ConditionVariable.new
          @settled = false
          @value = nil
          @error = nil
        end

        def resolve(val)
          @mutex.synchronize do
            return if @settled

            @settled = true
            @value = val
            @cv.broadcast
          end
        end

        def reject(err)
          @mutex.synchronize do
            return if @settled

            @settled = true
            @error = err
            @cv.broadcast
          end
        end

        def value
          @mutex.synchronize do
            @cv.wait(@mutex) until @settled
            raise @error if @error

            @value
          end
        end

        def wait
          @mutex.synchronize { @cv.wait(@mutex) until @settled }
        end
      end

      # Snapshot builder helper for RenderQueue jobs.
      module JobSnapshot
        module_function

        def build(job)
          snap = {
            'id' => job[:id], 'status' => job[:status], 'format' => job[:format],
            'totalFrames' => job[:totalFrames], 'framesRendered' => job[:framesRendered]
          }
          attach_result(snap, job[:result])
          snap['error'] = job[:error] if job[:error]
          snap
        end

        def attach_result(snap, result)
          return unless result

          snap['contentType'] = result[:contentType]
          snap['extension'] = result[:extension]
        end
      end

      # Job execution lifecycle helpers included into RenderQueue.
      module RenderQueueExecution
        private

        def execute_record(rec)
          progress = ->(frame) { update_progress(rec, frame) }
          res = @runner.call(rec[:doc], rec[:options], rec[:signal], progress)
          finish_success(rec, res)
        rescue StandardError => e
          finish_failure(rec, e)
        ensure
          @mutex.synchronize { @running -= 1 }
          dispatch
        end

        def update_progress(rec, frame)
          @mutex.synchronize { rec[:job][:framesRendered] = frame if rec[:job][:status] == 'rendering' }
        end

        def finish_success(rec, res)
          @mutex.synchronize do
            return if rec[:job][:status] == 'cancelled'

            rec[:job][:status] = 'complete'
            rec[:job][:result] = res
            rec[:job][:framesRendered] = rec[:options][:totalFrames]
            rec[:future].resolve(res)
          end
        end

        def finish_failure(rec, err)
          @mutex.synchronize do
            return if rec[:job][:status] == 'cancelled'

            rec[:job][:status] = 'failed'
            rec[:job][:error] = err.message
            rec[:future].reject(err)
          end
        end
      end

      # In-process concurrent job queue for animation rendering.
      class RenderQueue
        include RenderQueueExecution

        TERMINAL = %w[complete cancelled failed].freeze

        def initialize(options)
          opts = options || {}
          @concurrency = parse_concurrency(opts)
          @runner = Snapshot.fetch(opts, :runner)
          @mutex = Mutex.new
          @jobs = {}
          @waiting = []
          @running = 0
        end

        def parse_concurrency(opts)
          val = Snapshot.fetch(opts, :concurrency)
          num = val.nil? ? 1 : val
          raise TypeError, 'Animation renderer concurrency must be positive' unless num.is_a?(Integer) && num >= 1

          num
        end

        def submit(doc, options, id)
          rec = @mutex.synchronize { enqueue_record(doc, options, id) }
          dispatch
          rec[:job]
        end

        def snapshot(id)
          @mutex.synchronize { @jobs[id] ? JobSnapshot.build(@jobs[id][:job]) : nil }
        end

        def result(id)
          @mutex.synchronize { @jobs[id]&.dig(:job, :result) }
        end

        def cancel?(id)
          @mutex.synchronize { cancel_locked?(id) }
        end

        private

        def cancel_locked?(id)
          rec = @jobs[id]
          return false if rec.nil? || TERMINAL.include?(rec[:job][:status])

          rec[:job][:status] = 'cancelled'
          rec[:signal].abort!
          rec[:future].reject(StandardError.new('cancelled'))
          @waiting.delete(id)
          true
        end

        def enqueue_record(doc, options, id)
          raise StandardError, 'An animation job already uses that id' if @jobs.key?(id)

          future = RenderFuture.new
          job = {
            id:, status: 'queued', format: options[:format],
            totalFrames: options[:totalFrames], framesRendered: 0, done: future
          }
          @waiting << id
          @jobs[id] = { job:, doc:, options:, signal: AbortSignal.new, future: }
        end

        def dispatch
          to_start = @mutex.synchronize { pop_runnable_records }
          to_start.each { |rec| Thread.new { execute_record(rec) } }
        end

        def pop_runnable_records
          started = []
          while @running < @concurrency && !@waiting.empty?
            rec = @jobs[@waiting.shift]
            next if rec.nil? || rec[:job][:status] == 'cancelled'

            @running += 1
            rec[:job][:status] = 'rendering'
            started << rec
          end
          started
        end
      end

      # Standard runner dispatching lottie serialization or canvas+ffmpeg rasterization.
      module StandardRunner
        module_function

        def make_standard_runner(adapters)
          lambda do |doc, options, signal, on_progress|
            return render_lottie(adapters, doc, options, on_progress) if options[:format] == 'lottie'

            render_raster(adapters, doc, options, signal, on_progress)
          end
        end

        def render_lottie(adapters, doc, options, on_progress)
          to_lottie = Snapshot.fetch(adapters, :toLottie)
          json = to_lottie.call(doc, { fps: options[:fps], width: options[:width], height: options[:height] })
          buffer = JSON.generate(json).b
          on_progress.call(options[:totalFrames])
          { buffer:, contentType: 'application/json', extension: 'json', frameCount: options[:totalFrames] }
        end

        def render_raster(adapters, doc, options, signal, on_progress)
          canvas = Snapshot.fetch(adapters, :canvas)
          ffmpeg = Snapshot.fetch(adapters, :ffmpeg)
          raise StandardError, 'Canvas adapter required for mp4/gif formats' unless canvas
          raise StandardError, 'Ffmpeg adapter required for mp4/gif formats' unless ffmpeg

          frames = rasterize_frames(adapters, doc, options, { signal:, on_progress: })
          encode_frames(ffmpeg, frames, options, signal)
        end

        def rasterize_frames(adapters, doc, options, run_ctx)
          ctx = { snap: Snapshot.fetch(adapters, :snapshotAtTime), canvas: Snapshot.fetch(adapters, :canvas),
                  doc:, fps: options[:fps],
                  frame_opts: { format: 'png', width: options[:width], height: options[:height] },
                  signal: run_ctx[:signal], on_progress: run_ctx[:on_progress] }
          (0...options[:totalFrames]).map { |idx| rasterize_one(ctx, idx) }
        end

        def rasterize_one(ctx, idx)
          raise StandardError, 'cancelled' if ctx[:signal].aborted?

          res = invoke(ctx[:canvas], :renderFrame, ctx[:snap].call(ctx[:doc], idx.to_f / ctx[:fps]), ctx[:frame_opts])
          ctx[:on_progress].call(idx + 1)
          Snapshot.fetch(res, :buffer)
        end

        def encode_frames(ffmpeg, frames, options, signal)
          raise StandardError, 'cancelled' if signal.aborted?

          enc_opts = { fps: options[:fps], width: options[:width], height: options[:height] }
          method_name = options[:format] == 'mp4' ? :encodeMp4 : :encodeGif
          buffer = invoke(ffmpeg, method_name, frames, enc_opts)
          {
            buffer:,
            contentType: options[:format] == 'mp4' ? 'video/mp4' : 'image/gif',
            extension: options[:format],
            frameCount: options[:totalFrames]
          }
        end

        def invoke(adapter, name, *)
          fn = adapter.is_a?(Hash) ? (adapter[name] || adapter[name.to_s]) : nil
          return fn.call(*) if fn

          adapter.public_send(name, *)
        end
      end
    end
  end
end
