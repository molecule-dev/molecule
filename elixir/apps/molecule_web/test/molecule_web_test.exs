defmodule MoleculeWeb.EndpointTest do
  use ExUnit.Case, async: true
  import Plug.Test

  test "health traverses the endpoint and secure API pipeline" do
    response = conn(:get, "/health") |> MoleculeWeb.Endpoint.call([])
    assert response.status == 200
    assert Jason.decode!(response.resp_body) == %{"status" => "ok"}
    assert Plug.Conn.get_resp_header(response, "x-content-type-options") == ["nosniff"]
  end
end
