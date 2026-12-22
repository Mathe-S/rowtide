// The picture behind the page: a sea of database rows that rises into a
// table and splits into two replicas as the page scrolls. Plain WebGL 2.

import { rowFragment, rowVertex, skyFragment, skyVertex } from "./shaders.js";

const clamp = (x, low = 0, high = 1) => Math.min(high, Math.max(low, x));
const smooth = (x, from, to) => { const t = clamp((x - from) / (to - from)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const subtract = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const length = Math.hypot(...a); return a.map((v) => v / length); };

/** What the slabs say: title, owner_note, shared. */
const TEXTS = [
  ["Office move", "Lease ends in May", 1], ["Price list", "Review in autumn", 1], ["Team handbook", "Page 4 is out of date", 1],
  ["Supplier terms", "Ask for 60 days", 0], ["Event checklist", "Book the hall early", 1], ["Travel policy", "Raise the hotel limit", 1],
  ["Salary bands", "Not before the review", 0], ["Release notes", "Wait for the audit", 1], ["Press contacts", "Two have moved on", 1],
  ["Board minutes", "Item 3 is sensitive", 0], ["Onboarding plan", "Shorten week one", 1], ["Style guide", "New logo in June", 1],
  ["Support rota", "Cover for Friday", 1], ["Contract draft", "Lawyer has notes", 0], ["Survey results", "Low score on tools", 1],
  ["Parking permits", "Three are unused", 1], ["Spring budget", "Cut travel first", 0], ["Meeting rooms", "Merge the small two", 1],
  ["Equipment list", "Sell the projector", 1], ["Workshop agenda", "Drop the last hour", 1], ["Bank details", "Changed in March", 0],
  ["Reading list", "Add the Dutch one", 1], ["Roadmap", "Dates are soft", 1], ["Office plants", "Nobody waters them", 1],
  // Written offline by the member, who has no note column.
  ["Order paper", "", 1], ["Call the plumber", "", 1], ["Renew permits", "", 1], ["Print badges", "", 1], ["Book the hall", "", 1], ["Send invoice", "", 1],
  // The row the visitor shares: private, then shared. The shader knows these two by number.
  ["Hiring plan", "Two roles, one frozen", 0], ["Hiring plan", "Two roles, one frozen", 1],
];
const PLAIN_TEXTS = 24, PRIVATE_PLAN = 30;

/**
 * The camera along the page. `at` is the position in the story (see
 * `storyAt`); `aside` moves the picture right of the text on a wide
 * screen, `above` moves it over the text on a narrow one.
 */
const CAMERA = [
  { at: 0, eye: [0, 3.9, 14.5], target: [0, 4, -10], aside: 0, above: -0.3 },
  { at: 0.55, eye: [0, 6, 17], target: [0, 3.4, -8], aside: 0.1, above: 0 },
  { at: 1, eye: [10, 8.2, 13.5], target: [0, 6.6, -8], aside: 0.38, above: 0.4 },
  { at: 1.5, eye: [6.5, 7.6, 14.5], target: [0, 6.6, -8], aside: 0.38, above: 0.4 },
  { at: 2.5, eye: [2.2, 9.4, 28], target: [0.2, 6.6, -6], aside: 0.41, above: 0.62 },
  { at: 3.5, eye: [-0.8, 8.8, 27.5], target: [0.2, 6.6, -6], aside: 0.41, above: 0.62 },
  { at: 4.5, eye: [4.5, 12.5, 30], target: [0.5, 8.6, -6], aside: 0.4, above: 0.42 },
  { at: 5.7, eye: [-1, 11, 31], target: [0.3, 8.6, -6], aside: 0.41, above: 0.42 },
  { at: 6.7, eye: [-3, 14, 34], target: [0, 7, -6], aside: 0.36, above: 0.42 },
];
function cameraAt(story) {
  const last = CAMERA.findLastIndex((key, i) => i < CAMERA.length - 1 && story >= key.at);
  const a = CAMERA[Math.max(0, last)], b = CAMERA[Math.max(0, last) + 1], t = smooth(story, a.at, b.at);
  const [aside, above] = mix([a.aside, a.above], [b.aside, b.above], t);
  return { eye: mix(a.eye, b.eye, t), target: mix(a.target, b.target, t), aside, above };
}

/** The same sea on every visit. */
function randomFrom(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

function boxVertices() {
  const out = [];
  for (const axis of [0, 1, 2]) for (const side of [1, -1]) {
    const normal = [0, 0, 0];
    normal[axis] = side;
    for (const [i, j] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
      const p = [0, 0, 0];
      p[axis] = side / 2; p[(axis + 1) % 3] = i / 2; p[(axis + 2) % 3] = j / 2;
      out.push(...p, ...normal);
    }
  }
  return out;
}

/** One line per slab: x, z, random, kind, row, sheet, text, shared. shaders.js lists the kinds. */
function slabs(columns) {
  const random = randomFrom(7), out = [];
  for (let c = 0; c < columns; c++) {
    const offset = random() * 0.58;
    for (let r = 0; r < 118; r++) out.push((c - (columns - 1) / 2) * 4.14, 11 - r * 0.58 + offset, random(), 0, 0, 0, Math.floor(random() * PLAIN_TEXTS), 0);
  }
  const rows = 18;
  for (let sheet = 0; sheet < 16; sheet++) for (let row = 0; row < rows; row++) {
    const plan = sheet === 0 && row === 12;
    const text = plan ? PRIVATE_PLAN : (sheet * 7 + (rows - 1 - row)) % PLAIN_TEXTS;
    const x = (random() - 0.5) * 34, z = 2 - random() * 30, chance = random();
    for (const kind of [1, 2, 3]) out.push(x, z, chance, kind, row, sheet, text, plan ? 2 : TEXTS[text][2]);
  }
  for (let row = 0; row < 6; row++) for (const kind of [4, 5, 6]) out.push(0, 0, random(), kind, row, 0, PLAIN_TEXTS + row, 0);
  for (let i = 0; i < 9; i++) for (const kind of [7, 8]) out.push(0, 0, (i + random() * 0.6) / 9, kind, Math.floor(random() * 17), 0, 0, 0);
  return out;
}

/** Every text on one sheet, two to a line, white on black: the shader reads it as ink. */
function textSheet() {
  const sheet = document.createElement("canvas"), pen = sheet.getContext("2d");
  sheet.width = sheet.height = 2048;
  pen.fillRect(0, 0, 2048, 2048);
  pen.fillStyle = "#fff";
  pen.textBaseline = "middle";
  TEXTS.forEach(([title, note, shared], i) => {
    const x = (i % 2) * 1024, y = (i >> 1) * 128 + 66;
    pen.font = "500 50px Geist, Helvetica, Arial, sans-serif";
    pen.fillText(title, x + 30, y, 370);
    pen.font = "400 42px Geist, Helvetica, Arial, sans-serif";
    pen.fillText(note, x + 434, y, 370);
    pen.fillText(shared ? "shared" : "private", x + 846, y);
  });
  return sheet;
}

function program(gl, vertex, fragment) {
  const linked = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(linked, shader);
  }
  gl.linkProgram(linked);
  if (!gl.getProgramParameter(linked, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(gl.getAttachedShaders(linked).map((shader) => gl.getShaderInfoLog(shader)).join("\n"));
  }
  const places = new Map();
  const at = (name) => places.get(name) ?? places.set(name, gl.getUniformLocation(linked, name)).get(name);
  return { use: () => gl.useProgram(linked), at };
}

/** Everything that lives on the graphics card. Made again when the browser takes the card away and gives it back. */
function onCard(gl, columns) {
  const sky = program(gl, skyVertex, skyFragment), rows = program(gl, rowVertex, rowFragment);
  const fill = (data) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
  };
  const attribute = (index, size, stride, offset, perSlab) => {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, stride, offset);
    if (perSlab) gl.vertexAttribDivisor(index, 1);
  };
  const instances = slabs(columns), rowShape = gl.createVertexArray(), skyShape = gl.createVertexArray();
  gl.bindVertexArray(rowShape);
  fill(boxVertices());
  attribute(0, 3, 24, 0);
  attribute(1, 3, 24, 12);
  fill(instances);
  attribute(2, 4, 32, 0, true);
  attribute(3, 4, 32, 16, true);
  gl.bindVertexArray(skyShape);
  fill([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]);
  attribute(0, 3, 0, 0);

  const texture = gl.createTexture();
  const writeTexts = () => {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, textSheet());
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    const sharp = gl.getExtension("EXT_texture_filter_anisotropic");
    if (sharp) gl.texParameterf(gl.TEXTURE_2D, sharp.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(12, gl.getParameter(sharp.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  };
  writeTexts();
  return { sky, rows, rowShape, skyShape, count: instances.length / 8, writeTexts };
}

/**
 * Starts the picture, or answers null where WebGL 2 is missing.
 *
 * - `labels`: the elements that name the three tables: object, owner, member, and `offline` inside the member's.
 * - `sections`: hero, object, rule, offline and rest, whose places on the page drive the story.
 * - `onStop`: the graphics card was taken away for good, or the page is too slow to move (`"lost"`, `"slow"`).
 */
export function startScene(canvas, { labels, sections, onStop }) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "high-performance" });
  if (!gl) return null;

  const phone = innerWidth < 700, columns = phone ? 15 : 31;
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const stacked = matchMedia("(max-width: 820px) and (min-height: 481px)");
  let card = onCard(gl, columns);

  // What the visitor asked for, and how far the picture has come with it.
  let shared = false, removed = false, paused = calm.matches;
  let share = 0, gone = 0;
  let story = null, time = 20, last = 0, dirty = true, inFooter = false;
  let view = null, look = [0, 0], lookGoal = [0, 0], pointer = [0, 0, 0], pointerOn = false;
  const ripples = [0, 1, 2, 3].map(() => [0, 0, 99, 0]);
  let nextRipple = 0, untilRipple = 1.2;
  let sharpness = Math.min(devicePixelRatio || 1, phone ? 2 : 1.75), frame = 1 / 60, slowFor = 0;

  /** Where the page is in the story: 1 when the object's section starts, 2.5 the rule's, 4.5 offline's, 6.7 its end. */
  let stops = [];
  const measure = () => {
    const top = (el) => el.getBoundingClientRect().top + scrollY;
    stops = [[0, 0], [top(sections.object), 1], [top(sections.rule), 2.5], [top(sections.offline), 4.5], [top(sections.rest), 6.7]];
    dirty = true;
  };
  const storyAt = (y) => {
    const i = clamp(stops.findLastIndex(([place]) => y >= place), 0, stops.length - 2);
    const [a, b] = [stops[i], stops[i + 1]];
    return a[1] + ((y - a[0]) / Math.max(1, b[0] - a[0])) * (b[1] - a[1]);
  };

  const ripple = (x, z, strength) => { ripples[nextRipple++ % 4] = [x, z, 0, strength]; };
  /** Where a point on the screen meets the water, as [x, z]. */
  const waterAt = (clientX, clientY) => {
    if (!view) return null;
    const x = (clientX / canvas.clientWidth) * 2 - 1 - view.lens[2], y = 1 - (clientY / canvas.clientHeight) * 2 - view.lens[3];
    const ray = unit(view.forward.map((v, i) => v + view.right[i] * x * view.lens[0] + view.up[i] * y * view.lens[1]));
    const far = -view.eye[1] / ray[1];
    return ray[1] < -0.03 && far < 70 ? [view.eye[0] + ray[0] * far, view.eye[2] + ray[2] * far] : null;
  };

  function look3d(width, height) {
    const aspect = width / height, camera = cameraAt(story), narrow = stacked.matches;
    // A tall screen steps back until the three tables fit.
    const back = aspect < 1.5 ? 1 + (Math.min(1.5 / aspect, 3.2) - 1) * 0.62 * smooth(story, 0.3, 1.2) : 1;
    const eye = camera.target.map((v, i) => v + (camera.eye[i] - v) * back);
    eye[0] += look[0] * 0.9;
    eye[1] -= look[1] * 0.35;
    const forward = unit(subtract(camera.target, eye)), right = unit(cross(forward, [0, 1, 0])), up = cross(right, forward);
    const tall = Math.tan(0.33), wide = tall * aspect;
    const aside = narrow ? 0 : camera.aside, above = narrow ? camera.above : 0;
    const near = 0.3, far = 220, a = -(far + near) / (far - near), b = (-2 * far * near) / (far - near);
    const matrix = new Float32Array(16);
    for (let i = 0; i < 4; i++) {
      const along = (axis) => (i < 3 ? axis[i] : -dot(axis, eye)), w = along(forward);
      matrix.set([along(right) / wide + aside * w, along(up) / tall + above * w, a * -w + (i === 3 ? b : 0), w], i * 4);
    }
    return { eye, forward, right, up, lens: [wide, tall, aside, above], matrix };
  }

  function placeLabels(show, restTop) {
    const lift = story > 4 ? 3.6 * smooth(story, 4, 4.5) : 0, m = view.matrix;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const spots = { object: [0, -6], owner: [-7, -3.4], member: [7, -3.4] };
    for (const [name, [x, z]] of Object.entries(spots)) {
      const y = 12.66 + lift, el = labels[name];
      const [px, py, , w] = [0, 1, 2, 3].map((i) => m[i] * x + m[4 + i] * y + m[8 + i] * z + m[12 + i]);
      const left = Math.min((px / w / 2 + 0.5) * width, width - el.offsetWidth / 2 - 8);
      el.style.transform = `translate(${left}px, ${(0.5 - py / w / 2) * height}px) translate(-50%, -100%)`;
      el.style.opacity = show[name] && restTop > height * 0.35 ? 1 : 0;
    }
    const offline = story > 4.05 && story < 4.95 ? ", offline" : "";
    if (labels.offline.textContent !== offline) labels.offline.textContent = offline;
  }

  function draw(now) {
    const passed = (now - last) / 1000, step = clamp(passed, 0, 0.05);
    last = now;
    const cssWidth = canvas.clientWidth, cssHeight = canvas.clientHeight, screen = innerHeight;
    if (!cssWidth || !cssHeight || gl.isContextLost()) return;

    const rest = sections.rest.getBoundingClientRect();
    if (rest.top <= 0 && rest.bottom >= screen) { // the plain sections cover the picture
      for (const name of ["object", "owner", "member"]) labels[name].style.opacity = 0;
      return;
    }
    const footer = rest.bottom < screen && rest.top < 0, goal = footer ? 0 : storyAt(scrollY);
    if (story === null || footer !== inFooter) { story = goal; dirty = true; }
    inFooter = footer;

    const still = paused || calm.matches, before = story + share + gone;
    story += (goal - story) * (calm.matches ? 1 : 1 - Math.exp(-step * 7));
    if (Math.abs(goal - story) < 0.0004) story = goal;
    const toward = (value, end) => (calm.matches ? end : value + clamp(end - value, -step * 0.85, step * 0.85));
    share = toward(share, shared ? 1 : 0);
    // The offline part needs its member, so they are back for it.
    gone = toward(gone, removed && story < 4 ? 1 : 0);
    if (!still) {
      time += step;
      look = mix(look, lookGoal, 1 - Math.exp(-step * 3));
      pointer[2] += ((pointerOn ? 1 : 0) - pointer[2]) * (1 - Math.exp(-step * 6));
      if ((untilRipple -= step) < 0) {
        untilRipple = 3.6;
        ripple((Math.random() - 0.5) * 22, -2 - Math.random() * 16, story > 0.8 ? 0.35 : 0.9);
      }
    }
    const rippling = !calm.matches && ripples.some(([, , age]) => age < 6);
    if (rippling) for (const one of ripples) one[2] += step;
    if (still && !dirty && !rippling && before === story + share + gone) return;
    dirty = false;
    keepUp(passed);

    const width = Math.round(cssWidth * sharpness), height = Math.round(cssHeight * sharpness);
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    gl.viewport(0, 0, width, height);
    view = look3d(width, height);

    gl.disable(gl.DEPTH_TEST);
    card.sky.use();
    gl.bindVertexArray(card.skyShape);
    gl.uniform3fv(card.sky.at("uForward"), view.forward);
    gl.uniform3fv(card.sky.at("uRight"), view.right);
    gl.uniform3fv(card.sky.at("uUp"), view.up);
    gl.uniform4fv(card.sky.at("uLens"), view.lens);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    const rise = smooth(story, 0.2, 1.1), owner = clamp((story - 1.6) / 0.9), member = clamp((story - 1.75) / 0.85);
    const numbers = {
      uTime: time, uRise: rise, uOwner: owner, uMember: member, uShare: share, uGone: gone,
      uOffline: clamp((story - 4) / 0.85), uOnline: clamp((story - 4.95) / 0.75),
      uLink: story > 3.9 && story < 5.6 ? 0 : 1 - gone,
    };
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    card.rows.use();
    gl.bindVertexArray(card.rowShape);
    for (const [name, value] of Object.entries(numbers)) gl.uniform1f(card.rows.at(name), value);
    gl.uniformMatrix4fv(card.rows.at("uView"), false, view.matrix);
    gl.uniform3fv(card.rows.at("uEye"), view.eye);
    gl.uniform3fv(card.rows.at("uPointer"), pointer);
    gl.uniform4fv(card.rows.at("uRipples"), ripples.flat());
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, card.count);

    placeLabels({ object: !footer && rise > 0.93, owner: owner > 0.93, member: member > 0.93 && gone < 0.5 }, rest.top);
    canvas.classList.add("drawn");
  }

  /** Draws fewer pixels on a machine that can't keep up, then stops moving by itself. */
  function keepUp(passed) {
    if (passed <= 0 || passed > 0.5) return; // a hidden tab, or the first frame
    frame += (passed - frame) * 0.05;
    slowFor = frame > 1 / 34 ? slowFor + passed : 0;
    if (slowFor < 1.5) return;
    slowFor = 0;
    frame = 1 / 60;
    if (sharpness > 0.75) sharpness = Math.max(0.75, sharpness * 0.7);
    else if (!paused) onStop("slow");
  }

  const again = () => draw(performance.now());
  const tick = (now) => { requestAnimationFrame(tick); draw(now); };

  new ResizeObserver(() => { measure(); again(); }).observe(document.body);
  addEventListener("resize", () => { measure(); again(); });
  document.fonts.ready.then(() => Promise.all(["500 50px Geist", "400 42px Geist"].map((font) => document.fonts.load(font)))).then(() => {
    if (!gl.isContextLost()) card.writeTexts();
    dirty = true;
    again();
  }, () => {});
  addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse") return;
    lookGoal = [(event.clientX / innerWidth) * 2 - 1, (event.clientY / innerHeight) * 2 - 1];
    const water = waterAt(event.clientX, event.clientY);
    pointerOn = Boolean(water) && story < 0.8;
    if (water) pointer = [...water, pointer[2]];
  }, { passive: true });
  addEventListener("click", (event) => {
    if (calm.matches || event.target.closest("a, button, pre, code, .solid")) return;
    const water = waterAt(event.clientX, event.clientY);
    if (water) ripple(...water, 1.25);
  });
  let givingUp;
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    givingUp = setTimeout(() => { if (!document.hidden) onStop("lost"); }, 4000);
  });
  canvas.addEventListener("webglcontextrestored", () => {
    clearTimeout(givingUp);
    card = onCard(gl, columns);
    dirty = true;
  });

  measure();
  again(); // a first picture even in a tab that isn't in front
  requestAnimationFrame(tick);

  return {
    setShared: (on) => { shared = on; },
    setRemoved: (on) => { removed = on; },
    setPaused: (on) => { paused = on; dirty = true; },
    measure,
  };
}
