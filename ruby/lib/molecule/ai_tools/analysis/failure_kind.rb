# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Classifies runner failure output into transport connection, HTTP status, or assertion layers.
        module FailureKind
          CONNECTION_FAILURES = [
            ['empty', /\(\s*52\)\s*Empty reply from server/],
            ['timeout', /\(\s*28\)\s*Operation timed out|Operation timed out after \d+/],
            ['dns', /\(\s*6\)\s*Could not resolve host|Could not resolve host/],
            [
              'tls',
              /\(\s*(?:35|51|58|59|60|77|83|90|91)\)\s|SSL connect error|SSL certificate problem|
              self[- ]signed certificate|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED/ix
            ],
            [
              'refused',
              /\(\s*7\)\s*(?:Failed to connect|Couldn't connect)|Failed to connect to\s|Couldn't connect to server/
            ],
            ['reset', /\(\s*5[56]\)\s*(?:Recv|Send) failure|Connection reset by peer|socket hang up/],
            ['timeout', /net::ERR_(?:CONNECTION_)?TIMED_OUT|\bETIMEDOUT\b/],
            ['dns', /net::ERR_NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|\bENOTFOUND\b|\bEAI_AGAIN\b/],
            ['refused', /net::ERR_CONNECTION_REFUSED|\bECONNREFUSED\b/],
            ['empty', /net::ERR_EMPTY_RESPONSE/],
            ['reset', /net::ERR_CONNECTION_(?:RESET|CLOSED|ABORTED)|\bECONNRESET\b/],
            ['tls', /net::ERR_(?:CERT|SSL|BAD_SSL)\w*/i]
          ].freeze

          STATUS_FAILURE = %r{
            ^\s*error:\s*Assert\sstatus\scode\b|actual\svalue\sis\s<\d{3}>|
            \bHTTP(?:/[\d.]+)?\s+[1-5]\d{2}\b|Expected[:\s]+[1-5]\d{2}\b|\.status\(\)
          }x

          ASSERTION_FAILURE = /
            ^\s*error:\s*Assert\b|\bAssertionError\b|\bexpect\(|
            \bExpected[:\s]|\bReceived[:\s]|\bjsonpath\b|^\s*Error:
          /x

          HURL_AT = /-->\s+(\S+?):(\d+)(?::\d+)?\s*$/
          SPEC_AT = %r{([\w./~-]+\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?}
          WAITED_MS = /Operation timed out after (\d+) milliseconds/
          WAITED_PLAYWRIGHT = /(?<!Test )\bTimeout (\d+)ms exceeded/

          module_function

          def classify_run_failure(text)
            body = text.to_s
            return nil if body.strip.empty?

            connection = match_connection_failure(body)
            return connection if connection

            classify_response_failure(body)
          end

          def all_connection_failures?(failures)
            list = Array(failures)
            !list.empty? && list.all? { |failure| Support.fetch_key(failure, :kind) == 'connection' }
          end

          singleton_class.alias_method(:all_connection_failures, :all_connection_failures?)

          def match_connection_failure(body)
            pair = CONNECTION_FAILURES.find { |_kind, pattern| pattern.match?(body) }
            return nil unless pair

            build_connection_result(pair[0], body)
          end

          def build_connection_result(kind, body)
            result = { kind: 'connection', connection: kind }
            location = failure_location(body)
            result[:at] = location if location
            seconds = waited_seconds(body)
            result[:seconds] = seconds if seconds
            result
          end

          def classify_response_failure(body)
            kind = response_failure_kind(body)
            return nil unless kind

            location = failure_location(body)
            location ? { kind: kind, at: location } : { kind: kind }
          end

          def response_failure_kind(body)
            return 'status' if STATUS_FAILURE.match?(body)
            return 'assertion' if ASSERTION_FAILURE.match?(body)

            nil
          end

          def failure_location(text)
            hurl = HURL_AT.match(text)
            return "#{hurl[1]}:#{hurl[2]}" if hurl

            spec = SPEC_AT.match(text)
            spec ? "#{spec[1]}:#{spec[2]}" : nil
          end

          def waited_seconds(text)
            match = WAITED_MS.match(text) || WAITED_PLAYWRIGHT.match(text)
            match ? (match[1].to_i / 1000.0).round : nil
          end
        end
      end
    end
  end
end
