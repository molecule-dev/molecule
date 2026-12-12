# frozen_string_literal: true

require_relative 'hbs_eval'

module Molecule
  module Providers
    # Template rendering providers for Handlebars and MJML.
    module Templating
      # Handlebars implementation of TemplateProvider matching @molecule/api-templating-handlebars.
      class HandlebarsProvider
        @counter = 0

        class << self
          def next_id
            @counter += 1
            "hbs-#{@counter}"
          end
        end

        def initialize(config = {})
          cfg = (config || {}).transform_keys(&:to_sym)
          @default_escape = cfg[:escape] != false
          @helpers = {}
          @partials = {}
          register_initial(cfg)
        end

        def render(template, data = {}, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          helpers, partials = merge_local_env(opts)
          no_escape = no_escape?(opts)
          ast = HbsParser.parse(template)
          HbsEvaluator.new(helpers:, partials:, no_escape:).render(ast, data || {})
        end

        def compile(template)
          no_escape = !@default_escape
          ast = HbsParser.parse(template)
          fn = lambda { |data = {}|
            HbsEvaluator.new(helpers: @helpers, partials: @partials, no_escape:).render(ast, data || {})
          }
          { id: self.class.next_id, source: template, compiled: fn }
        end

        def render_compiled(compiled, data = {})
          fn = compiled[:compiled] || compiled['compiled']
          fn.call(data || {})
        end

        def register_helper(name, handler)
          @helpers[name.to_s] = handler
          nil
        end

        def register_partial(name, template)
          @partials[name.to_s] = template.to_s
          nil
        end

        private

        def register_initial(cfg)
          (cfg[:helpers] || {}).each { |name, fn| register_helper(name, fn) }
          (cfg[:partials] || {}).each { |name, tmpl| register_partial(name, tmpl) }
        end

        def merge_local_env(opts)
          return [@helpers, @partials] unless opts[:helpers] || opts[:partials]

          local_h = @helpers.merge((opts[:helpers] || {}).transform_keys(&:to_s))
          local_p = @partials.merge((opts[:partials] || {}).transform_keys(&:to_s))
          [local_h, local_p]
        end

        def no_escape?(opts)
          return true if opts[:escape] == false
          return !@default_escape if opts[:escape].nil?

          false
        end
      end

      module_function

      def create_handlebars_provider(config = {})
        HandlebarsProvider.new(config)
      end
    end
  end
end
