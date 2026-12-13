# frozen_string_literal: true

require 'json'
require_relative '../../http'

module Molecule
  module Providers
    module Translations
      # Raised when MADLAD-400 does not support the requested target language.
      class UnsupportedLanguageError < StandardError
        attr_reader :code, :target_lang

        def initialize(message, target_lang)
          @code = 'UNSUPPORTED_LANGUAGE'
          @target_lang = target_lang
          super(message)
        end
      end

      # Raised when the MADLAD sidecar returns a non-retryable HTTP error.
      class MadladSidecarError < StandardError
        attr_reader :status

        def initialize(message, status)
          @status = status
          super(message)
        end
      end

      # Language-code normalization and display names for MADLAD-400 target tokens.
      module MadladLanguages
        CHINESE = {
          'zh' => 'zh', 'zh-cn' => 'zh', 'zh-sg' => 'zh', 'zh-hans' => 'zh',
          'zh-tw' => 'zh_Hant', 'zh-hk' => 'zh_Hant', 'zh-mo' => 'zh_Hant', 'zh-hant' => 'zh_Hant'
        }.freeze
        ALIASES = { 'nb' => 'no', 'iw' => 'he', 'in' => 'id', 'tl' => 'fil' }.freeze
        SPECIAL_NAMES = { 'zh-Hans' => 'Simplified Chinese', 'zh-Hant' => 'Traditional Chinese' }.freeze
        TAG_RE = /\A[a-z]{2,3}(?:-[a-z0-9]{2,8})*\z/i

        module_function

        def to_madlad_language(code, known = nil)
          trimmed = code.strip
          return trimmed if known&.include?(trimmed)

          lower = trimmed.downcase.tr('_', '-')
          chinese = CHINESE[lower] || (lower.start_with?('zh-') ? chinese_script(lower) : nil)
          return chinese if chinese

          base = lower.split('-').first
          ALIASES.fetch(base, base)
        end

        def chinese_script(lower)
          /-(hant|tw|hk|mo)(-|\z)/.match?(lower) ? 'zh_Hant' : 'zh'
        end

        def language_name(code)
          tag = code.tr('_', '-')
          return SPECIAL_NAMES[tag] if SPECIAL_NAMES.key?(tag)
          return code unless TAG_RE.match?(tag)

          icu_display_name(tag, code)
        end

        def icu_display_name(tag, fallback)
          require_relative '../../i18n/icu'
          name = Molecule::I18n::ICU.render { |*args| Molecule::I18n::ICU.uloc_getDisplayName(tag, 'en', *args) }
          name.empty? ? fallback : name
        rescue StandardError, LoadError
          fallback
        end
      end

      # Four-pass placeholder protection and piece assembly for MADLAD-400.
      module MadladProtect
        MARKER_FORMS = [
          { name: 'brackets', write: ->(i) { "[#{i}]" }, find: /\[\s*(\d+)\s*\]/ }.freeze,
          { name: 'xml', write: ->(i) { "<x#{i}/>" }, find: %r{<\s*x\s*(\d+)\s*/?\s*>} }.freeze,
          { name: 'tokens', write: ->(i) { "⟦#{i}⟧" }, find: /⟦\s*(\d+)\s*⟧/ }.freeze
        ].freeze

        module_function

        def protect_pattern(protect)
          tokens = Array(protect).uniq.reject(&:empty?).sort_by { |token| -token.encode('UTF-16LE').bytesize }
          tokens.empty? ? nil : Regexp.union(tokens)
        end

        def split_protected(text, protect)
          pattern = protect_pattern(protect)
          pieces = []
          originals = []
          last = scan_protected(text, pattern, pieces, originals)
          pieces << text[last..]
          { pieces:, originals: }
        end

        def scan_protected(text, pattern, pieces, originals)
          return 0 unless pattern

          last = 0
          text.scan(pattern) do
            match = Regexp.last_match
            pieces << text[last...match.begin(0)]
            originals << match[0]
            last = match.end(0)
          end
          last
        end

        def mask_with(pieces, form)
          pieces.each_with_index.reduce(+'') do |out, (piece, idx)|
            idx.zero? ? out << piece : out << form[:write].call(idx - 1) << piece
          end
        end

        def markers_intact?(translated, count, form)
          found = translated.scan(form[:find]).flatten.map(&:to_i).sort
          found == (0...count).to_a
        end

        def unmask_with(translated, originals, form)
          translated.gsub(form[:find]) { |match| originals[Regexp.last_match(1).to_i] || match }
        end

        def translatable?(piece) = /[\p{L}\p{N}]/.match?(piece)

        def assemble_pieces(pieces, translated_pieces, originals)
          mapped = pieces.each_with_index.map { |piece, idx| format_piece(piece, translated_pieces[idx]) }
          mapped.each_with_index.reduce(+'') do |out, (piece, idx)|
            idx.zero? ? out << piece : out << originals[idx - 1] << piece
          end
        end

        def format_piece(piece, translated)
          return piece unless translatable?(piece)

          lead = /\A\s*/.match(piece)[0]
          trail = /\s*\z/.match(piece)[0]
          "#{lead}#{translated.strip}#{trail}"
        end
      end

      # HTTP JSON transport with exponential backoff for MADLAD-400 sidecar.
      module MadladTransport
        RETRYABLE = [502, 503, 504].freeze
        MAX_RETRIES = 3

        private

        def fetch_languages
          return @languages if @languages

          @languages = request(:get, '/languages').fetch(:languages)
        rescue StandardError
          @languages = nil
          raise
        end

        def send_texts(texts, target)
          size = [1, @config.fetch(:batchSize, 32)].max
          texts.each_slice(size).flat_map do |slice|
            body = { texts: slice, target:, beamSize: @config.fetch(:beamSize, 1),
                     maxLength: @config.fetch(:maxLength, 256) }
            request(:post, '/translate', body).fetch(:translations)
          end
        end

        def request(method, path, body = nil)
          (MAX_RETRIES + 1).times do |attempt|
            @sleeper.call((500 * (2**attempt)) / 1000.0) if attempt.positive?
            result = attempt_request(method, path, body)
            return result if result != :retry
          end
          raise "MADLAD sidecar at #{@base_url} did not answer #{path}"
        end

        def attempt_request(method, path, body)
          response = exchange(method, "#{@base_url}#{path}", body)
          return JSON.parse(response[:data].to_s, symbolize_names: true) if (200..299).cover?(response.fetch(:status))

          error = build_sidecar_error(path, response)
          RETRYABLE.include?(error.status) ? :retry : raise(error)
        rescue MadladSidecarError
          raise
        rescue StandardError
          :retry
        end

        def exchange(method, url, body)
          opts = { headers: request_headers(body), responseType: 'text', timeout: @config.fetch(:timeoutMs, 600_000) }
          return Molecule::HTTP.post(url, body, **opts) if method == :post

          Molecule::HTTP.get(url, **opts)
        rescue Molecule::HTTP::Error => e
          e.response || raise
        end

        def request_headers(body)
          headers = {}
          headers['content-type'] = 'application/json' unless body.nil?
          headers['authorization'] = "Bearer #{@api_key}" unless @api_key.empty?
          headers
        end

        def build_sidecar_error(path, response)
          status = response.fetch(:status)
          detail = extract_error_detail(response[:data].to_s, status)
          MadladSidecarError.new("MADLAD sidecar #{path} error (#{status}): #{detail}", status)
        end

        def extract_error_detail(text, status)
          fallback = text[0, 200].to_s.empty? ? "HTTP #{status}" : text[0, 200]
          parsed = JSON.parse(text, symbolize_names: true)
          parsed.is_a?(Hash) && parsed[:error] ? parsed[:error] : fallback
        rescue JSON::ParserError
          fallback
        end
      end

      # MADLAD-400 translation provider talking to the local CTranslate2 HTTP sidecar.
      class Madlad
        include MadladTransport

        def initialize(sleeper: ->(seconds) { sleep(seconds) }, **config)
          @config = config
          @sleeper = sleeper
          @base_url = (config[:baseUrl] || ENV['MADLAD_BASE_URL'] || 'http://127.0.0.1:8765').sub(%r{/+\z}, '')
          @api_key = config[:apiKey] || ENV['MADLAD_API_KEY'] || ''
          @languages = nil
          @characters_translated = 0
        end

        def name = 'madlad'
        def usage = { characterCount: @characters_translated, characterLimit: Float::INFINITY }
        alias get_usage usage

        def translate(params)
          texts = Array(params.fetch(:text))
          return { translations: [] } if texts.empty?

          target = validate_target(params.fetch(:targetLang))
          @characters_translated += texts.sum { |text| text.encode('UTF-16LE').bytesize / 2 }
          out = translate_protected(texts, params[:protect] || [], target)
          format_translations(out, params[:sourceLang] || '')
        end

        def get_supported_languages(_type = nil)
          fetch_languages.map { |language| { language:, name: MadladLanguages.language_name(language) } }
        end

        private

        def format_translations(texts, detected)
          { translations: texts.map { |text| { text: text || '', detectedSourceLang: detected } } }
        end

        def validate_target(raw_target)
          known = fetch_languages.to_set
          target = MadladLanguages.to_madlad_language(raw_target, known)
          return target if known.include?(target)

          raise UnsupportedLanguageError.new(
            %(MADLAD-400 has no target language "#{raw_target}" (looked for <2#{target}>).), raw_target
          )
        end

        def translate_protected(texts, protect, target)
          splits = texts.map { |text| MadladProtect.split_protected(text, protect) }
          out = Array.new(texts.length)
          todo = run_marker_passes(splits, out, target)
          run_piece_fallback(todo, splits, out, target) unless todo.empty?
          out
        end

        def run_marker_passes(splits, out, target)
          todo = splits.each_index.to_a
          MadladProtect::MARKER_FORMS.each do |form|
            break if todo.empty?

            translated = send_texts(todo.map { |idx| MadladProtect.mask_with(splits[idx][:pieces], form) }, target)
            todo = apply_marker_pass(todo, splits, translated, form, out)
          end
          todo
        end

        def apply_marker_pass(todo, splits, translated, form, out)
          todo.each_with_index.with_object([]) do |(idx, pos), failed|
            originals = splits[idx][:originals]
            if MadladProtect.markers_intact?(translated[pos], originals.length, form)
              out[idx] = MadladProtect.unmask_with(translated[pos], originals, form)
            else
              failed << idx
            end
          end
        end

        def run_piece_fallback(todo, splits, out, target)
          jobs = collect_piece_jobs(todo, splits)
          translated = send_texts(jobs.map { |job| job[:piece].strip }, target)
          piece_map = apply_piece_translations(todo, splits, jobs, translated)
          assemble_fallback(todo, splits, piece_map, out)
        end

        def apply_piece_translations(todo, splits, jobs, translated)
          piece_map = todo.to_h { |idx| [idx, splits[idx][:pieces].dup] }
          jobs.each_with_index { |job, pos| piece_map[job[:index]][job[:piece_index]] = translated[pos] }
          piece_map
        end

        def assemble_fallback(todo, splits, piece_map, out)
          todo.each do |idx|
            split = splits[idx]
            out[idx] = MadladProtect.assemble_pieces(split[:pieces], piece_map[idx], split[:originals])
          end
        end

        def collect_piece_jobs(todo, splits)
          todo.flat_map do |idx|
            splits[idx][:pieces].each_with_index.filter_map do |piece, piece_index|
              { index: idx, piece_index:, piece: } if MadladProtect.translatable?(piece)
            end
          end
        end
      end
    end
  end
end
