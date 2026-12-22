// The scene's two programs: the sky, and the rows. Every row is the same box,
// drawn once per instance; its `kind` decides where it stands and its colour.
//
//   0 a row of the sea             4 a write made offline, on the member's table
//   1 a row of the Durable Object  5 that write, on its way to the object
//   2 a row of the owner's copy    6 that write, on its way to the owner
//   3 a row of the member's copy   7, 8 changes travelling to owner and member

const SKY = `
const vec3 GROUND = vec3(.071, .078, .075);
const vec3 INK = vec3(.953, .945, .925);
const vec3 OWNER = vec3(1., .69, .56);
const vec3 MEMBER = vec3(.55, .784, 1.);

// The light on the horizon: the owner's colour on the left, the member's on the right.
vec3 horizon(vec3 dir) {
  float wide = exp(-abs(dir.y + .01) * 7.5);
  float thin = exp(-abs(dir.y + .01) * 34.);
  vec3 tint = mix(OWNER * vec3(1., .72, .6), MEMBER * vec3(.55, .8, 1.), smoothstep(-.62, .62, dir.x));
  float sides = .42 + .58 * smoothstep(0., .55, abs(dir.x));
  return tint * (wide * .24 + thin * .42) * sides;
}
vec3 sky(vec3 dir) { return GROUND + horizon(dir); }
`;

export const skyVertex = `#version 300 es
layout(location = 0) in vec3 aPosition;
out vec2 vScreen;
void main() {
  vScreen = aPosition.xy * 2.;
  gl_Position = vec4(vScreen, .99999, 1.);
}`;

export const skyFragment = `#version 300 es
precision highp float;
${SKY}
in vec2 vScreen;
uniform vec3 uForward, uRight, uUp;
uniform vec4 uLens; // half width, half height, shift right, shift up
out vec4 color;
void main() {
  vec2 at = (vScreen - uLens.zw) * uLens.xy;
  vec3 dir = normalize(uForward + uRight * at.x + uUp * at.y);
  // A little noise, so the dark gradient doesn't band.
  float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  color = vec4(sky(dir) + (noise - .5) / 255., 1.);
}`;

export const rowVertex = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 aPlace; // x and z in the sea, a random number, kind
layout(location = 3) in vec4 aRow;   // row, sheet, text, shared (0, 1, or 2 for the one the visitor shares)

uniform mat4 uView;
uniform float uTime, uRise, uOwner, uMember, uOffline, uOnline, uShare, uGone, uLink;
uniform vec4 uRipples[4]; // x, z, age, strength
uniform vec3 uPointer;    // x, z, strength

out vec3 vBox, vNormal, vWorld;
flat out vec4 vRow; // kind, text, shared or progress, sheet
out float vGlow, vHeight;
flat out float vFront;

const float PI = 3.1416;
const vec3 OBJECT = vec3(0., 1.5, -6.);
const float SIDE = 7., NEARER = 2.6, TURN = .38;

float glow;

float ease(float x) {
  x = clamp(x, 0., 1.);
  return x * x * x * (x * (x * 6. - 15.) + 10.);
}
// One row's share of a movement all rows make, each starting a little later.
float staggered(float progress, float delay, float spread) {
  return ease(progress * (1. + spread) - delay * spread);
}
float arc(float x) { return sin(x * PI); }

float sea(vec2 p) {
  float height = mix(1., .42, uRise) * (
    1.05 * sin(p.y * .27 + p.x * .05 + uTime * .62) +
    .5 * sin(p.x * .21 - p.y * .16 + uTime * .5) +
    .2 * sin(p.x * .5 + p.y * .62 - uTime * .95));
  glow = 0.;
  for (int i = 0; i < 4; i++) {
    float age = uRipples[i].z, strength = uRipples[i].w;
    float ring = distance(p, uRipples[i].xy) - age * 9.;
    height += exp(-ring * ring * .22) * exp(-age * .55) * strength * 1.05;
    glow += exp(-ring * ring * 1.5) * exp(-age * .5) * strength;
  }
  float d = distance(p, uPointer.xy);
  float lift = exp(-d * d * .09) * uPointer.z;
  height += lift * .75;
  glow += lift * .16;
  return height;
}

// The three tables: 0 the object, 1 the owner's copy, 2 the member's.
float turnOf(int table) { return table == 0 ? 0. : table == 1 ? TURN : -TURN; }
vec3 across(int table) { float t = turnOf(table); return vec3(cos(t), 0., -sin(t)); }
vec3 facing(int table) { float t = turnOf(table); return vec3(sin(t), 0., cos(t)); }
vec3 slot(int table, float row, float sheet) {
  vec3 base = table == 0 ? OBJECT : OBJECT + vec3(table == 1 ? -SIDE : SIDE, 0., NEARER);
  return base - facing(table) * sheet * .82 + vec3(0., row * .6, 0.);
}

