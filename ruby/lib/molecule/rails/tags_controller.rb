# frozen_string_literal: true

require_relative 'resource_controller'
require_relative 'tag_access'

module Molecule
  # Public taxonomy reads, administrative changes and separately authorized associations.
  class TagsController < ResourceController
    before_action :require_admin, only: %i[create update destroy]
    before_action :require_target, only: %i[attach detach]
    before_action :load_tag, only: %i[show update destroy]
    rescue_from ActiveRecord::ActiveRecordError, with: :storage_error
    ERRORS = {
      'index' => ['listFailed', 'Failed to list tags'], 'show' => ['readFailed', 'Failed to read tag'],
      'create' => ['createFailed', 'Failed to create tag'], 'update' => ['updateFailed', 'Failed to update tag'],
      'destroy' => ['deleteFailed', 'Failed to delete tag'],
      'popular' => ['popularFailed', 'Failed to fetch popular tags'],
      'resources' => ['getBySlugFailed', 'Failed to get resources by tag'],
      'attach' => ['addFailed', 'Failed to add tag to resource'],
      'detach' => ['removeFailed', 'Failed to remove tag from resource']
    }.freeze

    def index = render(json: database.tags.order(:name).map(&:public_fields))
    def show = render(json: @tag.public_fields)

    def popular
      limit = params[:limit].to_s.to_i
      render json: database.tags.popular(limit.zero? ? 20 : limit.clamp(1, 100))
    end

    def create
      body = request.request_parameters
      name = body['name'].to_s
      return resource_error('tag.error.nameRequired', 'Tag name is required', 400) if name.strip.empty?
      if Slug.slugify(name, max_length: 255).empty?
        return resource_error('tag.error.invalidName', 'Tag name is invalid', 400)
      end

      render json: database.tags.add(name, body).public_fields, status: :created
    end

    def update
      @tag.update!(request.request_parameters.slice('name', 'color', 'description').merge(updated_at: Time.now.utc))
      show
    end

    def destroy
      @tag.destroy!
      head :no_content
    end

    def resources
      tag = database.tags.find_by(slug: params[:slug])
      return missing unless tag

      render json: { tag: tag.public_fields, resources: tag.resources(params[:resourceType]) }
    end

    def attach
      id = request.request_parameters['tagId']
      return resource_error('tag.error.tagIdRequired', 'tagId is required', 400) if id.blank?
      return missing unless database.tags.exists?(id:)

      link = links.find_or_create_by!(tag_id: id)
      render json: link.public_fields, status: link.previously_new_record? ? :created : :ok
    end

    def detach
      return head :no_content if links.where(tag_id: params[:tag_id]).delete_all.positive?

      resource_error('tag.error.associationNotFound', 'Tag association not found', 404)
    end

    private

    def public_read? = request.get? || request.head?
    def missing = resource_error('tag.error.notFound', 'Tag not found', 404)

    def require_admin
      return if TagAccess.admin?(@session_claims)

      resource_error('tag.error.forbidden', 'Admin access required to manage tags', 403)
    end

    def require_target
      missing unless TagAccess.allowed?(params[:resource_type], params[:resource_id], @user.id)
    end

    def links = database.tag_links.where(resource_type: params[:resource_type], resource_id: params[:resource_id])

    def load_tag
      @tag = database.tags.find_by(id: params[:id])
      missing unless @tag
    end

    def storage_error
      code, text = ERRORS.fetch(action_name)
      resource_error("tag.error.#{code}", text, 500)
    end
  end
end
