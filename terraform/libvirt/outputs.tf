# Read by node-ctl apply for a VM the host does not have yet, and piped to the host on stdin: it holds the
# machine's tailnet key.
output "user_data" {
  value     = module.cloud_init.user_data
  sensitive = true
}

# A single-use key is invalid once a VM has booted with it: apply replaces it before it makes that VM again
# (one lost by hand), and leaves the keys of the VMs it does not make alone.
output "spent_keys" {
  value = sort([for k, v in tailscale_tailnet_key.dev : k if v.invalid])
}