vec3 center, right, up, normal;
void between(int from, int to, float t) {
  right = normalize(mix(across(from), across(to), t));
  normal = normalize(mix(facing(from), facing(to), t));
}

void main() {
  float row = aRow.x, sheet = aRow.y, text = aRow.z, shared = aRow.w;
  float random = aPlace.z, kind = aPlace.w;
  float size = 1., lit = 0.;
  float order = clamp((1. - row / 18.) * .55 + sheet / 16. * .3 + random * .15, 0., 1.);
  bool chosen = shared > 1.5;
  up = vec3(0., 1., 0.);
  // Texts 30 and 31 are the hiring plan, private and shared.
  if (chosen) text = mix(30., 31., step(.5, uShare));

  if (kind < 1.5) {
    vec2 home = aPlace.xy;
    float y = sea(home);
    lit = glow;
    float dx = (sea(home + vec2(.6, 0.)) - y) / .6;
    float dz = (sea(home + vec2(0., .6)) - y) / .6;
    center = vec3(home.x, y, home.y);
    right = normalize(vec3(1., dx, 0.));
    up = normalize(vec3(0., -dz, -1.));
    normal = normalize(vec3(-dx, 1., -dz));
    if (kind > .5) { // out of the sea, into the object's table
      float t = staggered(uRise, order, 1.3);
      center = mix(center, slot(0, row, sheet), t) + vec3(0., arc(t) * 1.6, 0.);
      right = normalize(mix(right, across(0), t));
      up = normalize(mix(up, vec3(0., 1., 0.), t));
      normal = normalize(mix(normal, facing(0), t));
      size = smoothstep(0., .06, t);
      lit *= 1. - t;
    }
  } else if (kind < 2.5) {
    float t = staggered(uOwner, order, 1.2);
    center = mix(slot(0, row, sheet), slot(1, row, sheet), t) + vec3(0., arc(t) * .8, arc(t) * 4.);
    between(0, 1, t);
    size = smoothstep(0., .05, t);
  } else if (kind < 3.5) {
    float t = chosen ? ease(uShare) * step(.99, uMember) : staggered(uMember, order, 1.2) * shared;
    center = mix(slot(0, row, sheet), slot(2, row, sheet), t) + vec3(0., arc(t) * .8, arc(t) * 4.);
    between(0, 2, t);
    size = smoothstep(0., .05, t);
    if (chosen) { text = 31.; lit = arc(t); }
    float fall = staggered(uGone, random, 1.);
    center.y -= fall * (center.y + 2.5);
    size *= 1. - smoothstep(.8, 1., fall);
  } else if (kind < 6.5) {
    float delay = row / 6., at = 18.6 + row;
    float arrives = staggered(clamp(uOnline * 1.7, 0., 1.), delay, 1.2);
    if (kind < 4.5) {
      float made = staggered(uOffline, delay, 1.6);
      center = slot(2, at, 0.) + vec3(0., (1. - made) * 2.2, 0.);
      between(2, 2, 0.);
      size = smoothstep(0., .4, made);
      shared = arrives;
    } else {
      bool toObject = kind < 5.5;
      int from = toObject ? 2 : 0, to = toObject ? 0 : 1;
      float t = toObject ? arrives : staggered(clamp(uOnline * 1.7 - .7, 0., 1.), delay, 1.2);
      center = mix(slot(from, at, 0.), slot(to, at, 0.), t) + vec3(0., arc(t) * 1.4, arc(t) * 2.);
      between(from, to, t);
      size = smoothstep(0., .05, t);
      shared = t;
    }
  } else {
    bool toOwner = kind < 7.5;
    int to = toOwner ? 1 : 2;
    float side = toOwner ? -2.3 : 2.3;
    float trip = fract(uTime * .16 + random), t = ease(trip);
    center = mix(slot(0, row, 1.) + vec3(side, 0., 0.), slot(to, row, 1.) - across(to) * side, t);
    between(0, to, t);
    size = .3 * arc(trip) * (toOwner ? step(.999, uOwner) : step(.999, uMember) * uLink);
  }

  vec3 local = aPosition * vec3(4., .5, .07) * size;
  vWorld = center + right * local.x + up * local.y + normal * local.z;
  vNormal = normalize(right * aNormal.x + up * aNormal.y + normal * aNormal.z);
  vBox = aPosition;
  vRow = vec4(kind, text, shared, kind < .5 ? 0. : sheet);
  vGlow = lit;
  vHeight = center.y;
  vFront = aNormal.z;
  gl_Position = uView * vec4(vWorld, 1.);
}`;

export const rowFragment = `#version 300 es
precision highp float;
${SKY}
in vec3 vBox, vNormal, vWorld;
flat in vec4 vRow;
in float vGlow, vHeight;
flat in float vFront;
uniform sampler2D uTexts;
uniform vec3 uEye;
uniform float uRise;
out vec4 color;

