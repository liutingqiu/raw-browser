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

Both browser binaries are replaced, so preflight inventories every live Edge
and Chrome profile in the installation, not only the selected browser. A live
profile must support authenticated maintenance retirement and an acknowledged,
bounded extension reconnect hold. Token, profile and current host epoch must
match; busy work refuses maintenance. No process-name or browser shutdown is
used. The installer confirms that each retired process has exited and checks
again for newly appeared hosts before changing persistent state.

During the at-most-ten-second hold, the extension prevents native reconnects,
including across worker restart. The hold expires automatically. Installation
must keep a safety margin before expiry; it does not rely on copying faster than
the ordinary one-second reconnect timer. A candidate commits only when every
baseline profile is ready on a new epoch with the expected host version, exact
executable SHA-256, audited extension version and required capabilities. A
version string alone cannot prove that new bytes are running.

On activation failure, retirement is limited to candidate epochs belonging to
the baseline profiles and exact staged artifact. Persistent state is restored;
`UPGRADE_ROLLED_BACK` requires the previous host hash/version and extension
version to be observed healthy again. `RECOVERY_REQUIRED` retains the private
snapshot, journal and install lock when that cannot be proved. A cleanup failure
after commit is `COMMITTED_CLEANUP_REQUIRED`; it must not roll a healthy candidate
back after deleting recovery data. Node and PowerShell share the readiness
policy; PowerShell resolves a real Node application before mutation.

A live legacy or incomplete host without the safe maintenance handshake is
refused before activation with `ACTIVATION_REQUIRES_RECONNECT`. Explicitly stop
the affected browsers, rerun the same installer, then start the browsers and
load/reload the extension version matching the candidate. With no live profiles,
installation returns `installed-pending` and `Ready: false`; run `raw doctor`
after extension setup. This pending result is not a readiness pass. For a live
upgrade, load a compatible audited extension before retrying; installation does
not silently reload the extension or infer compatibility from version ordering.

If `RECOVERY_REQUIRED` is returned, stop the affected browsers and preserve the
reported `.rollback-*` directory. Restore the targets listed in its `journal.json`
from their saved paths (and Windows registry defaults with their recorded value
kinds), or remove targets recorded as previously absent. Confirm `raw doctor`
and the original profile/version before removing the install lock and retrying.
Do not remove a retained snapshot merely to bypass the lock.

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

The release workflow is configured to build all six supported RIDs, validate each final
archive, extract that archive on the matching operating system, and run the
native protocol smoke on the runner's CPU architecture. Cross-compiled CPU
variants receive archive and architecture validation; this does not establish
execution on a CPU architecture absent from the runner.
The Windows runner also executes Job Object subprocess, argument and durable
cleanup-isolation regressions before its host artifacts can advance. These
Windows APIs cannot be validated by compiling the supervisor on Linux; local
Linux results identify those execution cases as skipped.

After collecting all six archives, the workflow packs one npm candidate and:

1. Requires the complete artifact set and expected versions.
2. Checks archive membership, binary formats and required package runtime files.
3. Generates checksums for all hosts and the npm tarball.
4. Runs the packed CLI, bridge, installer dry run and MCP against local fixtures.
5. Rechecks the final files and retains the verified candidate as a workflow
   artifact.

Before publication, the same npm candidate and Linux x64 archive also pass the
real Chrome/MV3/native/MCP gate. This configured gate extracts verified package
members and the standalone native executable into temporary private directories,
uses Xvfb with X11 explicitly selected, and runs two clean browser profiles with
four MCP agents against loopback fixtures. It checks form receipts and trusted
clicks, background focus, screenshot bytes, completed downloads, research scratch
cleanup, independent claims, pause/takeover/reconnect snapshots and preservation
of pre-existing fixture tabs. It never installs into a user's browser profile.
The CI job is configured locally; an unexecuted remote workflow is not evidence
of a pass. Current local execution evidence is Linux x64 only.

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
node test-support/extension-package-gate.mjs --package raw-browser.tgz --host-archive raw-bridge-host-linux-x64.tar.gz
node scripts/verify-release-assets.mjs --dir release-assets --version 0.9.2 --write-checksums
```

`test-support/installer-transaction.ps1` exercises Windows failure recovery using
unique temporary files and a dedicated `HKCU/Software/RawBridgeInstallerTests`
namespace. It never targets a real browser registration or stops a host process.
