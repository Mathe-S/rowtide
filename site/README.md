# rowtide.dev

Static files in [public/](public/), served by Cloudflare with no Worker code
and no build step. Nothing here is in the npm package.

- [index.html](public/index.html) holds every word. The page can be read
  without JavaScript or WebGL 2: `body.flat` in
  [style.css](public/style.css) is that version.
- [scene.js](public/scene.js) draws the picture and
  [shaders.js](public/shaders.js) is what runs on the graphics card. The
  place on the page is a position in a story (`storyAt`), and the camera
  and the tables follow it.
- [main.js](public/main.js) starts the scene and runs the buttons.
- [benchmarks.html](public/benchmarks.html) and
  [comparison.html](public/comparison.html) are made from the guides of the
  same name. Change the guide, then run `node site/pages.mjs`.
- [_headers](public/_headers) allows only the site's own files and one
  script from elsewhere: Cloudflare Web Analytics, which counts visits
  without cookies. Cloudflare adds that script to the page itself, so it
  isn't in index.html. Inline scripts and styles don't load.

## Change it

```sh
node site/check.mjs --chromium --webkit --firefox
```

The check compares the install command, the version, the links, the numbers and
the code on the pages with this repository, then opens them in each browser.
`--shots <dir>` keeps pictures of it. A new minor version, or a change to an
example the page shows, fails it until the page says the same.

After changing the first screen or the icon, make the sharing pictures again,
and the ones in the repository's README, which are in
[.github/images/](../.github/images/):

```sh
node site/share.mjs
```

```sh
node site/readme.mjs
```

## Look at it and deploy it

```sh
pnpm dlx wrangler@4.160.0 dev --config site/wrangler.jsonc
```

```sh
pnpm dlx wrangler@4.160.0 deploy --config site/wrangler.jsonc
```

The deploy puts it on rowtide.dev at once. It needs the Cloudflare account
that holds the domain.

www.rowtide.dev is a Worker of its own, [www/](www/worker.js), that redirects
to rowtide.dev. It needs a deploy only when it changes:

```sh
pnpm dlx wrangler@4.160.0 deploy --config site/www/wrangler.jsonc
```

The fonts are Geist and Geist Mono, under the
[SIL Open Font License](public/fonts/OFL.txt).
