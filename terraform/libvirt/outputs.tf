# Read by ./node-ctl apply for a VM the host does not have yet, and piped to the host on stdin: it holds the
# machine's tailnet key.
output "user_data" {
  value     = module.cloud_init.user_data
  sensitive = true
}
