# frozen_string_literal: true

require_relative 'resource_controller'
require_relative 'wiki_input'

module Molecule
  # Public spaces still require sessions. Only their owners may write.
  class WikiPagesController < ResourceController
    rescue_from Database::WikiPage::Conflict, ActiveRecord::RecordNotUnique do
      resource_error('resource.error.pageSlugConflict', 'A page already uses this slug', 409)
    end
    rescue_from Database::WikiPage::InvalidParent do
      resource_error('resource.error.invalidPageParent', 'Invalid wiki page parent', 400)
    end

    def index
      id = @values['space_id']
      return problem('wiki.spaceIdRequired', 'space_id is required', 400) unless id

      space = spaces.find_by(id:)
      space ? render(json: space.pages.list(@values)) : missing_space
    end

    def by_slug
      space = spaces.find_by(id: params[:space_id])
      return missing_space unless space

      page = space.pages.find_by(slug: params[:slug])
      page ? render(json: page) : missing
    end

    def create
      space = spaces.find_by(id: @values['space_id'])
      space ? render(json: space.pages.new.write(@values), status: 201) : missing_space
    end

    def show
      page = selected
      page ? render(json: page) : missing
    end

    def breadcrumbs
      page = selected
      page ? render(json: page.breadcrumbs) : missing
    end

    def update
      page = selected
      page ? render(json: page.write(@values)) : missing
    end

    def destroy
      page = selected
      return missing unless page

      page.remove_tree
      head :no_content
    end

    private

    def spaces = database.wiki_spaces.accessible(@user.id, write: !request.get?)
    def selected = database.wiki_pages.visible(@user.id, write: !request.get?).find_by(id: params[:id])
    def missing = problem('wiki.pageNotFound', 'Page not found', 404)
    def missing_space = problem('wiki.spaceNotFound', 'Space not found', 404)
    def unauthorized_resource = problem('resource.error.unauthorized', 'Unauthorized.', 401)

    def problem(key, fallback, status)
      render json: { error: Molecule::I18n.t(key, default: fallback) }, status:
    end

    def parse_input
      input = WikiInput.new(action_name == 'index' ? request.query_parameters : request.request_parameters)
      input.query if action_name == 'index'
      input.write(create: action_name == 'create') if %w[create update].include?(action_name)
      input
    end

    def authenticate
      input = parse_input
      @values = input.data
      return super if input.errors.empty?

      error = Molecule::I18n.t('validation.failed', default: 'Validation failed')
      render json: { error:, errors: input.errors }, status: 400
    end
  end
end
