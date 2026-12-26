# Releasing

A release publishes the tarball that was checked, not a new build of it.
The digest of its built files ties the three together: what CI built, what
was reviewed and what the registry serves.

## Before

1. Set the version in `package.json`, and in [CHANGELOG.md](CHANGELOG.md) make its
   `## Unreleased` the entry of this version. Merge to `main` and wait for CI.
   The tarball's name in `examples/package.json` holds the version too. The
   install lines in the guides and on the [landing page](site/public/index.html)
   say `@rowtide/sync@next`, so they stay as they are.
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

   Always with this command, never `npm pack`: only pnpm points the entries
   at `dist/`. It installs the tarball and imports every entry, which the
   digest, of the built files alone, says nothing about.

3. The digest must be the one CI printed for the commit ("Check, test and
   pack"). If it isn't, stop: the build is not reproducible from this
   commit, and that is the bug to fix first.

## Publish

1. Tag the commit `v<version>` and push the tag. The tag names the source
   of the release.
2. Publish the tarball itself:

   ```sh
   npm publish rowtide-sync-<version>.tgz --access public --tag next
   ```

   `latest`, which a plain install takes and whose README npm shows, moves only
   once the registry's copy is checked (below).

## After

1. Fetch what the registry serves and digest it:

   ```sh
   npm pack @rowtide/sync@<version>
   ```

   ```sh
   node scripts/dist-digest.mjs rowtide-sync-<version>.tgz <the digest from before>
   ```

   ```sh
   node scripts/check-tarball.mjs rowtide-sync-<version>.tgz
   ```

2. Install it in a copy of [examples/](examples/README.md) outside the
   repository (`"@rowtide/sync": "<version>"`), then build and run both.
3. Point `latest` at it:

   ```sh
   npm dist-tag add @rowtide/sync@<version> latest
   ```

4. Deploy the landing page if it changed ([how](site/README.md)).

## When a publish half-happens

A version can be published once. Before trying again, look at what the
registry holds:

```sh
npm view @rowtide/sync versions dist-tags --json
```

If the version is there, check it as above instead of publishing again.
If it is wrong, deprecate it (`npm deprecate`) and release the next
version; never unpublish a version someone may have installed.
