// Eighty threads, one for each hour the rule asks for, woven into one ribbon that hangs in space. The threads one place
// signed share a colour. The graphics chip computes every point from a few numbers: there is no model to download and no
// library. The ribbon follows the hand, turns as the page scrolls, and comes apart when a signature does not match.

const THREADS = 80;
const POINTS = 420;

const VERTEX = `
attribute vec2 p;
uniform vec2 spin; uniform vec2 at; uniform vec2 nudge; uniform vec2 view; uniform float size; uniform float time;
uniform float loose; uniform float split; uniform float wind;
varying float near; varying float along; varying float thread; varying float other;
const float TAU = 6.28318530718;
float rnd(float n) { return fract(sin(n * 78.233) * 43758.5453); }
vec3 path(float a) {
  float r = 1.0 + 0.36 * cos(3.0 * a);
  return vec3(r * cos(2.0 * a), r * sin(2.0 * a), 0.62 * sin(3.0 * a));
}
void main() {
  float a = p.y * TAU; float side = p.x * 2.0 - 1.0; float id = floor(p.x * 79.0 + 0.5);
  vec3 c = path(a);
  vec3 t = normalize(path(a + 0.01) - path(a - 0.01));
  vec3 n = normalize(cross(t, vec3(0.25, 0.35, 1.0)));
  vec3 b = cross(t, n);
  float twist = a * 2.0 + 0.9 * sin(a * 3.0 + time * 0.35) + wind;
  float width = 0.44 + 0.13 * sin(a * 5.0 - time * 0.22);
  vec3 v = c + (n * cos(twist) + b * sin(twist)) * side * width;
  v += b * 0.035 * sin(side * 9.0 + a * 4.0 + time * 0.5);
  float dir = rnd(id) * TAU; float turn = (rnd(id + 7.0) - 0.5) * 2.6 * loose;
  vec3 axis = normalize(vec3(cos(dir), sin(dir), rnd(id + 5.0) - 0.5));
  v = v * cos(turn) + cross(axis, v) * sin(turn) + axis * dot(axis, v) * (1.0 - cos(turn));
  v *= 1.0 + (rnd(id + 3.0) - 0.5) * 0.5 * loose;
  float cy = cos(spin.y); float sy = sin(spin.y); float cx = cos(spin.x); float sx = sin(spin.x);
  v = vec3(v.x * cy + v.z * sy, v.y, -v.x * sy + v.z * cy);
  v = vec3(v.x, v.y * cx - v.z * sx, v.y * sx + v.z * cx);
  float w = 1.0 - v.z / 5.2;
  gl_Position = vec4(v.xy * size * view + at * w + nudge * w, 0.0, w);
  near = v.z; along = p.y; thread = p.x; other = step(split, id + 0.5);
}`;

const FRAGMENT = `
precision mediump float;
uniform float drawn; uniform vec3 one; uniform vec3 two; uniform float body; uniform vec3 room;
varying float near; varying float along; varying float thread; varying float other;
void main() {
  if (along > drawn * 1.5 - thread * 0.5) discard;
  float depth = smoothstep(-1.7, 1.7, near);
  float a = mix(0.1, 0.95, depth * depth) * body;
  // Beside the words, the threads grow faint under them and under the links at the top.
  vec2 on = gl_FragCoord.xy / room.xy;
  a *= mix(1.0, mix(0.1, 1.0, smoothstep(0.4, 0.62, on.x)) * mix(0.14, 1.0, smoothstep(0.0, 0.09, 0.95 - on.y)), room.z);
  gl_FragColor = vec4(mix(one, two, other) * a, a);
}`;