void main() {
  float kind = vRow.x, x = vBox.x + .5;
  bool sea = kind < .5, object = kind > .5 && kind < 1.5;
  bool write = kind > 3.5 && kind < 6.5;
  bool owner = (kind > 1.5 && kind < 2.5) || (kind > 6.5 && kind < 7.5);
  bool member = (kind > 2.5 && kind < 3.5) || kind > 7.5;

  // The note column is never sent to the member: their rows have a gap there.
  if ((member || (kind > 3.5 && kind < 4.5)) && x > .405 && x < .795) discard;

  vec3 toEye = normalize(uEye - vWorld), n = normalize(vNormal);
  float away = length(uEye - vWorld);

  const vec3 SLATE = vec3(.20, .215, .208);
  vec3 base = vec3(.15, .165, .158), ink = INK * .86;
  if (object) { base = SLATE; ink = INK; }
  if (owner) { base = OWNER; ink = GROUND; }
  if (member) { base = MEMBER; ink = GROUND; }
  if (write) { // white while it waits, then the colour of the table it is in
    bool inObject = kind > 4.5 && kind < 5.5;
    float settled = smoothstep(.75, 1., vRow.z);
    base = mix(INK, kind < 4.5 ? MEMBER : inObject ? SLATE : OWNER, settled);
    ink = inObject ? mix(GROUND, INK, settled) : GROUND;
  }

  float letter = 0.;
  if (vFront > .5 && kind < 6.5) {
    float i = floor(vRow.y + .5);
    vec2 cell = vec2(clamp(x, .004, .996), clamp(.5 - vBox.y, .02, .98));
    letter = texture(uTexts, (vec2(mod(i, 2.), floor(i * .5)) + cell) / vec2(2., 16.)).r;
    float rule = smoothstep(.0035, .0015, min(abs(x - .4), abs(x - .8)));
    base = mix(base, base * .55, rule);
  }

  vec3 leftLight = normalize(vec3(-.85, .32, -.75)), rightLight = normalize(vec3(.85, .32, -.75));
  float left = max(dot(n, leftLight), 0.), rightward = max(dot(n, rightLight), 0.);
  vec3 c;
  if (sea) {
    c = mix(base, ink, letter * .9);
  } else {
    float shade = .62 + .42 * max(dot(n, normalize(vec3(.15, .55, 1.))), 0.);
    shade *= mix(1., .45, clamp(vRow.w / 15., 0., 1.));
    c = mix(base, ink, letter) * shade + base * .12 * (OWNER * left + MEMBER * rightward);
  }

  if (sea || object) { // wet: it mirrors the horizon and catches light on its crests
    float amount = object ? .25 : 1.;
    float crest = smoothstep(-1.1, 1.7, vHeight);
    float grazing = .27 + .73 * pow(1. - max(dot(n, toEye), 0.), 2.2);
    vec3 mirror = reflect(-toEye, n);
    mirror.y = abs(mirror.y) * .42;
    float leftShine = pow(max(dot(n, normalize(leftLight + toEye)), 0.), 26.);
    float rightShine = pow(max(dot(n, normalize(rightLight + toEye)), 0.), 26.);
    c *= mix(1., .5 + .7 * crest, amount);
    c += horizon(normalize(mirror * vec3(1.9, 1., 1.))) * grazing * (object ? 1.1 : 3.1) * mix(1., .8, uRise);
    c += amount * .45 * mix(1., .62, uRise) * (
      OWNER * vec3(1., .62, .45) * (leftShine * 1.25 + left * .34 * crest) +
      MEMBER * vec3(.4, .72, 1.) * (rightShine * 1.25 + rightward * .34 * crest));
    c = mix(c, INK * (1. - letter * .9), clamp(vGlow * 1.05, 0., .94) * amount);
  }

  float fog = 1. - exp(-pow(away * (sea ? .0205 : .009), 2.4));
  color = vec4(mix(c, sky(-toEye), clamp(fog, 0., 1.)), 1.);
}`;
