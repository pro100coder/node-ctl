# Inventory -> what a new VM boots with, with the tailscale provider mocked (no API calls).
mock_provider "tailscale" {
  mock_resource "tailscale_tailnet_key" { defaults = { key = "tskey-auth-mock" } }
}

variables {
  ssh_public_key = "ssh-ed25519 AAAA test"
  account        = "hv"
  servers_dir    = "tests/fixtures/servers"
}

run "a_key_per_machine_until_archived" {
  assert {
    condition     = keys(tailscale_tailnet_key.dev) == ["running", "stopped"]
    error_message = "a stopped VM keeps its disk, so it keeps its key until archived; elsewhere belongs to another host and is invisible here"
  }
  assert {
    condition     = tailscale_tailnet_key.dev["running"].tags == toset(["tag:dev"]) && !tailscale_tailnet_key.dev["running"].reusable
    error_message = "a machine joins as tag:dev with a single-use key"
  }
}

run "the_cloud_config_is_the_same_machine" {
  assert {
    condition     = keys(output.user_data) == ["running", "stopped"]
    error_message = "apply reads the cloud-config of every machine that may need a VM"
  }
  assert {
    condition     = startswith(output.user_data["running"], "#cloud-config\n") && strcontains(output.user_data["running"], "\"name\": \"node-ctl-user\"") && strcontains(output.user_data["running"], "PermitRootLogin no") && strcontains(output.user_data["running"], "/data/docker")
    error_message = "the same machine as on the clouds: node-ctl-user, no root login, docker data-root under /data"
  }
  assert {
    condition     = strcontains(output.user_data["running"], "TS_AUTHKEY=tskey-auth-mock") && !strcontains(output.user_data["running"], "DATA_VOLUME=1\n")
    error_message = "cloud-init hands provision.sh its tailnet key, and never a volume"
  }
}

run "a_fresh_key_is_not_spent" {
  assert {
    condition     = length(output.spent_keys) == 0
    error_message = "a key Tailscale still holds valid needs no replacing"
  }
}
