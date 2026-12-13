# frozen_string_literal: true

require 'digest'
require 'fileutils'
require 'json'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Translations
      # Raised when Bergamot has no direct or English-pivoted model for a language pair.
      class UnsupportedLanguagePairError < StandardError
        attr_reader :code, :source_lang, :target_lang

        def initialize(message, source_lang, target_lang)
          @code = 'UNSUPPORTED_LANGUAGE_PAIR'
          @source_lang = source_lang
          @target_lang = target_lang
          super(message)
        end
      end

      # Raised when downloading a Bergamot model or runtime file fails with an HTTP status.
      class BergamotDownloadError < StandardError
        attr_reader :status

        def initialize(message, status)
          @status = status
          super(message)
        end
      end

      # Language-code normalization and display names for Firefox Translations models.
      module BergamotLanguages
        CHINESE = {
          'zh' => 'zh-Hans', 'zh-cn' => 'zh-Hans', 'zh-sg' => 'zh-Hans', 'zh-hans' => 'zh-Hans',
          'zh-tw' => 'zh-Hant', 'zh-hk' => 'zh-Hant', 'zh-mo' => 'zh-Hant', 'zh-hant' => 'zh-Hant'
        }.freeze
        ALIASES = { 'no' => 'nb', 'iw' => 'he', 'in' => 'id', 'tl' => 'fil' }.freeze
        SPECIAL_NAMES = { 'zh-Hans' => 'Simplified Chinese', 'zh-Hant' => 'Traditional Chinese' }.freeze
        TAG_RE = /\A[a-z]{2,3}(?:-[a-z0-9]{2,8})*\z/i

        module_function

        def to_bergamot_language(code)
          lower = code.strip.downcase.tr('_', '-')
          chinese = CHINESE[lower] || (lower.start_with?('zh-') ? chinese_script(lower) : nil)
          return chinese if chinese

          base = lower.split('-').first
          ALIASES.fetch(base, base)
        end

        def chinese_script(lower)
          /-(hant|tw|hk|mo)(-|\z)/.match?(lower) ? 'zh-Hant' : 'zh-Hans'
        end

        def language_name(code)
          return SPECIAL_NAMES[code] if SPECIAL_NAMES.key?(code)
          return code unless TAG_RE.match?(code)

          icu_display_name(code)
        end

        def icu_display_name(code)
          require_relative '../../i18n/icu'
          name = Molecule::I18n::ICU.render { |*args| Molecule::I18n::ICU.uloc_getDisplayName(code, 'en', *args) }
          name.empty? ? code : name
        rescue StandardError, LoadError
          code
        end
      end

      # Token masking and HTML-mode placeholder restoration for Bergamot.
      module BergamotProtect
        NAMED_ENTITIES = { 'amp' => '&', 'lt' => '<', 'gt' => '>', 'quot' => '"',
                           'apos' => "'", 'nbsp' => "\u00a0" }.freeze
        NO_SPACE_SCRIPT = /
          [\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}\u3000-\u303f\uff00-\uffef]
        /x
        ENTITY_RE = /&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/i
        TOKEN_RE = /⟦\s*(\d+)\s*⟧/
        TAG_RE = %r{([^\S\n]*)<x id="(\d+)"></x>([^\S\n]*)}

        module_function

        def escape_html(text) = text.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;')

        def decode_entities(text)
          text.gsub(ENTITY_RE) do |match|
            entity = Regexp.last_match(1)
            next NAMED_ENTITIES.fetch(entity.downcase, match) unless entity.start_with?('#')

            hex = entity[1].downcase == 'x'
            Integer(entity[hex ? 2.. : 1..], hex ? 16 : 10).chr(Encoding::UTF_8)
          end
        end

        def protect_pattern(protect)
          tokens = Array(protect).uniq.reject(&:empty?).sort_by { |token| -token.encode('UTF-16LE').bytesize }
          tokens.empty? ? nil : Regexp.union(tokens)
        end

        def find_protected(text, protect)
          pattern = protect_pattern(protect)
          return [] unless pattern

          spans = []
          text.scan(pattern) { spans << span_for(text, Regexp.last_match) }
          spans
        end

        def span_for(text, match)
          start = match.begin(0)
          finish = match.end(0)
          { text: match[0], space_before: start.positive? && /\s/.match?(text[start - 1]),
            space_after: finish < text.length && /\s/.match?(text[finish]) }
        end

        def mask_tokens(text, protect)
          pattern = protect_pattern(protect)
          return text unless pattern

          index = -1
          text.gsub(pattern) { "⟦#{index += 1}⟧" }
        end

        def tokens_intact?(translated, count)
          found = translated.scan(TOKEN_RE).flatten.map(&:to_i).sort
          found == (0...count).to_a
        end

        def unmask_tokens(translated, spans)
          translated.gsub(TOKEN_RE) { |match| spans[Regexp.last_match(1).to_i]&.fetch(:text) || match }
        end

        def mask_html(text, protect, caller_markup)
          pattern = protect_pattern(protect)
          return caller_markup ? text : escape_html(text) unless pattern

          build_html_mask(text, pattern, caller_markup)
        end

        def build_html_mask(text, pattern, caller_markup)
          out = +''
          last = index = 0
          text.scan(pattern) do
            match = Regexp.last_match
            out << html_chunk(text[last...match.begin(0)], caller_markup) << %(<x id="#{index}"></x>)
            last = match.end(0)
            index += 1
          end
          out << html_chunk(text[last..], caller_markup)
        end

        def html_chunk(fragment, caller_markup) = caller_markup ? fragment : escape_html(fragment)

        def unmask_html(translated, spans, source, caller_markup)
          decoded = caller_markup ? translated : decode_entities(translated)
          restored = decoded.gsub(TAG_RE) { |match| restore_tag(match, Regexp.last_match, decoded, spans) }
          restored = restored.sub(/\A\s+/, '') unless /\A\s/.match?(source)
          restored = restored.sub(/\s+\z/, '') unless /\s\z/.match?(source)
          restored
        end

        def restore_tag(match, match_data, whole, spans)
          span = spans[match_data[2].to_i]
          return match unless span

          prev_ch = match_data.begin(0).positive? ? whole[match_data.begin(0) - 1] : ''
          next_ch = whole[match_data.end(0)] || ''
          pad_span(span, prev_ch, next_ch, match_data[1], match_data[3])
        end

        def pad_span(span, prev_ch, next_ch, raw_before, raw_after)
          before = space_before?(prev_ch, raw_before, span[:space_before]) ? ' ' : ''
          after = space_after?(next_ch, raw_after, span[:space_after]) ? ' ' : ''
          "#{before}#{span[:text]}#{after}"
        end

        def space_before?(prev_ch, raw_before, had_space)
          spaced_char?(prev_ch) && (!raw_before.empty? || had_space)
        end

        def space_after?(next_ch, raw_after, had_space)
          spaced_char?(next_ch) && (!raw_after.empty? || word_after?(next_ch, had_space))
        end

        def spaced_char?(char) = !char.empty? && !NO_SPACE_SCRIPT.match?(char)
        def word_after?(next_ch, had_space) = had_space && /[\p{L}\p{N}]/.match?(next_ch)
      end

      # Model-list filtering, targeting evaluation and SHA-256 verified downloads for Bergamot.
      module BergamotRegistry
        DEFAULT_RECORDS_URL = 'https://firefox.settings.services.mozilla.com/v1/buckets/main/' \
                              'collections/translations-models/records'
        DEFAULT_ATTACHMENTS_URL = 'https://firefox-settings-attachments.cdn.mozilla.net/'
        MAX_MODEL_MAJOR_VERSION = 2
        SERVER_ENV = { 'appinfo.OS' => 'Linux', 'channel' => 'release' }.freeze
        ROLES = %w[model lex vocab srcvocab trgvocab].freeze
        ATOM_RE = /\A\s*env\.([\w.]+)\s*(==|!=)\s*'([^']*)'\s*\z/
        VERSION_RE = /\A(\d+)\.(\d+)\z/

        module_function

        def matches_server?(expression)
          return true if expression.to_s.strip.empty?

          expression.split('||').any? { |clause| match_clause?(clause) }
        end

        def match_clause?(clause)
          clause.split('&&').all? { |atom| match_atom?(atom) }
        end

        def match_atom?(atom)
          match = ATOM_RE.match(atom)
          return false unless match

          value = SERVER_ENV[match[1]]
          return false if value.nil?

          match[2] == '==' ? value == match[3] : value != match[3]
        end

        def parse_version(version)
          match = VERSION_RE.match(version.to_s)
          match ? [match[1].to_i, match[2].to_i] : nil
        end

        def select_model_set(records, from, to)
          by_version = group_by_version(records, from, to)
          complete = by_version.values.select { |set| complete_set?(set[:files]) }
          complete.max_by { |set| parse_version(set[:version]) }
        end

        def group_by_version(records, from, to)
          records.each_with_object({}) do |rec, grouped|
            next unless usable_record?(rec, from, to)

            set = grouped[rec[:version]] ||= { from:, to:, version: rec[:version], files: {} }
            set[:files][rec[:fileType].to_sym] = rec
          end
        end

        def usable_record?(rec, from, to)
          return false unless pair_matches?(rec, from, to)

          ver = parse_version(rec[:version])
          !ver.nil? && ver[0] <= MAX_MODEL_MAJOR_VERSION && ROLES.include?(rec[:fileType])
        end

        def pair_matches?(rec, from, to)
          rec[:fromLang] == from && rec[:toLang] == to && matches_server?(rec[:filter_expression])
        end

        def complete_set?(files)
          files[:model] && files[:lex] && (files[:vocab] || (files[:srcvocab] && files[:trgvocab]))
        end

        def available_pairs(records)
          seen = {}
          records.each_with_object([]) do |rec, pairs|
            key = "#{rec[:fromLang]}\0#{rec[:toLang]}"
            next if seen[key]

            seen[key] = true
            pairs << [rec[:fromLang], rec[:toLang]] if select_model_set(records, rec[:fromLang], rec[:toLang])
          end
        end

        def download_verified(fetch_fn, url, sha256, dest)
          return dest if File.file?(dest) && File.size(dest).positive?

          bytes = fetch_bytes(fetch_fn, url)
          verify_hash(bytes, sha256, url)
          write_atomic(dest, bytes)
        end

        def fetch_bytes(fetch_fn, url)
          res = fetch_fn.call(url)
          status = res.fetch(:status)
          unless (200..299).cover?(status)
            raise BergamotDownloadError.new("Bergamot download failed (#{status}): #{url}", status)
          end

          res[:data].to_s.b
        end

        def verify_hash(bytes, expected, url)
          actual = Digest::SHA256.hexdigest(bytes)
          return if actual == expected

          raise "Bergamot download hash mismatch for #{url}: expected #{expected}, got #{actual}"
        end

        def write_atomic(dest, bytes)
          FileUtils.mkdir_p(File.dirname(dest))
          partial = "#{dest}.#{Process.pid}.#{(Time.now.to_f * 1000).to_i}.partial"
          File.binwrite(partial, bytes)
          File.rename(partial, dest)
          dest
        end
      end

      # On-disk model list and verified file cache for Bergamot.
      class BergamotModelStore
        def initialize(cache_dir:, records_url:, attachments_url:, records_max_age_ms:, fetch_fn:)
          @cache_dir = cache_dir
          @records_url = records_url
          @attachments_url = attachments_url
          @records_max_age_ms = records_max_age_ms
          @fetch_fn = fetch_fn
          @records = nil
          @loaded_at = 0
        end

        def records
          return @records if @records && (now_ms - @loaded_at) < @records_max_age_ms

          @records = load_records
        end

        def ensure_model(set)
          files = set[:files].transform_values do |rec|
            dest = model_dest(set, rec)
            url = URI.join(@attachments_url, rec[:attachment][:location]).to_s
            BergamotRegistry.download_verified(@fetch_fn, url, rec[:attachment][:hash], dest)
          end
          { key: "#{set[:from]}-#{set[:to]}@#{set[:version]}", from: set[:from], to: set[:to], files: }
        end

        private

        def now_ms = (Time.now.to_f * 1000).to_i

        def model_dest(set, rec)
          File.join(@cache_dir, 'models', "#{set[:from]}-#{set[:to]}", set[:version],
                    "#{rec[:attachment][:hash][0, 16]}-#{rec[:name]}")
        end

        def load_records
          file = File.join(@cache_dir, 'records.json')
          cached = read_cached_records(file)
          if cached && (now_ms - cached[:fetchedAt]) < @records_max_age_ms
            @loaded_at = cached[:fetchedAt]
            return cached[:data]
          end

          fetch_records(file, cached)
        end

        def read_cached_records(file)
          JSON.parse(File.read(file), symbolize_names: true)
        rescue StandardError
          nil
        end

        def fetch_records(file, cached)
          res = @fetch_fn.call(@records_url)
          raise "HTTP #{res[:status]}" unless (200..299).cover?(res.fetch(:status))

          data = JSON.parse(res[:data].to_s, symbolize_names: true).fetch(:data)
          save_records(file, data)
        rescue StandardError
          return use_stale(cached) if cached

          raise "Bergamot could not load the model list from #{@records_url}"
        end

        def save_records(file, data)
          FileUtils.mkdir_p(@cache_dir)
          @loaded_at = now_ms
          File.write(file, JSON.generate(fetchedAt: @loaded_at, data:))
          data
        end

        def use_stale(cached)
          @loaded_at = now_ms
          cached[:data]
        end
      end

      # Direct and English-pivoted model route resolution for Bergamot.
      module BergamotRouting
        private

        def route(source, target)
          records = @store.records
          direct = BergamotRegistry.select_model_set(records, source, target)
          return [@store.ensure_model(direct)] if direct

          pivot_route(records, source, target)
        end

        def pivot_route(records, source, target)
          first = source == Bergamot::PIVOT ? nil : BergamotRegistry.select_model_set(records, source, Bergamot::PIVOT)
          second = target == Bergamot::PIVOT ? nil : BergamotRegistry.select_model_set(records, Bergamot::PIVOT, target)
          missing = missing_legs(source, target, first, second)
          raise_unsupported(source, target, missing) if !missing.empty? || (!first && !second)
          [first, second].compact.map { |set| @store.ensure_model(set) }
        end

        def missing_legs(source, target, first, second)
          missing = []
          missing << "#{source}→#{Bergamot::PIVOT}" if source != Bergamot::PIVOT && !first
          missing << "#{Bergamot::PIVOT}→#{target}" if target != Bergamot::PIVOT && !second
          missing
        end

        def raise_unsupported(source, target, missing)
          detail = missing.empty? ? "#{source}→#{target}" : missing.join(', ')
          raise UnsupportedLanguagePairError.new(
            "Bergamot has no model for #{source}→#{target} (missing: #{detail}). " \
            'Use another translation provider for this language.', source, target
          )
        end
      end

      # Bergamot (Firefox Translations) local translation provider with English pivoting.
      class Bergamot
        include BergamotRouting

        PIVOT = 'en'
        DAY_MS = 24 * 60 * 60 * 1000

        def initialize(**config)
          @config = config
          @characters_translated = 0
          @store = build_store(config)
          @engine = config[:engine]
        end

        def name = 'bergamot'
        def usage = { characterCount: @characters_translated, characterLimit: Float::INFINITY }
        alias get_usage usage

        def translate(params)
          texts = Array(params.fetch(:text))
          return { translations: [] } if texts.empty?

          source, target = resolve_pair(params)
          @characters_translated += count_utf16(texts)
          return format_result(texts, source) if source == target

          format_result(translate_routed(texts, route(source, target), params), source)
        end

        def get_supported_languages(type = 'source')
          side = type || 'source'
          codes = [PIVOT] + pivot_languages(side)
          codes.uniq.sort.map { |language| { language:, name: BergamotLanguages.language_name(language) } }
        end

        def pivot_languages(side)
          BergamotRegistry.available_pairs(@store.records).filter_map do |from, to|
            side == 'source' ? (from if to == PIVOT) : (to if from == PIVOT)
          end
        end

        private

        def resolve_pair(params)
          [BergamotLanguages.to_bergamot_language(params[:sourceLang] || PIVOT),
           BergamotLanguages.to_bergamot_language(params.fetch(:targetLang))]
        end

        def count_utf16(texts) = texts.sum { |text| text.encode('UTF-16LE').bytesize / 2 }

        def build_store(config)
          cache_dir = config[:cacheDir] || ENV['BERGAMOT_CACHE_DIR'] || File.join(Dir.home, '.cache/molecule/bergamot')
          BergamotModelStore.new(
            cache_dir:, records_url: config[:recordsUrl] || BergamotRegistry::DEFAULT_RECORDS_URL,
            attachments_url: config[:attachmentsUrl] || BergamotRegistry::DEFAULT_ATTACHMENTS_URL,
            records_max_age_ms: config.fetch(:recordsMaxAgeMs, DAY_MS),
            fetch_fn: config[:fetch] || method(:default_fetch)
          )
        end

        def default_fetch(url)
          Molecule::HTTP.get(url, responseType: 'text')
        rescue Molecule::HTTP::Error => e
          e.response || raise
        end

        def format_result(texts, source)
          { translations: texts.map { |text| { text:, detectedSourceLang: source } } }
        end

        def translate_routed(texts, models, params)
          protect = params[:protect] || []
          ctx = { protect:, caller_markup: !params[:tagHandling].nil?,
                  spans: texts.map { |text| BergamotProtect.find_protected(text, protect) } }
          out = Array.new(texts.length)
          run_plain_pass(texts, models, ctx, out) unless ctx[:caller_markup]
          run_html_pass(texts, models, ctx, out)
          out
        end

        def run_plain_pass(texts, models, ctx, out)
          masked = texts.map { |text| BergamotProtect.mask_tokens(text, ctx[:protect]) }
          require_engine.translate(models:, texts: masked, html: false).each_with_index do |text, idx|
            spans = ctx[:spans][idx]
            out[idx] = BergamotProtect.unmask_tokens(text, spans) if BergamotProtect.tokens_intact?(text, spans.length)
          end
        end

        def run_html_pass(texts, models, ctx, out)
          retry_ids = texts.each_index.select { |idx| out[idx].nil? }
          return if retry_ids.empty?

          masked = retry_ids.map { |idx| BergamotProtect.mask_html(texts[idx], ctx[:protect], ctx[:caller_markup]) }
          apply_html_results(retry_ids, require_engine.translate(models:, texts: masked, html: true), texts, ctx, out)
        end

        def apply_html_results(retry_ids, translated, texts, ctx, out)
          retry_ids.each_with_index do |idx, pos|
            out[idx] = BergamotProtect.unmask_html(translated[pos], ctx[:spans][idx], texts[idx], ctx[:caller_markup])
          end
        end

        def require_engine
          @engine || raise('Bergamot WASM runtime is not available in Ruby; pass engine:')
        end
      end
    end
  end
end
