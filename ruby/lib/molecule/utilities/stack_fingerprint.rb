# frozen_string_literal: true

require 'digest/sha1'

module Molecule
  # Parse V8 and Mozilla traces, retaining unknown frames for grouping.
  module StackFingerprint
    ANON = '<anonymous>'
    ALIAS = /\s+\[as\s+[^\]]+\]\s*\z/
    LOCATION = /\A(.*?):(\d+)(?::(\d+))?\z/
    V8 = /\Aat\s+(?:(.+?)\s+\()?(.*?)\)?\z/
    MOZ = /\A(.*?)@(.+?)\z/
    MARKERS = %w[/node_modules/ /src/ /dist/ /lib/ /build/ /app/].freeze

    module_function

    def parse_stack_frames(stack)
      lines = stack.to_s.lines.map(&:strip).reject(&:empty?)
      lines.shift unless lines.first&.match?(/\Aat\b|@/)
      lines.map { |line| parse(line) }
    end

    def parse(raw)
      return frame(raw, ANON, '', false) if raw == 'at <anonymous>'
      return v8(raw, V8.match(raw)) if raw.start_with?('at ') && V8.match?(raw)
      return moz(raw, MOZ.match(raw)) if MOZ.match?(raw)

      { function: '<unknown>', file: raw, raw:, isEval: false, isNative: false }
    end

    def frame(raw, name, path, evaluated)
      parts = LOCATION.match(path.strip)
      file = parts ? parts[1] : path.strip
      native = native?(file, raw)
      { function: name, file:, line: parts&.[](2)&.to_i, column: parts&.[](3)&.to_i, raw:,
        isEval: evaluated, isNative: native }.compact
    end

    def native?(file, raw)
      file.start_with?('node:') || file == 'native' || (raw.start_with?('at ') && raw.include?('(native)'))
    end

    def v8(raw, match)
      fn = (match[1] || ANON).strip
      path = match[2].strip.delete_prefix('(')
      evaluated = fn == 'eval' || path.match?(/\beval at\b/)
      path = path[/eval at .+?, (.+)\z/, 1] || path if evaluated
      v8_frame(raw, fn.sub(ALIAS, ''), path, evaluated)
    end

    def v8_frame(raw, name, path, evaluated)
      fn = name
      if path.empty? && fn.include?(':')
        path = fn
        fn = ANON
      end
      frame(raw, fn.end_with?('.<anonymous>') ? ANON : fn, path, evaluated)
    end

    def moz(raw, match)
      fn = match[1].strip
      path = match[2].strip
      inner = path[/>\s*(?:eval|Function)(?:\s+|:)(.+)\z/, 1]
      frame(raw, fn.empty? ? ANON : fn, inner || path, !inner.nil?)
    end

    def normalize_frame(item, options = {})
      return { function: '<eval>', file: '<eval>' } if item[:isEval]

      name = item[:function].strip.sub(ALIAS, '').sub(/\A(?:Object|Module)\.(?=\S)/, '')
      path = normalize_path(item[:function] == '<unknown>' ? item[:raw] : item[:file])
      file = Array(options[:pathNormalizers]).reduce(path) { |value, fn| fn.call(value) }
      { function: name.empty? ? ANON : name, file: }
    end

    def normalize_path(path)
      clean = path.delete_prefix('file://').tr('\\', '/').sub(%r{\A[a-z]:/}i, '/')
      clean = clean.sub(%r{\A/(?:private/)?var/folders/[^/]+/[^/]+/T/}, '/tmp/')
      marker = MARKERS.find { |part| clean.include?(part) }
      clean = clean[(clean.rindex(marker) + 1)..] if marker
      clean.sub(/\.[a-f0-9]{6,32}(\.[a-z]+)\z/i, '\1')
           .sub(/-[a-f0-9]{6,32}(\.[a-z]+)\z/i, '\1').sub(/\?.*\z/, '')
           .gsub(%r{(@[a-z0-9-]+/[a-z0-9-]+|[a-z0-9-]+)@[\w.+-]+/}i, '\1/')
    end

    def identity(input, options)
      parts = []
      parts << "type:#{input[:type]}" if options.fetch(:includeType, true) && !input[:type].to_s.empty?
      parts << "message:#{input[:message]}" if options[:includeMessage] && !input[:message].to_s.empty?
      parts
    end

    def fingerprint_error(input, options = {})
      parts = identity(input, options)
      frames = parse_stack_frames(input[:stack])[0...options.fetch(:topFrames, 5)]
      parts << "bare:#{input[:type]}:#{input[:message]}" if frames.empty?
      frames.each do |entry|
        row = normalize_frame(entry, options)
        parts << "frame:#{row[:function]}|#{row[:file]}"
      end
      Digest::SHA1.hexdigest(parts.join("\n"))
    end

    def group_errors(errors, options = {})
      groups = {}
      errors.each do |item|
        fingerprint = fingerprint_error(item, options)
        group = groups[fingerprint] ||= { fingerprint:, count: 0, sampleError: item }
        group[:count] += 1
      end
      groups.values.each_with_index.sort_by { |row, i| [-row[:count], i] }.map(&:first)
    end
  end
end
