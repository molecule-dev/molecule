# frozen_string_literal: true

require 'json'
require 'uri'
require_relative '../../analysis/support'
require_relative 'constants'

module Molecule
  module Core
    module AiTools
      module Playwright
        module TraceArtifacts
          # Request classification (static assets, failures, unanswered, stalled) and formatting helpers.
          module Requests
            STATIC_ASSET_PATH = %r{
              \A/(?:sw|service-worker)\.js(?:[?#]|\z)|/manifest\.webmanifest(?:[?#]|\z)|
              /favicon[^/]*(?:[?#]|\z)|/fonts?/
            }ix
            SHELL_FILE_PATH = %r{
              \A/workbox-[^/]*\.js(?:[?#]|\z)|\A/icons/|
              \A/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|\z)
            }ix
            STATIC_ASSET_DIR = %r{\A/(?:assets|@vite|__mol)/}i
            STATIC_ASSET_TYPES = %w[font image stylesheet script manifest].to_set.freeze
            REQUEST_CANCELLED = /
              \b(?:net::ERR_ABORTED|NS_BINDING_ABORTED|AbortError)\b|
              \A(?:aborted|cancelled|canceled)\z
            /ix
            WRAPPED_DATA_RE = /\A\{\s*"data"\s*:/

            module_function

            def request_path(request)
              url = Analysis::Support.fetch_key(request, :path).to_s
              URI.join('http://trace.local', url).path
            rescue URI::InvalidURIError, URI::BadURIError
              url.split(/[?#]/, 2).first.to_s
            end

            def static_asset_request?(request)
              type = Analysis::Support.fetch_key(request, :type)
              return false if type == 'document'
              return true if !type.nil? && STATIC_ASSET_TYPES.include?(type)

              path = request_path(request)
              STATIC_ASSET_PATH.match?(path) || STATIC_ASSET_DIR.match?(path) || SHELL_FILE_PATH.match?(path)
            end

            def recorded_request_failure?(request)
              failure = Analysis::Support.fetch_key(request, :failure)
              return false unless failure.is_a?(String)

              trimmed = failure.strip
              !trimmed.empty? && !REQUEST_CANCELLED.match?(trimmed)
            end

            def failed_request?(request)
              status = Analysis::Support.fetch_key(request, :status).to_i
              return false if static_asset_request?(request) && status == 404

              status >= 400 || (status <= 0 && recorded_request_failure?(request))
            end

            def unanswered_request?(request)
              return false if static_asset_request?(request)

              Analysis::Support.fetch_key(request, :status).to_i <= 0 && !recorded_request_failure?(request)
            end

            def stalled_document_subresource?(request)
              status = Analysis::Support.fetch_key(request, :status).to_i
              failure = Analysis::Support.fetch_key(request, :failure)
              type = Analysis::Support.fetch_key(request, :type)
              return false if status.positive? || !failure.nil? || %w[document font manifest].include?(type)
              return false if STATIC_ASSET_PATH.match?(request_path(request))

              static_asset_request?(request)
            end

            def same_origin_path(request)
              raw = Analysis::Support.fetch_key(request, :path).to_s.split(/[?#]/, 2).first.to_s
              return nil if !raw.start_with?('/') || raw == '/'

              raw.sub(%r{/+\z}, '')
            end

            def api_path?(path, prefixes)
              list = Array(prefixes).empty? ? [Constants::DEFAULT_API_PREFIX] : prefixes
              list.any? do |prefix|
                base = prefix.end_with?('/') ? prefix[0...-1] : prefix
                path == base || path.start_with?("#{base}/")
              end
            end

            def wrapped_in_data?(text)
              parsed = JSON.parse(text)
              parsed.is_a?(Hash) && parsed.length == 1 && parsed.key?('data')
            rescue JSON::ParserError
              WRAPPED_DATA_RE.match?(text.to_s.strip)
            end

            def same_trace_path?(left, right)
              parts_a = left.to_s.split('/').reject(&:empty?)
              parts_b = right.to_s.split('/').reject(&:empty?)
              return false unless parts_a.length == parts_b.length

              parts_a.each_with_index.all? do |seg, idx|
                seg == parts_b[idx] || seg.start_with?(':') || parts_b[idx].start_with?(':')
              end
            end
          end

          # Failure location matching and integer formatting helpers extended into Formatting.
          module LocationFormatting
            LOCATION_SPLIT_RE = /\A(.*):(\d+)\z/

            def where_of(item)
              spec = item[:spec]
              return 'a failing test' if spec.nil? || spec.empty?

              item[:line].to_i.positive? ? "#{spec}:#{item[:line]}" : spec
            end

            def split_location(location)
              trimmed = location.to_s.strip.sub(%r{\A\./}, '')
              match = LOCATION_SPLIT_RE.match(trimmed)
              match ? { file: match[1], line: match[2].to_i } : { file: trimmed, line: 0 }
            end

            def same_location_file?(left, right)
              left == right || left.end_with?("/#{right}") || right.end_with?("/#{left}")
            end

            def run_failure_of(item, failures)
              spec = item[:spec]
              return nil if spec.nil?

              Array(failures).find do |failure|
                same_location_file?(spec, failure[:spec]) &&
                  item[:line] >= failure[:line] &&
                  item[:line] - failure[:line] <= Constants::RECURRENCE_LINE_WINDOW
              end
            end

            def failure_where_of(item, failures)
              spec = item[:spec]
              return where_of(item) if spec.nil?

              reported = run_failure_of(item, failures) || sole_file_failure(spec, failures)
              return where_of(item) if reported.nil?

              reported[:line].to_i.positive? ? "#{reported[:spec]}:#{reported[:line]}" : reported[:spec]
            end

            def sole_file_failure(spec, failures)
              same = Array(failures).select { |failure| same_location_file?(spec, failure[:spec]) }
              same.length == 1 ? same.first : nil
            end

            def repeats_earlier_failure?(item, earlier)
              return false if item[:spec].nil?

              Array(earlier).any? { |loc| matches_earlier?(item, split_location(loc)) }
            end

            def matches_earlier?(item, before)
              return false unless same_location_file?(item[:spec], before[:file])
              return true if item[:line].zero? || before[:line].zero?

              before[:line] <= item[:line] && item[:line] - before[:line] <= Constants::RECURRENCE_LINE_WINDOW
            end

            def format_us_integer(number)
              number.to_i.to_s.reverse.gsub(/(\d{3})(?=\d)/, '\\1,').reverse
            end
          end

          # Formatting helpers for trace request lines, repeat collapse, clocks, and failure locations.
          module Formatting
            extend LocationFormatting

            module_function

            def body_line(text, max_len)
              one_line = text.to_s.gsub(/\s+/, ' ').strip
              one_line.length > max_len ? "#{one_line[0, max_len]}#{Constants::ELLIPSIS}" : one_line
            end

            def request_label(request)
              path = Analysis::Support.fetch_key(request, :path).to_s
              max_len = Constants::TRACE_NOTE_URL_CHARS
              url = path.length > max_len ? "#{path[0, max_len]}#{Constants::ELLIPSIS}" : path
              "#{Analysis::Support.fetch_key(request, :method)} #{url}"
            end

            def request_line(request)
              request_with_body(request, Constants::TRACE_NOTE_GOT_CHARS)
            end

            def request_with_body(request, got_chars)
              status = format_status(request)
              sent = format_body_clause('sent', Analysis::Support.fetch_key(request, :sent),
                                        Constants::TRACE_NOTE_SENT_CHARS)
              got = format_body_clause('got', Analysis::Support.fetch_key(request, :got), got_chars)
              "#{request_label(request)} #{Constants::ARROW} #{status}#{sent}#{got}"
            end

            def format_status(request)
              code = Analysis::Support.fetch_key(request, :status).to_i
              return code.to_s if code.positive?

              failure = Analysis::Support.fetch_key(request, :failure)
              return 'no response' if failure.nil? || failure.empty?

              "no response (#{body_line(Analysis::Support.redact_secrets(failure),
                                        Constants::TRACE_NOTE_FAILURE_CHARS)})"
            end

            def format_body_clause(label, text, limit)
              return '' if text.nil? || text.empty?

              " #{label} #{body_line(Analysis::Support.redact_secrets(text), limit)}"
            end

            def request_key(request)
              "#{Analysis::Support.fetch_key(request, :method)} #{Analysis::Support.fetch_key(request, :path)} " \
                "#{Analysis::Support.fetch_key(request, :status)}"
            end

            def collapse_requests(requests, repeated)
              counts = index_repeated(repeated)
              out = []
              seen = {}
              Array(requests).each { |req| fold_request(req, counts, seen, out) }
              out
            end

            def index_repeated(repeated)
              counts = {}
              Array(repeated).each do |group|
                key = "#{group[:method]} #{group[:path]}"
                entry = { count: group[:count] }
                entry[:ms] = group[:ms] unless group[:ms].nil?
                counts[key] = entry
              end
              counts
            end

            def fold_request(req, counts, seen, out)
              key = "#{req[:method]} #{req[:path]}"
              existing = seen[key]
              if existing
                existing[:count] += 1 unless counts.key?(key)
                return
              end
              entry = build_folded_entry(req, counts[key])
              seen[key] = entry
              out << entry
            end

            def build_folded_entry(req, traced)
              entry = { request: req, count: [traced&.dig(:count) || 1, 1].max }
              entry[:ms] = traced[:ms] if traced && !traced[:ms].nil?
              entry
            end

            def shown_request(shown, got_chars = nil)
              line = got_chars.nil? ? request_line(shown[:request]) : request_with_body(shown[:request], got_chars)
              return line if shown[:count] <= 1

              span = shown[:ms].nil? ? '' : " (in #{format('%.1f', shown[:ms] / 1000.0)} s)"
              "#{line} #{Constants::TIMES}#{shown[:count]}#{span}"
            end

            def lead_request_line(request)
              "the failing step sent #{request_with_body(request, Constants::TRACE_NOTE_LEAD_GOT_CHARS)}"
            end

            def action_clock(item, start_ms)
              first = item.dig(:actions, 0, :start)
              return "#{start_ms.round} ms" if first.nil? || !first.finite? || start_ms < first

              "+#{format('%.1f', (start_ms - first) / 1000.0)} s"
            end
          end
        end
      end
    end
  end
end
