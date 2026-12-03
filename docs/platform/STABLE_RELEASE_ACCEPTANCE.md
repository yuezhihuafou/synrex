# Stable candidate acceptance

The v0.4.6 candidate is identified by its exact clean source commit, archive digest, and test receipts. The branch is reviewed against `main`. A public release requires successful CI on the exact main commit and the existing authorized annotated-tag workflow.

## Cloud and CI

Use a clean checkout of the candidate commit and the repository's pinned pnpm. Linux is the primary runner for the real ingress/peer processes. CI uses Node 22 for Core and Node 24 for native packaging.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm architecture:check
pnpm test
python3 -m unittest discover -s tests -v
node --test scripts/ingress-gate.test.mjs
pnpm test:package-install
pnpm release:source-check
pnpm verify:release
pnpm audit --prod --audit-level high --registry https://registry.npmjs.org
cmp pnpm-lock.yaml deploy/release-lock.yaml
```

The package-install test builds from source. If running only release verification, run `pnpm build` before `release:source-check` and `verify:release`. `verify:release` creates fresh loopback-only Core, ingress and peer processes with independent config and SQLite. It checks real HTTP OAuth, authenticated MCP, two-process peer routing, the durable-task and workflow receipt through restart, and rejection from a different workspace. For mandatory login-page rendering, set `SYNREX_QA_BROWSER` to a working Chrome or Chromium executable. Running this command requires neither an owner config nor a production credential.

Ubuntu's full supported CI also sets `DEVSPACE_REQUIRE_PI_SANDBOX=1` and supplies bubblewrap, ripgrep, socat and native namespace support. A runner that cannot execute the Pi or nested Antigravity check must report that limit. Preserve the existing native CI gates.

## Package and qualify the exact archive

After the clean-source and build checks, keep outputs outside the checkout. The packaged lock must match the reviewed source byte for byte.

```sh
candidate_dir=$(mktemp -d)
version=$(node -p 'require("./package.json").version')
npm pack --ignore-scripts --pack-destination "$candidate_dir"
archive="$candidate_dir/synrex-$version.tgz"
pnpm sbom --sbom-format=cyclonedx --prod > "$candidate_dir/synrex-$version.cdx.json"
(cd "$candidate_dir" && sha256sum "synrex-$version.tgz" "synrex-$version.cdx.json" > SHA256SUMS && sha256sum -c SHA256SUMS)
digest=$(sha256sum "$archive" | cut -d ' ' -f 1)
node deploy/portable-install.mjs --stage --version "$version" --prefix "$candidate_dir/install" --source "$archive" --sha256 "$digest"
packed="$candidate_dir/install/releases/v$version/node_modules/synrex"
node "$packed/dist/cli.js" --version
node scripts/probe-stable-ingress.mjs "$packed"
node --import tsx scripts/probe-reliable-release.ts "$packed"
```

Record the commit, source fingerprint, archive SHA-256, OS and Node version, schema fingerprint and exit codes. A candidate is staged in the temporary prefix. The public release procedure is in [the existing release workflow](../../.github/workflows/release.yml).

## Real hosts and clients

Use two authorized, disposable hosts or VMs and read-only marker files. Use independent loopback listeners, an isolated network or an existing SSH forward, distinct config/SQLite/worktree/run directories and freshly generated QA-only secrets. Never run owner promotion to set up these checks.

1. On host A, configure the built candidate with `cluster.role: "coordinator"`, a loopback listener and a state directory below a freshly created `mktemp -d /tmp/devspace-reliable-qa-XXXXXXXX`. Set a fresh owner and node join token in its private config. On host B, configure a standalone instance with its own allowed root, state, port and credentials, and place a unique value in `peer-marker.txt` at that root. Use the existing `synrex nodes connect <private-url> --token <qa-only-token> --alias qa-peer` flow, then start B. Use loopback HTTP through a forward or authenticated HTTPS.
2. From the candidate checkout on A, point `DEVSPACE_CONFIG_DIR` at A's disposable config and run the independent authenticated peer probe. The host and marker are expected values entered by the tester, not inferred from the response.

   ```sh
   env -u DEVSPACE_QA_WORKFLOW_PROBE DEVSPACE_CONFIG_DIR="$qa_config" \
     node --import tsx scripts/probe-live-schema.ts --peer qa-peer "$peer_root" "$peer_hostname" "$peer_marker"
   ```

3. Prove the cross-host partition and mixed-version gates explicitly. Record the workspace/task IDs and peer hostname; run a disposable long command, interrupt only the test link, require an offline error without fallback, restore the link, and recover the previous task without replay. Test both coordinator/peer release directions with a supported prior archive. An incompatible tool contract must fail closed. The local process probe does not cover network partition or mixed binaries.
4. Test each connected client on a temporary OAuth connector. Run a read, a short command and a durable wait. Reconnect via a newly created Codex Cloud task in the same saved environment and record its native checkout plus independent Gateway/peer read–exec receipts. Check ChatGPT completion delivery and Gemini’s compatibility receipts in their actual clients.
5. On native Windows and macOS, stage the exact archive, verify the background launcher and health, upgrade and roll back within the isolated prefix, and confirm the old configuration, OAuth and task state remain readable. On isolated Linux, qualify native agent sandboxes and private ingress/rollback under the intended supervisor and tunnel. Provider mock tests do not verify account sign-in or real execution.
