# A single-use key a VM has booted with reads back invalid (a file of its own: the state of the other runs holds
# keys that are not).
mock_provider "tailscale" {
  mock_resource "tailscale_tailnet_key" { defaults = { key = "tskey-auth-mock" } }
}

override_resource {
  target = tailscale_tailnet_key.dev
  values = { invalid = true }
}

variables {
  ssh_public_key = "ssh-ed25519 AAAA test"
  account        = "hv"
  servers_dir    = "tests/fixtures/servers"
}

run "a_used_key_is_spent" {
  assert {
    condition     = output.spent_keys == tolist(["running", "stopped"])
    error_message = "apply must mint another key before it makes such a VM again; elsewhere is another host's"
  }
}
