defmodule Molecule.ProxyAgentTest do
  use ExUnit.Case
  alias Molecule.ProxyAgent, as: Proxy

  setup do
    on_exit(fn -> Proxy.reset_proxy_agents() end)
  end

  test "published proxy resolution, protocol selection, exclusions, pooling and reset" do
    {raw, 0} = System.cmd("node", [Path.expand("../../../reference/proxy.mjs", __DIR__)])
    rows = Jason.decode!(raw)
    assert length(rows) == 126

    for r <- rows do
      url = r["url"]
      env = r["env"]
      agent = Proxy.get_proxy_agent(url, env: env)
      assert Proxy.get_proxy_url(url, env) == r["proxy"]
      assert Proxy.should_proxy?(url, env) == r["enabled"]
      assert (agent && agent.keep_alive) == r["keep"]
      assert agent == Proxy.get_proxy_agent(url, env: env) == r["same"]
      assert agent != Proxy.get_proxy_agent(url, env: env, keep_alive: false) == r["distinct"]
      pair = Proxy.get_proxy_agents(url, env: env) || %{}
      assert Enum.map(Map.keys(pair), &to_string/1) == r["kind"]
    end

    opts = [env: %{"ALL_PROXY" => "http://proxy.test:8888"}]
    a = Proxy.get_proxy_agent("https://a.example", opts)
    assert a == Proxy.get_proxy_agent("https://b.example", opts)
    refute a == Proxy.get_proxy_agent("http://a.example", opts)
    :ok = Proxy.reset_proxy_agents()
    refute a == Proxy.get_proxy_agent("https://a.example", opts)
  end

  test "a live Finch request sends the absolute target through the selected local proxy" do
    {:ok, socket} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(socket)

    worker =
      Task.async(fn ->
        {:ok, s} = :gen_tcp.accept(socket, 5000)
        {:ok, request} = :gen_tcp.recv(s, 0, 5000)
        :ok = :gen_tcp.send(s, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
        :ok = :gen_tcp.close(s)
        request
      end)

    env = %{"http_proxy" => "http://127.0.0.1:#{port}"}
    url = "http://upstream.invalid:9876/path?a=1"
    opts = Proxy.connect([url: url, retry: false], env: env)
    assert %Req.Response{status: 200, body: "OK"} = Req.request!(opts)
    assert Task.await(worker) =~ "GET " <> url <> " HTTP/1.1"
    pool = Finch.Pool.new(url, tag: opts[:finch][:pool_tag])
    assert {:ok, worker_pid} = Finch.find_pool(Molecule.ProxyAgent.Pools, pool)
    assert Process.alive?(worker_pid)
    :gen_tcp.close(socket)
    assert :ok = Proxy.reset_proxy_agents()

    assert :error =
             Finch.find_pool(
               Molecule.ProxyAgent.Pools,
               Finch.Pool.new(url, tag: opts[:finch][:pool_tag])
             )
  end
end
