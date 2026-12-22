# Releasing

A release publishes the tarball that was checked, not a new build of it.
The digest of its built files ties the three together: what CI built, what
was reviewed and what the registry serves.

## Before

1. Set the version in `package.json` and add its entry to
   [CHANGELOG.md](CHANGELOG.md). Merge to `main` and wait for CI.
   In the same commit, set the release's tag and the SQLite version in
   the install and clone lines of [README.md](README.md) and
   [docs/quickstart.md](docs/quickstart.md): readers copy them.
2. On that commit, from a clean checkout:

   ```sh
   pnpm install --frozen-lockfile
   ```

   ```sh
   pnpm check && pnpm test && pnpm verify:examples
   ```

   ```sh
   pnpm pack:candidate
   ```

   ```sh
   node scripts/dist-digest.mjs rowtide-sync-<version>.tgz
   ```

3. The digest must be the one CI printed for the commit ("Check, test and
   pack"). If it isn't, stop: the build is not reproducible from this
   commit, and that is the bug to fix first.

## Publish

1. Tag the commit `v<version>` and push the tag. The tag names the source
   of the release.
2. Publish the tarball itself:

   ```sh
   npm publish rowtide-sync-<version>.tgz --access public --tag alpha
   ```

   Pre-releases go out under `alpha`, never `latest`.

## After

1. Fetch what the registry serves and digest it:

   ```sh
   npm pack @rowtide/sync@<version>
   ```

   ```sh
   node scripts/dist-digest.mjs rowtide-sync-<version>.tgz <the digest from before>
   ```

2. Install it in a copy of [examples/](examples/README.md) outside the
   repository (`"@rowtide/sync": "<version>"`), then build and run both.

## When a publish half-happens

A version can be published once. Before trying again, look at what the
registry holds:

```sh
npm view @rowtide/sync versions dist-tags --json
```

If the version is there, check it as above instead of publishing again.
If it is wrong, deprecate it (`npm deprecate`) and release the next
version; never unpublish a version someone may have installed.
