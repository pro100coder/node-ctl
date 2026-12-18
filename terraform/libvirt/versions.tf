terraform {
  required_version = ">= 1.7"
  required_providers {
    tailscale = {
      source  = "tailscale/tailscale"
      version = "~> 0.17"
    }
  }
}

# TAILSCALE_OAUTH_CLIENT_ID and TAILSCALE_OAUTH_CLIENT_SECRET are exported by ./node-ctl from node-ctl.yaml.
# No provider for the host: ./node-ctl reaches it over ssh (ADR-0026).
provider "tailscale" {
  tailnet = "-"
}
