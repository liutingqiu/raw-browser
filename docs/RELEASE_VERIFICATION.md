# Installation and release verification

An installation replaces the two host binaries, their previous copies, bridge
configuration, native-messaging manifests and registrations, and the selected
browser mode as one rollback unit. Existing tokens and custom configuration
fields survive an upgrade. A configured but invalid JSON file stops installation
and is restored byte for byte; installation does not replace it with new access
credentials.

Before persistent changes, the installer takes a private recovery snapshot and
acquires an installation lock. A failure restores files and registrations in
reverse order. Newly created state is removed. If recovery itself fails, the
snapshot and journal remain at the reported recovery path. An abruptly terminated
installer can leave a lock and `.rollback-*/journal.json`; inspect that state and
restore from its snapshot before removing the lock and retrying. Recovery
snapshots include private configuration and must stay local.

On Windows, process shutdown is restricted to the full executable paths in this
installation's `current` directory. Other installations with the same process
name are left running. The installer reports `Ready: false` with
`needs-extension-setup-or-browser-restart`; only a subsequent bridge health check
can establish that the extension handshake and selected profile are ready.

## Download integrity

A requested version uses only its own `v<version>` release namespace. The host
archive and mandatory `SHA256SUMS.txt` come from that namespace. Missing,
duplicate, invalid or mismatched checksums stop installation. There is no silent
fallback to a different `latest` release. To install an unpublished source
version, build it from source or supply an explicitly trusted local host.

The archive must contain exactly one regular host file with the expected
ELF, PE or Mach-O CPU architecture. Its bytes are copied directly into staging;
archive paths and symbolic links cannot escape the destination. A local
`--host-path` is an explicit trust decision and remains available for development.

## Promotion gate

The release workflow builds all six supported RIDs. It validates each final
archive, extracts that archive on the matching operating system, and runs the
native protocol smoke on the runner's CPU architecture. Cross-compiled CPU
variants receive archive and architecture validation; this does not establish
execution on a CPU architecture absent from the runner.

After collecting all six archives, the workflow packs one npm candidate and:

1. Requires the complete artifact set and expected versions.
2. Checks archive membership, binary formats and required package runtime files.
3. Generates checksums for all hosts and the npm tarball.
4. Runs the packed CLI, bridge, installer dry run and MCP against local fixtures.
5. Rechecks the final files and retains the verified candidate as a workflow
   artifact.

GitHub release upload and optional npm publication use these same files. The npm
job downloads the verified tarball and checks it again; it does not rebuild or
repack the source. The release workflow runs only after a release tag is pushed. Optional npm
publication additionally requires the repository setting and credentials. These
local validation commands do not publish artifacts.

Useful local checks:

```sh
node --test test/installer.test.mjs test/release-assets.test.mjs test/pack-smoke.test.mjs
node scripts/verify-release-assets.mjs --host raw-bridge-host-linux-x64.tar.gz --rid linux-x64
RAW_PACK_TARBALL=raw-browser.tgz node --test test/pack-smoke.test.mjs
node scripts/verify-release-assets.mjs --dir release-assets --version 0.9.2 --write-checksums
```

`test-support/installer-transaction.ps1` exercises Windows failure recovery using
unique temporary files and a dedicated `HKCU/Software/RawBridgeInstallerTests`
namespace. It never targets a real browser registration or stops a host process.
