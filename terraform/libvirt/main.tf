locals {
  servers_dir = var.servers_dir != "" ? var.servers_dir : "${path.module}/../../servers"
  inventory = { for f in fileset(local.servers_dir, "*.json") :
    trimsuffix(f, ".json") => jsondecode(file("${local.servers_dir}/${f}"))
  }
  # One workspace per host (ADR-0017, ADR-0026): this apply only knows the machines of its own.
  servers = { for k, v in local.inventory : k => v if v.account == var.account }
  # A VM keeps its disk while stopped, like a Contabo instance: it has a key until it is archived.
  machines = { for k, v in local.servers : k => v if v.state != "archived" }
}

# The VMs themselves are not Terraform's: the libvirt provider can neither make a thin LV nor resize a disk
# in place, so ./node-ctl apply defines a missing one over ssh with scripts/libvirt.sh, from the cloud-config
# below (ADR-0026). This root only mints what a new VM boots with.
resource "tailscale_tailnet_key" "dev" {
  for_each      = local.machines
  preauthorized = true
  reusable      = false
  ephemeral     = false
  tags          = ["tag:dev"] # the tag tailscale-rm.sh deletes by and check.sh mints a key for
  expiry        = 86400
}

module "cloud_init" {
  source         = "../modules/cloud-init"
  ssh_public_key = var.ssh_public_key
  machines = { for k, v in local.machines : k => {
    tailscale_key = tailscale_tailnet_key.dev[k].key
    volume        = false # no extra disk on a libvirt host
  } }
}
