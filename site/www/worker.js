/** www.rowtide.dev: sends every address to the same one on rowtide.dev. */
export default {
  fetch(request) {
    const { pathname, search } = new URL(request.url);
    return new Response(null, { status: 301, headers: { location: "https://rowtide.dev" + pathname + search } });
  },
};
