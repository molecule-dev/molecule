defmodule MoleculeWeb.AddressController do
  use Phoenix.Controller, formats: [:json]
  alias Molecule.Addresses
  alias Molecule.Resource.{Route, Schema}
  @text {:string, 1, 255}
  @fields [
    {"label", {:optional, {:string, 1, 100}}},
    {"recipientName", @text},
    {"line1", @text},
    {"line2", {:optional, @text}},
    {"city", @text},
    {"region", {:optional, @text}},
    {"postalCode", {:string, 1, 32}},
    {"countryIso", {:pattern, 2, ~r/^[A-Za-z]{2}$/}},
    {"phone", {:optional, {:string, 1, 64}}},
    {"isDefaultShipping", {:optional, :boolean}},
    {"isDefaultBilling", {:optional, :boolean}}
  ]
  @schemas %{
    create: @fields,
    update: Schema.partial(@fields),
    default: [{"kind", {:enum, ~w(shipping billing)}}]
  }
  @failures %{
    create: {"create", "create address"},
    del: {"delete", "delete address"},
    read: {"read", "read address"},
    update: {"update", "update address"},
    list: {"list", "list addresses"},
    default: {"setDefault", "set default address"}
  }
  def action(conn, _) do
    action = action_name(conn)
    uid = conn.assigns.user.id
    id = conn.path_params["id"]

    result =
      if schema = @schemas[action], do: Schema.parse(schema, conn.body_params), else: {:ok, %{}}

    case result do
      {:error, issues} ->
        Route.send_validation_error(conn, "address.error.validationFailed", issues)

      {:ok, data} ->
        case handle(action, uid, id, data) do
          value when value in [nil, false] ->
            Route.send_error(conn, 404, "address.error.notFound", "Address not found")

          true ->
            send_resp(conn, 204, "")

          value ->
            conn |> put_status(if(action == :create, do: 201, else: 200)) |> json(value)
        end
    end
  rescue
    _ ->
      {key, operation} = Map.fetch!(@failures, action_name(conn))
      Route.send_error(conn, 500, "address.error.#{key}Failed", "Failed to " <> operation)
  end

  defp handle(:create, uid, _, data), do: Addresses.create(uid, data)
  defp handle(:read, uid, id, _), do: Addresses.get(uid, id)
  defp handle(:update, uid, id, data), do: Addresses.update(uid, id, data)
  defp handle(:list, uid, _, _), do: %{data: Addresses.list(uid)}
  defp handle(:del, uid, id, _), do: Addresses.delete(uid, id)
  defp handle(:default, uid, id, data), do: Addresses.set_default(uid, id, data["kind"])
end