/** @param {WebGLRenderingContext} gl @returns {WebGLProgram | null} */
function build(gl) {
  const program = gl.createProgram();
  for (const [type, source] of /** @type {const} */ ([[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]])) {
    const shader = gl.createShader(type);
    if (shader === null) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
}

/** @param {string} hex @returns {[number, number, number]} */
const colour = (hex) => /** @type {[number, number, number]} */ ([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));

/** @typedef {{ apart: (yes: boolean) => void, split: (threads: number) => void, pause: (yes: boolean) => void }} Threads */

/**
 * Hang the ribbon in a canvas.
 *
 * @param {HTMLCanvasElement} canvas - Where it is drawn. It fills the window while its section is on screen.
 * @param {HTMLElement} stage - The section the canvas stays in; scrolling through it turns the ribbon.
 * @returns {Threads | null} Its controls, or null where WebGL cannot run: the page then reads as text alone.
 */
export function hangThreads(canvas, stage) {
  const gl = canvas.getContext("webgl", { antialias: true, alpha: true });
  const program = gl && build(gl);
  if (!gl || !program) return null;
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  // On a wide screen the ribbon hangs beside the words; on a narrow one it has a space of its own between them.
  const beside = matchMedia("(min-width: 60.01em)");

  const points = new Float32Array(THREADS * POINTS * 2);
  for (let k = 0; k < THREADS; k += 1) {
    for (let i = 0; i < POINTS; i += 1) points.set([k / (THREADS - 1), i / (POINTS - 1)], (k * POINTS + i) * 2);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const u = Object.fromEntries(["spin", "at", "nudge", "view", "size", "time", "loose", "split", "wind", "drawn", "one", "two", "body", "room"].map((name) => [name, gl.getUniformLocation(program, name)]));
  // The member's own colour, and the pantry network's: the same two the sites wear.
  gl.uniform3f(u.one, ...colour("#c9d6ff"));
  gl.uniform3f(u.two, ...colour("#ffb9a6"));

  const now = { x: -0.5, y: 0.4, loose: 0, speed: 0, drawn: calm.matches ? 1 : 0, time: 8, split: 52, vy: calm.matches ? 0 : 1.5 };
  const goal = { x: -0.5, lean: 0, loose: 0, split: 52 };
  let leaned = 0;
  let paused = false;
  let seen = true;
  let frame = 0;
  let last = 0;
  let ratio = 1;
  let shown = "";
  /** @type {{ x: number, y: number } | null} */
  let held = null;

  /** How far the section has been scrolled, from 0 to 1. */
  function scrolled() {
    const box = stage.getBoundingClientRect();
    return Math.max(0, Math.min(1, -box.top / Math.max(1, box.height - innerHeight)));
  }
  /** @param {number} through */
  function paint(through) {
    if (!gl) return;
    const [w, h] = [canvas.width, canvas.height];
    if (w === 0 || h === 0) return;
    const scale = beside.matches ? Math.min(0.56, 0.34 * (w / h)) : 0.45 * Math.min(w / h, 1.05);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(u.view, h / w, 1);
    gl.uniform1f(u.size, scale);
    gl.uniform2f(u.at, beside.matches ? 0.44 : 0, beside.matches ? -0.03 : 0);
    gl.uniform3f(u.room, w, h, beside.matches ? 1 : 0);
    gl.uniform2f(u.spin, now.x + through * 0.7, now.y + leaned + through * 2.2);
    gl.uniform1f(u.wind, through * 1.6);
    gl.uniform1f(u.time, now.time);
    gl.uniform1f(u.loose, now.loose);
    gl.uniform1f(u.split, now.split);
    gl.uniform1f(u.drawn, now.drawn);
    const passes = ratio >= 1.5 ? [-0.5, 0.5] : [0];
    gl.uniform1f(u.body, passes.length > 1 ? 0.8 : 0.9);
    for (const n of passes) {
      gl.uniform2f(u.nudge, n / w, n / h);
      for (let k = 0; k < THREADS; k += 1) gl.drawArrays(gl.LINE_STRIP, k * POINTS, POINTS);
    }
  }

  /** @param {number} time */
  function step(time) {
    const dt = Math.min((time - (last || time)) / 1000, 0.04) || 0.016;
    last = time;
    now.speed += ((goal.loose - now.loose) * 34 - now.speed * 8) * dt;
    now.loose += now.speed * dt;
    now.split = goal.split;
    now.drawn = Math.min(now.drawn + dt / 2.2, 1);
    now.x += (goal.x - now.x) * Math.min(dt * 5, 1);
    leaned += (goal.lean - leaned) * Math.min(dt * 4, 1);
    if (!held) {
      // A throw slows down to a drift; paused, it slows down to rest.
      now.vy += ((paused ? 0 : 0.11) - now.vy) * Math.min(dt * 1.3, 1);
      now.y += now.vy * dt;
    }
    if (!paused) now.time += dt;
    // Paused and at rest, nothing changes, so nothing is drawn.
    if (paused && Math.abs(now.vy) < 0.004) now.vy = 0;
    const through = scrolled();
    const picture = [now.x, now.y, leaned, now.loose, now.drawn, now.time, now.split, through].map((n) => n.toFixed(3)).join();
    if (picture !== shown) paint(through);
    shown = picture;
    frame = seen ? requestAnimationFrame(step) : 0;
  }
  function wake() {
    if (calm.matches) {
      Object.assign(now, { loose: goal.loose, split: goal.split, drawn: 1, speed: 0, x: goal.x });
      paint(scrolled());
    } else if (frame === 0 && seen) {
      last = 0;
      frame = requestAnimationFrame(step);
    }
  }

  new ResizeObserver(() => {
    ratio = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(canvas.clientWidth * ratio);
    canvas.height = Math.round(canvas.clientHeight * ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    paint(scrolled());
    wake();
  }).observe(canvas);
  // Nothing is drawn while the section is off the screen.
  new IntersectionObserver((entries) => {
    seen = entries[entries.length - 1].isIntersecting;
    if (seen) wake();
  }).observe(stage);
  calm.addEventListener("change", wake);
  canvas.addEventListener("webglcontextlost", () => {
    seen = false;
    cancelAnimationFrame(frame);
    canvas.hidden = true;
  });

  stage.addEventListener("pointermove", (event) => {
    if (calm.matches) return;
    if (held) {
      const dx = (event.clientX - held.x) * 0.008;
      now.y += dx;
      now.vy = Math.max(-5, Math.min(5, dx * 45));
      if (event.pointerType === "mouse") goal.x = Math.max(-1.5, Math.min(1.1, goal.x + (event.clientY - held.y) * 0.006));
      held = { x: event.clientX, y: event.clientY };
    } else if (event.pointerType === "mouse") {
      goal.lean = (event.clientX / innerWidth - 0.5) * 0.7;
      goal.x = -0.5 + (event.clientY / innerHeight - 0.5) * 0.5;
    }
  });
  canvas.addEventListener("pointerdown", (event) => {
    if (calm.matches || event.button !== 0) return;
    held = { x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add("is-held");
  });
  for (const name of ["pointerup", "pointercancel"]) {
    canvas.addEventListener(name, () => {
      held = null;
      canvas.classList.remove("is-held");
    });
  }

  return {
    apart(yes) {
      goal.loose = yes ? 1 : 0;
      wake();
    },
    split(threads) {
      goal.split = threads;
      wake();
    },
    pause(yes) {
      paused = yes;
    },
  };
}
