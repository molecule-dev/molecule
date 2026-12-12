# frozen_string_literal: true

require_relative 'handlebars'
require_relative 'mjml_compiler'

module Molecule
  module Providers
    # Template rendering providers for Handlebars and MJML.
    module Templating
      # MJML implementation of TemplateProvider matching @molecule/api-templating-mjml.
      class MjmlProvider
        @counter = 0

        class << self
          def next_id
            @counter += 1
            "mjml-#{@counter}"
          end
        end

        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @hbs = HandlebarsProvider.new(helpers: cfg[:helpers], partials: cfg[:partials])
          @mjml_opts = {
            validationLevel: cfg.fetch(:validationLevel, 'soft'),
            minify: cfg.fetch(:minify, false),
            beautify: cfg.fetch(:beautify, false),
            filePath: cfg[:filePath],
            ignoreIncludes: cfg[:filePath].nil?
          }
        end

        def render(template, data = {}, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          interpolated = @hbs.render(template, data || {}, opts)
          result = MjmlCompiler.new(@mjml_opts).compile(interpolated)
          check_strict_errors(result[:errors])
          result[:html]
        end

        def compile(template)
          compiled_hbs = @hbs.compile(template)
          { id: self.class.next_id, source: template, compiled: compiled_hbs[:compiled] }
        end

        def render_compiled(compiled, data = {})
          fn = compiled[:compiled] || compiled['compiled']
          interpolated = fn.call(data || {})
          lvl = @mjml_opts[:validationLevel].to_s == 'strict' ? 'soft' : @mjml_opts[:validationLevel]
          MjmlCompiler.new(@mjml_opts.merge(validationLevel: lvl)).compile(interpolated)[:html]
        end

        def register_helper(name, handler)
          @hbs.register_helper(name, handler)
          nil
        end

        def register_partial(name, template)
          @hbs.register_partial(name, template)
          nil
        end

        private

        def check_strict_errors(errors)
          return unless errors.any? && @mjml_opts[:validationLevel].to_s == 'strict'

          msgs = errors.map { |err| err[:formattedMessage] }.join('; ')
          raise ArgumentError, "MJML validation errors: #{msgs}"
        end
      end

      module_function

      def create_mjml_provider(config = {})
        MjmlProvider.new(config)
      end
    end
  end
end
